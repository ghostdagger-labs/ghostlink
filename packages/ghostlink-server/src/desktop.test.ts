import { afterEach, describe, expect, it } from 'vitest';
import type { AuthChallenge } from '@ghostdagger/ghostlink-core';
import { account, keyAccount, sign } from '../../../tests/fixtures/keys';
import type { DesktopVerificationConfig, KaspaPaymentSnapshot } from './verification';
import { createDesktopGuestCredential, desktopGuestTokenHash, createGhostlinkServer, type GhostlinkServerConfig } from './server';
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
  async function post(path: string, body: unknown, headers: Record<string, string> = {}, usePeer = false, ip?: string) {
    return (usePeer ? peer : server).handle(new Request(origin + server.prefix + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), { ip });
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
  function duringNextVerificationRead(change: () => unknown) {
    const verification = config.storage.verification!;
    const load = verification.load;
    verification.load = async (...args) => {
      verification.load = load;
      const row = await load(...args);
      await change();
      return row;
    };
  }
  return { server, post, request, browser, grant, storage: config.storage, duringNextVerificationRead, advance: (ms: number) => { now += ms; } };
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
    for (const header of ['Origin', 'Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest', 'Sec-Fetch-User', 'Cookie', 'Authorization']) {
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

const checkout = '/desktop/payments/';
const terms = { network: account.network, toAddress: account.address, amountSompi: 123456789n };
const order = { clientId, orderId: 'invoice-42' };
async function checkoutFixture(resolveOrder: import('./desktop-payments').DesktopPaymentConfig['resolveOrder'] = () => terms,
  verification?: DesktopVerificationConfig) {
  const f = fixture({ desktop: { clients, payments: { resolveOrder, verification } } });
  async function login() {
    const { exchange, accountId } = await f.grant();
    const result = await f.post('/desktop/token', exchange);
    expect(result.status).toBe(200);
    const headers = { Authorization: 'Bearer ' + (await result.json()).accessToken };
    const native = (action: string, data = order) => f.post(checkout + action, data, headers);
    return { accountId, headers, native };
  }
  const { accountId, headers, native } = await login();
  const b = await f.browser();
  const call = (action: string, data: unknown, overrides = {}) => b.call(checkout + action, data, overrides);
  async function start() {
    const response = await native('start');
    expect(response.status).toBe(200);
    const { payment, authorizationUrl } = await response.json();
    expect(authorizationUrl).toMatch(/^https:\/\/login\.example\/desktop#payment=[a-f0-9]{64}$/);
    const requestId = authorizationUrl.split('=')[1] as string;
    const claim = { requestId, walletId: 'kasware', accountId };
    return { requestId, payment, claim };
  }
  return { ...f, accountId, headers, native, call, start, login };
}

describe('desktop payment entitlements', () => {
  const recipient = keyAccount('2'.padStart(64, '0')).address;
  const other = keyAccount('3'.padStart(64, '0')).address;
  const empty = { network: account.network, blueScore: 100, transactions: [] };
  it('shares the creation limit across sessions and peers before calling the resolver or indexer', async () => {
    let lookups = 0, inspections = 0;
    const f = await checkoutFixture(() => {
      lookups++;
      return { ...terms, toAddress: recipient };
    }, {
      requiredBlueScoreDepth: 10, source: { inspect: async () => {
        if (++inspections > 1) throw new Error('temporary source outage');
        return empty;
      } },
    });
    const { payment } = await f.start();
    const second = await f.login();
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      f.post(checkout + 'start', { ...order, orderId: 'new-' + i }, i % 2 ? f.headers : second.headers,
        i % 2 === 1, '192.0.2.' + (i + 1))));
    expect(results.filter(r => r.status === 503)).toHaveLength(11);
    expect(results.filter(r => r.status === 429)).toHaveLength(5);
    expect([lookups, inspections]).toEqual([12, 12]);
    // A repeated start returns the receipt only. Recovery, status and revocation
    // must still work while this account cannot issue a new order.
    expect(await (await second.native('start')).json()).toEqual({ payment });
    expect(await (await f.native('status')).json()).toEqual({ payment });
    expect((await f.post('/desktop/logout', { clientId }, second.headers)).status).toBe(200);
    expect((await second.native('status')).status).toBe(401);
    expect([lookups, inspections]).toEqual([12, 12]);
    f.advance(60_000);
    expect((await f.native('start', { ...order, orderId: 'retry' })).status).toBe(503);
    expect([lookups, inspections]).toEqual([13, 13]);
  });
  it('fails before issuing a link on source failure, self-payment or reused recipient', async () => {
    let unavailable = true;
    let toAddress = account.address;
    const f = await checkoutFixture(() => ({ ...terms, toAddress }), {
      requiredBlueScoreDepth: 10, source: { inspect: async () => {
        if (unavailable) throw new Error('secret provider details');
        return empty;
      } },
    });
    expect((await f.native('start')).status).toBe(400);
    toAddress = recipient;
    const failure = await f.native('start');
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain('secret');
    expect(await (await f.native('status')).json()).toEqual({ payment: null });
    unavailable = false;
    await f.start();
    expect((await f.native('start', { ...order, orderId: 'invoice-2' })).ok).toBe(false);
  });

  it('authenticates the beneficiary, ignores forged reports and never grants two invoices for one transaction', async () => {
    let evidence: KaspaPaymentSnapshot = empty;
    const f = await checkoutFixture(({ orderId }) => ({ ...terms, toAddress: orderId === order.orderId ? recipient : other }),
      { requiredBlueScoreDepth: 10, source: { inspect: async () => evidence } });
    const worker = f.server.paymentVerification!;
    const grant = (headers = f.headers, client = clientId, id = order.orderId) =>
      f.server.getDesktopPaymentEntitlement(new Request(origin + '/api/order', { headers }), client, id);
    const { claim, payment } = await f.start();
    expect(payment.verification).toMatchObject({ status: 'pending', grantedAt: null, checkedAt: null });
    const { reportToken } = await (await f.call('claim', claim)).json();
    const report = { reportToken, status: 'submitted', transactionIds: ['f'.repeat(64)] };
    expect((await f.call('report', { ...report, verification: { status: 'confirmed' } })).status).toBe(400);
    expect((await f.call('report', report)).status).toBe(200);
    expect(await worker.reconcileDue()).toMatchObject([{ newlyGranted: false, verification: { status: 'pending' } }]);
    expect(await grant()).toBeNull();
    const second = { ...order, orderId: 'invoice-2' };
    const { authorizationUrl } = await (await f.native('start', second)).json();
    expect((await f.call('claim', { ...claim, requestId: authorizationUrl.split('=')[1] })).status).toBe(200);
    const transactionId = 'a'.repeat(64);
    evidence = { ...empty, blueScore: 120, transactions: [{
      transactionId, accepted: true, acceptingBlockHash: 'b'.repeat(64), acceptingBlockBlueScore: 110,
      acceptingBlockTime: Date.parse(payment.createdAt),
      outputs: [recipient, other].map(address => ({ address, amountSompi: terms.amountSompi })),
    }] };
    expect((await worker.reconcile(clientId, order.orderId))?.newlyGranted).toBe(true);
    expect(await worker.reconcile(clientId, second.orderId)).toMatchObject({ newlyGranted: false, verification: { status: 'conflict' } });
    expect(await (await f.native('status')).json()).toMatchObject({ payment: {
      status: report.status, transactionIds: report.transactionIds, verification: { status: 'confirmed', transactionId },
    } });
    expect(await grant()).toMatchObject({ ...order, transactionId, accountId: f.accountId });
    expect(await grant({ Authorization: 'Bearer invalid' })).toBeNull();
    expect(await grant(f.headers, 'other')).toBeNull();
    expect(await grant(f.headers, clientId, second.orderId)).toBeNull();
    // A second session for this account is revoked after the account check,
    // while its entitlement read is waiting on storage.
    const another = await f.login();
    f.duringNextVerificationRead(() => f.post('/desktop/logout', { clientId }, another.headers, true));
    expect(await grant(another.headers)).toBeNull();
    expect(await grant()).toMatchObject({ ...order, accountId: f.accountId });
    f.advance(60_000);
    expect(await grant()).toBeNull();
    expect(await (await f.native('status')).json()).toMatchObject({ payment: { verification: { status: 'unavailable' } } });
  });
});

describe('hosted desktop payment authorization', () => {
  it('requires explicit policy, authenticated native credentials and an exact order reference', async () => {
    const disabled = fixture();
    expect((await disabled.post(checkout + 'start', order)).status).toBe(404);
    expect((await disabled.post(checkout + 'claim', {})).status).toBe(404);
    const storage = createSqliteStorage(':memory:');
    close.push(() => storage.close?.());
    expect(() => fixture({ storage: { ...storage, payments: undefined },
      desktop: { clients, payments: { resolveOrder: () => terms } } })).toThrow(/payment storage/);
    const f = await checkoutFixture(() => { throw new Error('must not reach the resolver'); });
    for (const endpoint of ['start', 'status']) {
      expect((await f.post(checkout + endpoint, order)).status).toBe(401);
      expect((await f.post(checkout + endpoint, order, { ...f.headers, Origin: origin })).status).toBe(400);
      expect((await f.native(endpoint, { ...order, clientId: 'other' })).status).toBe(401);
    }
    for (const extra of [{ amountSompi: '1' }, { toAddress: account.address }, { network: 'mainnet' },
      { orderId: '' }, { orderId: 7 }, { orderId: '../invoice' }, { orderId: 'a'.repeat(97) }]) {
      expect((await f.post(checkout + 'start', { ...order, ...extra }, f.headers)).status).toBe(400);
    }
    expect(await (await f.native('status')).json()).toEqual({ payment: null });
  });

  it.each([
    { amountSompi: '1' }, { amountSompi: 0n }, { amountSompi: 2870000000000000001n },
    { priorityFeeSompi: 100n }, { toAddress: account.address + 'q' }, { network: 'testnet-10' }, { expiresAt: NaN },
  ])('fails closed on malformed order terms %#', async override => {
    const f = await checkoutFixture(() => ({ ...terms, ...override } as typeof terms));
    expect((await f.native('start')).status).toBe(400);
    expect(await (await f.native('status')).json()).toEqual({ payment: null });
  });

  it('issues a single immutable link and never trusts browser prices, identities or receipts', async () => {
    let amount = terms.amountSompi;
    const f = await checkoutFixture(input => {
      expect(input).toMatchObject({ ...order, session: { address: account.address, network: account.network } });
      expect(Object.isFrozen(input.session)).toBe(true);
      return { ...terms, amountSompi: amount };
    });
    const results = await Promise.all([f.native('start'), f.native('start')]);
    const data = await Promise.all(results.map(r => r.json()));
    expect(data.filter(d => d.authorizationUrl)).toHaveLength(1);
    expect(data[0].payment).toEqual(data[1].payment);
    const { payment, authorizationUrl } = data.find(d => d.authorizationUrl);
    const requestId = authorizationUrl.split('=')[1];
    amount = 9n;
    expect(await (await f.native('start')).json()).toEqual({ payment });
    expect(payment).toMatchObject({ ...order, status: 'pending', walletId: null, transactionIds: [], amountSompi: '123456789' });
    expect((await f.call('inspect', { requestId }, { Origin: 'https://bad.example' })).status).toBe(400);
    expect((await f.call('inspect', { requestId }, { 'X-Ghostlink-CSRF': '' })).status).toBe(403);
    expect(await (await f.call('inspect', { requestId })).json()).toEqual({ clientName: clients[0]!.name, payment });
    const claim = { requestId, accountId: f.accountId, walletId: 'kasware' };
    for (const override of [{ accountId: 'other' }, { walletId: 'kasten' }, { walletId: 'malicious' }, { amountSompi: '1' }]) {
      expect((await f.call('claim', { ...claim, ...override })).status).toBe(400);
    }
    const claims = await Promise.all([f.call('claim', claim), f.call('claim', claim)]);
    expect(claims.map(r => r.status).sort()).toEqual([200, 401]);
    const { reportToken } = await claims.find(r => r.ok)!.json();
    expect(reportToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await f.call('deny', { requestId })).status).toBe(401);
    expect((await f.call('inspect', { requestId })).status).toBe(401);
    expect(await (await f.native('start')).json()).toEqual({ payment: { ...payment, status: 'unknown', walletId: 'kasware' } });
    const report = { reportToken, status: 'submitted', transactionIds: ['a'.repeat(64), 'b'.repeat(64)] };
    const alien = await f.browser();
    expect((await alien.call(checkout + 'report', report)).status).toBe(401);
    for (const override of [{ status: 'confirmed' }, { status: 'rejected' }, { status: 'unknown' }, { orderId: 'other' },
      { transactionIds: [] }, { transactionIds: ['bad'] }, { transactionIds: ['a'.repeat(64), 'A'.repeat(64)] }]) {
      expect((await f.call('report', { ...report, ...override })).status).toBe(400);
    }
    expect((await f.call('report', report)).status).toBe(200);
    expect((await f.call('report', report)).status).toBe(401);
    const submitted = { ...payment, walletId: 'kasware', status: 'submitted', transactionIds: report.transactionIds };
    expect(await (await f.native('status')).json()).toEqual({ payment: submitted });
    expect(await (await f.native('start')).json()).toEqual({ payment: submitted });
  });

  it.each(['denied', 'expired', 'revoked'])('blocks an order after it is %s', async scenario => {
    const f = await checkoutFixture();
    const { requestId, claim } = await f.start();
    if (scenario === 'denied') expect((await f.call('deny', { requestId })).status).toBe(200);
    if (scenario === 'expired') f.advance(300_000);
    if (scenario === 'revoked') await f.post('/desktop/logout', { clientId }, f.headers);
    expect((await f.call('claim', claim)).status).toBe(401);
    const fresh = await f.login();
    const result = await (await fresh.native('start')).json();
    expect(Object.keys(result)).toEqual(['payment']);
    expect(result.payment.status).toBe(scenario === 'denied' ? 'denied' : 'expired');
  });

  it('can record every ID after desktop logout and intent expiry without reopening a payment', async () => {
    const f = await checkoutFixture();
    const { claim } = await f.start();
    const { reportToken } = await (await f.call('claim', claim)).json();
    await f.post('/desktop/logout', { clientId }, f.headers);
    f.advance(29 * 60_000);
    const transactionIds = Array.from({ length: 10_000 }, (_, i) => i.toString(16).padStart(64, '0'));
    const report = { reportToken, status: 'submitted', transactionIds };
    expect((await f.call('report', report)).status).toBe(200);
    expect((await f.native('status')).status).toBe(401);
    const fresh = await f.login();
    expect((await (await fresh.native('status')).json()).payment.transactionIds).toEqual(transactionIds);
  });

  it('keeps a lost handoff unknown past its report window without retry', async () => {
    const f = await checkoutFixture();
    const { claim } = await f.start();
    const { reportToken } = await (await f.call('claim', claim)).json();
    f.advance(30 * 60_000);
    expect((await f.call('report', { reportToken, status: 'rejected', transactionIds: [] })).status).toBe(401);
    const fresh = await f.login();
    const result = await (await fresh.native('start')).json();
    expect(Object.keys(result)).toEqual(['payment']);
    expect(result.payment.status).toBe('unknown');
  });

  it('respects the merchant deadline and rejects orders the merchant did not authorize', async () => {
    const deadline = Date.now() + 60_000;
    const f = await checkoutFixture(input => input.orderId === order.orderId ? { ...terms, expiresAt: deadline } : null);
    expect((await f.native('start', { ...order, orderId: 'ineligible' })).status).toBe(401);
    const { payment, claim } = await f.start();
    expect(Date.parse(payment.expiresAt)).toBe(deadline);
    f.advance(60_000);
    expect((await f.call('claim', claim)).status).toBe(401);
    expect((await (await f.native('start')).json()).payment.status).toBe('expired');
  });
});

describe('merchant-authorized guest checkout', () => {
  const path = '/desktop/guest-payments/';
  const request = { ...order, network: account.network };
  const guest = createDesktopGuestCredential();
  const headers = { Authorization: 'Ghostlink-Guest ' + guest.token };
  const recipient = keyAccount('2'.padStart(64, '0')).address;
  it('limits guest lookups before resolving unknown credentials while reserving capacity for recovery', async () => {
    let lookups = 0;
    const f = fixture({ desktop: { clients, payments: {
      resolveOrder: () => terms,
      resolveGuestOrder: () => { lookups++; return null; },
    } } });
    const query = (action: string, i: number, ip = '192.0.2.1') => f.post(path + action, { ...request, orderId: 'id-' + i },
      { Authorization: 'Ghostlink-Guest ' + i.toString(16).padStart(64, '0'), 'X-Forwarded-For': '192.0.2.' + i },
      i % 2 === 1, ip);
    const batch = async (action: string, count: number) =>
      Promise.all(Array.from({ length: count }, (_, i) => query(action, i)));
    const starts = await batch('start', 190);
    expect(starts.filter(r => r.status === 401)).toHaveLength(30);
    expect(starts.filter(r => r.status === 429)).toHaveLength(160);
    expect(lookups).toBe(30);
    const limited = await f.post(checkout + 'start', order, {}, false, '192.0.2.1');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(await limited.json()).toEqual({ code: 'SERVER_ERROR', error: 'Too many requests. Wait a minute and try again.' });
    const statuses = await batch('status', 61);
    expect(statuses.filter(r => r.status === 401)).toHaveLength(60);
    expect(statuses.filter(r => r.status === 429)).toHaveLength(1);
    expect(lookups).toBe(90);
    expect((await query('start', 0, '192.0.2.2')).status).toBe(401);
    f.advance(60_000);
    expect((await query('start', 0)).status).toBe(401);
    expect(lookups).toBe(92);
  });
  function setup() {
    let active = true;
    let tokenHash = guest.tokenHash;
    let originalTokenHash: string | undefined;
    let amountSompi = terms.amountSompi;
    let duringInspection: (() => void) | undefined;
    const tokenExpiresAt = Date.now() + 120_000;
    let snapshot: KaspaPaymentSnapshot = { network: request.network, blueScore: 100, transactions: [] };
    const f = fixture({ desktop: { clients, payments: {
      resolveOrder: () => terms,
      resolveGuestOrder: input => {
        expect(Object.keys(input).sort()).toEqual(['clientId', 'network', 'orderId']);
        return active && input.orderId === order.orderId && input.clientId === clientId
          ? { ...terms, toAddress: recipient, amountSompi, tokenHash, tokenExpiresAt, originalTokenHash } : null;
      },
      verification: { source: { inspect: async () => { duringInspection?.(); return snapshot; } }, requiredBlueScoreDepth: 10 },
    } } });
    const native = (action: string, data: unknown = request, auth: Record<string, string> = headers, peer = false) =>
      f.post(path + action, data, auth, peer);
    const grant = (auth: Record<string, string> = headers) => f.server.getDesktopGuestPaymentEntitlement(
      new Request(origin + '/api/guest', { headers: auth }), clientId, order.orderId, request.network);
    async function launch() {
      const res = await native('start');
      expect(res.status).toBe(200);
      const { payment, authorizationUrl } = await res.json();
      expect(authorizationUrl).toMatch(/^https:\/\/login\.example\/desktop#guest=[a-f0-9]{64}$/);
      const requestId = authorizationUrl.split('=')[1];
      expect(requestId).not.toBe(guest.token);
      return { payment, requestId, claim: { requestId, walletId: 'kasware' } };
    }
    return { ...f, native, launch, guestGrant: grant, disable: () => { active = false; },
      replace: () => { tokenHash = createDesktopGuestCredential().tokenHash; },
      recover(original = guest.tokenHash) {
        const next = createDesktopGuestCredential();
        tokenHash = next.tokenHash;
        originalTokenHash = original;
        return { Authorization: 'Ghostlink-Guest ' + next.token };
      },
      reviseAmount() { amountSompi++; },
      onInspect(change: () => void) { duringInspection = change; },
      settle(at: string) {
        snapshot = { network: request.network, blueScore: 120, transactions: [{
          transactionId: 'e'.repeat(64), acceptingBlockHash: 'd'.repeat(64), acceptingBlockBlueScore: 110,
          accepted: true, acceptingBlockTime: Date.parse(at), outputs: [{ address: recipient, amountSompi: terms.amountSompi }],
        }] };
      },
    };
  }

  it('requires opt-in, a scoped merchant credential, fixed network and a strictly native caller', async () => {
    const disabled = fixture({ desktop: { clients, payments: { resolveOrder: () => terms } } });
    expect((await disabled.post(path + 'start', request, headers)).status).toBe(404);
    const only = fixture({ desktop: { clients, payments: { resolveGuestOrder: () => null } } });
    expect((await only.post(checkout + 'start', order, headers)).status).toBe(404);
    expect(only.server.bodyLimit(only.server.prefix + path + 'report')).toBe(768 * 1024);
    expect(only.server.bodyLimit(only.server.prefix + checkout + 'report')).toBe(16384);
    expect(desktopGuestTokenHash(guest.token)).toBe(guest.tokenHash);
    expect(() => desktopGuestTokenHash('short')).toThrow();
    const f = setup();
    for (const Authorization of ['', 'Ghostlink-Guest short', 'Bearer ' + guest.token, headers.Authorization + ', bad',
      'Ghostlink-Guest ' + guest.tokenHash, 'Ghostlink-Guest ' + 'f'.repeat(64)]) {
      expect((await f.native('start', request, { Authorization })).status).toBe(401);
    }
    for (const key of ['Origin', 'Cookie', 'Sec-Fetch-Site', 'Sec-Fetch-Dest', 'X-Ghostlink-CSRF']) {
      expect((await f.native('start', request, { ...headers, [key]: origin })).status).toBe(400);
    }
    for (const change of [{ clientId: 'other' }, { orderId: 'invoice-43' }, { network: 'testnet-10' },
      { network: 'bad' }, { fromAddress: account.address }, { amountSompi: '42' }, { guestToken: guest.token }]) {
      expect((await f.native('start', { ...request, ...change })).ok).toBe(false);
    }
    expect(await (await f.native('status')).json()).toEqual({ payment: null });
    expect((await f.post('/desktop/session', { clientId }, headers)).status).toBe(401);
    expect((await f.post(checkout + 'start', order, headers)).status).toBe(401);
    expect(await f.server.getDesktopSession(new Request(origin, { headers }), clientId)).toBeNull();
    expect(await f.guestGrant()).toBeNull();
  });

  it('never grants identity or leaks capabilities, and isolates browser claims, reports and confirmed grants', async () => {
    const f = setup();
    const { payment, requestId, claim } = await f.launch();
    expect(payment).toMatchObject({ kind: 'guest', ...request, status: 'pending', toAddress: recipient });
    expect(Object.keys(payment)).not.toContain('accountId');
    expect(Object.keys(payment)).not.toContain('fromAddress');
    expect(JSON.stringify(payment)).not.toMatch(/guest:|token/i);
    expect(JSON.stringify(payment)).not.toContain(guest.tokenHash);
    expect(await (await f.native('start', request, headers, true)).json()).toEqual({ payment });
    const b = await f.browser();
    expect((await b.call(checkout + 'inspect', { requestId })).status).toBe(401);
    expect((await b.call('/desktop/inspect', { requestId })).status).toBe(401);
    expect((await b.call(path + 'inspect', { requestId }, { 'X-Ghostlink-CSRF': '' })).status).toBe(403);
    expect((await b.call(path + 'inspect', { requestId }, { Origin: 'https://elsewhere.example' })).status).toBe(400);
    expect((await (await b.call(path + 'inspect', { requestId })).json()).payment).toMatchObject({ kind: 'guest' });
    for (const extra of [{ accountId: 'guest' }, { walletId: 'kcc-12' }, { walletId: 'kasten' }]) {
      expect((await b.call(path + 'claim', { ...claim, ...extra })).status).toBe(400);
    }
    const claims = await Promise.all([b.call(path + 'claim', claim), b.call(path + 'claim', claim)]);
    expect(claims.map(r => r.status).sort()).toEqual([200, 401]);
    const { reportToken } = await claims.find(r => r.ok)!.json();
    const report = { reportToken, status: 'submitted', transactionIds: ['f'.repeat(64)] };
    expect((await b.call(checkout + 'report', report)).status).toBe(401);
    expect((await (await f.browser()).call(path + 'report', report)).status).toBe(401);
    expect((await b.call(path + 'report', report)).status).toBe(200);
    expect((await b.call(path + 'report', report)).status).toBe(401);
    expect(await f.guestGrant()).toBeNull();
    f.settle(payment.createdAt);
    expect(await f.server.paymentVerification!.reconcileDue()).toMatchObject([{ newlyGranted: true }]);
    const grant = await f.guestGrant();
    expect(grant).toMatchObject({ kind: 'guest', ...request, transactionId: 'e'.repeat(64) });
    expect(grant).not.toHaveProperty('accountId');
    expect(JSON.stringify(grant)).not.toContain('guest:');
    expect(await f.server.getDesktopPaymentEntitlement(new Request(origin, { headers }), clientId, order.orderId)).toBeNull();
    const { exchange } = await f.grant();
    const signed = { Authorization: 'Bearer ' + (await (await f.post('/desktop/token', exchange)).json()).accessToken };
    expect(await f.guestGrant(signed)).toBeNull();
    expect(await f.server.getDesktopPaymentEntitlement(new Request(origin, { headers: signed }), clientId, order.orderId)).toBeNull();
    expect(await (await f.post(checkout + 'status', order, signed)).json()).toEqual({ payment: null });
    expect(await f.guestGrant()).toEqual(grant);
    f.disable();
    expect(await f.guestGrant()).toBeNull();
    expect((await f.native('status')).status).toBe(401);
  });

  it('recovers a claimed receipt and the same verified grant with a merchant-issued replacement credential', async () => {
    const f = setup(), b = await f.browser();
    const { claim, payment } = await f.launch();
    const { reportToken } = await (await b.call(path + 'claim', claim)).json();
    const replacement = f.recover();
    expect((await f.native('status')).status).toBe(401);
    expect(await f.guestGrant(replacement)).toBeNull();
    // Lost reports stay unknown. Recovery can only read the original order.
    const unknown = { payment: { ...payment, status: 'unknown', walletId: 'kasware' } };
    expect(await (await f.native('start', request, replacement, true)).json()).toEqual(unknown);
    expect(await (await f.native('status', request, replacement)).json()).toEqual(unknown);
    // Rotation cannot undo a wallet prompt. The original reporting browser can
    // finish its single report, and independent verification still decides access.
    expect((await b.call(path + 'report', { reportToken, status: 'submitted', transactionIds: ['e'.repeat(64)] })).status).toBe(200);
    expect(await f.guestGrant(replacement)).toBeNull();
    f.settle(payment.createdAt);
    await f.server.paymentVerification!.reconcileDue();
    const grant = await f.guestGrant(replacement);
    expect(grant).toMatchObject({ kind: 'guest', transactionId: 'e'.repeat(64), ...request });
    expect(await f.guestGrant()).toBeNull();
    expect(JSON.stringify(grant)).not.toMatch(/guest:|token/i);
    const next = f.recover();
    expect(await f.guestGrant(replacement)).toBeNull();
    expect(await f.guestGrant(next)).toEqual(grant);
    const read = await (await f.native('start', request, next)).json();
    expect(Object.keys(read)).toEqual(['payment']);
    expect(read.payment).toMatchObject({ status: 'submitted', verification: { status: 'confirmed' } });
    expect(JSON.stringify(read)).not.toMatch(/guest:|token/i);
    f.reviseAmount();
    expect(await f.guestGrant(next)).toBeNull();
    expect((await f.native('status', request, next)).status).toBe(401);
  });

  it('does not issue an order or reopen a pending browser authorization with a recovery credential', async () => {
    const fresh = setup();
    expect((await fresh.native('start', request, fresh.recover())).status).toBe(401);
    const f = setup(), b = await f.browser();
    const { requestId, claim } = await f.launch();
    const replacement = f.recover();
    expect((await f.native('start', request, replacement)).status).toBe(401);
    expect((await f.native('status', request, replacement)).status).toBe(401);
    expect((await b.call(path + 'inspect', { requestId })).status).toBe(401);
    expect((await b.call(path + 'claim', claim)).status).toBe(401);
    expect((await b.call(path + 'deny', { requestId })).status).toBe(401);
    expect(await f.server.paymentVerification!.reconcileDue()).toEqual([]);
  });

  it('rejects an untrusted or mismatched recovery binding and allows a correctly bound terminal receipt', async () => {
    const f = setup(), b = await f.browser();
    const { requestId } = await f.launch();
    expect((await b.call(path + 'deny', { requestId })).status).toBe(200);
    expect((await f.native('status', { ...request, originalTokenHash: guest.tokenHash })).status).toBe(400);
    for (const digest of ['invalid', 'f'.repeat(64)]) {
      const replacement = f.recover(digest);
      expect((await f.native('status', request, replacement)).status).toBe(401);
      expect((await f.native('start', request, replacement)).status).toBe(401);
    }
    const replacement = f.recover();
    expect(await (await f.native('status', request, replacement)).json()).toMatchObject({ payment: { status: 'denied' } });
    f.advance(120_000);
    expect((await f.native('status', request, replacement)).status).toBe(401);
  });

  it('withholds a handoff on rotation during the claim write and keeps the claim single-use', async () => {
    const f = setup(), b = await f.browser();
    const { claim } = await f.launch();
    const store = f.storage.guestPayments!;
    const save = store.claim;
    store.claim = async (...args) => {
      const committed = await save(...args);
      f.recover();
      return committed;
    };
    const response = await b.call(path + 'claim', claim);
    expect(response.status).toBe(401);
    expect(await response.json()).not.toHaveProperty('reportToken');
    expect((await b.call(path + 'claim', claim)).status).toBe(401);
    const receipt = await (await f.native('start', request, f.recover())).json();
    expect(Object.keys(receipt)).toEqual(['payment']);
    expect(receipt.payment.status).toBe('unknown');
  });

  it('rechecks the guest owner after preflight and after delayed receipt and entitlement reads', async () => {
    const pending = setup();
    pending.onInspect(() => pending.recover());
    expect((await pending.native('start')).status).toBe(401);
    const f = setup(), b = await f.browser();
    const { claim, payment } = await f.launch();
    expect((await b.call(path + 'claim', claim)).status).toBe(200);
    f.settle(payment.createdAt);
    await f.server.paymentVerification!.reconcileDue();
    expect(await f.guestGrant()).not.toBeNull();
    f.duringNextVerificationRead(() => f.recover());
    expect((await f.native('status')).status).toBe(401);
    const replacement = f.recover();
    expect(await f.guestGrant(replacement)).not.toBeNull();
    f.duringNextVerificationRead(f.disable);
    expect(await f.guestGrant(replacement)).toBeNull();
  });

  it.each(['expired', 'withdrawn', 'replaced', 'denied'])('blocks handoff for a %s guest order', async reason => {
    const f = setup();
    const { requestId, claim, payment } = await f.launch();
    const b = await f.browser();
    if (reason === 'expired') f.advance(Date.parse(payment.expiresAt) - Date.parse(payment.createdAt));
    if (reason === 'withdrawn') f.disable();
    if (reason === 'replaced') f.replace();
    if (reason === 'denied') expect((await b.call(path + 'deny', { requestId })).status).toBe(200);
    expect((await b.call(path + 'claim', claim)).status).toBe(401);
    expect((await b.call(path + 'inspect', { requestId })).status).toBe(401);
    expect(await f.server.paymentVerification!.reconcileDue()).toEqual([]);
  });
});
