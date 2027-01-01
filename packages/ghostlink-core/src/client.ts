import type { AuthenticationListener, GhostlinkSnapshot } from './types.js';

/** Identity and UI state shared by web and desktop. Only ready + session identifies a signed-in user. */
export type ClientSnapshot = Pick<GhostlinkSnapshot,
  'initialization' | 'initializationError' | 'session' | 'authentication' | 'revocationPending' |
  'open' | 'busy' | 'error'>;

/** Routes supported by a client. These hints never grant access or establish wallet eligibility. */
export interface ClientCapabilities {
  readonly signIn: 'wallet' | 'system-browser';
  /** Direct wallet requests on the web. Check the selected wallet separately. */
  readonly directPayments: boolean;
  /** Hosted order review by order ID. A merchant service and separate user approval are required. */
  readonly accountPayments: boolean;
  /** Hosted guest orders require a separately provisioned native credential. */
  readonly guestPayments: boolean;
}

/**
 * The part of a client a framework provider can share. Subscribe before reading
 * capabilities again. Wallet signing and hosted orders stay on their own clients.
 */
export interface GhostlinkClient<S extends ClientSnapshot = ClientSnapshot> {
  readonly runtime: 'web' | 'tauri' | 'electron' | 'desktop';
  readonly capabilities: ClientCapabilities;
  /** Acquire a mounted lifecycle. On cleanup call the idempotent release function, never destroy(). */
  attach(): () => void;
  /** Stable between notifications. Pass directly to an external store hook. */
  getSnapshot(): S;
  /** Subscribe without an initial notification. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Only fresh verified logins emit, after busy clears. */
  onAuthenticated(listener: AuthenticationListener): () => void;
  /** Show sign-in or account controls. This alone never prompts a wallet. */
  open(): void;
  /** Dismiss controls and request cancellation of an unfinished login. */
  close(): void;
  /** Recheck identity without prompting. Inspect initialization before using the result. */
  restoreSession(): Promise<void>;
  /** Sign out. Inspect revocationPending and retry unresolved revocation. */
  disconnect(): Promise<void>;
  /** Permanently retire this client. Established sessions survive teardown. */
  destroy(): void;
}
