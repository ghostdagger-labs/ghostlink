import type { AuthSession } from '@ghostdagger/ghostlink-core';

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
  'Another operation is already in progress.',
]);

async function call(operation: () => Promise<unknown>) {
  try { return await operation(); }
  catch (error) {
    throw new Error(typeof error === 'string' && messages.has(error) ? error : 'Could not complete the desktop sign-in request.');
  }
}

/** Wrap a trusted, application-owned native bridge. Construction performs no I/O. */
export function createGhostlinkDesktop(transport: DesktopTransport): DesktopClient {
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
  });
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
  });
}
