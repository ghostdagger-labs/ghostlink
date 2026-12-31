import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyAccount } from '../../../tests/fixtures/keys';
import { openDesktopGuestPayment, openDesktopPayment } from './desktop-payment';
import { parseDesktopGuestPayment, parseDesktopPayment, type DesktopPayment, type DesktopGuestPayment } from './desktop-payment-types';
import { accountId } from './protocol';

const payer = keyAccount(undefined, 'testnet-10');
const recipient = keyAccount('2'.padStart(64, '0'), 'testnet-10');
const requestId = 'a'.repeat(64), csrfToken = 'b'.repeat(64), reportToken = 'c'.repeat(64);
const ids = ['de'.repeat(32), 'fa'.repeat(32)];
const pageUrl = 'https://pay.example/desktop#payment=' + requestId;
const api = '/auth/ghostlink/desktop/payments/';
const guestUrl = 'https://pay.example/desktop#guest=' + requestId;
const guestApi = '/auth/ghostlink/desktop/guest-payments/';

function order(): DesktopPayment {
  const createdAt = new Date().toISOString();
  return {
    clientId: 'test.desktop', orderId: 'order_123', accountId: accountId(payer.address, payer.network),
    fromAddress: payer.address, toAddress: recipient.address, network: payer.network, amountSompi: '123456789',
    createdAt, updatedAt: createdAt, expiresAt: new Date(Date.now() + 240_000).toISOString(),
    status: 'pending', walletId: null, transactionIds: [],
  };
}

function guestOrder({ accountId, fromAddress, ...rest }: DesktopPayment = order()): DesktopGuestPayment {
  return { ...rest, kind: 'guest' };
}

function setup(url = pageUrl, mode: 'account' | 'guest' = 'account') {
  const payment = order();
  const route = mode === 'guest' ? guestApi : api;
  const location = new URL(url);
  const replaceState = vi.fn((_: unknown, _unused: string, next: string) => { location.href = next; });
  const provider = {
    getAccounts: vi.fn(async () => [payer.address]), getNetwork: vi.fn(async () => payer.network),
    getPublicKey: async () => payer.publicKey, requestAccounts: vi.fn(async () => [payer.address]),
    connect: vi.fn(async () => true), getAccount: vi.fn(async () => payer),
    isKasten: true, capabilities: { paymentOutcomes: true }, sendKaspa: vi.fn<() => Promise<unknown>>(async () => ids),
    signIn: vi.fn(), signMessage: vi.fn(), getBalance: vi.fn(),
  };
  const page = { location, history: { replaceState }, kasware: provider, kasten: provider, kastle: provider, top: {} };
  page.top = page;
  vi.stubGlobal('window', page);
  const inspect = vi.fn(async () => Response.json({ clientName: 'Example', payment: mode === 'guest' ? guestOrder(payment) : payment }));
  const claim = vi.fn(async () => Response.json({ reportToken }));
  const report = vi.fn(async () => Response.json({ ok: true }));
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/auth/ghostlink/session') return Response.json({ csrfToken });
    if (path === route + 'inspect') return inspect();
    if (path === route + 'claim') return claim();
    if (path === route + 'report') return report();
    if (path === route + 'deny') return Response.json({ ok: true });
    throw new Error('Unexpected fetch ' + init.method);
  });
  vi.stubGlobal('fetch', fetch);
  const body = (action: string) => JSON.parse(String(fetch.mock.calls.find(([path]) => path === route + action)?.[1].body));
  return { payment, provider, fetch, inspect, claim, report, body, page, replaceState };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('desktop guest payment approval', () => {
  const guest = () => setup(guestUrl, 'guest');

  it('rejects account and guest receipts in the wrong mode, including identity and credential fields', async () => {
    const receipt = guestOrder();
    expect(parseDesktopGuestPayment(receipt)).toEqual(receipt);
    expect(() => parseDesktopPayment(receipt)).toThrow();
    expect(() => parseDesktopGuestPayment(order())).toThrow();
    for (const extra of [{ kind: 'account' }, { kind: undefined }, { accountId: 'guest:owner' }, { fromAddress: payer.address },
      { guestToken: reportToken }, { tokenHash: reportToken }, { token: reportToken }, { reportToken }, { authorizationUrl: guestUrl }]) {
      expect(() => parseDesktopGuestPayment({ ...receipt, ...extra })).toThrow();
    }
    const f = guest();
    f.inspect.mockResolvedValueOnce(Response.json({ clientName: 'Example', payment: order() }));
    await expect(openDesktopGuestPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    const g = setup();
    g.inspect.mockResolvedValueOnce(Response.json({ clientName: 'Example', payment: receipt }));
    await expect(openDesktopPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(g.provider.requestAccounts).not.toHaveBeenCalled();
  });

  it('erases mismatched or ambiguous fragments before any network or wallet activity', async () => {
    for (const url of [pageUrl, guestUrl.replace('#guest=', '#request='), guestUrl + '&guest=' + requestId,
      guestUrl + '&payment=' + requestId, guestUrl.replace('desktop#', 'desktop?token=abc#'), guestUrl.replace('https:', 'http:')]) {
      const f = setup(url, 'guest');
      await expect(openDesktopGuestPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(f.page.location.hash).toBe('');
      expect(f.fetch).not.toHaveBeenCalled();
      expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    }
    const f = setup(guestUrl);
    await expect(openDesktopPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(['kasten', 'kasware', 'kastle'])('keeps %s guest checkout separate from login, payer identity and native credentials', async id => {
    const f = guest();
    const storage = { getItem: vi.fn(), setItem: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    f.fetch.mockResolvedValueOnce(Response.json({ csrfToken, session: { address: recipient.address } }));
    const flow = await openDesktopGuestPayment();
    expect(f.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', 'https://pay.example/desktop');
    expect(flow.request.payment).toEqual(guestOrder(f.payment));
    expect(Object.isFrozen(flow.request.payment)).toBe(true);
    expect(flow.wallets().filter(wallet => wallet.capabilities.transfer)).toHaveLength(3);
    expect(f.provider.getAccounts).not.toHaveBeenCalled();
    expect(f.provider.getAccount).not.toHaveBeenCalled();
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const connected = await flow.connect(id);
    expect(connected).toEqual({ address: payer.address, network: payer.network });
    expect(Object.isFrozen(connected)).toBe(true);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    if (id !== 'kasten') f.provider.sendKaspa.mockResolvedValueOnce(ids[0]);
    const transactionIds = id === 'kasten' ? ids : [ids[0]];
    expect(await flow.sendPayment()).toEqual({ status: 'submitted', reported: true, transactionIds });
    expect(f.fetch.mock.calls.map(([path]) => path)).toEqual(['/auth/ghostlink/session', guestApi + 'inspect', guestApi + 'claim', guestApi + 'report']);
    expect(f.body('inspect')).toEqual({ requestId });
    expect(f.body('claim')).toEqual({ requestId, walletId: id });
    expect(f.body('report')).toEqual({ reportToken, status: 'submitted', transactionIds });
    for (const [, init] of f.fetch.mock.calls) {
      expect(init).toMatchObject({ cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
      const headers = new Headers(init.headers);
      expect(headers.has('Authorization')).toBe(false);
      if (init.method === 'POST') expect(headers.get('X-Ghostlink-CSRF')).toBe(csrfToken);
      else expect(headers.get('X-Ghostlink-Desktop')).toBe(requestId);
    }
    expect(JSON.stringify(f.fetch.mock.calls)).not.toContain(payer.address);
    for (const method of [f.provider.signIn, f.provider.signMessage, f.provider.getBalance, storage.getItem, storage.setItem]) {
      expect(method).not.toHaveBeenCalled();
    }
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'BUSY' });
    await expect(flow.deny()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.provider.sendKaspa).toHaveBeenCalledOnce();
  });

  it('rejects unsupported guest operations before connecting and permits a denial', async () => {
    const f = guest();
    Object.assign(f.payment, { network: 'testnet-11', amountSompi: '9007199254740992' });
    const flow = await openDesktopGuestPayment();
    expect(flow.wallets().every(wallet => wallet.available && !wallet.capabilities.transfer)).toBe(true);
    for (const id of ['kasten', 'kastle', 'kasware', 'kcc-12', 'kaspium']) {
      await expect(flow.connect(id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    await flow.deny();
    expect(f.body('deny')).toEqual({ requestId });
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
  });

  it('rejects the receiving wallet, malformed addresses and wrong-network accounts before claiming', async () => {
    const f = guest();
    const flow = await openDesktopGuestPayment();
    for (const address of [recipient.address, 'kaspatest:qbad', payer.address.replace('kaspatest:', 'kaspa:')]) {
      f.provider.getAccounts.mockResolvedValueOnce([address]);
      await expect(flow.connect('kasware')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    f.provider.getNetwork.mockResolvedValueOnce('testnet-11');
    await expect(flow.connect('kasware')).rejects.toMatchObject({ code: 'NETWORK_MISMATCH' });
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
  });

  it.each(['address', 'network', 'capability'])('stops a guest %s change before claim', async change => {
    const f = guest();
    const flow = await openDesktopGuestPayment();
    await flow.connect('kasware');
    if (change === 'address') f.provider.getAccounts.mockResolvedValueOnce([recipient.address]);
    if (change === 'network') f.provider.getNetwork.mockResolvedValueOnce('testnet-11');
    if (change === 'capability') Reflect.deleteProperty(f.provider, 'getPublicKey');
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: change === 'capability' ? 'UNSUPPORTED' : 'ACCOUNT_CHANGED' });
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    await flow.deny();
  });

  it.each(['guest', 'account'] as const)('does not consume a %s order when send support vanishes during the pre-claim read', async mode => {
    const f = mode === 'guest' ? guest() : setup();
    const flow = await (mode === 'guest' ? openDesktopGuestPayment() : openDesktopPayment());
    await flow.connect('kasware');
    const send = f.provider.sendKaspa;
    f.provider.getAccounts.mockImplementationOnce(async () => {
      Reflect.deleteProperty(f.provider, 'sendKaspa');
      return [payer.address];
    });
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    f.provider.sendKaspa = send;
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.claim).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await flow.deny();
  });

  it.each(['address', 'network', 'capability'])('reports a guest %s change after claim as unknown without a send or retry', async change => {
    const f = guest();
    const flow = await openDesktopGuestPayment();
    await flow.connect('kasware');
    f.claim.mockImplementationOnce(async () => {
      if (change === 'address') f.provider.getAccounts.mockResolvedValueOnce([recipient.address]);
      if (change === 'network') f.provider.getNetwork.mockResolvedValueOnce('testnet-11');
      if (change === 'capability') Reflect.deleteProperty(f.provider, 'requestAccounts');
      return Response.json({ reportToken });
    });
    expect(await flow.sendPayment()).toEqual({ status: 'unknown', reported: true, transactionIds: [] });
    expect(f.body('report')).toEqual({ reportToken, status: 'unknown', transactionIds: [] });
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.claim).toHaveBeenCalledOnce();
  });
});

describe('public payment wire format', () => {
  it('parses without a browser, freezes copies and preserves exact amounts and every ID', () => {
    const input = { ...order(), amountSompi: '2870000000000000000', status: 'submitted', walletId: 'kasten', transactionIds: [...ids] };
    const payment = parseDesktopPayment(input);
    expect(Object.isFrozen(payment)).toBe(true);
    expect(Object.isFrozen(payment.transactionIds)).toBe(true);
    input.transactionIds.pop();
    expect(payment.transactionIds).toEqual(ids);
    expect(payment.amountSompi).toBe('2870000000000000000');
  });
  it.each([
    { reportToken }, { orderId: '../tx' }, { clientId: 'app/' }, { accountId: recipient.address },
    { fromAddress: recipient.address }, { toAddress: recipient.address.replace('kaspatest:', 'kaspa:') },
    { amountSompi: 1 }, { amountSompi: '01' }, { amountSompi: '0' }, { amountSompi: '2870000000000000001' },
    { amountSompi: '1e5' }, { expiresAt: 'bad' }, { updatedAt: new Date(0).toISOString() },
    { status: 'settled' }, { status: 'unknown' }, { status: 'denied', walletId: 'kasware' },
    { status: 'submitted', walletId: 'kasten' }, { walletId: 'unknown' }, { transactionIds: ids },
    { status: 'submitted', walletId: 'kastle', transactionIds: [ids[0], ids[0]] },
    { status: 'submitted', walletId: 'kasten', transactionIds: new Array(1) },
    { status: 'unknown', walletId: 'kastle', amountSompi: '9007199254740992' },
    { expiresAt: new Date(Date.now() + 900_000).toISOString() },
    { status: 'submitted', walletId: 'kastle', transactionIds: [ids[0]!.toUpperCase()] },
  ])('rejects malformed or inconsistent order data (%#)', override => {
    expect(() => parseDesktopPayment({ ...order(), ...override })).toThrow();
  });
});

describe('desktop payment approval', () => {
  it('consumes a private fragment, bootstraps CSRF, separates connection and sends exactly once', async () => {
    const f = setup();
    const flow = await openDesktopPayment();
    expect(f.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', 'https://pay.example/desktop');
    expect(f.fetch.mock.calls[0]).toEqual(['/auth/ghostlink/session', expect.objectContaining({ method: 'GET', headers: { 'X-Ghostlink-Desktop': requestId } })]);
    expect(f.body('inspect')).toEqual({ requestId });
    expect(flow.wallets().length).toBe(3);
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await flow.connect('kasten');
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
    expect(await flow.sendPayment()).toEqual({ status: 'submitted', transactionIds: ids, reported: true });
    expect(f.body('claim')).toEqual({ requestId, walletId: 'kasten', accountId: f.payment.accountId });
    expect(f.provider.sendKaspa).toHaveBeenCalledExactlyOnceWith({ address: recipient.address, network: payer.network, amountSompi: '123456789' });
    expect(f.body('report')).toEqual({ reportToken, transactionIds: ids, status: 'submitted' });
    for (const [, init] of f.fetch.mock.calls.slice(1)) {
      expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Ghostlink-CSRF': csrfToken } });
    }
    expect(f.provider.signIn).not.toHaveBeenCalled();
    expect(f.provider.signMessage).not.toHaveBeenCalled();
    expect(f.provider.getBalance).not.toHaveBeenCalled();
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'BUSY' });
    await expect(flow.deny()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.claim).toHaveBeenCalledOnce();
  });

  it.each(['kasware', 'kastle'])('uses a single wallet-managed %s send', async id => {
    const f = setup();
    f.provider.sendKaspa.mockResolvedValueOnce(ids[0]);
    const flow = await openDesktopPayment();
    await flow.connect(id);
    expect((await flow.sendPayment()).transactionIds).toEqual([ids[0]]);
    expect(f.provider.sendKaspa).toHaveBeenCalledExactlyOnceWith(recipient.address, 123456789, { priorityFee: 0 });
  });

  it('denies without access to wallet funds and blocks a later claim', async () => {
    const f = setup();
    const flow = await openDesktopPayment();
    await flow.deny();
    expect(f.body('deny')).toEqual({ requestId });
    await expect(flow.connect('kasten')).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
  });

  it('rejects an existing submission on inspection and never exposes an active flow', async () => {
    const f = setup();
    Object.assign(f.payment, { status: 'submitted', walletId: 'kasten', transactionIds: ids });
    await expect(openDesktopPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
  });

  it('checks adapter precision and capability limits before requesting account access', async () => {
    const f = setup();
    Object.assign(f.payment, { amountSompi: '9007199254740993' });
    f.provider.capabilities.paymentOutcomes = false;
    const flow = await openDesktopPayment();
    for (const id of ['kasten', 'kasware', 'kastle']) {
      await expect(flow.connect(id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    expect(f.provider.requestAccounts).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    f.provider.capabilities.paymentOutcomes = true;
    await flow.connect('kasten');
    await flow.sendPayment();
    expect(f.provider.sendKaspa).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amountSompi: '9007199254740993' }));
  });

  it.each([pageUrl.replace('https:', 'http:'), pageUrl.replace('payment=', 'request='), pageUrl + '&payment=' + requestId,
    pageUrl.replace('/desktop#', '/desktop?amount=1#')])('rejects unsafe launch URLs before I/O (%#)', async url => {
    const f = setup(url);
    await expect(openDesktopPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('cannot approve in a frame or against a cross-origin API', async () => {
    const f = setup();
    f.page.top = {};
    await expect(openDesktopPayment()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.fetch).not.toHaveBeenCalled();
    const g = setup();
    await expect(openDesktopPayment({ baseUrl: '//example.com' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(g.fetch).not.toHaveBeenCalled();
  });

  it('stops mismatched accounts and expired orders before claiming', async () => {
    const f = setup();
    const flow = await openDesktopPayment();
    await flow.connect('kasware');
    f.provider.getAccounts.mockResolvedValueOnce([recipient.address]);
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await flow.connect('kasware');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(f.payment.expiresAt));
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
  });

  it('checks the account after claiming and never retries a claimed order', async () => {
    const f = setup();
    const flow = await openDesktopPayment();
    await flow.connect('kasware');
    f.claim.mockImplementationOnce(async () => {
      f.provider.getNetwork.mockResolvedValueOnce('mainnet');
      return Response.json({ reportToken });
    });
    expect(await flow.sendPayment()).toMatchObject({ status: 'unknown', reported: true });
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    expect(f.body('report')).toEqual({ reportToken, transactionIds: [], status: 'unknown' });
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'BUSY' });
  });

  it('does not prompt on a lost claim, even if the service might have granted it', async () => {
    const f = setup();
    f.claim.mockRejectedValueOnce(new Error('disconnected'));
    const flow = await openDesktopPayment();
    await flow.connect('kasten');
    expect(await flow.sendPayment()).toMatchObject({ status: 'unknown', reported: false });
    await expect(flow.connect('kasten')).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
  });

  it('fails closed when the claim acknowledgement is malformed', async () => {
    const f = setup();
    f.claim.mockResolvedValueOnce(Response.json({ reportToken: 'bad' }));
    const flow = await openDesktopPayment();
    await flow.connect('kasware');
    expect(await flow.sendPayment()).toEqual({ status: 'unknown', reported: false, transactionIds: [] });
    expect(f.provider.sendKaspa).not.toHaveBeenCalled();
    await expect(flow.deny()).rejects.toMatchObject({ code: 'BUSY' });
  });

  it('reports a malformed wallet receipt as unknown exactly once', async () => {
    const f = setup();
    f.provider.sendKaspa.mockResolvedValueOnce([ids[0], ids[0]]);
    const flow = await openDesktopPayment();
    await flow.connect('kasten');
    expect(await flow.sendPayment()).toEqual({ status: 'unknown', reported: true, transactionIds: [] });
    expect(f.body('report')).toEqual({ reportToken, status: 'unknown', transactionIds: [] });
    expect(f.provider.sendKaspa).toHaveBeenCalledOnce();
  });

  it.each([[4001, 'rejected'], [-32010, 'unknown'], [4900, 'unknown'], [4100, 'unknown']] as const)('handles wallet error %i conservatively', async (code, status) => {
    const f = setup();
    f.provider.sendKaspa.mockRejectedValueOnce({ code });
    const flow = await openDesktopPayment();
    await flow.connect('kasten');
    expect(await flow.sendPayment()).toMatchObject({ status, transactionIds: [], reported: true });
    expect(f.body('report')).toEqual({ reportToken, status, transactionIds: [] });
    expect(f.provider.sendKaspa).toHaveBeenCalledOnce();
  });

  it('blocks duplicate sends and denial during approval and preserves IDs through teardown and report loss', async () => {
    const f = setup();
    const flow = await openDesktopPayment();
    await flow.connect('kasten');
    let resolve!: (value: string[]) => void;
    f.provider.sendKaspa.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    f.report.mockRejectedValueOnce(new Error('network down'));
    const pending = flow.sendPayment();
    await vi.waitFor(() => expect(f.provider.sendKaspa).toHaveBeenCalledOnce());
    await expect(flow.sendPayment()).rejects.toMatchObject({ code: 'BUSY' });
    await expect(flow.deny()).rejects.toMatchObject({ code: 'BUSY' });
    flow.destroy();
    resolve(ids);
    expect(await pending).toEqual({ status: 'unknown', transactionIds: ids, reported: false });
    expect(f.claim).toHaveBeenCalledOnce();
    expect(f.report).toHaveBeenCalledOnce();
    expect(f.provider.sendKaspa).toHaveBeenCalledOnce();
  });
});
