import { defaultAdapters } from './adapters.js';
import { createAuthClient } from './auth-client.js';
import { createGhostlink } from './controller.js';
import { desktopWalletEligibility } from './desktop-capabilities.js';
import { accountId, isNetwork } from './protocol.js';
import type { Network } from './protocol.js';
import { GhostlinkError } from './types.js';
import type { AuthChallenge, AuthSession, WalletDescriptor } from './types.js';

/** Browser-side, single-use login approval. Display the server-supplied name, network and full verified address before consent. */
export interface DesktopAuthorization {
  /** Registered app and request metadata from the same-origin server. */
  readonly request: Readonly<{ clientId: string; clientName: string; network: Network; expiresAt: string }>;
  /** Refresh injected wallet discovery without opening a prompt. */
  wallets(): readonly WalletDescriptor[];
  /** Request account access and prepare the exact message for review. Does not sign. */
  connect(walletId: string): Promise<Readonly<AuthChallenge>>;
  /** Prompt for a fresh login signature. A browser session alone never approves a desktop request. */
  authenticate(): Promise<Readonly<AuthSession>>;
  /** After separate, explicit consent, return a validated loopback URL for location.replace(). Never log this URL. */
  approve(): Promise<string>;
  /** Decline even while a wallet prompt is pending. Navigate to the returned loopback URL with location.replace(). */
  deny(): Promise<string>;
  /** Cancel unfinished wallet activity and release listeners when leaving the page. */
  destroy(): void;
}

const path = /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
const invalid = () => new GhostlinkError('INVALID_REQUEST', 'Start a new sign-in from your desktop app.');
const unavailable = () => new GhostlinkError('SERVER_ERROR', 'The sign-in service could not complete this request. Start again from your desktop app.');

function consumeFragment(approvalPath: string): string {
  if (typeof window === 'undefined') throw invalid();
  const page = new URL(window.location.href);
  if (page.hash) window.history.replaceState(null, '', page.origin + page.pathname);
  const id = /^#request=([a-f0-9]{64})$/.exec(page.hash)?.[1];
  if (!id || window.top !== window || page.protocol !== 'https:' || page.href !== page.origin + approvalPath + page.hash) throw invalid();
  return id;
}

function callback(value: unknown, approved: boolean): string {
  // Match the wire representation, rejecting URL-parser aliases, extra parameters and encoded paths.
  const match = typeof value === 'string' && /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{3,4})\/callback\?(code=[0-9a-f]{64}|error=access_denied)&state=[0-9a-f]{64}$/.exec(value);
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535 || match[2]!.startsWith('code=') !== approved) throw invalid();
  return match[0];
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) throw unavailable();
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw unavailable();
  return body;
}

/** Consume and immediately erase /desktop#request=… on the top-level HTTPS approval page.
 * Uses same-origin /auth/ghostlink endpoints. No wallet access, signing or consent occurs on load.
 */
export async function openDesktopAuthorization(options: {
  /** Same-origin auth prefix matching the server. Defaults to /auth/ghostlink. */
  baseUrl?: string;
  /** Same-origin hosted page path matching the server. Defaults to /desktop. */
  approvalPath?: string;
} = {}): Promise<DesktopAuthorization> {
  const { baseUrl: base = '/auth/ghostlink', approvalPath = '/desktop' } = options;
  const requestId = consumeFragment(approvalPath);
  if (!path.test(base) || !path.test(approvalPath)) throw invalid();
  const origin = window.location.origin;
  let csrf = '';
  let verificationStarted = false;
  const auth = createAuthClient({
    baseUrl: base,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('X-Ghostlink-Desktop', requestId);
      if (url === base + '/verify') verificationStarted = true;
      const timeout = AbortSignal.timeout(15_000);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const response = await fetch(url, { ...init, headers, mode: 'same-origin', redirect: 'error', signal });
      if (url === base + '/session') {
        const { csrfToken } = await readResponse(response.clone());
        if (typeof csrfToken !== 'string' || !/^[0-9a-f]{64}$/.test(csrfToken)) throw unavailable();
        csrf = csrfToken;
      }
      return response;
    },
  });
  // Bootstrap the shared browser/CSRF binding only. Never restore another tab's login as a desktop grant.
  await auth.session();
  const post = async (action: 'inspect' | 'approve' | 'deny', accountId?: string) => {
    const response = await fetch(base + '/desktop/' + action, {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', 'X-Ghostlink-CSRF': csrf },
      body: JSON.stringify({ requestId, accountId }),
    });
    return readResponse(response);
  };
  const { clientId, clientName, network, expiresAt } = await post('inspect');
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(clientId) ||
      typeof clientName !== 'string' || !clientName.trim() || clientName.length > 100 ||
      !isNetwork(network) || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) ||
      new Date(expiresAt).toISOString() !== expiresAt) throw invalid();
  const request = Object.freeze({ clientId, clientName, network, expiresAt });
  const adapters = defaultAdapters();
  // The controller normally refreshes balances after login. This permission is for identity only.
  for (const adapter of adapters) delete adapter.getBalance;
  const client = createGhostlink({
    app: { name: clientName, url: origin }, network, adapters, rememberWallet: false,
    // A pre-signature cancellation must not log out an existing, unrelated browser session.
    auth: { ...auth, logout: () => verificationStarted ? auth.logout() : Promise.resolve() },
  });
  let finished = false;
  function active() {
    if (finished) throw new GhostlinkError('CANCELLED', 'This desktop sign-in has ended.');
    if (Date.parse(request.expiresAt) <= Date.now()) throw new GhostlinkError('EXPIRED', 'This desktop request expired. Start again from your desktop app.');
  }
  function requireLogin(walletId: string | null) {
    const wallet = adapters.find(wallet => wallet.id === walletId);
    if (!wallet || !desktopWalletEligibility(wallet, request.network, 'login').eligible) {
      throw new GhostlinkError('UNSUPPORTED', 'Choose a supported wallet with sign-in available on this network.');
    }
  }
  active();
  function destroy() {
    finished = true;
    client.destroy();
  }
  return Object.freeze({
    request,
    wallets() {
      active();
      client.refreshWallets();
      return client.getSnapshot().wallets;
    },
    async connect(walletId: string) {
      active();
      requireLogin(walletId);
      await client.connect(walletId);
      active();
      requireLogin(walletId);
      await client.prepareAuthentication();
      active();
      const { challenge } = client.getSnapshot();
      if (!challenge) throw invalid();
      return challenge;
    },
    async authenticate() {
      active();
      const { challenge, walletId } = client.getSnapshot();
      if (!challenge) throw invalid();
      requireLogin(walletId);
      const session = await client.authenticate();
      active();
      if (session.accountId !== accountId(session.address, network)) throw invalid();
      return session;
    },
    async approve() {
      active();
      const { session, walletId, busy } = client.getSnapshot();
      if (busy || !session || session.accountId !== accountId(session.address, network)) throw invalid();
      const current = await adapters.find(wallet => wallet.id === walletId)?.getAccount();
      active();
      if (client.getSnapshot().session !== session || current?.address !== session.address || current.network !== network) {
        throw new GhostlinkError('ACCOUNT_CHANGED', 'Your wallet account or network changed. Start again from your desktop app.');
      }
      destroy();
      return callback((await post('approve', session.accountId)).redirectUri, true);
    },
    async deny() {
      active();
      destroy();
      return callback((await post('deny')).redirectUri, false);
    },
    destroy,
  });
}
