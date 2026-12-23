import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Engine, type HostRequest, KINDS, type SyncStatus, UnreachableError } from '../src';
import type { Batch, Kind, Loaded, Meta, Op, OpType, QueuedOp, Row, Store } from '../src';

type Data = Record<string, unknown>;
interface SentOp {
  opId: string;
  type: OpType;
  id: string;
  data: Data | null;
  before: Data | null;
}

const KIND_OF: Record<string, Kind> = { client: 'clients', deal: 'deals', follow_up: 'followUps', note: 'notes' };
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const SETTLE = 5_000;

/** The office's server, as far as sync goes: per-field edits, answers kept by op id, the last seconds held back. */
class Server {
  records = new Map<string, { kind: Kind; id: string; at: number; data: Data }>();
  gone: { kind: Kind; id: string; at: number }[] = [];
  answers = new Map<string, unknown>();
  pageSize = 3;
  resetNext = false;
  refuse: (op: SentOp) => boolean = () => false;

  save(kind: Kind, id: string, data: Data) {
    this.records.set(`${kind}:${id}`, { kind, id, at: Date.now(), data: clone(data) });
  }

  edit(kind: Kind, id: string, patch: Data) {
    const r = this.records.get(`${kind}:${id}`);
    if (r) this.save(kind, id, { ...r.data, ...patch });
  }

  remove(kind: Kind, id: string) {
    if (this.records.delete(`${kind}:${id}`)) this.gone.push({ kind, id, at: Date.now() });
  }

  push(ops: SentOp[]) {
    const results = ops.map((op) => {
      const kept = this.answers.get(op.opId);
      if (kept) return kept;
      const answer = this.apply(op);
      if (answer.status === 'applied') this.answers.set(op.opId, clone(answer));
      return answer;
    });
    return { serverTime: new Date().toISOString(), results: clone(results) };
  }

  private apply(op: SentOp): Data {
    const [group, what] = op.type.split('.');
    const kind = KIND_OF[group];
    const record = this.records.get(`${kind}:${op.id}`);
    const answer = (extra: Data) => ({ opId: op.opId, ...extra });
    if (this.refuse(op)) return answer({ status: 'rejected', code: 'no', message: 'نه' });
    if (what === 'create') {
      if (!record) this.save(kind, op.id, { id: op.id, ...op.data });
    } else if (what === 'delete') {
      this.remove(kind, op.id);
      return answer({ status: 'applied', record: null });
    } else {
      if (!record) return answer({ status: 'rejected', code: 'not_found', message: 'پیدا نشد' });
      const next = { ...record.data };
      if (what === 'stage') next.stage = op.data!.stage;
      else if (what === 'archive' || what === 'restore') next.isArchived = what === 'archive';
      else for (const [k, v] of Object.entries(op.data!)) if (!op.before || op.before[k] !== v) next[k] = v;
      if (JSON.stringify(next) !== JSON.stringify(record.data)) this.save(kind, op.id, next);
    }
    return answer({ status: 'applied', record: this.records.get(`${kind}:${op.id}`)!.data });
  }

  changes(cursor: string | null) {
    const reset = this.resetNext && !!cursor;
    if (reset) this.resetNext = false;
    const from =
      cursor && !reset
        ? (JSON.parse(cursor) as { at: number; id: string; full: boolean; gone: number })
        : { at: 0, id: '', full: true, gone: Date.now() - SETTLE };
    const until = Date.now() - SETTLE;
    const after = [...this.records.values()]
      .filter((r) => r.at <= until && (r.at > from.at || (r.at === from.at && r.id > from.id)))
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    const rows = after.slice(0, this.pageSize);
    const hasMore = after.length > rows.length;
    const last = rows.at(-1);
    const changes = Object.fromEntries(KINDS.map((k) => [k, { upserts: [] as unknown[], removed: [] as string[] }]));
    for (const r of rows) changes[r.kind].upserts.push({ id: r.id, changedAt: new Date(r.at).toISOString(), data: r.data });
    for (const g of this.gone) if (g.at > from.gone && g.at <= until && !this.records.has(`${g.kind}:${g.id}`)) changes[g.kind].removed.push(g.id);
    const next = { at: last?.at ?? from.at, id: last?.id ?? from.id, full: from.full && hasMore, gone: Math.max(until, from.gone) };
    return clone({
      ...{ cursor: JSON.stringify(next), hasMore, reset, serverTime: new Date().toISOString(), changes, users: [] },
      ...{ me: { userId: 'u', role: 'manager', permissions: [], modules: [] }, offline: { allowedUntil: '2099-01-01T00:00:00Z' } },
    });
  }
}

/** The device's database: it outlives the app. What it gives and takes are copies, as with a real one. */
class Disk {
  records = new Map<string, { kind: Kind; row: Row }>();
  meta: Data = {};
  outbox: { seq: number; op: Op }[] = [];
  seq = 0;

  open(): Store {
    return {
      load: async () => {
        const rows = Object.fromEntries(KINDS.map((k) => [k, new Map<string, Row>()])) as Loaded['rows'];
        for (const { kind, row } of clone([...this.records.values()])) rows[kind].set(row.id, row);
        return { rows, meta: clone(this.meta) as Meta, outbox: clone(this.outbox).map((o): QueuedOp => ({ ...o.op, seq: o.seq })), cache: new Map() };
      },
      write: async (b) => {
        const seqs = this.save(clone(b));
        await Promise.resolve();
        return seqs;
      },
      close: async () => undefined,
    };
  }

  private save(b: Batch) {
    if (b.reset) this.records.clear();
    for (const r of b.removes ?? []) this.records.delete(`${r.kind}:${r.id}`);
    for (const { kind, row } of b.upserts ?? []) this.records.set(`${kind}:${row.id}`, { kind, row });
    for (const [k, v] of Object.entries(b.meta ?? {})) {
      if (v === null) delete this.meta[k];
      else this.meta[k] = v;
    }
    this.outbox = this.outbox
      .filter((o) => !b.outboxRemove?.includes(o.seq))
      .map((o) => {
        const changed = b.outboxUpdate?.find((u) => u.seq === o.seq);
        return changed ? { seq: o.seq, op: { ...changed, seq: undefined } as Op } : o;
      });
    return (b.outboxAdd ?? []).map((op) => {
      this.outbox.push({ seq: ++this.seq, op });
      return this.seq;
    });
  }
}

type Net = 'on' | 'off' | 'answerLost';

let server: Server;
let disk: Disk;
let net: () => Net;
let engine: Engine;
/** Runs after a request reached the server and before its answer is back. */
let meanwhile: ((path: string) => void) | null;
let sent: SentOp[][];

/** The Windows app knows when a request never left the computer; a phone doesn't. */
let knows: boolean;

async function request<T>(path: string, opts: HostRequest): Promise<T> {
  await Promise.resolve();
  const state = net();
  if (state === 'off') throw new UnreachableError(!knows);
  let out: unknown = {};
  if (path === 'sync/push') {
    const { ops } = clone(opts.body) as { ops: SentOp[] };
    sent.push(ops);
    out = server.push(ops);
  } else if (path.startsWith('sync/changes')) {
    const q = path.split('?cursor=')[1];
    out = server.changes(q ? decodeURIComponent(q) : null);
  }
  meanwhile?.(path);
  await Promise.resolve();
  if (state === 'answerLost') throw new UnreachableError();
  return clone(out) as T;
}

const errors: unknown[] = [];
/** What the pages do when they are told to load again. */
let onChange: () => void;
let shownStatus: SyncStatus;

const newEngine = () =>
  new Engine({
    openStore: async () => disk.open(),
    request,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256)),
    subscriptionEnded: () => false,
    inFront: () => true,
    onStatus: (s) => (shownStatus = s),
    onChange: () => onChange(),
    onError: (e) => errors.push(e),
  });

/** The app is opened (again): memory is new, the device's database is what it was. */
async function open() {
  await engine?.close();
  engine = newEngine();
  await engine.load();
  if (!(await engine.usable())) await engine.sync();
}

/** How many requests were made since. */
function countRequests() {
  const [before, now] = [net, { n: 0 }];
  net = () => {
    now.n++;
    return before();
  };
  return () => now.n;
}

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Syncs until everything has settled. */
async function settle() {
  for (let i = 0; i < 4; i++) {
    await engine.sync();
    later(11_000);
  }
}

const rows = (kind: Kind) => engine.context().rows[kind];
const shown = (kind: Kind, id: string) => rows(kind).get(id)?.data as Data | undefined;
const queue = () => engine.status.queue.map((q) => q.label);

function act(type: OpType, id: string, patch: Data | null, data: Data | null = patch) {
  const kind = KIND_OF[type.split('.')[0]];
  const row = rows(kind).get(id);
  const next: Row | null = patch && { ...(row ?? { id, changedAt: null }), id, data: { ...(row?.data as Data | undefined), id, ...patch } };
  return engine.context().change({
    ...(next ? { upserts: [{ kind, row: next }] } : { removes: [{ kind, id }] }),
    op: { type, id, baseUpdatedAt: row?.changedAt ?? null, data: data ?? undefined, label: type },
  });
}

/** The same in memory, on disk and on the server, with nothing left to send. */
function expectInStep() {
  expect(engine.status.pending).toBe(0);
  const all = (list: Iterable<[string, unknown]>) => Object.fromEntries([...list].sort(([a], [b]) => (a < b ? -1 : 1)));
  const here = all(KINDS.flatMap((k) => [...rows(k)].map(([id, r]) => [`${k}:${id}`, r.data] as [string, unknown])));
  const onDisk = all([...disk.records].map(([k, r]) => [k, r.row.data]));
  expect(here).toEqual(all([...server.records].map(([k, r]) => [k, r.data])));
  expect(onDisk).toEqual(here);
  expect(disk.outbox).toEqual([]);
  expect(shownStatus).toBe(engine.status);
  expect(errors).toEqual([]);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date('2026-01-01T08:00:00Z') });
  knows = false;
  errors.length = 0;
  server = new Server();
  disk = new Disk();
  net = () => 'on';
  meanwhile = null;
  onChange = () => undefined;
  sent = [];
  for (let i = 0; i < 8; i++) server.save('deals', `d${i}`, { id: `d${i}`, title: `معامله ${i}`, stage: 'visit', amount: 1 });
  server.save('clients', 'c', { id: 'c', name: 'سارا', isArchived: false });
  later(60_000);
  await open();
  await settle();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sync', () => {
  it('starts with a full copy', () => expectInStep());

  it('a change is sent once and shown as the server has it', async () => {
    await act('deal.stage', 'd1', { stage: 'closed' });
    server.edit('deals', 'd1', { amount: 7 });
    await engine.sync();
    expect(shown('deals', 'd1')).toMatchObject({ stage: 'closed', amount: 7 });
    expect(sent.flat()).toHaveLength(1);
    await settle();
    expectInStep();
  });

  it('offline mode: nothing goes to the server, also after opening again, until it is switched off', async () => {
    await engine.setOfflineMode(true);
    expect(engine.status).toMatchObject({ offlineMode: true, online: false });
    const asked = countRequests();
    await act('deal.stage', 'd1', { stage: 'closed' });
    server.edit('deals', 'd2', { amount: 9 });
    await settle();
    expect(await engine.flush()).toBe(false);
    await open();
    await settle();
    expect(asked()).toBe(0);
    expect(engine.status).toMatchObject({ offlineMode: true, online: false, pending: 1 });
    expect(engine.status.queue[0].canUndo).toBe(true);
    expect(shown('deals', 'd1')!.stage).toBe('closed');

    await engine.setOfflineMode(false);
    expect(engine.status).toMatchObject({ offlineMode: false, online: true, pending: 0 });
    expect(disk.meta.offlineMode).toBeUndefined();
    await settle();
    expectInStep();
  });

  it('offline mode switched on during a sync stops it after the answer on its way', async () => {
    await act('deal.stage', 'd1', { stage: 'closed' });
    let on: Promise<void> | null = null;
    meanwhile = (path) => {
      if (path === 'sync/push') on ??= engine.setOfflineMode(true);
    };
    const asked = countRequests();
    await engine.sync();
    await on;
    expect(asked()).toBe(2); // whether the server is there, and the changes
    expect(engine.status).toMatchObject({ offlineMode: true, online: false, pending: 0, syncing: false });
    await engine.setOfflineMode(false);
    await settle();
    expectInStep();
  });

  it('offline mode switched off without internet says so and goes on by itself', async () => {
    await engine.setOfflineMode(true);
    net = () => 'off';
    await act('deal.stage', 'd1', { stage: 'closed' });
    await engine.setOfflineMode(false);
    expect(engine.status).toMatchObject({ offlineMode: false, online: false, pending: 1 });
    net = () => 'on';
    await settle();
    expectInStep();
  });

  it('a page that missed the server loads again when it is back, also after only a moment', async () => {
    const reload = vi.fn();
    onChange = reload;
    engine.pageMissedServer(); // back before the engine looked
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reload).toHaveBeenCalledTimes(1);

    net = () => 'off';
    engine.pageMissedServer();
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.status.online).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    net = () => 'on';
    await vi.advanceTimersByTimeAsync(15_000);
    expect(engine.status.online).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('a page that keeps failing while the server is there is not loaded again without pause', async () => {
    const reload = vi.fn(() => engine.pageMissedServer());
    onChange = reload;
    engine.pageMissedServer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload.mock.calls.length).toBeGreaterThan(2);
    expect(reload.mock.calls.length).toBeLessThan(7);
  });

  it('a deal moved back right after the move was sent goes back on the server too', async () => {
    await act('deal.stage', 'd1', { stage: 'closed' });
    await engine.sync();
    await act('deal.stage', 'd1', { stage: 'visit' });
    await settle();
    expect(server.records.get('deals:d1')!.data.stage).toBe('visit');
    expectInStep();
  });

  it('an edit says what was there before, also for linked records', async () => {
    server.edit('deals', 'd1', { agent: { id: 'a', name: 'نیما' } });
    await settle();
    await act('deal.update', 'd1', { title: 'تازه' }, { title: 'تازه', agentId: 'a', unknown: 1 });
    await engine.sync();
    expect(sent.at(-1)![0].before).toEqual({ title: 'معامله 1', agentId: 'a' });
  });

  it("an answer lost on the way: the change is not applied twice, and can't be replaced meanwhile", async () => {
    await engine.sync(); // the server was there a moment ago, so the change goes out without asking first
    net = () => 'answerLost';
    await act('deal.stage', 'd1', { stage: 'closed' });
    await engine.sync();
    net = () => 'on';
    await open();
    expect(engine.status.queue[0].canUndo).toBe(false);
    await act('deal.stage', 'd1', { stage: 'visit' });
    await settle();
    expect(sent.at(-1)!.map((o) => o.data!.stage)).toEqual(['closed', 'visit']);
    expect(server.records.get('deals:d1')!.data.stage).toBe('visit');
    expectInStep();
  });

  it('a change made while the queue is being sent is neither lost nor sent early', async () => {
    await act('deal.stage', 'd1', { stage: 'closed' });
    let during: Promise<void> | null = null;
    meanwhile = (path) => {
      if (path === 'sync/push' && !during) during = act('deal.stage', 'd1', { stage: 'negotiation' });
    };
    await engine.sync();
    await during;
    await settle();
    expect(server.records.get('deals:d1')!.data.stage).toBe('negotiation');
    expectInStep();
  });

  it('taking a change back shows what others did meanwhile', async () => {
    let held = false;
    server.edit('deals', 'd1', { title: 'از همکار' });
    later(11_000);
    meanwhile = (path) => {
      if (path.startsWith('sync/changes') && !held) {
        held = true;
        void act('deal.stage', 'd1', { stage: 'closed' });
      }
    };
    await engine.sync();
    meanwhile = null;
    expect(shown('deals', 'd1')).toMatchObject({ stage: 'closed' });
    expect(await engine.undo(engine.status.queue[0].opId)).toBe(true);
    expect(shown('deals', 'd1')).toMatchObject({ stage: 'visit', title: 'از همکار' });
    await settle();
    expect(sent).toEqual([]);
    expectInStep();
  });

  it('taking a change back does not bring back a record deleted on the server', async () => {
    server.remove('deals', 'd1');
    later(11_000);
    let held = false;
    meanwhile = (path) => {
      if (path.startsWith('sync/changes') && !held) {
        held = true;
        void act('deal.stage', 'd1', { stage: 'closed' });
      }
    };
    await engine.sync();
    meanwhile = null;
    await engine.undo(engine.status.queue[0].opId);
    expect(shown('deals', 'd1')).toBeUndefined();
    await settle();
    expectInStep();
  });

  it('a refused change disappears here too, also when the app closes right after the answer', async () => {
    server.refuse = (op) => op.type === 'deal.stage' || op.type === 'client.create';
    await act('deal.stage', 'd1', { stage: 'closed' });
    await act('client.create', 'new', { name: 'تازه' });
    let pushed = false;
    net = () => (pushed ? 'off' : 'on');
    meanwhile = (path) => {
      if (path === 'sync/push') pushed = true;
    };
    await engine.sync();
    expect(shown('clients', 'new')).toBeUndefined();
    net = () => 'on';
    await open();
    expect(engine.status.rejected.map((r) => r.type)).toEqual(['deal.stage', 'client.create']);
    await settle();
    expect(shown('deals', 'd1')!.stage).toBe('visit');
    expectInStep();

    server.refuse = () => false;
    for (const r of [...engine.status.rejected]) await engine.retry(r.opId);
    await settle();
    expect(shown('deals', 'd1')!.stage).toBe('closed');
    expect(shown('clients', 'new')).toBeDefined();
    expectInStep();
  });

  it('a full copy broken off halfway leaves the old one in place', async () => {
    server.refuse = () => true;
    await act('deal.stage', 'd1', { stage: 'closed' });
    let pages = 0;
    net = () => (pages > 1 ? 'off' : 'on');
    meanwhile = (path) => {
      if (path.startsWith('sync/changes')) pages++;
    };
    await engine.sync();
    expect(rows('deals').size).toBe(8);
    await open();
    expect(rows('deals').size).toBe(8);
    net = () => 'on';
    await settle();
    expectInStep();
  });

  it('a first copy broken off halfway is not used until it is finished', async () => {
    disk = new Disk();
    let pages = 0;
    net = () => (pages > 1 ? 'off' : 'on');
    meanwhile = (path) => {
      if (path.startsWith('sync/changes')) pages++;
    };
    await open();
    expect(await engine.usable()).toBe(false);
    net = () => 'on';
    await open();
    expect(await engine.usable()).toBe(true);
    expect(rows('deals').size).toBe(8);
  });

  it('changed access drops the old copy at once, but not what waits to be sent', async () => {
    net = () => 'off';
    await act('deal.stage', 'd1', { stage: 'closed' });
    server.records.delete('deals:d2'); // no longer this person's
    server.resetNext = true;
    net = () => 'on';
    let first = true;
    meanwhile = (path) => {
      if (path.startsWith('sync/changes') && first) {
        first = false;
        net = () => 'off';
      }
    };
    await engine.sync();
    expect(shown('deals', 'd2')).toBeUndefined();
    net = () => 'on';
    await settle();
    expectInStep();
  });

  it('a change made without internet can still be taken back after failed tries to send it', async () => {
    net = () => 'off';
    later(60_000);
    await act('deal.stage', 'd1', { stage: 'closed' });
    await engine.sync();
    expect(engine.status).toMatchObject({ online: false, pending: 1 });
    expect(engine.status.queue[0].canUndo).toBe(true);
    await act('deal.stage', 'd1', { stage: 'visit' });
    expect(engine.status.pending).toBe(0);
  });

  it('a change that certainly never left the device can be taken back, one that may have left can not', async () => {
    for (const [sure, canUndo] of [
      [true, true],
      [false, false],
    ]) {
      knows = sure;
      net = () => 'on';
      await settle();
      await engine.sync(); // the server was there a moment ago, so the change goes out without asking first
      net = () => 'off';
      await act('deal.stage', 'd1', { stage: sure ? 'closed' : 'visit' });
      await engine.sync();
      expect(engine.status.queue[0].canUndo).toBe(canUndo);
    }
  });

  it('an app that works only from the local copy waits for the first one, and hears why it did not come', async () => {
    await engine.close();
    disk = new Disk();
    net = () => 'off';
    engine = newEngine();
    await expect(engine.ready()).rejects.toThrow(UnreachableError);
    net = () => 'on';
    await engine.ready();
    expect(rows('deals').size).toBe(8);
    net = () => 'off';
    await engine.close();
    engine = newEngine();
    await engine.ready();
    expect(rows('deals').size).toBe(8);
  });

  it('a local database that failed to open is tried again', async () => {
    const opening = vi.spyOn(disk, 'open').mockImplementationOnce(() => {
      throw new Error('broken');
    });
    await engine.close();
    engine = newEngine();
    await expect(engine.ready()).rejects.toThrow('broken');
    await engine.ready();
    expect(opening).toHaveBeenCalledTimes(2);
  });

  it('nothing is saved or sent after signing out in the middle of a sync', async () => {
    let closing: Promise<void> | null = null;
    meanwhile = () => (closing ??= engine.close());
    server.edit('deals', 'd1', { amount: 9 });
    later(11_000);
    await engine.sync();
    await closing;
    const before = clone([...disk.records]);
    await expect(act('deal.stage', 'd1', { stage: 'closed' })).rejects.toThrow();
    expect(sent).toEqual([]);
    expect([...disk.records]).toEqual(before);
    expect(errors).toEqual([]);
  });

  it('without a local database the app goes on with the server only', async () => {
    disk.open = () => {
      throw new Error('broken');
    };
    await open();
    expect(await engine.usable()).toBe(false);
    expect(await engine.flush()).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('the queue goes out before signing out, also when a sync was already under way', async () => {
    const running = engine.sync();
    await act('deal.stage', 'd1', { stage: 'closed' });
    expect(await engine.flush()).toBe(true);
    await running;
    expect(server.records.get('deals:d1')!.data.stage).toBe('closed');
  });
});

/** Same numbers for the same seed, so a failure can be repeated. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('whatever happens, everyone ends with the same data', () => {
  it.each(Array.from({ length: 150 }, (_, i) => i + 1))('story %i', async (seed) => {
    const rnd = random(seed);
    knows = seed % 2 === 0;
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
    let state: Net = 'on';
    let made = 0;
    net = () => (state === 'on' && rnd() < 0.1 ? 'answerLost' : state);
    server.refuse = () => rnd() < 0.05;
    const stages = ['visit', 'negotiation', 'closed'];

    const person = async () => {
      const deal = pick([...rows('deals').keys(), 'none']);
      const what = rnd();
      if (what < 0.1) await act('deal.create', `n${++made}`, { title: `نو ${made}`, stage: 'visit', amount: 1 });
      else if (what < 0.15) await act('follow_up.create', `f${++made}`, { title: 'تماس' });
      else if (what < 0.25) {
        const f = pick([...rows('followUps').keys(), 'none']);
        if (f !== 'none') await act('follow_up.delete', f, null);
      } else if (what < 0.4) {
        const q = engine.status.queue.filter((o) => o.canUndo);
        if (q.length) await engine.undo(pick(q).opId);
      } else if (what < 0.45) {
        const r = engine.status.rejected;
        if (r.length) await (rnd() < 0.5 ? engine.retry(pick(r).opId) : engine.discard(pick(r).opId));
      } else if (deal === 'none') {
        const c = shown('clients', 'c'); // not there while a dropped copy is being taken again
        if (c) await act(c.isArchived ? 'client.restore' : 'client.archive', 'c', { isArchived: !c.isArchived }, null);
      } else if (what < 0.6) {
        const now = shown('deals', deal)!;
        const title = pick(['الف', 'ب', now.title as string]);
        await act('deal.update', deal, { title }, { title, amount: now.amount });
      } else await act('deal.stage', deal, { stage: pick(stages) });
    };
    const others = () => {
      const id = pick([...server.records.values()].filter((r) => r.kind === 'deals').map((r) => r.id));
      if (rnd() < 0.1) server.remove('deals', id);
      else server.edit('deals', id, rnd() < 0.5 ? { amount: Math.floor(rnd() * 100) } : { stage: pick(stages) });
    };
    // Things also happen while a request is on its way.
    const waiting: Promise<unknown>[] = [];
    meanwhile = () => {
      if (rnd() < 0.2) others();
      if (rnd() < 0.3) waiting.push(person());
    };

    for (let step = 0; step < 40; step++) {
      const r = rnd();
      later(Math.floor(rnd() * 4000));
      if (r < 0.45) await person();
      else if (r < 0.6) others();
      else if (r < 0.85) await engine.sync();
      else if (r < 0.93) state = state === 'on' ? 'off' : 'on';
      else if (r < 0.94) server.resetNext = true;
      else if (r < 0.97) await engine.setOfflineMode(!engine.status.offlineMode);
      else {
        await Promise.all(waiting);
        await engine.sync(); // nothing of the old page may go on writing after the new one opens
        state = 'on';
        net = () => 'on';
        await open();
        net = () => (state === 'on' && rnd() < 0.1 ? 'answerLost' : state);
      }
      const saved = disk.outbox.map((o) => o.op.opId);
      await Promise.all(waiting);
      expect(new Set(saved).size).toBe(saved.length);
    }

    meanwhile = null;
    net = () => 'on';
    server.refuse = () => false;
    await engine.setOfflineMode(false);
    await settle();
    await settle();
    expectInStep();
    expect(queue()).toEqual([]);
    expect(disk.meta.passed ?? {}).toEqual({});
    await open();
    expectInStep();
  });
});
