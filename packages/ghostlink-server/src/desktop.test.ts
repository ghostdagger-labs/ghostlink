import { afterEach, describe, expect, it } from 'vitest';
import type { AuthChallenge } from '@ghostdagger/ghostlink-core';
import { account, sign } from '../../../tests/fixtures/keys';
import { createGhostlinkServer, type GhostlinkServerConfig } from './server';
import { createSqliteStorage } from './sqlite';

const origin = 'https://login.example';
const clientId = 'ghostlink-desktop';
const clients = [{ clientId, name: 'Ghostlink Desktop' }, { clientId: 'other', name: 'Other App' }];
const redirectUri = 'http://127.0.0.1:51022/callback';
const state = 'ab'.repeat(32);
// RFC 7636 Appendix B
const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const start = { clientId, network: account.network, redirectUri, state, codeChallengeMethod: 'S256', codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' };

const close: (() => void)[] = [];
afterEach(() => { for (const fn of close.splice(0)) fn(); });
function fixture(options: Partial<GhostlinkServerConfig> = {}) {
  const storage = createSqliteStorage(':memory:');
  close.push(() => storage.close?.());
  let now = Date.now();
  const config = { storage, origin, loginUri: origin + '/login', desktop: { clients }, now: () => now, ...options };
  const server = createGhostlinkServer(config);
  const peer = createGhostlinkServer(config);
  async function post(path: string, body: unknown, headers: Record<string, string> = {}, usePeer = false) {
    return (usePeer ? peer : server).handle(new Request(origin + server.prefix + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }));
  }
  async function request(overrides = {}) {
    const res = await post('/desktop/start', { ...start, ...overrides });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.has('set-cookie')).toBe(false);
    const { authorizationUrl, expiresAt } = await res.json();
    expect(authorizationUrl).toMatch(/^https:\/\/login\.example\/desktop#request=[0-9a-f]{64}$/);
    expect(Date.parse(expiresAt)).toBe(now + 300_000);
    return authorizationUrl.split('=')[1] as string;
  }
  async function browser(web = false) {
    const scope: Record<string, string> = web ? {} : { 'X-Ghostlink-Desktop': state };
    const res = await server.handle(new Request(origin + server.prefix + '/session', { headers: scope }));
    const csrf = (await res.json()).csrfToken;
    const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
    let sessionCookie = '';
    const call = (path: string, body: unknown, headers = {}) =>
      post(path, body, { ...(path === '/logout' ? scope : {}), Origin: origin, Cookie: cookie + sessionCookie, 'X-Ghostlink-CSRF': csrf, ...headers });
    const binding = (id?: string) => id ? { 'X-Ghostlink-Desktop': id } : {};
    async function challenge(id?: string) {
      const response = await call('/challenge', account, binding(id));
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).not.toHaveProperty('desktopRequestHash');
      return result as AuthChallenge;
    }
    async function verify(challenge: AuthChallenge, id?: string) {
      const response = await call('/verify', {
        challengeId: challenge.id, message: challenge.message, signature: sign(challenge.message),
      }, binding(id));
      if (response.ok) sessionCookie = '; ' + response.headers.getSetCookie()[0]!.split(';')[0]!;
      return response;
    }
    async function login(id?: string) {
      const result = await verify(await challenge(id), id);
      expect(result.status).toBe(200);
      return (await result.json()).accountId as string;
    }
    const approve = (requestId: string, accountId: string) => call('/desktop/approve', { requestId, accountId });
    return { call, challenge, verify, login, approve, cookies: () => cookie + sessionCookie };
  }
  async function grant() {
    const requestId = await request();
    const b = await browser();
    const accountId = await b.login(requestId);
    const result = await b.approve(requestId, accountId);
    expect(result.status).toBe(200);
    const url = new URL((await result.json()).redirectUri);
    expect(url.searchParams.get('state')).toBe(state);
    expect(url.searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
    expect([...url.searchParams.keys()]).toEqual(['code', 'state']);
    return { b, requestId, accountId, exchange: { code: url.searchParams.get('code'), clientId, codeVerifier, redirectUri } };
  }
  return { server, post, request, browser, grant, advance: (ms: number) => { now += ms; } };
}

describe('hosted desktop authorization', () => {
  it('requires explicit registration, storage and HTTPS even on loopback', async () => {
    const disabled = fixture({ desktop: undefined });
    expect((await disabled.post('/desktop/start', start)).status).toBe(404);
    const b = await disabled.browser(true);
    expect((await b.call('/challenge', account, { 'X-Ghostlink-Desktop': state })).status).toBe(400);
    expect(() => fixture({ desktop: { clients: [] } })).toThrow();
    expect(() => fixture({ desktop: { clients: [...clients, clients[0]!] } })).toThrow();
    expect(() => fixture({ desktop: { clients, approvalPath: '//evil.example' } })).toThrow();
    expect(() => fixture({ origin: 'http://localhost', loginUri: 'http://localhost/login', allowInsecureLocalhost: true })).toThrow(/HTTPS/);
    const custom = createSqliteStorage(':memory:');
    close.push(() => custom.close?.());
    expect(() => fixture({ storage: { ...custom, desktop: undefined } })).toThrow(/desktop storage/);
  });
  it.each([
    'http://localhost:3090/callback', 'http://127.1:3090/callback', 'http://127.0.0.1:80/callback',
    'http://127.0.0.1:65536/callback', 'http://127.0.0.1:4400@evil.example/callback',
    'http://127.0.0.1:4400/wrong', redirectUri + '?next=https://evil.example', redirectUri + '#fragment',
    'https://app.example/callback', 'app://callback', 'http://0.0.0.0:1234/callback',
  ])('rejects unregistered redirect %s', async redirectUri => {
    expect((await fixture().post('/desktop/start', { ...start, redirectUri })).status).toBe(400);
  });
  it('rejects browser credentials, PKCE downgrade, network changes and unregistered clients', async () => {
    const f = fixture({ networks: ['testnet-11'] });
    for (const extra of [{ clientId: 'attacker' }, { clientName: 'Imposter' }, { codeChallengeMethod: 'plain' },
      { codeChallengeMethod: undefined }, { state: '123' }, { network: 'testnet-10' }, { codeChallenge: 'z'.repeat(43) }]) {
      expect((await f.post('/desktop/start', { ...start, ...extra })).status).toBe(400);
    }
    for (const header of ['Origin', 'Sec-Fetch-Site', 'Cookie', 'Authorization']) {
      expect((await f.post('/desktop/start', start, { [header]: origin })).status).toBe(400);
    }
    expect((await f.post('/desktop/start?evil=1', start)).status).toBe(400);
    expect((await f.post('/desktop/start', { ...start, redirectUri: 'http://[::1]:51234/callback' })).status).toBe(200);
  });
  it('protects consent with browser binding, CSRF, fresh proof and exact identity', async () => {
    const f = fixture(), b = await f.browser(), other = await f.browser();
    const requestId = await f.request(), different = await f.request({ state: 'bc'.repeat(32) });
    expect((await f.post('/desktop/start', start)).status).toBe(400);
    const inspect = await b.call('/desktop/inspect', { requestId });
    expect(Object.keys(await inspect.json()).sort()).toEqual(['clientId', 'clientName', 'expiresAt', 'network']);
    expect((await b.call('/desktop/deny', { requestId }, { Origin: 'https://evil.example' })).status).toBe(400);
    expect((await b.call('/desktop/deny', { requestId }, { 'X-Ghostlink-CSRF': '' })).status).toBe(403);
    expect((await b.call('/challenge', { ...account, network: 'testnet-10' }, { 'X-Ghostlink-Desktop': requestId })).status).toBe(400);
    const web = await f.browser(true);
    const accountId = await web.login();
    expect((await web.approve(requestId, accountId)).status).toBe(403);
    expect((await b.approve(requestId, accountId)).status).toBe(401);
    const challenge = await b.challenge(requestId);
    expect((await b.verify(challenge)).status).toBe(403);
    expect((await b.verify(challenge, different)).status).toBe(400);
    expect((await b.verify(challenge, requestId)).status).toBe(200);
    const read = (cookie: string) => f.server.getSession(new Request(origin, { headers: { cookie } }));
    expect(await read(b.cookies())).toBeNull();
    expect(await read(b.cookies().replace('desktop-browser', 'browser').replace('desktop-proof', 'session'))).toBeNull();
    expect(await read(web.cookies() + '; ' + b.cookies())).toMatchObject({ accountId });
    expect((await other.approve(requestId, accountId)).status).toBe(401);
    expect((await b.approve(different, accountId)).status).toBe(401);
    expect((await b.approve(requestId, 'other')).status).toBe(401);
    const results = await Promise.all([b.approve(requestId, accountId), b.approve(requestId, accountId)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
  });
  it('makes denial final even with a pending signature, and rejects stale launch links', async () => {
    const f = fixture(), b = await f.browser(), requestId = await f.request();
    const challenge = await b.challenge(requestId);
    const denial = await b.call('/desktop/deny', { requestId });
    expect(await denial.json()).toEqual({ redirectUri: redirectUri + '?error=access_denied&state=' + state });
    expect((await b.verify(challenge, requestId)).status).toBe(401);
    const expired = await f.request();
    f.advance(300_000);
    expect((await b.call('/desktop/inspect', { requestId: expired })).status).toBe(401);
  });
  it('redeems a code once across instances with the original PKCE verifier, client and exact redirect', async () => {
    const f = fixture();
    const { exchange, accountId, b } = await f.grant();
    for (const wrong of [{ clientId: 'other' }, { codeVerifier: 'z'.repeat(43) }, { redirectUri: redirectUri.replace('51022', '51023') }]) {
      expect((await f.post('/desktop/token', { ...exchange, ...wrong })).status).toBe(401);
    }
    const tokens = await Promise.all([f.post('/desktop/token', exchange), f.post('/desktop/token', exchange, {}, true)]);
    expect(tokens.map(r => r.status).sort()).toEqual([200, 401]);
    const success = tokens.find(r => r.ok)!;
    expect(success.headers.has('set-cookie')).toBe(false);
    const { accessToken, session } = await success.json();
    expect(session.accountId).toBe(accountId);
    expect(accessToken).toMatch(/^[a-f0-9]{64}$/);
    const headers = { Authorization: 'Bearer ' + accessToken };
    const resource = new Request(origin + '/api/private', { headers });
    expect(await f.server.getSession(resource)).toBeNull();
    expect(await f.server.getDesktopSession(resource, 'other')).toBeNull();
    expect(await f.server.getDesktopSession(new Request('https://evil.example/', { headers }), clientId)).toBeNull();
    expect(await f.server.getDesktopSession(resource, clientId)).toMatchObject({ accountId });
    await b.call('/logout', {});
    expect((await f.post('/desktop/session', { clientId }, headers)).status).toBe(200);
    expect((await f.post('/desktop/logout', { clientId }, headers)).status).toBe(200);
    expect((await f.post('/desktop/session', { clientId }, headers)).status).toBe(401);
    expect(await f.server.getDesktopSession(resource, clientId)).toBeNull();
  });
  it.each(['expired', 'logged out', 'rotated'])('refuses exchange when authorization has %s', async scenario => {
    const f = fixture(), { exchange, b } = await f.grant();
    if (scenario === 'expired') f.advance(60_000);
    if (scenario === 'logged out') await b.call('/logout', {});
    if (scenario === 'rotated') await b.login(await f.request({ state: '12'.repeat(32) }));
    expect((await f.post('/desktop/token', exchange)).status).toBe(401);
  });
  it('expires the bearer independently on idle timeout', async () => {
    const f = fixture({ idleTtlMs: 1000 }), { exchange } = await f.grant();
    const { accessToken } = await (await f.post('/desktop/token', exchange)).json();
    f.advance(1000);
    expect((await f.post('/desktop/session', { clientId }, { Authorization: 'Bearer ' + accessToken })).status).toBe(401);
  });
});
