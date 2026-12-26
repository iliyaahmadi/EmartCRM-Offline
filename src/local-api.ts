/**
 * The API calls that work without internet, answered from the local copy with the same paths, query parameters and shapes
 * as the server (see the matching handlers in EmartCRM-Core). Changes are applied here at once and queued for the server,
 * which checks them again when they arrive.
 */
import { OPEN_STAGES, STAGE_NAME } from './labels';
import { messages } from './messages';
import { needsSummary } from './needs-summary';
import type { Client, Colleague, Deal, DealStage, FollowUp, Listing, Needs, Paged, Problem } from './records';
import { compare, normalize, phoneOf } from './text';
import type { Kind, Op, OpType, Row, SyncMe, SyncUser } from './types';

/** Query parameters as the handlers read them (URLSearchParams fits). */
export interface Query {
  get(key: string): string | null;
  getAll(key: string): string[];
}

export interface LocalAnswer {
  status: number;
  body?: unknown;
}

/** What the handlers need from the engine. */
export interface LocalContext {
  me: SyncMe;
  users: SyncUser[];
  rows: Record<Kind, Map<string, Row>>;
  /** An id for a new record. */
  newId(): string;
  canWrite: boolean;
  /** The office's subscription has ended: it can look, not change. */
  subscriptionEnded: boolean;
  /** Saves new row versions and queues the op, in one step. */
  change(c: { upserts?: { kind: Kind; row: Row }[]; removes?: { kind: Kind; id: string }[]; op: Omit<Op, 'opId' | 'madeAt'> }): Promise<void>;
}

type Body = Record<string, unknown>;

const ok = (body?: unknown): LocalAnswer => ({ status: body === undefined ? 204 : 200, body });
const created = (body: unknown): LocalAnswer => ({ status: 201, body });
const problem = (status: number, title: string, code: string, errors?: Record<string, string[]>): LocalAnswer => ({
  status,
  body: { status, title, detail: title, code, errors } satisfies Problem,
});
const notFound = (title: string = messages.offline.notFound, code = 'not_found') => problem(404, title, code);
const invalid = (field: string, message: string) => problem(400, message, 'validation_failed', { [field]: [message] });
const readOnly = () => problem(403, messages.offline.expired, 'offline_expired');

const subscriptionEnded = () => problem(403, messages.subscription.ended, 'subscription_expired');

const nowIso = () => new Date().toISOString();

// ---------- permissions (as the API) ----------

function can(me: SyncMe, key: string) {
  return me.role === 'manager' || me.permissions.includes(key);
}

const agentRef = (ctx: LocalContext, id: string | null | undefined) => {
  const u = ctx.users.find((x) => x.id === id) ?? ctx.users.find((x) => x.id === ctx.me.userId);
  return { id: id ?? ctx.me.userId, name: u?.name ?? '' };
};

/** The asked page of a list; `present` completes only the records on it. */
function paginate<T>(items: T[], q: Query, present: (item: T) => T = (x) => x): Paged<T> {
  const page = Math.max(1, Number(q.get('page') ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(q.get('pageSize') ?? 20) || 20));
  return { items: items.slice((page - 1) * pageSize, page * pageSize).map(present), page, pageSize, total: items.length };
}

const list = <T>(ctx: LocalContext, kind: Kind) => [...ctx.rows[kind].values()].map((r) => r.data as T);
const rowOf = <T>(ctx: LocalContext, kind: Kind, id: string) => ctx.rows[kind].get(id) as Row<T> | undefined;

// ---------- derived fields ----------

/** Each client's stage: that of their open deal moved last, or null when all their deals are over. */
function clientStages(ctx: LocalContext): Map<string, DealStage | null> {
  const latest = new Map<string, Deal | null>();
  for (const d of list<Deal>(ctx, 'deals')) {
    const other = latest.get(d.client.id);
    if (!OPEN_STAGES.includes(d.stage)) latest.set(d.client.id, other ?? null);
    else if (!other || d.stageChangedAt > other.stageChangedAt) latest.set(d.client.id, d);
  }
  return new Map([...latest].map(([id, d]) => [id, d?.stage ?? null]));
}

/** A client as the API would show it now: stage from the deals, needs summary from the needs. */
function presentClient(ctx: LocalContext, c: Client, stages = clientStages(ctx)): Client {
  const stage = stages.has(c.id) ? (stages.get(c.id) ?? null) : c.stage;
  const needs = rowOf<Needs>(ctx, 'needs', c.id)?.data;
  return { ...c, stage, needsSummary: needs ? needsSummary(needs) : (c.needsSummary ?? null) };
}

function presentFollowUp(ctx: LocalContext, f: FollowUp): FollowUp {
  const c = rowOf<Client>(ctx, 'clients', f.client.id)?.data;
  return {
    ...f,
    client: c ? { id: c.id, name: c.name, phone: c.phone } : f.client,
    isOverdue: !f.doneAt && new Date(f.dueAt).getTime() < Date.now(),
  };
}

function presentDeal(ctx: LocalContext, d: Deal): Deal {
  const c = rowOf<Client>(ctx, 'clients', d.client.id)?.data;
  const needs = rowOf<Needs>(ctx, 'needs', d.client.id)?.data;
  return {
    ...d,
    client: {
      ...d.client,
      ...(c ? { name: c.name, phone: c.phone } : {}),
      needsSummary: needs ? needsSummary(needs) : (d.client.needsSummary ?? null),
    },
  };
}

function presentColleague(ctx: LocalContext, a: Colleague): Colleague {
  const active = list<Listing>(ctx, 'listings').filter((l) => l.status === 'active' && l.colleagueAgency?.id === a.id).length;
  return { ...a, activeListings: Math.max(active, 0) };
}

// ---------- Iran business day (UTC+03:30, no DST since 2022) ----------

const TEHRAN_OFFSET = 3.5 * 3600_000;
const DAY = 24 * 3600_000;
function tehranDay(now = Date.now()) {
  const start = Math.floor((now + TEHRAN_OFFSET) / DAY) * DAY - TEHRAN_OFFSET;
  return { start, end: start + DAY };
}

// ---------- the handlers ----------

/**
 * Answers a call from the local copy, or returns null when it isn't one of the
 * offline calls (the caller then asks the server).
 */
export async function handleLocal(ctx: LocalContext, method: string, path: string, query: Query, body: Body): Promise<LocalAnswer | null> {
  const [a, b, c, e, f] = path.replace(/^\/+|\/+$/g, '').split('/');
  const m = method.toUpperCase();
  const write = m !== 'GET';
  if (write && (!ctx.canWrite || ctx.subscriptionEnded)) {
    // Only calls handled here are refused; the rest go to the server as usual.
    if (isLocalWrite(a, b, c, e, f, m)) return ctx.subscriptionEnded ? subscriptionEnded() : readOnly();
  }

  if (a === 'crm' && b === 'clients') return clients(ctx, m, c, e, query, body);
  if (a === 'crm' && b === 'follow-ups') return followUps(ctx, m, c, e, query, body);
  if (a === 'crm' && b === 'deals') return deals(ctx, m, c, e, query, body);
  if (a === 'real-estate' && b === 'listings' && (!e || e === 'status')) return listings(ctx, m, c, e, query, body);
  if (a === 'real-estate' && b === 'clients' && c && e === 'needs' && !f) return needs(ctx, m, c, body);
  if (a === 'real-estate' && b === 'areas' && !c && m === 'GET') {
    return ok(
      list<{ sortOrder: number; name: string }>(ctx, 'areas').sort((x, y) => x.sortOrder - y.sortOrder || x.name.localeCompare(y.name, 'fa')),
    );
  }
  if (a === 'real-estate' && b === 'colleagues' && m === 'GET') {
    if (!c) {
      const s = query.get('search');
      const items = list<Colleague>(ctx, 'colleagues')
        .filter((x) => !s || normalize(`${x.name} ${x.contactName ?? ''} ${x.phone ?? ''}`).includes(normalize(s)))
        .sort((x, y) => x.name.localeCompare(y.name, 'fa'))
        .map((x) => presentColleague(ctx, x));
      return ok(items);
    }
    const ag = rowOf<Colleague>(ctx, 'colleagues', c)?.data;
    return ag ? ok(presentColleague(ctx, ag)) : null;
  }
  return null;
}

function isLocalWrite(a?: string, b?: string, c?: string, e?: string, f?: string, m?: string) {
  if (a === 'crm' && (b === 'clients' || b === 'follow-ups' || b === 'deals')) return !(b === 'deals' && m === 'DELETE');
  if (a === 'real-estate' && b === 'listings') return !e || e === 'status';
  if (a === 'real-estate' && b === 'clients' && e === 'needs' && !f) return true;
  void c;
  return false;
}

// ---------- clients ----------

async function clients(ctx: LocalContext, m: string, id: string | undefined, sub: string | undefined, q: Query, body: Body) {
  if (!id && m === 'GET') {
    const archived = q.get('archived') === 'true';
    let items = list<Client>(ctx, 'clients').filter((x) => !!x.isArchived === archived);
    const s = q.get('search');
    if (s?.trim()) {
      const term = normalize(s);
      const phone = phoneOf(s);
      items = items.filter((x) => {
        const text = normalize(`${x.name} ${x.phone} ${x.secondaryPhone ?? ''}`);
        return text.includes(term) || (!!phone && text.includes(phone));
      });
    }
    const type = q.get('type');
    if (type) items = items.filter((x) => x.type === type);
    const source = q.get('source');
    if (source) items = items.filter((x) => x.source === source);
    const agentId = q.get('agentId');
    if (agentId) items = items.filter((x) => x.assignedAgent.id === agentId);
    const stages = clientStages(ctx);
    const stage = q.get('stage');
    if (stage) items = items.filter((x) => (stages.has(x.id) ? stages.get(x.id) : x.stage) === stage);
    items.sort((x, y) => compare(y.lastFollowUpAt ?? y.createdAt, x.lastFollowUpAt ?? x.createdAt));
    return ok(paginate(items, q, (x) => presentClient(ctx, x, stages)));
  }

  if (!id && m === 'POST') {
    const v = clientFields(body);
    if ('status' in v) return v;
    if (list<Client>(ctx, 'clients').some((x) => x.phone === v.phone)) return problem(409, messages.clients.duplicatePhone, 'duplicate_phone');
    const newId = typeof body.id === 'string' && body.id ? body.id : ctx.newId();
    const agentId = (body.assignedAgentId as string | null | undefined) || ctx.me.userId;
    const client: Client = {
      id: newId,
      name: v.name,
      phone: v.phone,
      secondaryPhone: v.secondaryPhone,
      type: v.type as Client['type'],
      source: v.source as Client['source'],
      assignedAgent: agentRef(ctx, agentId),
      note: v.note,
      isArchived: false,
      stage: null,
      lastFollowUpAt: null,
      createdAt: nowIso(),
      needsSummary: null,
    };
    await ctx.change({
      upserts: [{ kind: 'clients', row: { id: newId, changedAt: null, data: client } }],
      op: {
        type: 'client.create',
        id: newId,
        baseUpdatedAt: null,
        data: { ...clientBody(v), assignedAgentId: body.assignedAgentId ?? null },
        label: `مشتری جدید: ${v.name}`,
      },
    });
    return created(client);
  }

  if (!id) return null;
  const row = rowOf<Client>(ctx, 'clients', id);
  if (!row) return m === 'GET' ? null : notFound(messages.offline.clientNotFound, 'client_not_found');
  const cl = row.data;

  if (!sub && m === 'GET') return ok(presentClient(ctx, cl));
  if (!sub && m === 'PUT') {
    const v = clientFields(body);
    if ('status' in v) return v;
    if (list<Client>(ctx, 'clients').some((x) => x.id !== id && x.phone === v.phone))
      return problem(409, messages.clients.duplicatePhone, 'duplicate_phone');
    const agentId = (body.assignedAgentId as string | null | undefined) || cl.assignedAgent.id;
    const next: Client = {
      ...cl,
      ...clientBody(v),
      type: v.type as Client['type'],
      source: v.source as Client['source'],
      assignedAgent: agentRef(ctx, agentId),
    };
    await ctx.change({
      upserts: [{ kind: 'clients', row: { ...row, data: next } }],
      op: {
        type: 'client.update',
        id,
        baseUpdatedAt: row.changedAt,
        data: { ...clientBody(v), assignedAgentId: body.assignedAgentId ?? null },
        label: `ویرایش مشتری: ${v.name}`,
      },
    });
    return ok(presentClient(ctx, next));
  }
  if (!sub && m === 'DELETE') {
    await ctx.change({
      upserts: [{ kind: 'clients', row: { ...row, data: { ...cl, isArchived: true } } }],
      op: { type: 'client.archive', id, baseUpdatedAt: row.changedAt, label: `بایگانی مشتری: ${cl.name}` },
    });
    return ok();
  }
  if (sub === 'restore' && m === 'POST') {
    const next = { ...cl, isArchived: false };
    await ctx.change({
      upserts: [{ kind: 'clients', row: { ...row, data: next } }],
      op: { type: 'client.restore', id, baseUpdatedAt: row.changedAt, label: `برگرداندن مشتری: ${cl.name}` },
    });
    return ok(presentClient(ctx, next));
  }
  if (sub === 'notes' && m === 'GET') {
    return ok(
      list<{ id: string; clientId: string; text: string; author: unknown; createdAt: string }>(ctx, 'notes')
        .filter((n) => n.clientId === id)
        .sort((x, y) => compare(y.createdAt, x.createdAt))
        .map(({ clientId: _omit, ...n }) => (void _omit, n)),
    );
  }
  if (sub === 'notes' && m === 'POST') {
    const text = String(body.text ?? '').trim();
    if (!text) return invalid('text', messages.clients.note);
    const noteId = ctx.newId();
    const note = { id: noteId, clientId: id, text, author: agentRef(ctx, ctx.me.userId), createdAt: nowIso() };
    await ctx.change({
      upserts: [{ kind: 'notes', row: { id: noteId, changedAt: null, data: note } }],
      op: { type: 'note.create', id: noteId, baseUpdatedAt: null, data: { clientId: id, text }, label: `یادداشت برای ${cl.name}` },
    });
    const { clientId: _omit, ...shown } = note;
    void _omit;
    return created(shown);
  }
  return null;
}

function clientFields(body: Body) {
  const name = String(body.name ?? '').trim();
  if (!name) return invalid('name', messages.clients.name);
  const phone = phoneOf(String(body.phone ?? ''));
  if (!phone) return invalid('phone', messages.validation.phone);
  if (!body.type) return invalid('type', messages.clients.type);
  return {
    name,
    phone,
    secondaryPhone: phoneOf(body.secondaryPhone as string | null) ?? null,
    type: String(body.type),
    source: String(body.source ?? 'other'),
    note: ((body.note as string | null | undefined) ?? '').trim() || null,
  };
}

const clientBody = (v: { name: string; phone: string; secondaryPhone: string | null; type: string; source: string; note: string | null }) => ({
  name: v.name,
  phone: v.phone,
  secondaryPhone: v.secondaryPhone,
  type: v.type,
  source: v.source,
  note: v.note,
});

// ---------- follow-ups ----------

async function followUps(ctx: LocalContext, m: string, id: string | undefined, sub: string | undefined, q: Query, body: Body) {
  if (id === 'today' && m === 'GET') {
    const { start, end } = tehranDay();
    const open = list<FollowUp>(ctx, 'followUps')
      .filter((x) => x.agent.id === ctx.me.userId && !x.doneAt && new Date(x.dueAt).getTime() < end)
      .sort((x, y) => compare(x.dueAt, y.dueAt))
      .slice(0, 500)
      .map((x) => presentFollowUp(ctx, x));
    return ok({
      overdue: open.filter((x) => new Date(x.dueAt).getTime() < start),
      today: open.filter((x) => new Date(x.dueAt).getTime() >= start),
      until: new Date(end).toISOString(),
    });
  }
  if (!id && m === 'GET') {
    let items = list<FollowUp>(ctx, 'followUps');
    const clientId = q.get('clientId');
    if (clientId) items = items.filter((x) => x.client.id === clientId);
    const dealId = q.get('dealId');
    if (dealId) items = items.filter((x) => x.dealId === dealId);
    const agentId = q.get('agentId');
    if (agentId) items = items.filter((x) => x.agent.id === agentId);
    const status = q.get('status');
    if (status === 'open') items = items.filter((x) => !x.doneAt);
    if (status === 'done') items = items.filter((x) => !!x.doneAt);
    const from = q.get('from') ? new Date(q.get('from')!).getTime() : null;
    const to = q.get('to') ? new Date(q.get('to')!).getTime() : null;
    if (from !== null) items = items.filter((x) => new Date(x.dueAt).getTime() >= from);
    if (to !== null) items = items.filter((x) => new Date(x.dueAt).getTime() < to);
    items = [...items].sort(status === 'done' ? (x, y) => compare(y.doneAt ?? '', x.doneAt ?? '') : (x, y) => compare(x.dueAt, y.dueAt));
    return ok(paginate(items, q, (x) => presentFollowUp(ctx, x)));
  }
  if (!id && m === 'POST') {
    const cl = rowOf<Client>(ctx, 'clients', String(body.clientId ?? ''))?.data;
    if (!cl) return notFound(messages.offline.clientNotFound, 'client_not_found');
    const v = followUpFields(body);
    if ('status' in v) return v;
    const newId = ctx.newId();
    const subjectId = (body.subjectId as string | null | undefined) || null;
    const item: FollowUp = {
      id: newId,
      client: { id: cl.id, name: cl.name, phone: cl.phone },
      dealId: v.dealId,
      type: v.type as FollowUp['type'],
      title: v.title,
      note: v.note,
      dueAt: v.dueAt,
      doneAt: null,
      result: null,
      isOverdue: false,
      agent: agentRef(ctx, v.agentId ?? ctx.me.userId),
      createdAt: nowIso(),
      subjectId,
      outcome: null,
    };
    await ctx.change({
      upserts: [{ kind: 'followUps', row: { id: newId, changedAt: null, data: item } }],
      op: {
        type: 'follow_up.create',
        id: newId,
        baseUpdatedAt: null,
        data: { clientId: cl.id, ...v, subjectId },
        label: `پیگیری «${v.title}» برای ${cl.name}`,
      },
    });
    return created(presentFollowUp(ctx, item));
  }
  if (!id) return null;
  const row = rowOf<FollowUp>(ctx, 'followUps', id);
  if (!row) return m === 'GET' ? null : notFound();
  const item = row.data;
  const save = async (next: FollowUp, type: OpType, label: string, data?: unknown) => {
    await ctx.change({ upserts: [{ kind: 'followUps', row: { ...row, data: next } }], op: { type, id, baseUpdatedAt: row.changedAt, data, label } });
    return ok(presentFollowUp(ctx, next));
  };
  if (!sub && m === 'GET') return ok(presentFollowUp(ctx, item));
  if (!sub && m === 'PUT') {
    const v = followUpFields(body);
    if ('status' in v) return v;
    return save(
      {
        ...item,
        dealId: v.dealId,
        type: v.type as FollowUp['type'],
        title: v.title,
        note: v.note,
        dueAt: v.dueAt,
        agent: agentRef(ctx, v.agentId ?? item.agent.id),
      },
      'follow_up.update',
      `ویرایش پیگیری «${v.title}»`,
      v,
    );
  }
  if (sub === 'complete' && m === 'POST') {
    const doneAt = nowIso();
    const result = ((body.result as string | null | undefined) ?? '').trim() || null;
    const outcome = item.type === 'visit' ? ((body.outcome as FollowUp['outcome'] | undefined) ?? null) : null;
    const cRow = rowOf<Client>(ctx, 'clients', item.client.id);
    if (cRow) ctx.rows.clients.set(cRow.id, { ...cRow, data: { ...cRow.data, lastFollowUpAt: doneAt } });
    return save({ ...item, doneAt, result, outcome }, 'follow_up.complete', `انجام شد: ${item.title}`, { result, outcome });
  }
  if (sub === 'reopen' && m === 'POST')
    return save({ ...item, doneAt: null, result: null, outcome: null }, 'follow_up.reopen', `برگشت به انجام‌نشده: ${item.title}`);
  if (!sub && m === 'DELETE') {
    await ctx.change({
      removes: [{ kind: 'followUps', id }],
      op: { type: 'follow_up.delete', id, baseUpdatedAt: row.changedAt, label: `حذف پیگیری «${item.title}»` },
    });
    return ok();
  }
  return null;
}

function followUpFields(body: Body) {
  const title = String(body.title ?? '').trim();
  if (!title) return invalid('title', messages.followUps.title);
  const due = new Date(String(body.dueAt ?? ''));
  if (Number.isNaN(due.getTime())) return invalid('dueAt', messages.followUps.dueAt);
  return {
    dealId: (body.dealId as string | null | undefined) || null,
    type: String(body.type ?? 'call'),
    title,
    note: ((body.note as string | null | undefined) ?? '').trim() || null,
    dueAt: due.toISOString(),
    agentId: (body.agentId as string | null | undefined) || null,
  };
}

// ---------- deals ----------

async function deals(ctx: LocalContext, m: string, id: string | undefined, sub: string | undefined, q: Query, body: Body) {
  if (!id && m === 'GET') {
    let items = list<Deal>(ctx, 'deals');
    if (q.get('open') === 'true') items = items.filter((x) => OPEN_STAGES.includes(x.stage));
    const stage = q.get('stage');
    if (stage) items = items.filter((x) => x.stage === stage);
    const subjectId = q.get('subjectId');
    if (subjectId) items = items.filter((x) => x.subjectId === subjectId);
    const clientId = q.get('clientId');
    if (clientId) items = items.filter((x) => x.client.id === clientId);
    const agentId = q.get('agentId');
    if (agentId) items = items.filter((x) => x.agent.id === agentId);
    const s = q.get('search');
    if (s?.trim()) items = items.filter((x) => normalize(`${x.title} ${presentDeal(ctx, x).client.name}`).includes(normalize(s)));
    items.sort((x, y) => compare(y.stageChangedAt, x.stageChangedAt));
    return ok(paginate(items, q, (x) => presentDeal(ctx, x)));
  }
  if (!id && m === 'POST') {
    const cl = rowOf<Client>(ctx, 'clients', String(body.clientId ?? ''))?.data;
    if (!cl) return notFound(messages.offline.clientNotFound, 'client_not_found');
    const title = String(body.title ?? '').trim();
    if (!title) return invalid('title', messages.deals.title);
    const newId = ctx.newId();
    const now = nowIso();
    const agentId = (body.agentId as string | null | undefined) || cl.assignedAgent.id;
    const deal: Deal = {
      id: newId,
      client: { id: cl.id, name: cl.name, phone: cl.phone },
      subjectId: (body.subjectId as string | null | undefined) || null,
      title,
      stage: 'first_contact',
      amount: (body.amount as number | null | undefined) ?? null,
      agent: agentRef(ctx, agentId),
      stageChangedAt: now,
      closedAt: null,
      lostReason: null,
      createdAt: now,
    };
    await ctx.change({
      upserts: [{ kind: 'deals', row: { id: newId, changedAt: null, data: deal } }],
      op: {
        type: 'deal.create',
        id: newId,
        baseUpdatedAt: null,
        data: {
          clientId: cl.id,
          subjectId: deal.subjectId,
          title,
          amount: deal.amount,
          agentId: (body.agentId as string | null | undefined) || null,
        },
        label: `معامله جدید: ${title}`,
      },
    });
    return created(presentDeal(ctx, deal));
  }
  if (!id) return null;
  const row = rowOf<Deal>(ctx, 'deals', id);
  if (!row) return m === 'GET' ? null : notFound();
  const deal = row.data;
  if (!sub && m === 'GET') return ok(presentDeal(ctx, deal));
  if (!sub && m === 'PUT') {
    const title = String(body.title ?? '').trim();
    if (!title) return invalid('title', messages.deals.title);
    const data = {
      subjectId: (body.subjectId as string | null | undefined) || null,
      title,
      amount: (body.amount as number | null | undefined) ?? null,
      agentId: (body.agentId as string | null | undefined) || null,
    };
    const next: Deal = { ...deal, subjectId: data.subjectId, title, amount: data.amount, agent: agentRef(ctx, data.agentId ?? deal.agent.id) };
    await ctx.change({
      upserts: [{ kind: 'deals', row: { ...row, data: next } }],
      op: { type: 'deal.update', id, baseUpdatedAt: row.changedAt, data, label: `ویرایش معامله: ${title}` },
    });
    return ok(presentDeal(ctx, next));
  }
  if (sub === 'stage' && m === 'PATCH') {
    const stage = body.stage as DealStage;
    if (!(stage && stage in STAGE_NAME)) return invalid('stage', messages.deals.badStage);
    const lostReason = ((body.lostReason as string | null | undefined) ?? '').trim() || null;
    if (stage === 'lost' && !lostReason) return invalid('lostReason', messages.deals.lostReason);
    const now = nowIso();
    const next: Deal = {
      ...deal,
      stage,
      lostReason: stage === 'lost' ? lostReason : null,
      closedAt: stage === 'closed' ? now : null,
      stageChangedAt: now,
    };
    await ctx.change({
      upserts: [{ kind: 'deals', row: { ...row, data: next } }],
      op: {
        type: 'deal.stage',
        id,
        baseUpdatedAt: row.changedAt,
        data: { stage, lostReason: next.lostReason },
        label: `معامله «${deal.title}» به مرحله «${STAGE_NAME[stage]}»`,
      },
    });
    return ok(presentDeal(ctx, next));
  }
  return null;
}

// ---------- listings ----------

function listingVisibleText(l: Listing) {
  return normalize(`${l.title} ${l.area} ${l.address ?? ''} ${l.ownerPhone ?? ''}`);
}

async function listings(ctx: LocalContext, m: string, id: string | undefined, sub: string | undefined, q: Query, body: Body) {
  if (!id && m === 'GET') {
    const status = q.get('status') ?? 'active';
    let items = list<Listing>(ctx, 'listings').filter((l) => l.status === status);
    const s = q.get('search');
    if (s?.trim()) {
      const term = normalize(s);
      const n = /^\d+$/.test(term) ? Number(term) : null;
      items = items.filter((l) => (n !== null && l.number === n) || listingVisibleText(l).includes(term));
    }
    for (const k of ['source', 'dealType', 'propertyType'] as const) {
      const v = q.get(k);
      if (v) items = items.filter((l) => l[k] === v);
    }
    const colleagueId = q.get('colleagueId') ?? q.get('colleagueAgencyId');
    if (colleagueId) items = items.filter((l) => l.colleagueAgency?.id === colleagueId);
    const agentId = q.get('agentId');
    if (agentId) items = items.filter((l) => l.agent.id === agentId);
    const areas = [...q.getAll('areas'), q.get('area') ?? '']
      .flatMap((x) => x.split(/[,،]/))
      .map(normalize)
      .filter(Boolean)
      .slice(0, 20);
    if (areas.length) {
      const esc = areas.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const re = new RegExp(`(^|[\\s،,(])(${esc.join('|')})($|[\\s،,)])`);
      items = items.filter((l) => re.test(listingVisibleText(l)));
    }
    const num = (k: string) => (q.get(k) === null || q.get(k) === '' ? null : Number(q.get(k)));
    const minPrice = num('minPrice');
    const maxPrice = num('maxPrice');
    const maxDeposit = num('maxDeposit');
    const maxRent = num('maxMonthlyRent');
    const minSize = num('minSize');
    const maxSize = num('maxSize');
    const minRooms = num('minRooms');
    if (minPrice !== null) items = items.filter((l) => l.price != null && l.price >= minPrice);
    if (maxPrice !== null) items = items.filter((l) => l.price != null && l.price <= maxPrice);
    if (maxDeposit !== null) items = items.filter((l) => l.deposit != null && l.deposit <= maxDeposit);
    if (maxRent !== null) items = items.filter((l) => l.monthlyRent != null && l.monthlyRent <= maxRent);
    if (minSize !== null) items = items.filter((l) => l.size >= minSize);
    if (maxSize !== null) items = items.filter((l) => l.size <= maxSize);
    if (minRooms !== null) items = items.filter((l) => l.rooms >= minRooms);
    const pano = q.get('hasPanorama');
    if (pano === 'true' || pano === 'false') items = items.filter((l) => !!l.hasPanorama === (pano === 'true'));
    for (const feature of q.getAll('features')) items = items.filter((l) => l.features.includes(feature));
    const value = (l: Listing) => l.price ?? l.deposit ?? 0;
    switch (q.get('sort')) {
      case 'price_asc':
        items.sort((x, y) => value(x) - value(y));
        break;
      case 'price_desc':
        items.sort((x, y) => value(y) - value(x));
        break;
      case 'size_desc':
        items.sort((x, y) => y.size - x.size);
        break;
      default:
        items.sort((x, y) => compare(y.createdAt, x.createdAt));
    }
    return ok(paginate(items, q));
  }
  if (!id && m === 'POST') {
    const v = listingFields(ctx, body);
    if ('status' in v) return v;
    const newId = ctx.newId();
    const listing: Listing = {
      ...v.dto,
      id: newId,
      number: 0,
      agent: agentRef(ctx, (body.agentId as string | null | undefined) || ctx.me.userId),
      status: 'active',
      photos: [],
      hasPanorama: false,
      createdAt: nowIso(),
      updatedAt: null,
      matchCount: 0,
      ownerHidden: false,
      hiddenFromPage: false,
      lastPriceChange: null,
      building: (body.building as Listing['building'] | undefined) ?? null,
      divarAd: null,
    };
    await ctx.change({
      upserts: [{ kind: 'listings', row: { id: newId, changedAt: null, data: listing } }],
      op: { type: 'listing.create', id: newId, baseUpdatedAt: null, data: v.body, label: `فایل جدید: ${listing.title || listing.area}` },
    });
    return created(listing);
  }
  if (!id) return null;
  const row = rowOf<Listing>(ctx, 'listings', id);
  if (!row) return m === 'GET' ? null : notFound(messages.offline.listingNotFound, 'listing_not_found');
  const l = row.data;
  if (!sub && m === 'GET') return ok(l);
  const mine = l.agent.id === ctx.me.userId;
  if (!mine && !can(ctx.me, 'listings.edit_all')) return problem(403, messages.listings.readOnly, 'cannot_edit_listing');
  if (!sub && m === 'PUT') {
    const v = listingFields(ctx, body);
    if ('status' in v) return v;
    const next: Listing = {
      ...l,
      ...v.dto,
      agent: agentRef(ctx, (body.agentId as string | null | undefined) || l.agent.id),
      updatedAt: nowIso(),
      building: (body.building as Listing['building'] | undefined) ?? l.building,
    };
    // Owner fields withheld from this user stay as they are (the API keeps the stored ones).
    if (l.ownerHidden)
      Object.assign(next, { ownerName: l.ownerName, ownerPhone: l.ownerPhone, address: l.address, latitude: l.latitude, longitude: l.longitude });
    await ctx.change({
      upserts: [{ kind: 'listings', row: { ...row, data: next } }],
      op: { type: 'listing.update', id, baseUpdatedAt: row.changedAt, data: v.body, label: `ویرایش فایل: ${next.title || next.area}` },
    });
    return ok(next);
  }
  if (sub === 'status' && m === 'PATCH') {
    const status = String(body.status ?? '') as Listing['status'];
    if (!['active', 'closed', 'archived'].includes(status)) return invalid('status', messages.listings.badStatus);
    const next: Listing = { ...l, status, updatedAt: nowIso() };
    await ctx.change({
      upserts: [{ kind: 'listings', row: { ...row, data: next } }],
      op: { type: 'listing.status', id, baseUpdatedAt: row.changedAt, data: { status }, label: `وضعیت فایل: ${l.title || l.area}` },
    });
    return ok(next);
  }
  return null;
}

function listingFields(ctx: LocalContext, body: Body) {
  const size = Number(body.size ?? 0);
  const area = String(body.area ?? '').trim();
  if (!size) return invalid('size', messages.listings.size);
  if (!area) return invalid('area', messages.listings.area);
  const source = (body.source as Listing['source']) ?? 'own';
  const agency = source === 'colleague' ? rowOf<Colleague>(ctx, 'colleagues', String(body.colleagueAgencyId ?? ''))?.data : null;
  if (source === 'colleague' && !agency) return invalid('colleagueAgencyId', messages.listings.colleague);
  const n = (k: string) => (body[k] === null || body[k] === undefined || body[k] === '' ? null : Number(body[k]));
  const s = (k: string) => ((body[k] as string | null | undefined) ?? '').toString().trim() || null;
  const dto = {
    title: String(body.title ?? '').trim(),
    dealType: body.dealType as Listing['dealType'],
    propertyType: (body.propertyType as Listing['propertyType']) ?? 'apartment',
    price: n('price'),
    deposit: n('deposit'),
    monthlyRent: n('monthlyRent'),
    size,
    rooms: Number(body.rooms ?? 0),
    floor: n('floor'),
    totalFloors: n('totalFloors'),
    ageYears: n('ageYears'),
    area,
    address: s('address'),
    latitude: n('latitude'),
    longitude: n('longitude'),
    features: (body.features as string[] | undefined) ?? [],
    description: s('description'),
    ownerName: s('ownerName'),
    ownerPhone: s('ownerPhone'),
    source,
    colleagueAgency: agency ? { id: agency.id, name: agency.name } : null,
    commissionSplitPercent: agency ? (n('commissionSplitPercent') ?? agency.defaultSplitPercent ?? null) : null,
  };
  return { dto, body: { ...body } };
}

// ---------- needs ----------

async function needs(ctx: LocalContext, m: string, clientId: string, body: Body) {
  const cl = rowOf<Client>(ctx, 'clients', clientId)?.data;
  if (!cl) return m === 'GET' ? null : notFound(messages.offline.clientNotFound, 'client_not_found');
  const row = rowOf<Needs>(ctx, 'needs', clientId);
  if (m === 'GET') return row ? ok(row.data) : problem(404, messages.clients.needsMissing, 'needs_not_found');
  if (m !== 'PUT') return null;
  if (!body.dealType) return invalid('dealType', messages.deals.type);
  const mustHaves = (body.mustHaves as string[]) ?? [];
  const next: Needs = {
    clientId,
    dealType: body.dealType as Needs['dealType'],
    propertyTypes: (body.propertyTypes as Needs['propertyTypes']) ?? [],
    budgetMin: (body.budgetMin as number | null | undefined) ?? null,
    budgetMax: (body.budgetMax as number | null | undefined) ?? null,
    monthlyRentMax: (body.monthlyRentMax as number | null | undefined) ?? null,
    areas: (body.areas as string[]) ?? [],
    sizeMin: (body.sizeMin as number | null | undefined) ?? null,
    sizeMax: (body.sizeMax as number | null | undefined) ?? null,
    roomsMin: (body.roomsMin as number | null | undefined) ?? null,
    floorMax: (body.floorMax as number | null | undefined) ?? null,
    mustHaves,
    // A needs form from before this field doesn't send it: what is stored stays, as on the server.
    niceToHaves: ((body.niceToHaves as string[] | null | undefined) ?? row?.data.niceToHaves ?? []).filter((f) => !mustHaves.includes(f)),
    note: ((body.note as string | null | undefined) ?? '').trim() || null,
    updatedAt: nowIso(),
    missing: [],
    builder: body.dealType === 'partnership' ? ((body.builder as Needs['builder'] | undefined) ?? row?.data.builder ?? null) : null,
  };
  next.missing = missingNeeds(next);
  await ctx.change({
    upserts: [{ kind: 'needs', row: { id: clientId, changedAt: row?.changedAt ?? null, data: next } }],
    op: { type: 'needs.save', id: clientId, baseUpdatedAt: row?.changedAt ?? null, data: { ...body }, label: `نیاز ${cl.name}` },
  });
  return ok(next);
}

/** Without two of these nothing can be said to fit (`Matcher.Unknown` in EmartCRM-Core). */
function missingNeeds(n: Needs): string[] {
  const missing: string[] = [];
  if (n.budgetMax == null && n.monthlyRentMax == null) missing.push('budget');
  if (!n.areas.length) missing.push('area');
  if (n.sizeMin == null && n.sizeMax == null && n.roomsMin == null) missing.push('size');
  return missing;
}
