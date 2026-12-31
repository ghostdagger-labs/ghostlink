import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyAccount, sign } from '../../../tests/fixtures/keys';
import { openDesktopAuthorization } from './desktop';
import { accountId, serializeLoginMessage } from './protocol';

const requestId = 'd'.repeat(64);
const csrfToken = 'c'.repeat(64);
const state = 'b'.repeat(64);
const code = 'a'.repeat(64);
const origin = 'https://signin.example';
const approved = 'http://127.0.0.1:53401/callback?code=' + code + '&state=' + state;
const denied = 'http://[::1]:53401/callback?error=access_denied&state=' + state;
const account = keyAccount(undefined, 'testnet-10');

function browser(href = origin + '/desktop#request=' + requestId, base = '/auth/ghostlink') {
  const issuedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 240_000).toISOString();
  const request = { clientId: 'test', clientName: 'Test Desktop', network: account.network, expiresAt };
  const session = { ...account, accountId: accountId(account.address, account.network), chainId: 'kaspa:testnet-10', issuedAt, expiresAt, idleExpiresAt: expiresAt };
  const message = serializeLoginMessage({ ...account, nonce: '7'.repeat(64), domain: 'signin.example', uri: origin + '/login', issuedAt, expiresAt });
  const challenge = { id: '9'.repeat(64), profile: 'ghostlink-kaspa-v1', ...account, message, expiresAt };
  const responses = {
    '/session': { session, csrfToken }, '/desktop/inspect': request,
    '/challenge': challenge, '/verify': session, '/logout': { ok: true },
    '/desktop/approve': { redirectUri: approved }, '/desktop/deny': { redirectUri: denied },
  };
  const kasware = {
    requestAccounts: vi.fn(async () => [account.address]), getAccounts: vi.fn(async () => [account.address]),
    getNetwork: async () => account.network, getPublicKey: async () => account.publicKey,
    signMessage: vi.fn(async (message: string) => sign(message)), getBalance: vi.fn(), sendKaspa: vi.fn(),
  };
  const location = new URL(href);
  const replaceState = vi.fn((_: unknown, _unused: string, url: string) => { location.href = url; });
  const page = { location, history: { replaceState }, kasware, top: {}, removeEventListener: vi.fn() };
  page.top = page;
  vi.stubGlobal('window', page);
  const history: string[] = [];
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    expect(location.hash).toBe('');
    expect(path.startsWith(base + '/')).toBe(true);
    const endpoint = path.slice(base.length) as keyof typeof responses;
    history.push(endpoint);
    const headers = new Headers(init.headers);
    expect(init).toMatchObject({ mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    expect(headers.get('X-Ghostlink-Desktop')).toBe(['/challenge', '/verify', '/session', '/logout'].includes(endpoint) ? requestId : null);
    if (endpoint === '/session') expect(init.method).toBe('GET');
    else {
      expect(init.method).toBe('POST');
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('X-Ghostlink-CSRF')).toBe(csrfToken);
      const body = JSON.parse(String(init.body));
      if (endpoint === '/desktop/approve') expect(body).toEqual({ requestId, accountId: session.accountId });
      if (endpoint === '/desktop/deny' || endpoint === '/desktop/inspect') expect(body).toEqual({ requestId });
      if (endpoint === '/verify') expect(body).toMatchObject({ message, signature: sign(message), challengeId: challenge.id });
    }
    return Response.json(responses[endpoint]);
  });
  vi.stubGlobal('fetch', fetch);
  return { page, replaceState, fetch, kasware, history, responses, session, request, message };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('hosted desktop authorization', () => {
  it('bounds each request independently and never retries a timed-out desktop consent', async () => {
    const f = browser();
    const timers = vi.spyOn(AbortSignal, 'timeout');
    const flow = await openDesktopAuthorization();
    await flow.connect('kasware');
    await flow.authenticate();
    f.fetch.mockImplementationOnce(async (_, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException('Timed out', 'TimeoutError');
    });
    await expect(flow.approve()).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(flow.approve()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.fetch).toHaveBeenCalledTimes(5);
    const signals = f.fetch.mock.calls.map(([, init]) => init.signal);
    expect(new Set(signals).size).toBe(5);
    expect(signals).toEqual(timers.mock.results.map(result => result.value));
    expect(timers.mock.calls).toEqual(Array(5).fill([15_000]));
  });

  it('refuses partial providers and unverified KCC-12 routes before asking for account access', async () => {
    const f = browser();
    Reflect.deleteProperty(f.kasware, 'signMessage');
    const flow = await openDesktopAuthorization();
    expect(flow.wallets().find(w => w.id === 'kasware')).toMatchObject({ available: true, capabilities: { authentication: 'unavailable' } });
    for (const id of ['kasware', 'kcc-12', 'kaspium']) {
      await expect(flow.connect(id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    expect(f.kasware.requestAccounts).not.toHaveBeenCalled();
    expect(f.history).not.toContain('/challenge');
    await flow.deny();
  });

  it('checks the live wallet again before signing an already displayed challenge', async () => {
    const f = browser();
    const flow = await openDesktopAuthorization();
    await flow.connect('kasware');
    Reflect.deleteProperty(f.kasware, 'getPublicKey');
    await expect(flow.authenticate()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.kasware.signMessage).not.toHaveBeenCalled();
    expect(f.history).not.toContain('/verify');
    await flow.deny();
  });

  it('never grants a desktop login from a restored session, connection or signature alone', async () => {
    const f = browser();
    const flow = await openDesktopAuthorization();
    expect(f.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', origin + '/desktop');
    expect(flow.request).toEqual(f.request);
    expect(flow.wallets().map(w => w.name)).toEqual(['KasWare', 'Kastle', 'Kasten']);
    expect(f.kasware.requestAccounts).not.toHaveBeenCalled();
    await expect(flow.approve()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(flow.authenticate()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.history).toEqual(['/session', '/desktop/inspect']);
    expect((await flow.connect('kasware')).message).toBe(f.message);
    expect(f.kasware.signMessage).not.toHaveBeenCalled();
    await expect(flow.approve()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await flow.authenticate()).toEqual(f.session);
    expect(f.kasware.signMessage).toHaveBeenCalledExactlyOnceWith(f.message, { type: 'schnorr' });
    expect(f.history).toEqual(['/session', '/desktop/inspect', '/challenge', '/verify']);
    expect(await flow.approve()).toBe(approved);
    await expect(flow.approve()).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(flow.deny()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.history.at(-1)).toBe('/desktop/approve');
    expect(f.kasware.getBalance).not.toHaveBeenCalled();
    expect(f.kasware.sendKaspa).not.toHaveBeenCalled();
  });

  it('supports configured same-origin paths and a denial before any wallet access', async () => {
    const f = browser(origin + '/app/connect#request=' + requestId, '/custom/auth');
    const flow = await openDesktopAuthorization({ baseUrl: '/custom/auth', approvalPath: '/app/connect' });
    expect(await flow.deny()).toBe(denied);
    expect(f.history).toEqual(['/session', '/desktop/inspect', '/desktop/deny']);
    expect(f.kasware.getAccounts).not.toHaveBeenCalled();
  });

  it('denies during an open prompt and ignores a late signature without revoking a prior browser login', async () => {
    const f = browser();
    const flow = await openDesktopAuthorization();
    await flow.connect('kasware');
    let resolve!: (signature: string) => void;
    f.kasware.signMessage.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const login = flow.authenticate();
    await vi.waitFor(() => expect(f.kasware.signMessage).toHaveBeenCalledOnce());
    expect(await flow.deny()).toBe(denied);
    resolve(sign(f.message));
    await expect(login).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.history).toEqual(['/session', '/desktop/inspect', '/challenge', '/desktop/deny']);
  });

  it('checks the live identity again before consent', async () => {
    const f = browser();
    const flow = await openDesktopAuthorization();
    await flow.connect('kasware');
    await flow.authenticate();
    f.kasware.getAccounts.mockResolvedValueOnce([]);
    await expect(flow.approve()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(f.history).not.toContain('/desktop/approve');
    expect(await flow.deny()).toBe(denied);
  });

  it('rejects expired requests before a wallet prompt', async () => {
    const f = browser();
    const flow = await openDesktopAuthorization();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(f.request.expiresAt));
    await expect(flow.connect('kasware')).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(f.kasware.requestAccounts).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1/desktop#request=' + requestId, origin + '/desktop?request=' + requestId,
    origin + '/desktop#request=' + requestId.toUpperCase(), origin + '/desktop#request=' + requestId + '&extra=true',
    origin + '/desktop#request=' + requestId + '&request=' + requestId, origin + '/other#request=' + requestId,
  ])('rejects an invalid launch URL before any I/O (%#)', async href => {
    const f = browser(href);
    await expect(openDesktopAuthorization()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('rejects frames, unsafe route prefixes and malformed CSRF bootstrap', async () => {
    const f = browser();
    f.page.top = {};
    await expect(openDesktopAuthorization()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.fetch).not.toHaveBeenCalled();
    for (const baseUrl of ['//example.org/transfer', '/a/../b', '/a?b', 'https://signin.example/foo']) {
      const b = browser();
      await expect(openDesktopAuthorization({ baseUrl })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(b.fetch).not.toHaveBeenCalled();
    }
    const b = browser();
    b.responses['/session'].csrfToken = '';
    await expect(openDesktopAuthorization()).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(b.history).toEqual(['/session']);
  });

  it.each([
    approved, denied.replace('[::1]', 'localhost'), denied.replace('[::1]', '127.1'),
    denied.replace('[::1]', '127.0.0.1@evil.test'), denied.replace('53401', '1023'), denied.replace('53401', '65536'),
    denied.replace('/callback', '/a/../callback'), denied.replace('/callback', '/%63allback'),
    denied + '&state=' + state, denied + '#fragment', denied.replace(state, state.toUpperCase()),
  ])('fails closed on a mismatched or noncanonical callback (%#)', async redirectUri => {
    const f = browser();
    f.responses['/desktop/deny'].redirectUri = redirectUri;
    const flow = await openDesktopAuthorization();
    await expect(flow.deny()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(flow.deny()).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
