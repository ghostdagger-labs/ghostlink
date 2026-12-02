import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultAdapters, kastenAdapter } from './adapters';
import { createGhostlink } from './controller';
import { getPresentation } from './presentation';
import type { AuthChallenge } from './types';

const address = 'kaspatest:' + 'q'.repeat(61);
const challenge: AuthChallenge = { id: 'challenge', profile: 'ghostlink-kaspa-v1', address, network: 'testnet-10', message: 'Exact server login message\nDo not change.', expiresAt: new Date(Date.now() + 300_000).toISOString() };
function fixture() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const p = {
    isKasten: true, version: '1.1.0',
    requestAccounts: vi.fn(async () => [address]), getAccounts: vi.fn(async () => [address]),
    getNetwork: vi.fn(async () => 'testnet-10'),
    getBalance: vi.fn(async () => ({ mature: '9007199254740993', pending: '20', outgoing: '10' })),
    signIn: vi.fn(async ({ message }: { message: string }) => ({ message, signature: 'ab'.repeat(64) })),
    signMessage: vi.fn(), sendKaspa: vi.fn(), disconnect: vi.fn(async () => {}),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event)!.add(listener); }),
    removeListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => { listeners.get(event)?.delete(listener); }),
  };
  const browser = Object.assign(new EventTarget(), { kasten: p });
  vi.stubGlobal('window', browser);
  return { p, browser, listeners, adapter: kastenAdapter(), emit: (event: string, value?: unknown) => { for (const listener of [...(listeners.get(event) ?? [])]) listener(value); } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Kasten native adapter', () => {
  it('is passive on the server and discovers delayed initialization without prompting', async () => {
    vi.stubGlobal('window', undefined);
    const adapter = kastenAdapter();
    expect(adapter.isAvailable()).toBe(false);
    expect(await adapter.getAccount()).toBeNull();
    expect(defaultAdapters().map(a => a.id)).toEqual(['kasware', 'kastle', 'kasten']);
    const f = fixture();
    expect(adapter.isAvailable()).toBe(true);
    expect(adapter.capabilities).toMatchObject({ authentication: 'native', messageSigning: false, transfer: false, transactionFormats: [], networkSwitching: false });
    expect(f.p.requestAccounts).not.toHaveBeenCalled(); expect(f.p.getAccounts).not.toHaveBeenCalled();
    expect(await adapter.getVersion!()).toBe('1.1.0');
  });
  it('connects explicitly, reads authorized accounts silently, and refuses Testnet 11 before prompting', async () => {
    const f = fixture();
    await expect(f.adapter.connect('testnet-11')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.p.requestAccounts).not.toHaveBeenCalled();
    expect(await f.adapter.connect('testnet-10')).toEqual({ address, network: 'testnet-10' });
    expect(await f.adapter.getAccount()).toEqual({ address, network: 'testnet-10' });
    expect(f.p.requestAccounts).toHaveBeenCalledTimes(1);
    await expect(f.adapter.connect('mainnet')).rejects.toMatchObject({ code: 'NETWORK_MISMATCH', message: expect.stringContaining('in Kasten, then reconnect') });
    expect(f.adapter.switchNetwork).toBeUndefined();
  });
  it('guides installation and updating without falling back to generic signatures', async () => {
    const f = fixture();
    Reflect.deleteProperty(f.p, 'signIn');
    expect(f.adapter.capabilities.authentication).toBe('unavailable');
    await expect(f.adapter.connect('testnet-10')).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('0.2.0') });
    await expect(f.adapter.signIn!(challenge)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.p.requestAccounts).not.toHaveBeenCalled(); expect(f.p.signMessage).not.toHaveBeenCalled();
    vi.stubGlobal('window', {});
    await expect(f.adapter.connect('testnet-10')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('treats locked or unauthorized reads as unavailable without requesting permission', async () => {
    const f = fixture();
    f.p.getAccounts.mockResolvedValue([]);
    expect(await f.adapter.getAccount()).toBeNull(); expect(f.p.getNetwork).not.toHaveBeenCalled();
    f.p.getAccounts.mockRejectedValue({ code: 4100 });
    expect(await f.adapter.getAccount()).toBeNull(); expect(f.p.requestAccounts).not.toHaveBeenCalled();
  });
  it('detects account changes between reads and rejects unrecognized network names', async () => {
    const f = fixture();
    f.p.getAccounts.mockResolvedValueOnce([address]).mockResolvedValueOnce([]);
    await expect(f.adapter.getAccount()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    f.p.getNetwork.mockResolvedValue('testnet-11');
    await expect(f.adapter.getAccount()).rejects.toMatchObject({ code: 'NETWORK_MISMATCH' });
  });
  it('keeps mature SOMPI exact beyond JavaScript safe integers', async () => {
    const f = fixture();
    expect(await f.adapter.getBalance!()).toBe(9007199254740993n);
    for (const value of ['-1', '1.2', '1e8', ' 1', '', 123, null]) {
      f.p.getBalance.mockResolvedValue({ mature: value, pending: '0', outgoing: '0' } as any);
      await expect(f.adapter.getBalance!()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
  });
  it('signs only the exact native challenge and validates the response', async () => {
    const f = fixture();
    expect(await f.adapter.signIn!(challenge)).toEqual({ message: challenge.message, signature: 'ab'.repeat(64) });
    expect(f.p.signIn).toHaveBeenCalledWith({ message: challenge.message });
    await expect(f.adapter.signMessage('arbitrary')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.p.signMessage).not.toHaveBeenCalled(); expect(f.p.sendKaspa).not.toHaveBeenCalled();
    f.p.signIn.mockResolvedValue({ message: challenge.message + '\n', signature: 'ab'.repeat(64) });
    await expect(f.adapter.signIn!(challenge)).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
    f.p.signIn.mockClear();
    await expect(f.adapter.signIn!({ ...challenge, address: 'different' })).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(f.p.signIn).not.toHaveBeenCalled();
  });
  it.each([[4001, 'USER_REJECTED'], [4100, 'UNAUTHENTICATED'], [4200, 'UNSUPPORTED'], [4900, 'UNAVAILABLE'], [4901, 'NETWORK_MISMATCH'], [-32602, 'INVALID_REQUEST'], [-32002, 'BUSY'], [-32005, 'BUSY'], [-32603, 'SERVER_ERROR']])('maps provider error %s predictably', async (code, mapped) => {
    const f = fixture(); f.p.signIn.mockRejectedValue({ code });
    await expect(f.adapter.signIn!(challenge)).rejects.toMatchObject({ code: mapped });
    expect(f.p.signMessage).not.toHaveBeenCalled();
  });
  it('filters duplicate state events and removes exact listeners idempotently', async () => {
    const f = fixture(); await f.adapter.getAccount();
    const listener = vi.fn(); const stop = f.adapter.subscribe!(listener);
    f.emit('accountsChanged', [address]); f.emit('networkChanged', 'testnet-10');
    expect(listener).not.toHaveBeenCalled();
    f.emit('accountsChanged', []); f.emit('accountsChanged', ['another']); f.emit('networkChanged', 'mainnet'); f.emit('disconnect');
    expect(listener).toHaveBeenCalledTimes(4);
    stop(); stop(); expect(f.p.removeListener).toHaveBeenCalledTimes(3);
    f.emit('disconnect'); expect(listener).toHaveBeenCalledTimes(4);
    await f.adapter.disconnect!(); expect(f.p.disconnect).toHaveBeenCalledTimes(1);
  });
  it('attaches delayed discovery only during the controller lifetime', async () => {
    const f = fixture(); Reflect.deleteProperty(f.browser, 'kasten');
    const client = createGhostlink({ app: { name: 'Test', url: 'https://app.example' }, network: 'testnet-10', auth: { session: async () => null, logout: async () => {}, challenge: vi.fn(), verify: vi.fn() } });
    const detach = client.attach(); await client.restoreSession();
    expect(client.getSnapshot().wallets.find(w => w.id === 'kasten')?.available).toBe(false);
    f.browser.kasten = f.p; f.browser.dispatchEvent(new Event('kasten#initialized'));
    expect(client.getSnapshot().wallets.find(w => w.id === 'kasten')?.available).toBe(true);
    expect(f.p.requestAccounts).not.toHaveBeenCalled();
    detach(); Reflect.deleteProperty(f.browser, 'kasten'); f.browser.dispatchEvent(new Event('kasten#initialized'));
    expect(client.getSnapshot().wallets.find(w => w.id === 'kasten')?.available).toBe(true);
    client.destroy();
  });
  it('presents manual network reconnection and an update link for old providers', async () => {
    const f = fixture(); Reflect.deleteProperty(f.p, 'signIn');
    const client = createGhostlink({ app: { name: 'Test', url: 'https://app.example' }, network: 'testnet-10' });
    client.open();
    const snapshot = { ...client.getSnapshot(), walletId: 'kasten' };
    expect(getPresentation(snapshot, client.app)).toMatchObject({ walletUpdateRequired: true, networkRetryLabel: 'Reconnect wallet' });
    client.destroy();
  });
});

describe('Kasten payment contract', () => {
  const ids = ['ab'.repeat(32), 'cd'.repeat(32)];
  const request = { toAddress: address, amountSompi: 9007199254740993n };
  const expected = { address, network: 'testnet-10' as const };
  function payments() { const f = fixture(); Object.assign(f.p, { version: '1.2.0', capabilities: { paymentOutcomes: true } }); f.p.sendKaspa.mockResolvedValue(ids); return f; }
  it('requires the outcome contract instead of enabling older sendKaspa implementations', async () => {
    const f = fixture(); expect(f.adapter.capabilities.transfer).toBe(false);
    await expect(f.adapter.sendPayment!(request, expected)).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('0.3.0') }); expect(f.p.sendKaspa).not.toHaveBeenCalled();
  });
  it.each(['mainnet', 'testnet-10'] as const)('sends exact sompi with wallet fees on %s and preserves every ID', async network => {
    const f = payments(), a = network === 'mainnet' ? address.replace('kaspatest:', 'kaspa:') : address;
    f.p.getAccounts.mockResolvedValue([a]); f.p.getNetwork.mockResolvedValue(network);
    expect(f.adapter.capabilities.transfer).toBe(true);
    expect(await f.adapter.sendPayment!({ ...request, toAddress: a }, { address: a, network })).toEqual(ids);
    expect(f.p.sendKaspa).toHaveBeenCalledExactlyOnceWith({ address: a, amountSompi: '9007199254740993', network });
    expect(f.p.signMessage).not.toHaveBeenCalled(); expect(f.adapter.sendTransaction).toBeUndefined();
  });
  it('rejects unsupported networks, changed accounts and fee overrides before prompting', async () => {
    const f = payments();
    await expect(f.adapter.sendPayment!(request, { ...expected, network: 'testnet-11' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(f.adapter.sendPayment!({ ...request, fee: 1n } as any, expected)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    f.p.getAccounts.mockResolvedValue([]);
    await expect(f.adapter.sendPayment!(request, expected)).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' }); expect(f.p.sendKaspa).not.toHaveBeenCalled();
  });
  it.each([[-32010, 'PAYMENT_OUTCOME_UNKNOWN'], [4900, 'PAYMENT_OUTCOME_UNKNOWN'], [-32603, 'PAYMENT_OUTCOME_UNKNOWN'], [4001, 'USER_REJECTED'], [4100, 'UNAUTHENTICATED'], [4901, 'NETWORK_MISMATCH'], [-32602, 'INVALID_REQUEST']])('maps payment error %s without retrying', async (code, mapped) => {
    const f = payments(); f.p.sendKaspa.mockRejectedValue({ code });
    await expect(f.adapter.sendPayment!(request, expected)).rejects.toMatchObject({ code: mapped }); expect(f.p.sendKaspa).toHaveBeenCalledOnce();
  });
});
