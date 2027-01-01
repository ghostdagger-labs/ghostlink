import { GhostlinkError, type ErrorCode } from '@ghostdagger/ghostlink-core';

// The host sends a fixed identifier. Every message displayed by the UI is local.
const failures = {
  CONFIGURATION: ['INVALID_REQUEST', 'Check the configured HTTPS origin, client ID and network.'],
  RANDOM: ['UNAVAILABLE', 'Could not create a secure sign-in request.'],
  STORAGE: ['UNAVAILABLE', 'The system credential store is unavailable. Unlock it and try again.'],
  LOOPBACK: ['UNAVAILABLE', 'Could not open the local sign-in callback.'],
  TRANSPORT: ['SERVER_ERROR', 'Check the HTTPS service, certificate and network connection.'],
  INVALID_RESPONSE: ['INVALID_REQUEST', 'Invalid response from the desktop sign-in service.'],
  REJECTED: ['INVALID_REQUEST', 'The service declined the request. Check the app configuration and try again.'],
  RATE_LIMITED: ['SERVER_ERROR', 'Too many requests. Wait before trying again.'],
  UNAUTHORIZED: ['UNAUTHENTICATED', 'The authorization is invalid or expired. Sign in again.'],
  FORBIDDEN: ['UNSUPPORTED', 'The service has not granted access to this resource.'],
  DENIED: ['USER_REJECTED', 'Sign-in was declined in the browser.'],
  CANCELLED: ['CANCELLED', 'Sign-in cancelled.'],
  EXPIRED: ['EXPIRED', 'Sign-in expired. Start again to get a new link.'],
  BUSY: ['BUSY', 'Another operation is already in progress.'],
  ALREADY_SIGNED_IN: ['INVALID_REQUEST', 'A desktop credential already exists. Check your session before signing in again.'],
  ACCOUNT_CHANGED: ['ACCOUNT_CHANGED', 'The order belongs to a different account. Check your session.'],
  REVOCATION_PENDING: ['SERVER_ERROR', 'Signed out locally. Reconnect to finish revoking the desktop session.'],
  INVALID_ORDER: ['INVALID_REQUEST', 'Invalid payment order ID.'],
  INVALID_PAYMENT: ['INVALID_REQUEST', 'The payment service returned an invalid response.'],
  CLIPBOARD_UNAVAILABLE: ['UNAVAILABLE', 'Clipboard unavailable. Open the wallet in your default browser.'],
  LOGIN_LINK_UNAVAILABLE: ['UNAVAILABLE', 'Start a new sign-in request.'],
  PAYMENT_LINK_UNAVAILABLE: ['UNAVAILABLE', 'This payment link is unavailable. Check the order status.'],
  GUEST_UNAVAILABLE: ['UNSUPPORTED', 'Guest checkout is not configured.'],
  UNAVAILABLE: ['UNAVAILABLE', 'The native desktop service is unavailable.'],
  UNSUPPORTED_PROTOCOL: ['UNSUPPORTED', 'Use a matching version of the desktop bridge and native host.'],
  UNSUPPORTED_PAYMENT: ['UNSUPPORTED', 'This desktop host does not support payments.'],
  SESSION_UNRESOLVED: ['UNAUTHENTICATED', 'Check your desktop session before signing in.'],
  SIGN_IN_FAILED: ['SERVER_ERROR', 'Could not complete the desktop sign-in request.'],
  PAYMENT_FAILED: ['SERVER_ERROR', 'Could not complete the payment request. Check the existing order status.'],
  TAURI_UNAVAILABLE: ['UNAVAILABLE', 'Tauri desktop bridge unavailable.'],
  ELECTRON_UNAVAILABLE: ['UNAVAILABLE', 'Electron desktop bridge unavailable.'],
} as const satisfies Record<string, readonly [ErrorCode, string]>;

/** Desktop-specific recovery reason. The inherited code stays within Core's existing ErrorCode union. */
export type DesktopErrorCode = keyof typeof failures;

export class DesktopError extends GhostlinkError {
  constructor(readonly desktopCode: DesktopErrorCode) {
    const [code, message] = failures[desktopCode];
    super(code, message);
    this.name = 'DesktopError';
  }
}

// Old source-preview hosts rejected with a fixed English string. Match exactly,
// including punctuation. Never forward a native exception, stack or nested cause.
const legacy = new Map<string, DesktopErrorCode>(
  (Object.keys(failures) as DesktopErrorCode[]).map(key => [failures[key][1], key]),
);

export async function call(operation: () => Promise<unknown>, fallback: DesktopErrorCode = 'SIGN_IN_FAILED') {
  try { return await operation(); }
  catch (error) {
    if (typeof error === 'string') {
      if (Object.hasOwn(failures, error)) throw new DesktopError(error as DesktopErrorCode);
      const code = legacy.get(error);
      if (code) throw new DesktopError(code);
    }
    throw new DesktopError(fallback);
  }
}
