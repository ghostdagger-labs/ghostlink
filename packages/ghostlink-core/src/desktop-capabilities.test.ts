import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultAdapters, kaspiumAdapter, kaswareAdapter, kastenAdapter } from './adapters';
import { desktopWalletEligibility, discoverKcc12Providers } from './desktop-capabilities';
import { addressPrefix, NETWORKS, type Network } from './protocol';
import type { WalletDescriptor } from './types';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function provider(network: Network = 'mainnet') {
  const address = addressPrefix(network) + ':q' + 'a'.repeat(60);
  const publicKey = '1'.repeat(64);
  return {
    address, publicKey, network,
    isKasten: true, capabilities: { paymentOutcomes: true },
    getNetwork: vi.fn(async () => network), getAccounts: vi.fn(async () => [address]),
    requestAccounts: vi.fn(async () => [address]), getPublicKey: vi.fn(async () => publicKey),
    connect: vi.fn(async () => true), getAccount: vi.fn(async () => ({ address, publicKey })),
    signIn: vi.fn(async ({ message }) => ({ message, signature: 'b'.repeat(128) })),
    signMessage: vi.fn(async () => 'a'.repeat(128)), sendKaspa: vi.fn(),
  };
}

const operations = ['login', 'payment', 'guest-payment'] as const;
const unsupported = (reason: string) => ({ eligible: false, reason });

describe('hosted wallet eligibility', () => {
  for (const network of NETWORKS) {
    for (const wallet of defaultAdapters()) {
      it.each(operations)(wallet.name + ' on ' + network + ' for %s', async operation => {
        const p = provider(network);
        vi.stubGlobal('window', { [wallet.id]: p });
        const amount = operation === 'login' ? undefined : 1n;
        const allowed = wallet.id === 'kasware' || network !== 'testnet-11';
        const descriptor: WalletDescriptor = {
          id: wallet.id, kind: wallet.kind, mark: wallet.mark, name: wallet.name,
          installUrl: wallet.installUrl, available: wallet.isAvailable(), capabilities: wallet.capabilities,
        };
        for (const target of [wallet.id, descriptor, wallet]) {
          expect(desktopWalletEligibility(target, network, operation, amount)).toEqual(allowed ? { eligible: true } : unsupported('network'));
        }
        for (const method of Object.values(p)) if (vi.isMockFunction(method)) expect(method).not.toHaveBeenCalled();
        if (!allowed) {
          await expect(wallet.connect(network)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
          expect(p.requestAccounts).not.toHaveBeenCalled();
          expect(p.connect).not.toHaveBeenCalled();
          return;
        }
        const account = await wallet.connect(network);
        expect(account).toMatchObject({ network, address: p.address });
        if (operation === 'login') {
          if (wallet.id === 'kasten') {
            await wallet.signIn!({ ...account, message: 'Login', id: '1', profile: 'ghostlink-kaspa-v1', expiresAt: new Date().toISOString() });
            expect(p.signIn).toHaveBeenCalledExactlyOnceWith({ message: 'Login' });
            expect(p.signMessage).not.toHaveBeenCalled();
          } else {
            await wallet.signMessage('Login');
            expect(p.signMessage).toHaveBeenCalledOnce();
          }
          expect(p.sendKaspa).not.toHaveBeenCalled();
        } else {
          const tx = 'a'.repeat(64);
          p.sendKaspa.mockResolvedValue(wallet.id === 'kasten' ? [tx] : tx);
          const order = { toAddress: p.address, amountSompi: 1n };
          expect(await wallet.sendPayment!(order, account)).toEqual([tx]);
          expect(p.sendKaspa).toHaveBeenCalledOnce();
          expect(p.signMessage).not.toHaveBeenCalled();
          expect(p.signIn).not.toHaveBeenCalled();
        }
      });
    }
  }

  it('rejects unsupported providers, networks and operations without requiring a browser', () => {
    vi.stubGlobal('window', undefined);
    for (const operation of operations) {
      for (const wallet of ['kcc-12', 'kaspium', 'toString', 'constructor', '', kaspiumAdapter()]) {
        expect(desktopWalletEligibility(wallet, 'mainnet', operation)).toEqual(unsupported('wallet'));
      }
      expect(desktopWalletEligibility('kasware', 'testnet' as Network, operation)).toEqual(unsupported('network'));
      expect(desktopWalletEligibility(kaswareAdapter(), 'mainnet', operation)).toEqual(unsupported('unavailable'));
    }
    expect(desktopWalletEligibility('kasten', 'mainnet', 'signTransaction' as never)).toEqual(unsupported('operation'));
    expect(desktopWalletEligibility('kasware', 'mainnet', 'login', 1n)).toEqual(unsupported('amount'));
  });

  it.each(['payment', 'guest-payment'] as const)('enforces exact amount limits on %s', operation => {
    for (const id of ['kasware', 'kastle', 'kasten']) {
      const limit = id === 'kasten' ? 2_870_000_000_000_000_000n : BigInt(Number.MAX_SAFE_INTEGER);
      expect(desktopWalletEligibility(id, 'mainnet', operation, limit)).toEqual({ eligible: true });
      for (const value of [limit + 1n, 0n, -1n, 1 as unknown as bigint]) {
        expect(desktopWalletEligibility(id, 'mainnet', operation, value)).toEqual(unsupported('amount'));
      }
    }
  });

  it.each(defaultAdapters())('distinguishes missing, incomplete and delayed $name providers without prompting', wallet => {
    const page: Record<string, unknown> = {};
    vi.stubGlobal('window', page);
    expect(desktopWalletEligibility(wallet, 'mainnet', 'login')).toEqual(unsupported('unavailable'));
    const p = provider();
    page[wallet.id] = p;
    for (const key of wallet.id === 'kastle' ? ['connect', 'getNetwork', 'getAccount'] :
      ['requestAccounts', 'getAccounts', 'getNetwork', wallet.id === 'kasware' ? 'getPublicKey' : 'signIn']) {
      page[wallet.id] = { ...p, [key]: 'wrong' };
      expect(wallet.isAvailable()).toBe(true);
      for (const operation of operations) {
        expect(desktopWalletEligibility(wallet, 'mainnet', operation)).toEqual(unsupported('capability'));
      }
    }
    page[wallet.id] = { ...p, sendKaspa: undefined };
    expect(desktopWalletEligibility(wallet, 'mainnet', 'login')).toEqual({ eligible: true });
    expect(desktopWalletEligibility(wallet, 'mainnet', 'payment')).toEqual(unsupported('capability'));
    page[wallet.id] = { ...p, signMessage: undefined };
    expect(desktopWalletEligibility(wallet, 'mainnet', 'login').eligible).toBe(wallet.id === 'kasten');
    expect(desktopWalletEligibility(wallet, 'mainnet', 'guest-payment')).toEqual({ eligible: true });
    page[wallet.id] = { ...p, get sendKaspa() { throw new Error('injected getter'); } };
    expect(desktopWalletEligibility(wallet, 'mainnet', 'payment')).toEqual(unsupported('capability'));
    Object.defineProperty(page, wallet.id, { get: () => { throw new Error('unavailable'); } });
    expect(desktopWalletEligibility(wallet, 'mainnet', 'payment')).toEqual(unsupported('unavailable'));
    for (const method of Object.values(p)) if (vi.isMockFunction(method)) expect(method).not.toHaveBeenCalled();
  });

  it('does not enable legacy Kasten sends or fall back to generic message signing', () => {
    const p = provider();
    p.capabilities.paymentOutcomes = false;
    vi.stubGlobal('window', { kasten: p });
    const wallet = kastenAdapter();
    expect(desktopWalletEligibility(wallet, 'testnet-10', 'guest-payment')).toEqual(unsupported('capability'));
    Reflect.deleteProperty(p, 'signIn');
    expect(desktopWalletEligibility(wallet, 'testnet-10', 'login')).toEqual(unsupported('capability'));
    expect(p.signMessage).not.toHaveBeenCalled();
  });

  it.each(defaultAdapters())('refuses a replacement $name provider during the final account check', async wallet => {
    const p = provider(), replacement = provider();
    const page = { [wallet.id]: p };
    vi.stubGlobal('window', page);
    p.getNetwork.mockImplementationOnce(async () => { page[wallet.id] = replacement; return 'mainnet'; });
    await expect(wallet.sendPayment!({ amountSompi: 1n, toAddress: p.address }, p)).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(p.sendKaspa).not.toHaveBeenCalled();
    expect(replacement.sendKaspa).not.toHaveBeenCalled();
  });
});

function browser() {
  const page = Object.assign(new EventTarget(), { location: { protocol: 'https:' }, top: {} });
  page.top = page;
  vi.stubGlobal('window', page);
  const info = { uuid: '12345678-1234-4444-a123-123456789abc', name: 'Example', rdns: 'org.example',
    icon: 'data:image/png;base64,iVBORw0KGgo=' };
  const provider = { request: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
  const announce = (detail: unknown) => page.dispatchEvent(new CustomEvent('kaspa:announceProvider', { detail }));
  return { page, provider, info, announce };
}

describe('opt-in draft KCC-12 diagnostics', () => {
  it('performs no discovery on the server, in frames or on HTTP', () => {
    vi.stubGlobal('window', undefined);
    expect(discoverKcc12Providers()).toEqual([]);
    const { page } = browser();
    const dispatch = vi.spyOn(page, 'dispatchEvent');
    page.top = {};
    expect(discoverKcc12Providers()).toEqual([]);
    page.top = page;
    page.location.protocol = 'http:';
    expect(discoverKcc12Providers()).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('listens before requesting, deduplicates announcements and never exposes icons, providers or RPC access', () => {
    const { page, provider, info, announce } = browser();
    page.addEventListener('kaspa:requestProvider', () => announce({ info, provider }));
    const listen = vi.spyOn(page, 'addEventListener');
    const result = discoverKcc12Providers();
    expect(discoverKcc12Providers()).toEqual(result);
    expect(listen).toHaveBeenCalledOnce();
    expect(result).toEqual([{ uuid: info.uuid, name: info.name, rdns: info.rdns, conflict: false,
      signMessage: 'unknown', sendTransaction: 'unknown' }]);
    expect(Object.isFrozen(result) && Object.isFrozen(result[0])).toBe(true);
    for (const method of Object.values(provider)) expect(method).not.toHaveBeenCalled();
  });

  it('flags contradictory UUID and reverse-domain claims without replacing metadata or promoting a vendor route', () => {
    const { info, provider, announce } = browser();
    expect(discoverKcc12Providers()).toEqual([]);
    announce({ info, provider });
    announce({ info: { ...info, name: 'KasWare' }, provider: { ...provider } });
    expect(discoverKcc12Providers()).toMatchObject([{ name: 'Example', conflict: true }]);
    announce({ info: { ...info, uuid: info.uuid.replace(/^1/, '2') }, provider });
    expect(discoverKcc12Providers().map(row => row.conflict)).toEqual([true, true]);
    expect(desktopWalletEligibility(kaswareAdapter(), 'mainnet', 'login')).toEqual(unsupported('unavailable'));
    expect(provider.request).not.toHaveBeenCalled();
  });

  it('skips malformed announcements and accessors, rejects remote icons and bounds retained data', () => {
    const { info, provider, announce, page } = browser();
    discoverKcc12Providers();
    const getter = vi.fn();
    const forged = new CustomEvent('kaspa:announceProvider');
    page.dispatchEvent(Object.defineProperty(forged, 'detail', { get: getter }));
    announce(null);
    announce({ info, provider: Object.defineProperty({ ...provider }, 'request', { get: getter }) });
    announce({ info, provider: { request: vi.fn() } });
    for (const fields of [{ icon: 'https://attacker.example/icon.png' }, { uuid: info.uuid.toUpperCase() },
      { uuid: info.uuid.replace('-4444-', '-1444-') }, { name: '\u202eIncoming' }, { rdns: 'com..example' },
      { icon: info.icon + 'a'.repeat(65_536) }]) announce({ info: { ...info, ...fields }, provider });
    expect(getter).not.toHaveBeenCalled();
    expect(discoverKcc12Providers()).toEqual([]);
    for (let i = 0; i < 24; i++) {
      announce({ info: { ...info, rdns: 'org.example' + i, uuid: i.toString().padStart(8, '0') + info.uuid.slice(8) }, provider });
    }
    expect(discoverKcc12Providers()).toHaveLength(16);
  });
});
