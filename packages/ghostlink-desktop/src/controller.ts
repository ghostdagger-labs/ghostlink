import type {
  AuthenticationListener, AuthSession, ClientCapabilities, ClientSnapshot, DesktopGuestPayment,
  DesktopPayment, GhostlinkClient,
} from '@ghostdagger/ghostlink-core';
import { createGhostlinkDesktop, fields, type DesktopClient, type DesktopTransport, type DesktopWaiting } from './bridge.js';
import { call, DesktopError } from './errors.js';

/** Native IPC version, independent of the SDK version and the hosted HTTP protocols. */
export const DESKTOP_PROTOCOL_VERSION = 1;

export interface DesktopCapabilities extends ClientCapabilities {
  readonly signIn: 'system-browser';
  readonly directPayments: false;
  /** Null until the native host has supplied a compatible response. */
  readonly protocolVersion: typeof DESKTOP_PROTOCOL_VERSION | null;
}

type Failure = Readonly<Pick<DesktopError, 'code' | 'desktopCode' | 'message'>>;

export interface DesktopSnapshot extends ClientSnapshot {
  readonly capabilities: DesktopCapabilities;
  readonly initializationError: Failure | null;
  readonly error: Failure | null;
  /** Public progress only. No URL, authorization code or credential. */
  readonly waiting: DesktopWaiting | null;
  /** Last observed receipts are for display only. Always check entitlement on the server. */
  readonly accountPayment: DesktopPayment | null;
  readonly guestPayment: DesktopGuestPayment | null;
}

export interface DesktopOptions {
  /** Set false for guest-first checkout. Attachment then checks capabilities without opening the keyring. */
  restoreOnAttach?: boolean;
}

/** Custom native bridge for the reactive client. All IPC responses are validated at runtime. */
export interface VersionedDesktopTransport extends DesktopTransport {
  capabilities(): Promise<unknown>;
}

export interface DesktopController extends GhostlinkClient<DesktopSnapshot>, Omit<DesktopClient, 'restoreSession' | 'logout' | 'login'> {
  readonly runtime: 'tauri' | 'electron' | 'desktop';
  readonly capabilities: DesktopCapabilities;
  /** Check the host without reading account credentials. Successful negotiation lasts for this attachment. */
  checkCapabilities(): Promise<DesktopCapabilities>;
  /** After a ready, signed-out session check, start login from explicit user input. Observe snapshot.waiting. */
  login(): Promise<Readonly<AuthSession>>;
}

const initialCapabilities: DesktopCapabilities = Object.freeze({
  signIn: 'system-browser', directPayments: false, protocolVersion: null, accountPayments: false, guestPayments: false,
});

async function negotiate(transport: DesktopTransport): Promise<DesktopCapabilities> {
  if (typeof transport.capabilities !== 'function') throw new DesktopError('UNSUPPORTED_PROTOCOL');
  const missing = (methods: unknown[]) => methods.some(method => typeof method !== 'function');
  if (missing([transport.login, transport.session, transport.logout, transport.cancel, transport.copyLink])) {
    throw new DesktopError('INVALID_RESPONSE');
  }
  const { protocolVersion, accountPayments, guestPayments } = fields(
    await call(transport.capabilities.bind(transport), 'UNSUPPORTED_PROTOCOL'),
    ['protocolVersion', 'accountPayments', 'guestPayments'],
  );
  if (protocolVersion !== DESKTOP_PROTOCOL_VERSION) throw new DesktopError('UNSUPPORTED_PROTOCOL');
  if (typeof accountPayments !== 'boolean' || typeof guestPayments !== 'boolean' ||
      (accountPayments && missing([transport.startPayment, transport.paymentStatus, transport.copyPaymentLink])) ||
      (guestPayments && missing([transport.startGuestPayment, transport.guestPaymentStatus, transport.copyGuestPaymentLink]))) {
    throw new DesktopError('INVALID_RESPONSE');
  }
  return Object.freeze({ ...initialCapabilities, protocolVersion, accountPayments, guestPayments });
}

const signedOut = { session: null, authentication: 'unauthenticated', accountPayment: null } as const;
const initial: DesktopSnapshot = Object.freeze({
  ...signedOut, initialization: 'idle', initializationError: null, revocationPending: false,
  open: false, busy: false, error: null, waiting: null, guestPayment: null, capabilities: initialCapabilities,
});

type Operation = 'restore' | 'capabilities' | 'login' | 'disconnect' | 'account' | 'guest';

/** Build a reactive client over an application-owned, versioned bridge. Construction is passive. */
export function createDesktopClient(transport: VersionedDesktopTransport, options?: DesktopOptions): DesktopController {
  return controller('desktop', () => transport, options);
}

export function controller(runtime: DesktopController['runtime'], resolve: () => DesktopTransport,
  { restoreOnAttach = true }: DesktopOptions = {}): DesktopController {
  const listeners = new Set<() => void>();
  const authenticated = new Set<AuthenticationListener>();
  let state = initial;
  let host: DesktopClient | undefined;
  let generation = 0;
  let attachments = 0;
  let destroyed = false;
  let active: { kind: Operation; epoch: number; task: Promise<unknown> } | undefined;
  let cancelled = false;
  let accountRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function check(epoch: number) {
    if (destroyed || epoch !== generation) throw new DesktopError('CANCELLED');
  }

  function patch(change: Partial<DesktopSnapshot>) {
    if (destroyed) return;
    state = Object.freeze({ ...state, ...change });
    // UI failures must never turn a completed handoff into a failed request.
    for (const listener of listeners) {
      try { listener(); } catch { /* Do not log application errors or native data. */ }
    }
  }

  // One current host action. A remount waits for any retired action to finish,
  // so a stale callback cannot update or interfere with a new session.
  function run<T>(kind: Operation, start: Partial<DesktopSnapshot>,
    operation: (bridge: DesktopClient, epoch: number) => Promise<T>): Promise<T> {
    if (destroyed) return Promise.reject(new DesktopError('CANCELLED'));
    if (active) {
      // These two reads have fixed result types. Never coalesce user actions or orders.
      if (active.epoch === generation && active.kind === kind && (kind === 'restore' || kind === 'capabilities')) {
        return active.task as Promise<T>;
      }
      return Promise.reject(new DesktopError('BUSY'));
    }
    const epoch = generation;
    let bridge = host;
    if (kind === 'restore' || kind === 'disconnect') accountRequested = true;
    cancelled = false;
    clearTimeout(timer);
    const task = Promise.resolve().then(async () => {
      // An explicit revocation belongs to the native session, even if its UI disappears.
      if (kind !== 'disconnect') check(epoch);
      if (!bridge) {
        const transport = resolve();
        const capabilities = await negotiate(transport);
        bridge = createGhostlinkDesktop(transport);
        if (epoch === generation) {
          host = bridge;
          patch({ capabilities });
        }
      }
      if (kind !== 'disconnect') check(epoch);
      return operation(bridge, epoch);
    }).catch(cause => {
      const error = cause instanceof DesktopError ? cause : new DesktopError('UNAVAILABLE');
      if (epoch !== generation) {
        if (kind === 'disconnect') throw error;
        throw new DesktopError('CANCELLED');
      }
      const { code, desktopCode, message } = error;
      const failure = Object.freeze({ code, desktopCode, message });
      const pending = desktopCode === 'REVOCATION_PENDING';
      const lostAccount = kind === 'account' && state.session && (code === 'UNAUTHENTICATED' || code === 'ACCOUNT_CHANGED');
      if (kind === 'restore' || kind === 'disconnect' || kind === 'login' || pending || lostAccount) {
        patch({ ...signedOut, initialization: 'error', initializationError: failure,
          revocationPending: pending || state.revocationPending, error: kind === 'restore' ? null : failure });
      } else patch({ error: failure });
      throw error;
    }).finally(() => {
      active = undefined;
      if (generation === epoch) {
        patch({ busy: false, waiting: null });
        scheduleExpiry();
        // An existing headless probe can finish after the first account provider mounts.
        if (attachments && restoreOnAttach && !accountRequested && host) initialize();
      } else if (attachments) initialize();
    });
    active = { kind, epoch, task };
    patch({ ...start, busy: true, error: null });
    return task;
  }

  function restoreSession(): Promise<void> {
    return run('restore', { initialization: 'restoring', initializationError: null, accountPayment: null },
      async (bridge, epoch) => {
        const session = await bridge.restoreSession();
        check(epoch);
        patch({ session, authentication: session ? 'authenticated' : 'unauthenticated',
          initialization: 'ready', revocationPending: false });
      });
  }

  function checkCapabilities(): Promise<DesktopCapabilities> {
    if (host) return Promise.resolve(state.capabilities);
    return run('capabilities', {}, async () => state.capabilities);
  }

  function refresh() {
    if (attachments && !active && accountRequested) void restoreSession().catch(() => {});
  }

  function scheduleExpiry() {
    if (!attachments || active || !state.session || state.initialization !== 'ready') return;
    const { expiresAt, idleExpiresAt } = state.session;
    const delay = Math.min(Date.parse(expiresAt), Date.parse(idleExpiresAt)) - Date.now();
    timer = setTimeout(refresh, Math.max(0, Math.min(delay, 2_147_483_647)));
  }

  function initialize() {
    if (!active) void (restoreOnAttach ? restoreSession() : checkCapabilities()).catch(() => {});
  }

  async function cancel() {
    if (active?.kind !== 'login' || cancelled) return;
    cancelled = true;
    // Before the progress event there may not yet be a native request to cancel.
    if (state.waiting && host) await host.cancel();
  }

  function releaseHost() {
    void cancel().catch(() => {});
    generation++;
    clearTimeout(timer);
    accountRequested = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    }
    host = undefined;
    patch({ ...initial, revocationPending: state.revocationPending });
  }

  function attach() {
    check(generation);
    if (typeof window === 'undefined') return () => {};
    if (++attachments === 1) {
      window.addEventListener('focus', refresh);
      window.addEventListener('online', refresh);
      initialize();
    }
    let released = false;
    return () => {
      if (released || destroyed) return;
      released = true;
      if (--attachments === 0) releaseHost();
    };
  }

  async function login() {
    const epoch = generation;
    if (!active && !destroyed) {
      if (state.initialization !== 'ready') throw new DesktopError('SESSION_UNRESOLVED');
      if (state.session) throw new DesktopError('ALREADY_SIGNED_IN');
    }
    const session = await run('login', { authentication: 'authenticating' }, async (bridge, epoch) => {
      if (cancelled) throw new DesktopError('CANCELLED');
      const session = await bridge.login(waiting => {
        if (cancelled || epoch !== generation) void bridge.cancel().catch(() => {});
        else patch({ waiting });
      });
      if (cancelled || epoch !== generation) {
        // The native exchange may have completed just before cancellation reached the host.
        await bridge.logout();
        throw new DesktopError('CANCELLED');
      }
      patch({ session, initialization: 'ready', initializationError: null, authentication: 'authenticated', open: false });
      return session;
    });
    check(epoch);
    for (const listener of [...authenticated]) {
      if (state.session !== session || state.busy || !authenticated.has(listener)) continue;
      try { void Promise.resolve(listener(session)).catch(() => {}); } catch { /* Isolate app callbacks. */ }
    }
    return session;
  }

  function disconnect() {
    return run('disconnect', { ...signedOut, initialization: 'restoring', initializationError: null }, async (bridge, epoch) => {
      await bridge.logout();
      if (epoch === generation) patch({ initialization: 'ready', revocationPending: false, open: false });
    });
  }

  function order<T>(guest: boolean, operation: (bridge: DesktopClient) => Promise<T>,
    receipt?: (result: T) => DesktopPayment | DesktopGuestPayment | null) {
    const clear = guest ? { guestPayment: null } : { accountPayment: null };
    return run(guest ? 'guest' : 'account', receipt ? clear : {}, async (bridge, epoch) => {
      if (!(guest ? state.capabilities.guestPayments : state.capabilities.accountPayments)) {
        throw new DesktopError(guest ? 'GUEST_UNAVAILABLE' : 'UNSUPPORTED_PAYMENT');
      }
      const session = state.session;
      if (!guest && (state.initialization !== 'ready' || !session ||
          Date.parse(session.idleExpiresAt) <= Date.now() || Date.parse(session.expiresAt) <= Date.now())) {
        throw new DesktopError('UNAUTHORIZED');
      }
      const result = await operation(bridge);
      if (receipt) {
        const payment = receipt(result);
        if (payment && 'accountId' in payment && payment.accountId !== session?.accountId) {
          throw new DesktopError('ACCOUNT_CHANGED');
        }
        // Never discard a known order result, even when the UI was unmounted in flight.
        if (generation === epoch) {
          if (payment === null) patch(clear);
          else if ('kind' in payment) patch({ guestPayment: payment });
          else patch({ accountPayment: payment });
        }
      }
      return result;
    });
  }

  return Object.freeze<DesktopController>({
    runtime,
    get capabilities() { return state.capabilities; },
    getSnapshot: () => state,
    subscribe(listener) {
      if (!destroyed) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onAuthenticated(listener) {
      if (!destroyed) authenticated.add(listener);
      return () => authenticated.delete(listener);
    },
    attach, checkCapabilities, restoreSession, login, disconnect, cancel,
    open() { check(generation); patch({ open: true, error: null }); },
    close() { patch({ open: false }); void cancel().catch(() => {}); },
    async copyLink() {
      if (!host || !state.waiting || cancelled) throw new DesktopError('LOGIN_LINK_UNAVAILABLE');
      await host.copyLink();
    },
    startPayment: id => order(false, bridge => bridge.startPayment(id), result => result.payment),
    paymentStatus: id => order(false, bridge => bridge.paymentStatus(id), result => result),
    copyPaymentLink: id => order(false, bridge => bridge.copyPaymentLink(id)),
    startGuestPayment: id => order(true, bridge => bridge.startGuestPayment(id), result => result.payment),
    guestPaymentStatus: id => order(true, bridge => bridge.guestPaymentStatus(id), result => result),
    copyGuestPaymentLink: id => order(true, bridge => bridge.copyGuestPaymentLink(id)),
    destroy() {
      if (destroyed) return;
      attachments = 0;
      listeners.clear();
      authenticated.clear();
      releaseHost();
      destroyed = true;
    },
  });
}
