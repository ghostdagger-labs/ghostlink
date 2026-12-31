import { parseDesktopGuestPayment, type DesktopGuestPayment, parseDesktopPayment, type AuthSession, type DesktopPayment } from '@ghostdagger/ghostlink-core';
export type { DesktopGuestPayment, DesktopPayment, DesktopPaymentVerification } from '@ghostdagger/ghostlink-core';

/** Only the first start for an order can launch a page. Inspect the receipt even when opened is false. */
export interface DesktopPaymentStart<P = DesktopPayment> {
  readonly opened: boolean;
  readonly payment: P;
}

/** Public handoff status. The native host owns the private link and opens the browser. */
export interface DesktopWaiting {
  readonly opened: boolean;
  readonly expiresAt: string;
}

/** Fixed IPC operations. A native host must keep credentials and sign-in links out of its responses. */
export interface DesktopTransport {
  login(onWaiting: (value: unknown) => void): Promise<unknown>;
  session(): Promise<unknown>;
  logout(): Promise<unknown>;
  cancel(): Promise<unknown>;
  copyLink(): Promise<unknown>;
  startPayment?(orderId: string): Promise<unknown>;
  paymentStatus?(orderId: string): Promise<unknown>;
  copyPaymentLink?(orderId: string): Promise<unknown>;
  startGuestPayment?(orderId: string): Promise<unknown>;
  guestPaymentStatus?(orderId: string): Promise<unknown>;
  copyGuestPaymentLink?(orderId: string): Promise<unknown>;
}

/** Framework-neutral UI client. All authentication and credential storage run in the native host. */
export interface DesktopClient {
  /** Start from a user gesture. The optional callback reports browser launch, never a completed login. */
  login(onWaiting?: (status: DesktopWaiting) => void): Promise<Readonly<AuthSession>>;
  /** Ask the host to check the session. Null means signed out. Errors leave the session unresolved. */
  restoreSession(): Promise<Readonly<AuthSession> | null>;
  /** Revoke the desktop grant. Retry via restoreSession() if the server was unreachable. */
  logout(): Promise<void>;
  /** Request cancellation while waiting. Await the original login promise for the definitive result. */
  cancel(): Promise<void>;
  /** Ask the native host to copy only its pending launch link after a user gesture. */
  copyLink(): Promise<void>;
  /** Open the hosted review on user action. The merchant supplies the terms for this order ID. */
  startPayment(orderId: string): Promise<DesktopPaymentStart>;
  /** Read the current order without opening a browser or prompting a wallet. */
  paymentStatus(orderId: string): Promise<DesktopPayment | null>;
  /** Copy an existing pending link on explicit user action. Never creates a new order. */
  copyPaymentLink(orderId: string): Promise<void>;
  /** Guest operations use only the merchant-issued credential held by the host. */
  startGuestPayment(orderId: string): Promise<DesktopPaymentStart<DesktopGuestPayment>>;
  guestPaymentStatus(orderId: string): Promise<DesktopGuestPayment | null>;
  copyGuestPaymentLink(orderId: string): Promise<void>;
}

function invalid(): never { throw new Error('Invalid response from the desktop sign-in service.'); }

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function session(value: unknown): Readonly<AuthSession> {
  const { accountId, address, network, chainId, issuedAt, expiresAt, idleExpiresAt } = fields(value,
    ['accountId', 'address', 'network', 'chainId', 'issuedAt', 'expiresAt', 'idleExpiresAt']);
  if (network !== 'mainnet' && network !== 'testnet-10' && network !== 'testnet-11') invalid();
  const chain = `kaspa:${network}` as const;
  const prefix = network === 'mainnet' ? 'kaspa:' : 'kaspatest:';
  if (typeof address !== 'string' || !address.startsWith(prefix) || !/^[a-z0-9]{61}$/.test(address.slice(prefix.length)) ||
      typeof accountId !== 'string' || accountId !== chain + ':' + address.slice(prefix.length) || chainId !== chain ||
      !timestamp(issuedAt) || !timestamp(expiresAt) || !timestamp(idleExpiresAt) ||
      Date.parse(issuedAt) > Date.now() + 30_000 || Date.parse(idleExpiresAt) <= Date.now() ||
      Date.parse(issuedAt) >= Date.parse(idleExpiresAt) || Date.parse(idleExpiresAt) > Date.parse(expiresAt)) invalid();
  return Object.freeze({ accountId, address, network, chainId: chain, issuedAt, expiresAt, idleExpiresAt });
}

// Allow only known, fixed host messages. Never forward arbitrary IPC errors to app UI or logs.
const messages = new Set([
  'Sign-in was declined in the browser.', 'Sign-in cancelled.', 'Sign-in expired. Start again to get a new link.',
  'Signed out locally. Reconnect to finish revoking the desktop session.',
  'The system credential store is unavailable. Unlock it and try again.',
  'Clipboard unavailable. Open the wallet in your default browser.',
  'Check the HTTPS service, certificate and network connection.',
  'Too many requests. Wait before trying again.', 'Start a new sign-in request.',
  'Another operation is already in progress.',
  'Invalid payment order ID.', 'The payment service returned an invalid response.',
  'This payment link is unavailable. Check the order status.',
]);

async function call(operation: () => Promise<unknown>, fallback = 'Could not complete the desktop sign-in request.') {
  try { return await operation(); }
  catch (error) {
    throw new Error(typeof error === 'string' && messages.has(error) ? error : fallback);
  }
}

/** Wrap a trusted, application-owned native bridge. Construction performs no I/O. */
export function createGhostlinkDesktop(transport: DesktopTransport): DesktopClient {
  type PaymentMethod = 'startPayment' | 'paymentStatus' | 'copyPaymentLink' |
    'startGuestPayment' | 'guestPaymentStatus' | 'copyGuestPaymentLink';
  function paymentCall(operation: PaymentMethod, orderId: string) {
    if (typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(orderId)) throw new Error('Invalid payment order ID.');
    const method = transport[operation];
    if (!method) throw new Error('This desktop host does not support payments.');
    return call(() => method.call(transport, orderId), 'Could not complete the payment request. Check the existing order status.');
  }
  function receipt<P extends DesktopPayment | DesktopGuestPayment>(value: unknown, orderId: string, parse: (input: unknown) => P) {
    const payment = parse(value);
    if (payment.orderId !== orderId) invalid();
    return payment;
  }
  function paymentMethods<P extends DesktopPayment | DesktopGuestPayment>(parse: (input: unknown) => P,
    start: PaymentMethod, status: PaymentMethod, copy: PaymentMethod) {
    return {
      async start(orderId: string) {
        const { opened, payment } = fields(await paymentCall(start, orderId), ['opened', 'payment']);
        const result = receipt(payment, orderId, parse);
        if (typeof opened !== 'boolean' || (opened && result.status !== 'pending')) invalid();
        return Object.freeze({ opened, payment: result });
      },
      async status(orderId: string) {
        const { payment } = fields(await paymentCall(status, orderId), ['payment']);
        return payment === null ? null : receipt(payment, orderId, parse);
      },
      async copy(orderId: string) {
        if (await paymentCall(copy, orderId) != null) invalid();
      },
    };
  }
  const account = paymentMethods(parseDesktopPayment, 'startPayment', 'paymentStatus', 'copyPaymentLink');
  const guest = paymentMethods(parseDesktopGuestPayment, 'startGuestPayment', 'guestPaymentStatus', 'copyGuestPaymentLink');
  async function action(operation: () => Promise<unknown>) {
    if (await call(operation) != null) invalid();
  }
  return Object.freeze({
    async login(onWaiting?: (status: DesktopWaiting) => void) {
      let pending = true;
      let malformed = false;
      try {
        const result = await call(() => transport.login(value => {
          if (!pending) return;
          pending = false;
          try {
            const { opened, expiresAt } = fields(value, ['opened', 'expiresAt']);
            if (typeof opened !== 'boolean' || !timestamp(expiresAt)) invalid();
            onWaiting?.(Object.freeze({ opened, expiresAt }));
          } catch {
            malformed = true;
            void call(() => transport.cancel()).catch(() => {});
          }
        }));
        if (malformed) invalid();
        return session(result);
      } finally { pending = false; }
    },
    async restoreSession() {
      const value = await call(() => transport.session());
      return value === null ? null : session(value);
    },
    logout: () => action(() => transport.logout()),
    cancel: () => action(() => transport.cancel()),
    copyLink: () => action(() => transport.copyLink()),
    startPayment: account.start, paymentStatus: account.status, copyPaymentLink: account.copy,
    startGuestPayment: guest.start, guestPaymentStatus: guest.status, copyGuestPaymentLink: guest.copy,
  });
}

/** Wrap the fixed, context-isolated preload API. No raw Electron IPC is needed in the renderer. */
export function createElectronDesktopClient(): DesktopClient {
  const bridge = typeof window === 'undefined' ? undefined :
    (window as Window & { ghostlinkDesktop?: DesktopTransport }).ghostlinkDesktop;
  if (!bridge || typeof bridge.login !== 'function' || typeof bridge.session !== 'function' ||
    typeof bridge.logout !== 'function' || typeof bridge.copyLink !== 'function' || typeof bridge.cancel !== 'function') {
    throw new Error('Electron desktop bridge unavailable.');
  }
  return createGhostlinkDesktop(bridge);
}

interface TauriCore {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  Channel: new () => { onmessage: (message: unknown) => void };
}

/** Use the example's fixed Tauri v2 commands with app.withGlobalTauri enabled. */
export function createTauriDesktopClient(): DesktopClient {
  const core = typeof window === 'undefined' ? undefined :
    (window as Window & { __TAURI__?: { core?: TauriCore } }).__TAURI__?.core;
  if (typeof core?.invoke !== 'function' || typeof core.Channel !== 'function') throw new Error('Tauri desktop bridge unavailable.');
  return createGhostlinkDesktop({
    login(onWaiting) {
      const progress = new core.Channel();
      progress.onmessage = onWaiting;
      return core.invoke('login', { progress });
    },
    session: () => core.invoke('session'),
    logout: () => core.invoke('logout'),
    cancel: () => core.invoke('cancel_login'),
    copyLink: () => core.invoke('copy_link'),
    startPayment: orderId => core.invoke('start_payment', { orderId }),
    paymentStatus: orderId => core.invoke('payment_status', { orderId }),
    copyPaymentLink: orderId => core.invoke('copy_payment_link', { orderId }),
    startGuestPayment: orderId => core.invoke('start_guest_payment', { orderId }),
    guestPaymentStatus: orderId => core.invoke('guest_payment_status', { orderId }),
    copyGuestPaymentLink: orderId => core.invoke('copy_guest_payment_link', { orderId }),
  });
}
