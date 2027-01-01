import { createDesktopAuthorization, type DesktopConfig } from './desktop.js';
import { token, hash, equal, hexToken } from './tokens.js';
import { PROFILE, NETWORKS, serializeLoginMessage, isNetwork, chainId, GhostlinkError } from '@ghostdagger/ghostlink-core';
import type { Network, AuthSession } from '@ghostdagger/ghostlink-core';
import { validateKaspaAddress, verifyKaspaSignature } from './crypto.js';
import type { GhostlinkStorage, BrowserRecord, ChallengeRecord } from './storage.js';

export { createDesktopGuestCredential, desktopGuestTokenHash, type DesktopGuestOrder, type DesktopGuestResolver } from './guest.js';
export type { DesktopConfig } from './desktop.js';
export type { DesktopPaymentConfig, DesktopOrder } from './desktop-payments.js';
export { createKaspaRestSource, type KaspaRestSourceOptions } from './kaspa-rest.js';
export type { DesktopSettlementPolicy, DesktopObservationWindow, DesktopConfirmationWindow, DesktopVerificationSchedule } from './settlement.js';
export type { DesktopVerificationConfig, DesktopVerificationWorker, DesktopPaymentEntitlement,
  KaspaPaymentSource, KaspaPaymentSnapshot, KaspaPaymentTransaction, ReconciliationResult } from './verification.js';

/** Trusted authentication policy. Origin/network configuration must agree with the browser client. */
export interface GhostlinkServerConfig {
  /** Exact public HTTP(S) origin, including port when present; no path or trailing slash. */
  origin: string;
  /** Absolute same-origin URI included in login messages; no credentials or fragment. */
  loginUri: string;
  /** Persistence adapter. Use createSqliteStorage or createPostgresStorage; its creator owns database/pool shutdown. */
  storage: GhostlinkStorage;
  /** Optional hosted desktop authorization. Omit to keep all desktop endpoints disabled. */
  desktop?: DesktopConfig;
  /** Nonempty allowed network list. Defaults to mainnet, testnet-10, and testnet-11. */
  networks?: readonly Network[];
  /** Authentication route prefix without a trailing slash. Defaults to /auth/ghostlink. */
  prefix?: string;
  /** Permit HTTP only for localhost/loopback development. Defaults to false; public origins require HTTPS. */
  allowInsecureLocalhost?: boolean;
  /** Challenge lifetime in milliseconds. Defaults to 300_000 (5 minutes); must be positive and at most 300_000. */
  challengeTtlMs?: number;
  /** Absolute session lifetime in milliseconds. Defaults to 86_400_000 (24 hours); must be a positive safe integer. */
  sessionTtlMs?: number;
  /** Idle session lifetime in milliseconds. Defaults to 1_800_000 (30 minutes); successful getSession calls refresh it, capped by absolute expiry. */
  idleTtlMs?: number;
  /** Future-issued challenge tolerance in milliseconds. Defaults to 30_000; allowed range is 0–30_000. */
  clockSkewMs?: number;
  /** Clock returning Unix milliseconds. Defaults to Date.now; override for deterministic tests. */
  now?: () => number;
}
/** Request metadata supplied by a trusted server adapter. */
export interface RequestContext { /** Supply only a trusted peer address; never an unvalidated forwarded header. */ ip?: string; }
const rateWindowMs = 60_000;
class RateLimited extends Error {}
function cookies(request: Request): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    const name = part.slice(0, i).trim();
    // Duplicated security cookies are ambiguous and must not be accepted.
    result[name] = name in result ? '' : part.slice(i + 1).trim();
  }
  return result;
}
async function boundedJson(request: Request, limit = 16384): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) throw new GhostlinkError('INVALID_REQUEST', 'Expected application/json.');
  if (Number(request.headers.get('content-length') ?? 0) > limit) throw new GhostlinkError('INVALID_REQUEST', 'Request is too large.');
  const reader = request.body?.getReader(); if (!reader) throw new GhostlinkError('INVALID_REQUEST', 'Missing request body.');
  let bytes = 0; const parts: Uint8Array[] = [];
  while (true) { const next = await reader.read(); if (next.done) break; bytes += next.value.length; if (bytes > limit) { await reader.cancel(); throw new GhostlinkError('INVALID_REQUEST', 'Request is too large.'); } parts.push(next.value); }
  try { const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value as Record<string, unknown>; }
  catch { throw new GhostlinkError('INVALID_REQUEST', 'Invalid JSON request.'); }
}
/** Create Node authentication handlers with cookie sessions, CSRF checks, and signature verification. Validates policy immediately; does not start an HTTP listener or own storage shutdown. */
export function createGhostlinkServer(config: GhostlinkServerConfig) {
  const origin = new URL(config.origin); const uri = new URL(config.loginUri);
  if (origin.origin !== config.origin || uri.origin !== origin.origin || uri.username || uri.password || uri.hash) throw new Error('Configure an exact trusted origin and a same-origin login URI.');
  const insecure = origin.protocol === 'http:' && !!config.allowInsecureLocalhost && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.protocol !== 'https:' && !insecure) throw new Error('HTTPS is required except for explicitly configured loopback development.');
  const prefix = config.prefix ?? '/auth/ghostlink';
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(prefix) || prefix.endsWith('/')) throw new Error('Invalid authentication path prefix.');
  const store = config.storage; const now = config.now ?? Date.now;
  const challengeTtl = config.challengeTtlMs ?? 300_000; const sessionTtl = config.sessionTtlMs ?? 86_400_000;
  const idleTtl = config.idleTtlMs ?? 1_800_000; const skew = config.clockSkewMs ?? 30_000;
  for (const v of [challengeTtl, sessionTtl, idleTtl]) if (!Number.isSafeInteger(v) || v <= 0) throw new Error('Session and challenge durations must be positive integers.');
  if (challengeTtl > 300_000 || !Number.isSafeInteger(skew) || skew < 0 || skew > 30_000) throw new Error('Challenge duration or clock skew exceeds the profile limit.');
  const networks = config.networks ?? NETWORKS;
  if (!networks.length || networks.some(n => !isNetwork(n))) throw new Error('Configure supported Kaspa networks.');
  async function limit(key: string, time: number, maximum: number) {
    if (!await store.consumeRateLimit(key, time, rateWindowMs, maximum)) throw new RateLimited();
  }
  const desktop = config.desktop && createDesktopAuthorization(config.desktop, {
    origin, storage: store.desktop, paymentStorage: store.payments, guestStorage: store.guestPayments, verificationStorage: store.verification,
    idleMs: idleTtl, networks, now,
    // Only verified identities reach this counter. Never key on a caller-supplied
    // order ID or credential. New sessions for the same account share the quota.
    limitNewPayment: (clientId, owner) => limit(`payment-create:${hash(JSON.stringify([origin.origin, clientId, owner]))}`, now(), 12),
  });
  const paymentsEnabled = !!config.desktop?.payments;
  // Only wallet reports can contain up to 10,000 transaction IDs.
  const bodyLimit = (path: string) => paymentsEnabled && path.startsWith(prefix + '/') &&
    path.endsWith('/report') && desktop?.route(path.slice(prefix.length)) === 'browser' ? 768 * 1024 : 16384;
  const webCookies = {
    browser: insecure ? 'ghostlink-browser' : '__Host-ghostlink-browser',
    session: insecure ? 'ghostlink-session' : '__Host-ghostlink-session',
    browserHash: hash,
  };
  // A desktop proof cannot replace a website login or be used on a cookie-only
  // application route, even if the cookie values are copied under other names.
  const proofCookies = {
    browser: '__Host-ghostlink-desktop-browser',
    session: '__Host-ghostlink-desktop-proof',
    browserHash: (value: string) => hash('desktop-browser|' + value),
  };
  const browserTtl = Math.max(604_800_000, sessionTtl);
  function cookie(name: string, value: string, maxAge: number) { return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAge / 1000)}${insecure ? '' : '; Secure'}`; }
  function response(data: unknown, status = 200, setCookies: string[] = []) {
    const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Cookie, Origin' });
    for (const c of setCookies) headers.append('Set-Cookie', c);
    return new Response(JSON.stringify(data), { status, headers });
  }
  function checkOrigin(request: Request) {
    if (new URL(request.url).origin !== origin.origin || request.headers.get('sec-fetch-site') === 'cross-site') throw new GhostlinkError('INVALID_REQUEST', 'Untrusted request origin.');
    const supplied = request.headers.get('origin');
    if ((supplied !== null && supplied !== origin.origin) || (request.method !== 'GET' && supplied !== origin.origin)) throw new GhostlinkError('INVALID_REQUEST', 'Untrusted request origin.');
  }
  async function browserFor(request: Request, names: typeof webCookies) {
    const value = cookies(request)[names.browser];
    return hexToken(value) ? store.getBrowser(names.browserHash(value), now()) : null;
  }
  async function getSession(request: Request): Promise<AuthSession | null> {
    const b = await browserFor(request, webCookies);
    const value = cookies(request)[webCookies.session];
    if (!b || !hexToken(value)) return null;
    return store.getSession(hash(value), b.hash, now(), idleTtl);
  }
  async function desktopBinding(request: Request, network: Network) {
    const id = request.headers.get('x-ghostlink-desktop');
    if (id === null) return undefined;
    if (!desktop) throw new GhostlinkError('INVALID_REQUEST', 'Desktop sign-in is disabled.');
    return desktop.bind(id, network);
  }
  async function handle(request: Request, context: RequestContext = {}): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!path.startsWith(`${prefix}/`)) return response({ error: 'Not found.' }, 404);
      const endpoint = path.slice(prefix.length);
      const route = desktop?.route(endpoint);
      if (!route && !['/session', '/challenge', '/verify', '/logout'].includes(endpoint)) return response({ error: 'Not found.' }, 404);
      if (route && (url.search || url.hash)) return response({ error: 'Unexpected parameters.' }, 400);
      if (route === 'native') {
        // Separate trust boundaries. Native clients never send browser credentials.
        if (!desktop?.isNativeRequest(request)) return response({ error: 'Unexpected browser credentials or origin.' }, 400);
      } else checkOrigin(request);
      if ((endpoint === '/session' && request.method !== 'GET') || (endpoint !== '/session' && request.method !== 'POST')) return response({ error: 'Method not allowed.' }, 405);
      const time = now();
      const peer = hash(context.ip ?? 'shared');
      // Bound merchant lookups even for invalid guest credentials. Reject excess
      // requests before charging the general budget needed for recovery and logout.
      if (endpoint === '/desktop/payments/start' || endpoint === '/desktop/guest-payments/start') {
        await limit(`payment-start:${peer}`, time, 30);
      } else if (endpoint === '/desktop/guest-payments/status') {
        await limit(`guest-status:${peer}`, time, 60);
      }
      await limit(`peer:${peer}`, time, 180);
      await store.prune(time);
      if (route && desktop) {
        await desktop.prune(time);
        if (route === 'native') return response(await desktop.native(endpoint, request, await boundedJson(request)));
      }
      const binding = request.headers.get('x-ghostlink-desktop');
      if (binding !== null && (!desktop || !hexToken(binding))) throw new GhostlinkError('INVALID_REQUEST', 'Invalid desktop binding.');
      const proof = route === 'browser' || binding !== null;
      const names = proof ? proofCookies : webCookies;
      let browser = await browserFor(request, names);
      if (endpoint === '/session') {
        const setCookies: string[] = [];
        // Keep the CSRF binding alive through the approval and receipt window.
        // The separate login proof and payment link still expire within five minutes.
        const windowMs = paymentsEnabled ? 35 * 60_000 : 300_000;
        if (!browser || (proof && browser.expiresAt - time < windowMs)) {
          const value = token(), lifetime = proof ? windowMs * 2 : browserTtl;
          browser = { hash: names.browserHash(value), csrf: token(), expiresAt: time + lifetime };
          await store.putBrowser(browser);
          setCookies.push(cookie(names.browser, value, lifetime));
        }
        const session = proof ? null : await getSession(request);
        return response({ session, csrfToken: browser.csrf }, 200, setCookies);
      }
      const csrf = request.headers.get('x-ghostlink-csrf') ?? '';
      if (!browser || !hexToken(csrf) || !equal(csrf, browser.csrf)) return response({ code: 'UNAUTHENTICATED', error: 'Reload this application before signing in.' }, 403);
      await limit(`browser:${browser.hash}`, time, 30);
      const body = await boundedJson(request, bodyLimit(path));
      if (route === 'browser' && desktop) {
        const value = cookies(request)[names.session];
        const session = endpoint === '/desktop/approve' && hexToken(value)
          ? await store.getSession(hash(value), browser.hash, now(), idleTtl) : null;
        const result = await desktop.browser(endpoint, body, browser.hash, value, session);
        return response(result, 200, endpoint === '/desktop/approve' ? [cookie(names.session, '', 0)] : []);
      }
      if (endpoint === '/logout') { await store.revokeBrowser(browser.hash); return response({ ok: true }, 200, [cookie(names.session, '', 0)]); }
      if (endpoint === '/challenge') {
        if (!isNetwork(body.network) || !networks.includes(body.network) || typeof body.address !== 'string') throw new GhostlinkError('INVALID_REQUEST', 'Unsupported account or network.');
        const a = validateKaspaAddress(body.address, body.network);
        const desktopRequestHash = await desktopBinding(request, body.network);
        const expiresAt = new Date(time + challengeTtl).toISOString();
        const message = serializeLoginMessage({ domain: origin.host, address: a.address, network: body.network, uri: uri.href, nonce: token(), issuedAt: new Date(time).toISOString(), expiresAt });
        const record: ChallengeRecord = { id: token(), profile: PROFILE, message, address: a.address, network: body.network, expiresAt, issuedAt: time, browserHash: browser.hash, desktopRequestHash };
        await store.putChallenge(record);
        const { browserHash: _browser, issuedAt: _issued, desktopRequestHash: _binding, ...challenge } = record;
        return response(challenge);
      }
      if (!hexToken(body.challengeId) || typeof body.message !== 'string' || body.message.length > 2000 || typeof body.signature !== 'string' || !/^[a-f0-9]{128}$/.test(body.signature) || (body.publicKey !== undefined && (typeof body.publicKey !== 'string' || !/^(?:[a-fA-F0-9]{64}|0[23][a-fA-F0-9]{64})$/.test(body.publicKey)))) throw new GhostlinkError('INVALID_REQUEST', 'Invalid verification request.');
      const challenge = await store.getChallenge(body.challengeId, browser.hash);
      if (!challenge || Date.parse(challenge.expiresAt) <= time || challenge.issuedAt > time + skew) throw new GhostlinkError('EXPIRED', 'The challenge expired or was already used. Generate a new message.');
      if (challenge.desktopRequestHash !== await desktopBinding(request, challenge.network)) throw new GhostlinkError('INVALID_REQUEST', 'This login belongs to another request.');
      if (body.message !== challenge.message || !networks.includes(challenge.network)) throw new GhostlinkError('INVALID_SIGNATURE', 'The signed message does not match this login request.');
      if (!verifyKaspaSignature({ address: challenge.address, network: challenge.network, message: challenge.message, signature: body.signature, publicKey: body.publicKey as string | undefined })) throw new GhostlinkError('INVALID_SIGNATURE', 'The signature does not match the signing address and message.');
      const verifiedTime = now(); const value = token();
      const session: AuthSession = { accountId: validateKaspaAddress(challenge.address, challenge.network).accountId, address: challenge.address, network: challenge.network, chainId: chainId(challenge.network), issuedAt: new Date(verifiedTime).toISOString(), expiresAt: new Date(verifiedTime + sessionTtl).toISOString(), idleExpiresAt: new Date(verifiedTime + Math.min(idleTtl, sessionTtl)).toISOString() };
      const committed = await store.commitLogin(challenge.id, browser.hash, verifiedTime, { hash: hash(value), browserHash: browser.hash, lastSeen: verifiedTime, session, receipt: { profile: PROFILE, message: challenge.message, signature: body.signature, publicKey: body.publicKey as string | undefined, desktopRequestHash: challenge.desktopRequestHash } });
      if (!committed) throw new GhostlinkError('EXPIRED', 'The challenge expired or was already used. Generate a new message.');
      return response(session, 200, [cookie(names.session, value, proof ? Math.min(sessionTtl, 300_000) : sessionTtl)]);
    } catch (error) {
      if (error instanceof RateLimited) {
        const result = response({ code: 'SERVER_ERROR', error: 'Too many requests. Wait a minute and try again.' }, 429);
        result.headers.set('Retry-After', String(rateWindowMs / 1000));
        return result;
      }
      if (error instanceof GhostlinkError) return response({ code: error.code, error: error.message },
        error.code === 'INVALID_REQUEST' ? 400 : error.code === 'SERVER_ERROR' ? 503 : 401);
      return response({ code: 'SERVER_ERROR', error: 'The authentication service could not complete this request.' }, 500);
    }
  }
  return {
    /** Handle session/challenge/verify/logout Web requests under prefix. Pass trusted peer metadata for rate limits; returns HTTP failures as Responses. */
    handle,
    /** Maximum accepted JSON bytes for a mounted endpoint, including the configured prefix. */
    bodyLimit,
    /** Read identity from request cookies, returning null if missing/expired. Refreshes idle expiry. Does not enforce application authorization, origin checks, or CSRF for your own routes. */
    getSession,
    /** Look up a native bearer credential for the expected registered client. No browser cookie fallback. */
    async getDesktopSession(request: Request, clientId: string): Promise<AuthSession | null> {
      return desktop ? desktop.getSession(request, clientId) : null;
    },
    /** Trusted reconciliation methods. Schedule reconcileDue() independently of browser and desktop activity. */
    paymentVerification: desktop?.verification?.worker,
    /** Check the caller's current server-side entitlement. Never authorize from a wallet report or a cached UI snapshot. */
    async getDesktopPaymentEntitlement(request: Request, clientId: string, orderId: string) {
      if (!desktop?.verification || typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(orderId)) return null;
      const session = await desktop.getSession(request, clientId);
      if (!session) return null;
      return desktop.verification.entitlement(clientId, orderId, session.accountId, async payment => {
        // An order read may race sign-out or expiry. Confirm ownership again before testing freshness.
        const current = await desktop.getSession(request, clientId);
        if (!current || current.accountId !== payment.accountId || current.network !== payment.network ||
            current.address !== payment.fromAddress) return null;
        return Math.min(Date.parse(current.expiresAt), Date.parse(current.idleExpiresAt));
      });
    },
    /** Check a guest order credential and fresh grant without establishing or reading an account session. */
    async getDesktopGuestPaymentEntitlement(request: Request, clientId: string, orderId: string, network: Network) {
      return desktop ? desktop.guestEntitlement(request, clientId, orderId, network) : null;
    },
    /** Validated public origin used for audience and Host checks. */
    origin: origin.origin,
    /** Authentication route prefix; mount these routes on the same origin as the browser app. */
    prefix,
  };
}
