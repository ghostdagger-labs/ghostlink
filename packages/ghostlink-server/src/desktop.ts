import { createHash } from 'node:crypto';
import { GhostlinkError, isNetwork, type AuthSession, type Network } from '@ghostdagger/ghostlink-core';
import type { DesktopGuestPaymentStorage, DesktopStorage, DesktopPaymentStorage, DesktopVerificationStorage } from './storage.js';
import { createDesktopPayments, type DesktopPaymentConfig } from './desktop-payments.js';
import { guestToken, guestDenied } from './guest.js';
import { hash, hexToken, token } from './tokens.js';

/** Public native client registrations. Every client uses the fixed /callback path on an ephemeral loopback port. */
export interface DesktopConfig {
  /** The name shown during consent comes from this registry, never from a launch link. */
  clients: readonly { clientId: string; name: string }[];
  /** Top-level HTTPS page on the configured application origin. Default /desktop. */
  approvalPath?: string;
  /** Optional hosted account or guest payment requests. Disabled unless a trusted resolver is provided. */
  payments?: DesktopPaymentConfig;
}

type Body = Record<string, unknown>;
interface Policy {
  origin: URL;
  storage?: DesktopStorage;
  paymentStorage?: DesktopPaymentStorage;
  guestStorage?: DesktopGuestPaymentStorage;
  verificationStorage?: DesktopVerificationStorage;
  networks: readonly Network[];
  idleMs: number;
  now: () => number;
  limitNewPayment(clientId: string, owner: string): Promise<void>;
}
function invalid(): never {
  throw new GhostlinkError('INVALID_REQUEST', 'Invalid desktop authorization request.');
}
function inactive(): never {
  throw new GhostlinkError('EXPIRED', 'This desktop sign-in is no longer available. Start again from your app.');
}
function unauthorized(): never {
  throw new GhostlinkError('UNAUTHENTICATED', 'Desktop authorization is invalid or expired.');
}
function fields(body: Body, ...names: string[]) {
  if (Object.keys(body).length !== names.length || !names.every(name => Object.hasOwn(body, name))) invalid();
}
// Match the literal callback before URL normalization. No aliases, userinfo, queries,
// alternate IP encodings, arbitrary paths, or untrusted return destinations.
function callback(value: unknown): string {
  if (typeof value !== 'string') invalid();
  const port = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{3,4})\/callback$/.exec(value)?.[1];
  if (!port || Number(port) < 1024 || Number(port) > 65535) invalid();
  return value;
}

export function createDesktopAuthorization(config: DesktopConfig, policy: Policy) {
  const { origin, networks, now, idleMs } = policy;
  if (origin.protocol !== 'https:') throw new Error('Hosted desktop authorization requires HTTPS.');
  if (!policy.storage) throw new Error('Desktop authorization requires desktop storage.');
  const store = policy.storage;
  const page = config.approvalPath ?? '/desktop';
  if (!/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(page)) throw new Error('Invalid desktop approval path.');
  const clients = new Map<string, string>();
  for (const { clientId, name } of config.clients) {
    if (!/^[a-zA-Z0-9._-]{1,96}$/.test(clientId) || clients.has(clientId) || !name.trim() || name.length > 100) {
      throw new Error('Invalid or duplicate desktop client registration.');
    }
    clients.set(clientId, name);
  }
  if (!clients.size) throw new Error('Register at least one desktop client.');
  const payments = config.payments && createDesktopPayments(config.payments, {
    origin, page, clients, networks, now, idleMs, storage: policy.paymentStorage, guestStorage: policy.guestStorage,
    verificationStorage: policy.verificationStorage, limitNewPayment: policy.limitNewPayment,
  });
  // Separate token namespaces, including the issuer even if a store is misconfigured.
  const digest = (kind: 'request' | 'code' | 'access', value: string) => hash(`${origin.origin}|${kind}|${value}`);
  function isNativeRequest(request: Request) {
    return new URL(request.url).origin === origin.origin &&
      !['origin', 'cookie', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest',
        'x-ghostlink-desktop', 'x-ghostlink-csrf'].some(key => request.headers.has(key));
  }
  function access(request: Request) {
    const raw = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    return hexToken(raw) && isNativeRequest(request) ? digest('access', raw) : null;
  }
  async function getSession(request: Request, clientId: string) {
    const key = access(request);
    if (!key || !clients.has(clientId)) return null;
    const session = await store.getSession(key, clientId, now(), idleMs);
    return session && networks.includes(session.network) ? session : null;
  }
  async function pending(id: unknown) {
    if (!hexToken(id)) invalid();
    const intent = await store.getRequest(digest('request', id), now());
    if (!intent || !networks.includes(intent.network) || !clients.has(intent.clientId)) inactive();
    return intent;
  }
  async function native(endpoint: string, request: Request, body: Body) {
    const { clientId } = body;
    if (typeof clientId !== 'string' || !clients.has(clientId)) invalid();
    if (payments?.route(endpoint) === 'native') {
      if (endpoint.startsWith('/desktop/guest-payments/')) {
        const credential = guestToken(request);
        if (!credential || !isNativeRequest(request)) guestDenied();
        return payments.native(endpoint, body, { guestToken: credential });
      }
      const key = access(request);
      const session = await getSession(request, clientId);
      if (!key || !session) unauthorized();
      return payments.native(endpoint, body, { sessionHash: key, session });
    }
    if (endpoint === '/desktop/session' || endpoint === '/desktop/logout') {
      fields(body, 'clientId');
      if (endpoint === '/desktop/session') {
        const session = await getSession(request, clientId);
        if (!session) unauthorized();
        return { session };
      }
      const key = access(request);
      if (!key) unauthorized();
      await store.revokeSession(key, clientId);
      return { ok: true };
    }
    if (request.headers.has('authorization')) invalid();
    const redirectUri = callback(body.redirectUri);
    if (endpoint === '/desktop/start') {
      fields(body, 'clientId', 'network', 'redirectUri', 'state', 'codeChallenge', 'codeChallengeMethod');
      const { network, state, codeChallenge, codeChallengeMethod } = body;
      if (!isNetwork(network) || !networks.includes(network) || !hexToken(state) ||
        codeChallengeMethod !== 'S256' || typeof codeChallenge !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || Buffer.from(codeChallenge, 'base64url').toString('base64url') !== codeChallenge) invalid();
      const id = token(), expiresAt = now() + 300_000;
      if (!await store.putRequest({ hash: digest('request', id), clientId, redirectUri, state, network, codeChallenge, expiresAt })) invalid();
      return { authorizationUrl: `${origin.origin}${page}#request=${id}`, expiresAt: new Date(expiresAt).toISOString() };
    }
    fields(body, 'clientId', 'redirectUri', 'code', 'codeVerifier');
    const { code, codeVerifier } = body;
    if (!hexToken(code) || typeof codeVerifier !== 'string' || !/^[a-zA-Z0-9._~-]{43,128}$/.test(codeVerifier)) invalid();
    const challenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const accessToken = token();
    const session = await store.exchangeCode(digest('code', code), clientId, redirectUri, challenge, digest('access', accessToken), now(), idleMs);
    if (!session || !networks.includes(session.network)) unauthorized();
    return { session, accessToken };
  }
  async function browser(endpoint: string, body: Body, browserHash: string, sessionToken?: string, session?: AuthSession | null) {
    if (payments?.route(endpoint) === 'browser') return payments.browser(endpoint, body, browserHash);
    const approve = endpoint === '/desktop/approve';
    if (approve) fields(body, 'requestId', 'accountId');
    else fields(body, 'requestId');
    const intent = await pending(body.requestId);
    if (endpoint === '/desktop/inspect') {
      return { clientId: intent.clientId, clientName: clients.get(intent.clientId), network: intent.network, expiresAt: new Date(intent.expiresAt).toISOString() };
    }
    const destination = new URL(callback(intent.redirectUri));
    if (approve) {
      if (!hexToken(sessionToken) || !session || session.accountId !== body.accountId || session.network !== intent.network) unauthorized();
      const code = token(), time = now();
      const expires = Math.min(time + 60_000, intent.expiresAt, Date.parse(session.expiresAt));
      if (!await store.approveRequest(intent.hash, browserHash, hash(sessionToken), digest('code', code), expires, time, idleMs)) unauthorized();
      destination.searchParams.set('code', code);
    } else {
      if (!await store.denyRequest(intent.hash, now())) inactive();
      destination.searchParams.set('error', 'access_denied');
    }
    destination.searchParams.set('state', intent.state);
    return { redirectUri: destination.href };
  }
  return {
    route(path: string) {
      if (['/desktop/start', '/desktop/token', '/desktop/session', '/desktop/logout'].includes(path)) return 'native';
      if (['/desktop/inspect', '/desktop/approve', '/desktop/deny'].includes(path)) return 'browser';
      return payments?.route(path);
    },
    async bind(id: string, network: Network) {
      const intent = await pending(id);
      if (intent.network !== network) invalid();
      return intent.hash;
    },
    isNativeRequest, native, browser, getSession, verification: payments?.verification,
    async guestEntitlement(request: Request, clientId: string, orderId: string, network: Network) {
      const credential = guestToken(request);
      const authorizeGuest = payments?.authorizeGuest;
      if (!credential || !payments?.verification || !authorizeGuest || !isNativeRequest(request) ||
        !clients.has(clientId) || !networks.includes(network) || typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(orderId)) return null;
      const authorize = () => authorizeGuest(clientId, orderId, network, { token: credential });
      const guest = await authorize();
      if (!guest) return null;
      // A delayed storage read must not deliver under a revoked or rotated credential.
      const grant = await payments.verification.entitlement(clientId, orderId, guest.owner, async payment => {
        const current = await authorize();
        return current?.canRead(payment) ? current.tokenExpiresAt : null;
      });
      if (!grant || grant.network !== network) return null;
      const { accountId: _privateOwner, ...result } = grant;
      return Object.freeze({ ...result, kind: 'guest' as const });
    },
    prune: (time: number) => store.prune(time),
  };
}
