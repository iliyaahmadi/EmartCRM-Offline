/** The local copy of the office's data: what is kept on the device, and the changes waiting for the server. */

export type Kind = 'clients' | 'notes' | 'followUps' | 'deals' | 'listings' | 'needs' | 'areas' | 'colleagues';
export const KINDS: Kind[] = ['clients', 'notes', 'followUps', 'deals', 'listings', 'needs', 'areas', 'colleagues'];

/** One synced record. changedAt = the server's change time from the last pull (null: made here, not sent yet). */
export interface Row<T = unknown> {
  id: string;
  changedAt: string | null;
  data: T;
  /** The full copy (Meta.copy.n) in which the server last sent it. */
  copy?: number;
}

export type OpType =
  | 'client.create'
  | 'client.update'
  | 'client.archive'
  | 'client.restore'
  | 'note.create'
  | 'follow_up.create'
  | 'follow_up.update'
  | 'follow_up.complete'
  | 'follow_up.reopen'
  | 'follow_up.delete'
  | 'deal.create'
  | 'deal.update'
  | 'deal.stage'
  | 'listing.create'
  | 'listing.update'
  | 'listing.status'
  | 'needs.save';

/** A change made on this device, waiting for the server. */
export interface Op {
  opId: string;
  type: OpType;
  id: string;
  madeAt: string;
  baseUpdatedAt: string | null;
  data?: unknown;
  /** What it was, in Persian, for the list of changes. */
  label: string;
  /** The record before this change (null: there was none). Stays on this device; missing when not known. */
  before?: unknown;
  /** The fields of `data` before the change, once `before` is no longer kept (a refused change). */
  seen?: Record<string, unknown>;
  /** May have reached the server, so it must be sent as it is. */
  tried?: boolean;
}

export interface QueuedOp extends Op {
  seq: number;
}

export interface RejectedOp extends Op {
  code: string;
  message: string;
  at: string;
}

export interface SyncUser {
  id: string;
  name: string;
  role: string;
}

export interface SyncMe {
  userId: string;
  role: string;
  permissions: string[];
  modules: string[];
  agencyName?: string | null;
}

/** A GET answer kept for offline use (online-only pages show the last copy). */
export interface CachedAnswer {
  at: string;
  body: unknown;
}

export interface Meta {
  cursor?: string | null;
  lastSyncAt?: string | null;
  allowedUntil?: string | null;
  users?: SyncUser[];
  me?: SyncMe | null;
  rejected?: RejectedOp[];
  /** Server versions ("kind:id", null: removed there) not shown because a change of that record was waiting here. */
  passed?: Record<string, Row | null>;
  /** The next sync takes a full copy. */
  recopy?: boolean;
  /** A full copy being taken over the old one. readAt: its last page came; soon after, what it didn't bring is dropped. */
  copy?: { n: number; readAt?: string } | null;
  /** The copy being taken has nothing under it (first sign-in, changed access): not all records are here yet. */
  partial?: boolean;
  /** Offline mode: the person wants the app to leave the server alone. */
  offlineMode?: boolean | null;
}

export interface Loaded {
  rows: Record<Kind, Map<string, Row>>;
  meta: Meta;
  outbox: QueuedOp[];
  cache: Map<string, CachedAnswer>;
}

export interface Batch {
  /** Empties the records and kept answers first; the queue stays. */
  reset?: boolean;
  upserts?: { kind: Kind; row: Row }[];
  removes?: { kind: Kind; id: string }[];
  cache?: { key: string; answer: CachedAnswer }[];
  cacheRemove?: string[];
  /** null takes a value out. */
  meta?: { [K in keyof Meta]?: Meta[K] | null };
  outboxAdd?: Op[];
  outboxUpdate?: QueuedOp[];
  outboxRemove?: number[];
}

/** Where the local copy is kept (each app has its own encrypted database). */
export interface Store {
  load(): Promise<Loaded>;
  /** Saves a batch, all of it or nothing; returns the queue numbers of the added ops. */
  write(b: Batch): Promise<number[]>;
  close(): Promise<void>;
}
