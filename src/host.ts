import type { SyncStatus } from './engine';
import type { Store } from './types';

/** The server can't be reached. `maybeSent` is false only when it is certain that the request never left the device. */
export class UnreachableError extends Error {
  constructor(readonly maybeSent = true) {
    super('unreachable');
  }
}
/** The server no longer accepts this sign-in. */
export class SignedOutError extends Error {}
/** The office's subscription has ended: the server takes no changes. */
export class SubscriptionEndedError extends Error {}

export interface HostRequest {
  method: 'GET' | 'POST';
  body?: unknown;
  timeoutMs: number;
}

/** What the engine needs from the app around it. Each app writes this in its own way. */
export interface Host {
  openStore(): Promise<Store>;
  /** Asks the server (`path` without /api/v1). Throws the errors above; any other error is a fault, and is reported. */
  request<T>(path: string, req: HostRequest): Promise<T>;
  randomBytes(length: number): Uint8Array;
  /** The office's subscription has ended: the server refuses changes, so none are queued either. */
  subscriptionEnded(): boolean;
  /** The app is on the screen. */
  inFront(): boolean;
  onStatus(status: SyncStatus): void;
  /** Records changed: pages load them again. */
  onChange(): void;
  /** A sync went through, so the server is there. */
  onSynced?(): void;
  /** The server no longer accepts this sign-in. */
  onSignedOut?(): void;
  onError(error: unknown): void;
}
