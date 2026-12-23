/**
 * Keeps the local copy in step with the server.
 *
 * A sync sends the queued changes first (POST sync/push), then takes what changed on the server (GET sync/changes, paged,
 * from the saved cursor). It runs at sign-in and at start, a moment after each change, every minute while the app is in
 * front, and when the app comes back to the front or the network returns. What differs between the apps (database, requests,
 * screen) is behind `Host`.
 */
import { type Host, SignedOutError, SubscriptionEndedError, UnreachableError } from './host';
import type { LocalContext } from './local-api';
import { messages } from './messages';
import { canUndo, isCreate, isDelete, keyOf, kindOf, planChange, restored, seenBefore } from './outbox';
import {
  type Batch,
  type CachedAnswer,
  type Kind,
  KINDS,
  type Loaded,
  type Op,
  type QueuedOp,
  type RejectedOp,
  type Row,
  type Store,
  type SyncMe,
  type SyncUser,
} from './types';
import { uuidv7 } from './uuid';

/** A queued change, for the person. */
export interface WaitingChange {
  opId: string;
  label: string;
  madeAt: string;
  canUndo: boolean;
}

export interface SyncStatus {
  /** null until the first try. */
  online: boolean | null;
  /** Switched on by the person in the settings; `online` is then false. */
  offlineMode: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  pending: number;
  queue: WaitingChange[];
  rejected: RejectedOp[];
  /** After this the app is read-only until it syncs again. */
  allowedUntil: string | null;
  /** The full copy is here: pages read it instead of the server. */
  ready: boolean;
}

interface ChangesPage {
  cursor: string;
  hasMore: boolean;
  reset: boolean;
  serverTime: string;
  changes: Record<string, { upserts: { id: string; changedAt: string; data: unknown }[]; removed: string[] }>;
  users: SyncUser[];
  me: SyncMe;
  offline: { allowedUntil: string };
}

interface PushResult {
  serverTime: string;
  results: { opId: string; status: 'applied' | 'applied_after_conflict' | 'rejected'; record?: unknown; code?: string; message?: string }[];
}

/** A change being sent; `wasTried`: it may have reached the server in an earlier try. */
type SentOp = QueuedOp & { wasTried: boolean };

/** The person signed out while something was still under way. */
class ClosedError extends Error {}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const PUSH_BATCH = 200;
const PERIOD_MS = MINUTE_MS;
/** The server holds back what changed in the last seconds, so a record missing from a full copy may still be on its way. */
const COPY_SETTLE_MS = 10_000;
/** A connection seen this short ago is believed to be still there. */
const ONLINE_FOR_MS = 10_000;
/** A page of 500 records on a slow line. */
const TIMEOUT_MS = MINUTE_MS;
/** Only asking whether the server is there. */
const PROBE_MS = 10_000;
/** Between checks while pages keep missing the server although syncing works. */
const MISSED_AGAIN_MS = 15_000;
const CACHE_DAYS = 30;

export const OFFLINE: SyncStatus = {
  online: null,
  offlineMode: false,
  syncing: false,
  lastSyncAt: null,
  pending: 0,
  queue: [],
  rejected: [],
  allowedUntil: null,
  ready: false,
};

/** One for each sign-in; after `close` it does nothing more. */
export class Engine {
  private data: Loaded | null = null;
  private store: Store | null = null;
  private loading: Promise<boolean> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private queueLock: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private due = 0;
  private onlineAt = 0;
  /** A page asked the server for something and didn't reach it; since when. */
  private missed = false;
  private missedAt = 0;
  private closed = false;
  /** Why the last sync or opening didn't work. */
  private failure: unknown = null;
  status: SyncStatus = OFFLINE;

  constructor(private readonly host: Host) {}

  // ---------- status for the UI ----------

  private setStatus(patch: Partial<SyncStatus>) {
    if (this.closed) return;
    this.status = { ...this.status, ...patch };
    if (this.status.offlineMode) this.status.online = false;
    this.host.onStatus(this.status);
  }

  private get db(): Store {
    if (this.closed || !this.store) throw new ClosedError();
    return this.store;
  }

  private waiting(): Pick<SyncStatus, 'pending' | 'queue'> {
    const outbox = this.data?.outbox ?? [];
    return {
      pending: outbox.length,
      queue: outbox.map((o) => ({ opId: o.opId, label: o.label, madeAt: o.madeAt, canUndo: canUndo(outbox, o) })),
    };
  }

  // ---------- opening and closing ----------

  /** Whether pages can use the local copy: it opened, and the first full copy has come. Until then they ask the server. */
  async usable(): Promise<boolean> {
    return (await this.load()) && this.complete();
  }

  /** For an app that works only from the local copy: waits for the first full copy, and throws when it can't be had. */
  async ready(): Promise<void> {
    const loading = this.load();
    if (await loading) {
      if (!this.complete()) await this.sync();
      if (this.complete()) return;
    } else if (this.loading === loading) this.loading = null; // the next page tries again
    throw this.failure ?? new UnreachableError();
  }

  private complete() {
    const meta = this.data?.meta;
    return !this.closed && !!meta?.cursor && !meta.partial;
  }

  /** Reads the local copy, once. False: it can't be used, so the app works with the server only. */
  load(): Promise<boolean> {
    this.loading ??= (async () => {
      try {
        const store = await this.host.openStore();
        if (this.closed) {
          await store.close();
          return false;
        }
        this.store = store;
        const data = await store.load();
        const oldest = new Date(Date.now() - CACHE_DAYS * DAY_MS).toISOString();
        const old = [...data.cache].filter(([, c]) => c.at < oldest).map(([key]) => key);
        if (old.length) await store.write({ cacheRemove: old });
        old.forEach((key) => data.cache.delete(key));
        this.data = data;
        this.setStatus({
          lastSyncAt: data.meta.lastSyncAt ?? null,
          allowedUntil: data.meta.allowedUntil ?? null,
          offlineMode: !!data.meta.offlineMode,
          ...this.waiting(),
          rejected: data.meta.rejected ?? [],
          ready: this.complete(),
        });
        this.schedule(data.meta.cursor ? 300 : 0);
        return true;
      } catch (e) {
        this.failure = e;
        if (!this.closed) this.host.onError(e);
        return false;
      }
    })();
    return this.loading;
  }

  /** Stops for good (signing out). What is being saved is finished first. */
  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.loading;
    await this.queueLock;
    await this.store?.close().catch(this.host.onError);
  }

  /** Runs a sync after `ms`, or at the time already set if that is sooner. `restart` waits the full time again. */
  schedule(ms = 1500, restart = false) {
    if (this.closed) return;
    const due = Date.now() + ms;
    if (this.timer) {
      if (!restart && this.due <= due) return;
      clearTimeout(this.timer);
    }
    this.due = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sync().catch(this.host.onError);
    }, ms);
  }

  /**
   * A page couldn't reach the server. Finds out whether it is there, and loads the pages again once it is, also when the
   * connection was gone for only a moment.
   */
  pageMissedServer() {
    this.missed = true;
    this.schedule(Date.now() - this.missedAt > MINUTE_MS ? 0 : MISSED_AGAIN_MS);
    this.missedAt = Date.now();
  }

  // ---------- local context for the handlers ----------

  context(): LocalContext {
    const data = this.data!;
    const me = data.meta.me ?? { userId: '', role: 'agent', permissions: [], modules: [] };
    const until = data.meta.allowedUntil ? new Date(data.meta.allowedUntil).getTime() : Infinity;
    return {
      me,
      users: data.meta.users ?? [],
      rows: data.rows,
      newId: () => this.newId(),
      canWrite: Date.now() < until,
      subscriptionEnded: this.host.subscriptionEnded(),
      change: (c) => this.change(c),
    };
  }

  private newId = () => uuidv7(this.host.randomBytes(16));

  /**
   * One at a time for whatever changes the records or the queue. Saving takes a moment: without this, a page from the
   * server and a change by the person could each overwrite what the other just did.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queueLock.then(() => {
      if (this.closed) throw new ClosedError();
      return fn();
    });
    this.queueLock = run.catch(() => undefined);
    return run;
  }

  private change(c: { upserts?: { kind: Kind; row: Row }[]; removes?: { kind: Kind; id: string }[]; op: Omit<Op, 'opId' | 'madeAt'> }) {
    const kind = kindOf(c.op);
    // What the person was looking at; a page from the server may still come in before it is this change's turn.
    const before = this.data!.rows[kind].get(c.op.id)?.data ?? null;
    return this.exclusive(async () => {
      const data = this.data!;
      const row = c.upserts?.find((u) => u.kind === kind && u.row.id === c.op.id)?.row;
      const op: Op = { ...c.op, opId: this.newId(), madeAt: new Date().toISOString(), before };
      const plan = planChange(data.outbox, op, row?.data ?? null);
      await this.applyToQueue(c.op.id, kind, plan.remove, plan.add, plan.record, row);
    });
  }

  /** Takes a waiting change back. False when it is too late (sent, or something else builds on it). */
  undo(opId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const data = this.data;
      const op = data?.outbox.find((o) => o.opId === opId);
      if (!data || !op || !canUndo(data.outbox, op)) return false;
      const kind = kindOf(op);
      const now = data.rows[kind].get(op.id);
      const base = now ?? { id: op.id, changedAt: op.baseUpdatedAt, data: null, copy: data.meta.copy?.n };
      await this.applyToQueue(op.id, kind, [op.seq], null, restored(op, now?.data), base);
      this.host.onChange();
      return true;
    });
  }

  private async applyToQueue(id: string, kind: Kind, remove: number[], add: Op | null, record: unknown, base?: Row) {
    const data = this.data!;
    const old = data.rows[kind].get(id) ?? base;
    let row: Row | null = record ? { id, changedAt: old?.changedAt ?? null, data: record, copy: old?.copy } : null;
    const outbox = data.outbox.filter((o) => !remove.includes(o.seq));
    const passed = { ...data.meta.passed };
    const key = `${kind}:${id}`;
    if (!add && key in passed && !outbox.some((o) => keyOf(o) === key)) {
      // Nothing of ours is left on this record: show what the server sent meanwhile.
      row = passed[key];
      delete passed[key];
    }
    const [seq] = await this.db.write({
      upserts: row ? [{ kind, row }] : [],
      removes: row ? [] : [{ kind, id }],
      outboxRemove: remove,
      outboxAdd: add ? [add] : [],
      meta: { passed },
    });
    this.put(kind, id, row);
    data.meta.passed = passed;
    data.outbox = add ? [...outbox, { ...add, seq }] : outbox;
    this.setStatus(this.waiting());
    this.schedule(1500, true);
  }

  private put(kind: Kind, id: string, row: Row | null) {
    if (row) this.data!.rows[kind].set(id, row);
    else this.data!.rows[kind].delete(id);
  }

  // ---------- answers kept for offline ----------

  cached(key: string): CachedAnswer | undefined {
    return this.data?.cache.get(key);
  }

  remember(key: string, body: unknown) {
    if (!this.data || this.closed) return;
    const answer = { at: new Date().toISOString(), body };
    this.data.cache.set(key, answer);
    void this.db.write({ cache: [{ key, answer }] }).catch(this.host.onError);
  }

  users(): SyncUser[] {
    return this.data?.meta.users ?? [];
  }

  /** Whether a change of this record is still to be sent. */
  isWaiting(kind: Kind, id: string): boolean {
    return !!this.data?.outbox.some((o) => keyOf(o) === `${kind}:${id}`);
  }

  /** Puts a record the server just returned (e.g. a listing after a photo upload) into the local copy. */
  putServerRecord(kind: Kind, record: { id: string }) {
    return this.exclusive(async () => {
      const data = this.data;
      if (!data) return;
      const row: Row = { id: record.id, changedAt: data.rows[kind].get(record.id)?.changedAt ?? null, data: record, copy: data.meta.copy?.n };
      const key = `${kind}:${record.id}`;
      if (data.outbox.some((o) => keyOf(o) === key)) {
        const passed = { ...data.meta.passed, [key]: row };
        await this.db.write({ meta: { passed } });
        data.meta.passed = passed;
        return;
      }
      await this.db.write({ upserts: [{ kind, row }] });
      this.put(kind, record.id, row);
    }).catch((e) => this.fail(e));
  }

  // ---------- sync ----------

  /** For whatever went wrong on its own, with nobody waiting for an answer. */
  private fail(e: unknown) {
    if (!(e instanceof ClosedError)) this.host.onError(e);
  }

  /** Offline mode, switched by the person: the server is left alone and changes wait, whatever the connection. */
  async setOfflineMode(on: boolean) {
    await this.exclusive(async () => {
      const data = this.data;
      if (!data) return;
      await this.db.write({ meta: { offlineMode: on || null } });
      data.meta.offlineMode = on;
      this.setStatus({ offlineMode: on, online: null });
    });
    if (on) return;
    await this.sync();
    if (!this.closed) this.host.onChange();
  }

  /** In offline mode. A copy with parts missing is finished first: there would be nothing to work with. */
  private paused() {
    const meta = this.data?.meta;
    return !!meta?.offlineMode && !!meta.cursor && !meta.partial;
  }

  /** One sync at a time; a request during a sync runs once more after it. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.run().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        this.schedule(200);
      }
    });
    return this.running;
  }

  /** Sends the queue now (e.g. before signing out); true when nothing is left. */
  async flush(): Promise<boolean> {
    if (!(await this.load()) || !this.data?.outbox.length) return true;
    await this.sync();
    // That may have been a sync already under way, from before the last change.
    if (this.data.outbox.length && this.status.online) await this.sync();
    return this.data.outbox.length === 0;
  }

  private async run() {
    if (!(await this.load()) || !this.data || this.paused()) return;
    this.setStatus({ syncing: true });
    const wasOffline = this.status.online === false;
    let changed = false;
    this.failure = null;
    try {
      // An app can't always tell whether a broken request reached the server, and what may have been sent can't be
      // replaced or taken back. So ask first, unless the server was there a moment ago.
      if (this.data.outbox.length && !this.data.meta.offlineMode && Date.now() - this.onlineAt > ONLINE_FOR_MS)
        await this.remote('auth/me', undefined, PROBE_MS);
      const pushed = await this.push().catch((e) => {
        // Changes made before the subscription ended stay queued and go out after it is renewed; reading goes on.
        if (e instanceof SubscriptionEndedError) return false;
        throw e;
      });
      changed = pushed;
      changed = (await this.pull()) || pushed;
      // The server shows changes a few seconds after they are made: take our sent ones back then.
      if (pushed) this.schedule(7000);
      if (this.data.meta.copy?.readAt) this.schedule(COPY_SETTLE_MS + 1000);
      this.setStatus({ online: true });
      this.host.onSynced?.();
      // Parts that said "needs internet" load again.
      if (wasOffline || this.missed) changed = true;
      this.missed = false;
    } catch (e) {
      this.failure = e;
      if (e instanceof UnreachableError) this.setStatus({ online: false });
      else if (e instanceof SignedOutError) this.host.onSignedOut?.();
      else this.fail(e);
    } finally {
      this.setStatus({ syncing: false });
    }
    // Without internet, check again soon (sooner while changes wait), so they go out right after it returns.
    if (this.timer === null && this.host.inFront()) this.schedule(this.status.online === false ? (this.status.pending ? 5_000 : 15_000) : PERIOD_MS);
    if (changed && !this.closed) this.host.onChange();
  }

  private async remote<T>(path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<T> {
    if (this.closed) throw new ClosedError();
    try {
      const out = await this.host.request<T>(path, { method: body === undefined ? 'GET' : 'POST', body, timeoutMs });
      this.onlineAt = Date.now();
      return out;
    } catch (e) {
      this.onlineAt = 0;
      throw e;
    }
  }

  /** Sends queued changes; true when the server answered any. */
  private async push(): Promise<boolean> {
    let sent = false;
    while (this.data!.outbox.length && !this.data!.meta.offlineMode) {
      const chunk = await this.markTried();
      if (!chunk.length) break;
      const res = await this.remote<PushResult>('sync/push', {
        deviceTime: new Date().toISOString(),
        ops: chunk.map((o) => ({
          opId: o.opId,
          type: o.type,
          id: o.id,
          madeAt: o.madeAt,
          baseUpdatedAt: o.baseUpdatedAt,
          data: o.data ?? null,
          before: seenBefore(o) ?? null,
        })),
      }).catch(async (e) => {
        if (e instanceof UnreachableError && !e.maybeSent) await this.unmarkTried(chunk);
        throw e;
      });
      if (!(await this.applyResults(chunk, res))) break;
      sent = true;
    }
    return sent;
  }

  /** Takes answered changes out of the queue and shows the records as the server now has them. False: none was answered. */
  private applyResults(chunk: SentOp[], res: PushResult): Promise<boolean> {
    return this.exclusive(async () => {
      const data = this.data!;
      const byOp = new Map(res.results.map((r) => [r.opId, r]));
      const done = chunk.filter((o) => byOp.has(o.opId)); // the others: next time
      if (!done.length) return false;
      const doneSeqs = new Set(done.map((o) => o.seq));
      const outbox = data.outbox.filter((o) => !doneSeqs.has(o.seq));
      const waiting = new Set(outbox.map(keyOf));
      const passed = { ...data.meta.passed };
      const refused: RejectedOp[] = [];
      let recopy = data.meta.recopy ?? false;
      /** The server's version of each record these changes were about. */
      const server = new Map<string, { kind: Kind; id: string; row: Row | null }>();
      for (const o of done) {
        const r = byOp.get(o.opId)!;
        const [key, kind] = [keyOf(o), kindOf(o)];
        const show = (row: Row | null) => server.set(key, { kind, id: o.id, row });
        if (r.status === 'rejected') {
          // Sent again it starts anew: by then the record may be another one than before it.
          const { opId, type, id, madeAt, baseUpdatedAt, data: body, label } = o;
          refused.push({
            ...{ opId, type, id, madeAt, baseUpdatedAt, data: body, label, seen: seenBefore(o) },
            code: r.code ?? 'rejected',
            message: r.message ?? messages.offline.changeRefused,
            at: new Date().toISOString(),
          });
          if (isCreate(o)) show(null);
          else if (!r.record) recopy = true; // shown here, but not so on the server: take it all again
        }
        // The answer to a change sent before may be an old one, from the first time.
        if (o.wasTried && key in passed) show(passed[key]);
        else if (r.record)
          show({ id: o.id, changedAt: (passed[key] ?? data.rows[kind].get(o.id))?.changedAt ?? null, data: r.record, copy: data.meta.copy?.n });
        else if (r.status !== 'rejected' && isDelete(o)) show(null);
      }

      const upserts: { kind: Kind; row: Row }[] = [];
      const removes: { kind: Kind; id: string }[] = [];
      for (const [key, { kind, id, row }] of server) {
        if (waiting.has(key)) {
          passed[key] = row;
          continue;
        }
        delete passed[key];
        if (row) upserts.push({ kind, row });
        else removes.push({ kind, id });
      }
      const rejected = [...(data.meta.rejected ?? []), ...refused].slice(-200);
      const meta = { rejected, passed, recopy };
      await this.db.write({ upserts, removes, outboxRemove: [...doneSeqs], meta });
      for (const { kind, row } of upserts) this.put(kind, row.id, row);
      for (const { kind, id } of removes) this.put(kind, id, null);
      data.outbox = outbox;
      Object.assign(data.meta, meta);
      this.setStatus({ ...this.waiting(), rejected });
      return true;
    });
  }

  /** The next changes to send. Saved as tried first, so they stay as they are even if the app closes before the answer. */
  private markTried(): Promise<SentOp[]> {
    return this.exclusive(async () => {
      const chunk = this.data!.outbox.slice(0, PUSH_BATCH).map((o) => ({ ...o, wasTried: !!o.tried }));
      await this.saveTried(chunk, true);
      return chunk;
    });
  }

  /** The request never left the device: these can be replaced or taken back again. */
  private unmarkTried(chunk: SentOp[]) {
    return this.exclusive(() => this.saveTried(chunk, false));
  }

  private async saveTried(chunk: SentOp[], tried: boolean) {
    const seqs = new Set(chunk.filter((o) => !o.wasTried).map((o) => o.seq));
    if (!seqs.size) return;
    const data = this.data!;
    const outbox = data.outbox.map((o) => (seqs.has(o.seq) ? { ...o, tried } : o));
    await this.db.write({ outboxUpdate: outbox.filter((o) => seqs.has(o.seq)) });
    data.outbox = outbox;
    this.setStatus(this.waiting());
  }

  /** Takes the server's changes; returns true when anything changed. */
  private async pull(): Promise<boolean> {
    const meta = this.data!.meta;
    let changed = false;
    let fresh = !meta.cursor || !!meta.recopy;
    for (let i = 0; i < 200; i++) {
      if (this.paused()) throw new UnreachableError(); // switched on meanwhile
      const page = await this.remote<ChangesPage>(`sync/changes${fresh ? '' : `?cursor=${encodeURIComponent(meta.cursor!)}`}`);
      changed = (await this.applyPage(page, fresh)) || changed;
      fresh = false;
      if (!page.hasMore) return changed;
    }
    this.again = true; // more than fits in one go: carry on right after this
    return changed;
  }

  /** `fresh`: the first page of a full copy asked for here. */
  private applyPage(page: ChangesPage, fresh: boolean): Promise<boolean> {
    return this.exclusive(async () => {
      const data = this.data!;
      const waiting = new Set(data.outbox.map(keyOf));
      const upserts = new Map<string, { kind: Kind; row: Row }>();
      const removes = new Map<string, { kind: Kind; id: string }>();
      const batch: Batch = {};
      let { copy = null, partial = false } = data.meta;
      let passed = { ...data.meta.passed };
      let rows = data.rows;

      if (fresh || page.reset) {
        copy = { n: Date.now() };
        passed = {};
        if (page.reset) {
          // The person's access changed: what is here may not be theirs to see any more, so it goes at once, except changes
          // still to be sent.
          batch.reset = true;
          rows = Object.fromEntries(KINDS.map((k) => [k, new Map([...data.rows[k]].filter(([id]) => waiting.has(`${k}:${id}`)))])) as Loaded['rows'];
          for (const kind of KINDS) for (const [id, row] of rows[kind]) upserts.set(`${kind}:${id}`, { kind, row });
          const me = data.cache.get('auth/me');
          batch.cache = me ? [{ key: 'auth/me', answer: me }] : [];
        }
        // Otherwise the new copy is laid over the old one, so losing the connection halfway leaves no gaps.
        partial = page.reset || partial || !data.meta.cursor;
      }

      for (const [group, ch] of Object.entries(page.changes ?? {})) {
        const kind = group as Kind;
        if (!rows[kind]) continue;
        for (const u of ch.upserts) {
          const key = `${kind}:${u.id}`;
          const row: Row = { id: u.id, changedAt: u.changedAt, data: u.data, copy: copy?.n };
          // A record changed here and not sent yet keeps the local version until it is.
          if (waiting.has(key)) passed[key] = row;
          else {
            delete passed[key];
            upserts.set(key, { kind, row });
          }
        }
        for (const id of ch.removed) {
          const key = `${kind}:${id}`;
          if (waiting.has(key)) passed[key] = null;
          if (rows[kind].has(id)) removes.set(key, { kind, id });
        }
      }

      if (copy && !page.hasMore) {
        if (!copy.readAt) {
          copy = { ...copy, readAt: page.serverTime };
          partial = false;
        } else if (Date.parse(page.serverTime) - Date.parse(copy.readAt) >= COPY_SETTLE_MS) {
          // Whatever the full copy did not bring is not on the server, or not this person's.
          for (const kind of KINDS)
            for (const [id, row] of rows[kind]) {
              const key = `${kind}:${id}`;
              if (row.copy !== copy.n && !waiting.has(key) && !upserts.has(key)) removes.set(key, { kind, id });
            }
          copy = null;
        }
      }

      const now = new Date().toISOString();
      const meta = {
        ...{ cursor: page.cursor, users: page.users, me: page.me, allowedUntil: page.offline?.allowedUntil ?? null, lastSyncAt: now },
        ...{ passed, copy, partial, recopy: fresh || page.reset ? false : (data.meta.recopy ?? false) },
      };
      await this.db.write({ ...batch, upserts: [...upserts.values()], removes: [...removes.values()], meta });
      if (batch.reset) {
        data.rows = rows;
        data.cache = new Map((batch.cache ?? []).map((c) => [c.key, c.answer]));
      }
      for (const { kind, row } of upserts.values()) this.put(kind, row.id, row);
      for (const { kind, id } of removes.values()) this.put(kind, id, null);
      Object.assign(data.meta, meta);
      this.setStatus({ lastSyncAt: now, allowedUntil: meta.allowedUntil, ready: this.complete() });
      return !!batch.reset || upserts.size > 0 || removes.size > 0;
    });
  }

  // ---------- refused changes ----------

  /** Sends a refused change again (same op id: the server didn't keep a refusal that may pass later). */
  async retry(opId: string) {
    await this.exclusive(async () => {
      const data = this.data;
      const item = data?.meta.rejected?.find((r) => r.opId === opId);
      if (!data || !item) return;
      const { opId: id, type, id: record, madeAt, baseUpdatedAt, data: body, label, seen } = item;
      const op: Op = { opId: id, type, id: record, madeAt, baseUpdatedAt, data: body, label, seen };
      const rejected = (data.meta.rejected ?? []).filter((r) => r.opId !== opId);
      const [seq] = await this.db.write({ outboxAdd: [op], meta: { rejected } });
      data.outbox = [...data.outbox, { ...op, seq }];
      data.meta.rejected = rejected;
      this.setStatus({ ...this.waiting(), rejected });
    });
    await this.sync();
  }

  discard(opId: string) {
    return this.exclusive(async () => {
      const data = this.data;
      if (!data) return;
      const rejected = (data.meta.rejected ?? []).filter((r) => r.opId !== opId);
      await this.db.write({ meta: { rejected } });
      data.meta.rejected = rejected;
      this.setStatus({ rejected });
    });
  }
}
