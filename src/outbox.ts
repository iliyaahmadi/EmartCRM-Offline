/**
 * Rules of the queue of changes waiting for the server.
 *
 * The queue holds what is left to tell the server, not every click: a second change of the same thing replaces the first,
 * and one that puts things back as they were takes both out. Only changes that never left this device are touched; one
 * that may have reached the server stays as it is.
 */
import type { Kind, Op, OpType, QueuedOp } from './types';

type Data = Record<string, unknown>;

/** The part of a record an op changes. Parts of one record don't overlap, so their ops don't depend on each other. */
type Part = 'create' | 'delete' | 'fields' | 'stage' | 'status' | 'archived' | 'done';

const OPS: Record<OpType, { kind: Kind; part: Part }> = {
  'client.create': { kind: 'clients', part: 'create' },
  'client.update': { kind: 'clients', part: 'fields' },
  'client.archive': { kind: 'clients', part: 'archived' },
  'client.restore': { kind: 'clients', part: 'archived' },
  'note.create': { kind: 'notes', part: 'create' },
  'follow_up.create': { kind: 'followUps', part: 'create' },
  'follow_up.update': { kind: 'followUps', part: 'fields' },
  'follow_up.complete': { kind: 'followUps', part: 'done' },
  'follow_up.reopen': { kind: 'followUps', part: 'done' },
  'follow_up.delete': { kind: 'followUps', part: 'delete' },
  'deal.create': { kind: 'deals', part: 'create' },
  'deal.update': { kind: 'deals', part: 'fields' },
  'deal.stage': { kind: 'deals', part: 'stage' },
  'listing.create': { kind: 'listings', part: 'create' },
  'listing.update': { kind: 'listings', part: 'fields' },
  'listing.status': { kind: 'listings', part: 'status' },
  'needs.save': { kind: 'needs', part: 'fields' },
};

/** Fields of each part; `follows` go along with them but are not a change on their own. */
const PARTS: Record<Kind, Partial<Record<Part, { fields: string[]; follows?: string[] }>>> = {
  clients: { archived: { fields: ['isArchived'] } },
  deals: { stage: { fields: ['stage', 'lostReason'], follows: ['stageChangedAt', 'closedAt'] } },
  followUps: { done: { fields: ['doneAt', 'result', 'outcome'] } },
  listings: { status: { fields: ['status'] } },
  notes: {},
  needs: {},
  areas: {},
  colleagues: {},
};

/** Worked out or kept elsewhere, so never part of an edit. */
const DERIVED = [
  'updatedAt',
  'lastFollowUpAt',
  'needsSummary',
  'photos',
  'matchCount',
  'isOverdue',
  'missing',
  'hiddenFromPage',
  'divarAd',
  'lastPriceChange',
];

export const kindOf = (op: Pick<Op, 'type'>) => OPS[op.type].kind;
const partOf = (op: Pick<Op, 'type'>) => OPS[op.type].part;

/** The fields an op of this part may change: the named ones, or for an edit everything that isn't another part's. */
function fieldsOf(kind: Kind, part: Part, ...records: Data[]): string[] {
  const own = PARTS[kind][part];
  if (own) return own.fields;
  const others = Object.values(PARTS[kind]).flatMap((p) => [...p.fields, ...(p.follows ?? [])]);
  // A client's stage comes from its deals.
  const skip = new Set([...DERIVED, ...others, ...(kind === 'clients' ? ['stage'] : [])]);
  return [...new Set(records.flatMap((r) => Object.keys(r)))].filter((k) => !skip.has(k));
}

/** Same value for the person: no value is null or missing, and a linked record is the same when its id is. */
function same(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (typeof a === 'object' && typeof b === 'object') {
    const [x, y] = [a as Data, b as Data];
    if ('id' in x && 'id' in y) return x.id === y.id;
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => same(x[k], y[k]));
  }
  return a === b;
}

/** Can be replaced or taken out: never sent, and what was there before it is known. */
const isOpen = (op: Op) => !op.tried && op.before !== undefined;

/** One record, whatever its kind (needs have their client's id). */
export const keyOf = (op: Pick<Op, 'type' | 'id'>) => `${kindOf(op)}:${op.id}`;
export const isCreate = (op: Pick<Op, 'type'>) => partOf(op) === 'create';
export const isDelete = (op: Pick<Op, 'type'>) => partOf(op) === 'delete';

/**
 * The fields an op sends as they were before it, so the server can tell a value put back from one never touched. Fields
 * the record names differently are left out; the server then works them out itself.
 */
export function seenBefore(op: Op): Data | undefined {
  if (op.seen) return op.seen;
  const [before, data] = [op.before as Data | null | undefined, op.data as Data | null | undefined];
  if (!before || !data) return undefined;
  const out: Data = {};
  for (const key of Object.keys(data)) {
    const link = key.endsWith('Id') ? key.slice(0, -2) : '';
    if (key in before) out[key] = before[key];
    else if (link && link in before) out[key] = (before[link] as Data | null)?.id ?? null;
  }
  return out;
}

/** `now` with the part this op changed put back; null when there is nothing to put back (made here, or gone meanwhile). */
export function restored(op: Op, now: unknown): unknown {
  const before = op.before as Data | null;
  if (!before) return null;
  if (!now) return isDelete(op) ? before : null;
  const kind = kindOf(op);
  const part = partOf(op);
  const out: Data = { ...(now as Data) };
  for (const f of [...fieldsOf(kind, part, before, out), ...(PARTS[kind][part]?.follows ?? [])]) out[f] = before[f];
  return out;
}

export interface Plan {
  /** Queue numbers taken out. */
  remove: number[];
  /** Goes to the end of the queue; null when nothing is left to send. */
  add: Op | null;
  /** The record as it should be kept here (null: gone). */
  record: unknown;
}

/** How a new change joins the queue. `op.before` is the record before it, `after` the record with it (null: deleted). */
export function planChange(outbox: QueuedOp[], op: Op, after: unknown): Plan {
  const append: Plan = { remove: [], add: op, record: after };
  const kind = kindOf(op);
  const part = partOf(op);
  const ofRecord = outbox.filter((o) => o.id === op.id && kindOf(o) === kind);

  if (part === 'delete') {
    // Made and deleted here before the server heard of it.
    const unknownToServer = ofRecord.length > 0 && partOf(ofRecord[0]) === 'create' && ofRecord.every(isOpen);
    return unknownToServer ? { remove: ofRecord.map((o) => o.seq), add: null, record: null } : append;
  }
  if (part === 'create' || !op.before || !after) return append;

  const earlier: QueuedOp[] = [];
  for (const o of ofRecord.filter((o) => partOf(o) === part).reverse()) {
    if (!isOpen(o)) break;
    earlier.unshift(o);
  }
  const remove = earlier.map((o) => o.seq);
  const first = earlier[0] ?? op;
  const before = first.before as Data | null;
  // Choosing the status a listing has says "still so", which moves its date on the server.
  if (part === 'status' && !earlier.length) return append;
  if (before && fieldsOf(kind, part, before, after as Data).every((f) => same(before[f], (after as Data)[f])))
    return { remove, add: null, record: restored(first, after) };

  // Completing something already completed changes nothing on the server, so these can't stand in for each other.
  if (!earlier.length || part === 'done') return append;
  return { remove, add: { ...op, before: first.before, data: withAgent(op.data, earlier.at(-1)!.data) }, record: after };
}

/** In an edit "no agent" means "leave as it is", so an earlier choice of agent must not get lost. */
function withAgent(data: unknown, earlier: unknown): unknown {
  if (!data || !earlier) return data;
  const out = { ...(data as Data) };
  for (const key of ['agentId', 'assignedAgentId']) if (key in out && !out[key]) out[key] = (earlier as Data)[key] ?? null;
  return out;
}

/** Whether the person can take this queued change back: never sent, and nothing after it builds on it. */
export function canUndo(outbox: QueuedOp[], op: QueuedOp): boolean {
  if (!isOpen(op)) return false;
  const part = partOf(op);
  return outbox
    .filter((o) => o.seq > op.seq)
    .every((o) => {
      if (part === 'create') return o.id !== op.id && !JSON.stringify(o.data ?? null).includes(op.id);
      return o.id !== op.id || kindOf(o) !== kindOf(op) || (partOf(o) !== part && partOf(o) !== 'delete');
    });
}
