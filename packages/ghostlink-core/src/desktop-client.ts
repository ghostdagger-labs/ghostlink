import type { Ghostlink } from './controller.js';
import type { ClientCapabilities, ClientSnapshot, GhostlinkClient } from './client.js';
import type { DesktopGuestPayment, DesktopPayment } from './desktop-payment-types.js';
import type { AuthSession, ErrorCode } from './types.js';

/** The renderer contract lives in Core so web apps never need to install the native bridge. */
export interface DesktopCapabilities extends ClientCapabilities {
  readonly signIn: 'system-browser';
  readonly directPayments: false;
  /** Null until the native host has supplied a compatible response. */
  readonly protocolVersion: 1 | null;
}

/** Recovery reasons understood by the renderer. Shared code can use Core's ErrorCode. */
export type DesktopErrorCode =
  | 'CONFIGURATION' | 'RANDOM' | 'STORAGE' | 'LOOPBACK' | 'TRANSPORT' | 'INVALID_RESPONSE'
  | 'REJECTED' | 'RATE_LIMITED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'DENIED' | 'CANCELLED'
  | 'EXPIRED' | 'BUSY' | 'ALREADY_SIGNED_IN' | 'ACCOUNT_CHANGED' | 'REVOCATION_PENDING'
  | 'INVALID_ORDER' | 'INVALID_PAYMENT' | 'CLIPBOARD_UNAVAILABLE' | 'LOGIN_LINK_UNAVAILABLE'
  | 'PAYMENT_LINK_UNAVAILABLE' | 'GUEST_UNAVAILABLE' | 'UNAVAILABLE' | 'UNSUPPORTED_PROTOCOL'
  | 'UNSUPPORTED_PAYMENT' | 'SESSION_UNRESOLVED' | 'SIGN_IN_FAILED' | 'PAYMENT_FAILED'
  | 'TAURI_UNAVAILABLE' | 'ELECTRON_UNAVAILABLE';

type Failure = Readonly<{ code: ErrorCode; desktopCode: DesktopErrorCode; message: string }>;

export interface DesktopSnapshot extends ClientSnapshot {
  readonly capabilities: DesktopCapabilities;
  readonly initializationError: Failure | null;
  readonly error: Failure | null;
  /** Public progress only. No URL, authorization code or credential. */
  readonly waiting: Readonly<{ opened: boolean; expiresAt: string }> | null;
  /** Last observed receipts are for display only. Always check entitlement on the server. */
  readonly accountPayment: DesktopPayment | null;
  readonly guestPayment: DesktopGuestPayment | null;
}

type Started<P> = Readonly<{ opened: boolean; payment: P }>;

/** A reactive desktop renderer. Only the native host has access to credentials and private links. */
export interface DesktopController extends GhostlinkClient<DesktopSnapshot> {
  readonly runtime: 'tauri' | 'electron' | 'desktop';
  readonly capabilities: DesktopCapabilities;
  /** Check the host without reading account credentials. Successful negotiation lasts for this attachment. */
  checkCapabilities(): Promise<DesktopCapabilities>;
  /** Start from a user gesture after a ready, signed-out check. Observe snapshot.waiting. */
  login(): Promise<Readonly<AuthSession>>;
  /** Request cancellation. Await the original login for the definitive outcome. */
  cancel(): Promise<void>;
  /** Ask the native host to copy the pending sign-in link on explicit user action. */
  copyLink(): Promise<void>;
  /** Review a merchant order on user action. A browser launch does not establish payment. */
  startPayment(orderId: string): Promise<Started<DesktopPayment>>;
  /** Read an existing account order without prompting the wallet. */
  paymentStatus(orderId: string): Promise<DesktopPayment | null>;
  /** Copy a pending account link only on explicit user action. */
  copyPaymentLink(orderId: string): Promise<void>;
  /** Review a guest order on user action using the native guest credential. */
  startGuestPayment(orderId: string): Promise<Started<DesktopGuestPayment>>;
  /** Read an existing guest order without prompting the wallet. */
  guestPaymentStatus(orderId: string): Promise<DesktopGuestPayment | null>;
  /** Copy a pending guest link only on explicit user action. */
  copyGuestPaymentLink(orderId: string): Promise<void>;
}

/** Select renderer UI by runtime. Web clients built before the runtime field stay on the web path. */
export function isDesktopClient(client: Ghostlink | DesktopController): client is DesktopController {
  return client.runtime === 'tauri' || client.runtime === 'electron' || client.runtime === 'desktop';
}
