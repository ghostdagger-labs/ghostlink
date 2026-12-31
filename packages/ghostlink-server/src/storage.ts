import type { AuthChallenge, AuthSession, Network } from '@ghostdagger/ghostlink-core';
import type { DesktopGuestPaymentStorage, DesktopPaymentStorage } from './payment-storage.js';
import type { DesktopVerificationStorage } from './verification-storage.js';
export type { DesktopGuestPaymentStorage, DesktopPaymentRecord, DesktopPaymentStorage } from './payment-storage.js';
export type { DesktopVerificationStorage, StoredVerification } from './verification-storage.js';
export interface BrowserRecord { hash: string; csrf: string; expiresAt: number; }
export interface ChallengeRecord extends AuthChallenge { browserHash: string; issuedAt: number; desktopRequestHash?: string; }
export interface SessionRecord { hash: string; browserHash: string; session: AuthSession; lastSeen: number; receipt: { profile: string; message: string; signature: string; publicKey?: string; desktopRequestHash?: string }; }

/** A pending desktop authorization. Only the hash of its opaque request handle is persisted. */
export interface DesktopRequestRecord {
  hash: string;
  clientId: string;
  redirectUri: string;
  state: string;
  network: Network;
  codeChallenge: string;
  expiresAt: number;
}

/** Optional desktop authorization storage. All times are Unix milliseconds. Use hashes for request handles, authorization codes and access tokens. */
export interface DesktopStorage {
  /** Insert a fresh request. Return false on a duplicate request hash or state without replacing the original. */
  putRequest(request: DesktopRequestRecord): Promise<boolean>;
  /** Return an unexpired pending request only. */
  getRequest(hash: string, now: number): Promise<DesktopRequestRecord | null>;
  /** Atomically discard an unexpired pending request. */
  denyRequest(hash: string, now: number): Promise<boolean>;
  /** Atomically replace a pending request with one code. The active browser login must match this request and network. */
  approveRequest(hash: string, browserHash: string, sessionHash: string, codeHash: string, codeExpiresAt: number, now: number, idleMs: number): Promise<boolean>;
  /** Consume a bound, unexpired code and create a separate session atomically. Browser logout or rotation before exchange invalidates the code. */
  exchangeCode(codeHash: string, clientId: string, redirectUri: string, codeChallenge: string, accessHash: string, now: number, idleMs: number): Promise<AuthSession | null>;
  /** Refresh idle expiry for the matching client, capped by the original absolute expiry. */
  getSession(accessHash: string, clientId: string, now: number, idleMs: number): Promise<AuthSession | null>;
  /** Revoke only this desktop session. */
  revokeSession(accessHash: string, clientId: string): Promise<void>;
  /** Remove expired requests, codes and desktop sessions. */
  prune(now: number): Promise<void>;
}

/** All times are Unix milliseconds. commitLogin MUST atomically consume the challenge and create the session. Operations must coordinate across independent server instances; subsequent reads must observe completed revocations. Fail closed on storage errors. */
export interface GhostlinkStorage {
  /** Required only for applications that enable desktop authorization. */
  desktop?: DesktopStorage;
  /** Required only for applications that enable desktop payments. */
  payments?: DesktopPaymentStorage;
  /** Optional guest order storage. This capability never creates a desktop session. */
  guestPayments?: DesktopGuestPaymentStorage;
  /** Required only for applications that enable independent payment verification. */
  verification?: DesktopVerificationStorage;
  /** Look up an unexpired browser record by its hashed cookie token. */
  getBrowser(hash: string, now: number): Promise<BrowserRecord | null>;
  /** Persist the browser binding and CSRF token. */
  putBrowser(browser: BrowserRecord): Promise<void>;
  /** Store the new challenge, replacing outstanding challenges for the same browser. */
  putChallenge(challenge: ChallengeRecord): Promise<void>;
  /** Look up a challenge only within its bound browser. commitLogin must still enforce expiry. */
  getChallenge(id: string, browserHash: string): Promise<ChallengeRecord | null>;
  /** Atomically consume one unexpired challenge and replace the browser's session. Return false if already consumed, expired, or browser binding is invalid. */
  commitLogin(challengeId: string, browserHash: string, now: number, session: SessionRecord): Promise<boolean>;
  /** Return null for expired/wrong-browser sessions; otherwise refresh lastSeen and idleExpiresAt, capped by absolute expiry. All time arguments are milliseconds. */
  getSession(hash: string, browserHash: string, now: number, idleMs: number): Promise<AuthSession | null>;
  /** Revoke all sessions and outstanding challenges for this browser. */
  revokeBrowser(browserHash: string): Promise<void>;
  /** Atomically consume a request in the given millisecond window; false means the maximum was exceeded. */
  consumeRateLimit(key: string, now: number, windowMs: number, maximum: number): Promise<boolean>;
  /** Remove expired records. now is Unix milliseconds. */
  prune(now: number): Promise<void>;
  /** Optional synchronous shutdown. The storage creator owns calling this when no requests remain. */
  close?(): void;
}
