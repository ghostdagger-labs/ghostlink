import { afterEach, expect, it, vi } from 'vitest';
import { createElectronDesktopClient, createGhostlinkDesktop, createTauriDesktopClient, type DesktopTransport } from './index';
import { keyAccount } from '../../../tests/fixtures/keys';

const { address, network } = keyAccount(undefined, 'testnet-10');
const session = {
  address, network, chainId: 'kaspa:testnet-10', accountId: 'kaspa:testnet-10:' + address.split(':')[1],
  issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
  idleExpiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const waiting = { opened: false, expiresAt: session.expiresAt };

function fixture() {
  return {
    login: vi.fn<DesktopTransport['login']>(async listener => { listener(waiting); return session; }),
    session: vi.fn<DesktopTransport['session']>(async () => session),
    cancel: vi.fn(async () => null),
    copyLink: vi.fn<DesktopTransport['copyLink']>(async () => null),
    logout: vi.fn(async () => null),
  } satisfies DesktopTransport;
}

afterEach(() => vi.unstubAllGlobals());

it('does no work on construction and only returns a fresh immutable identity', async () => {
  const host = fixture();
  const client = createGhostlinkDesktop(host);
  expect(host.session).not.toHaveBeenCalled();
  expect(host.login).not.toHaveBeenCalled();
  const onWaiting = vi.fn();
  const result = await client.login(onWaiting);
  expect(onWaiting).toHaveBeenCalledExactlyOnceWith(waiting);
  expect(Object.isFrozen(onWaiting.mock.calls[0]![0])).toBe(true);
  expect(Object.isFrozen(result)).toBe(true);
  expect(result).toEqual(session);
  expect(result).not.toBe(session);
  expect(await client.restoreSession()).toEqual(session);
  host.session.mockResolvedValueOnce(null);
  expect(await client.restoreSession()).toBeNull();
  host.session.mockRejectedValueOnce('accessToken=private');
  await expect(client.restoreSession()).rejects.toThrow(/^Could not complete the desktop sign-in request\.$/);
});

it.each([
  { accessToken: 'secret' }, { signature: 'secret' }, { accountId: 'other' }, { network: 'mainnet' },
  { address: 'kaspatest:abc' }, { expiresAt: 'invalid' }, { idleExpiresAt: new Date(0).toISOString() },
])('fails closed on extra fields or inconsistent session metadata (%#)', async override => {
  const host = fixture();
  const client = createGhostlinkDesktop(host);
  const invalid = { ...session, ...override };
  host.login.mockResolvedValue(invalid);
  host.session.mockResolvedValue(invalid);
  await expect(client.login()).rejects.toThrow('Invalid response');
  await expect(client.restoreSession()).rejects.toThrow('Invalid response');
});

it('rejects private data in progress or action responses without passing it to callers', async () => {
  const host = fixture();
  const client = createGhostlinkDesktop(host);
  const onWaiting = vi.fn();
  host.login.mockImplementationOnce(async listener => { listener({ ...waiting, url: 'private' }); return session; });
  await expect(client.login(onWaiting)).rejects.toThrow('Invalid response');
  expect(onWaiting).not.toHaveBeenCalled();
  expect(host.cancel).toHaveBeenCalledOnce();
  host.copyLink.mockResolvedValueOnce('private');
  await expect(client.copyLink()).rejects.toThrow('Invalid response');
});

it('shows fixed recovery messages without leaking details or retrying a request', async () => {
  const host = fixture();
  const client = createGhostlinkDesktop(host);
  host.login.mockRejectedValueOnce('Too many requests. Wait before trying again.');
  await expect(client.login()).rejects.toThrow('Too many requests');
  expect(host.login).toHaveBeenCalledOnce();
  host.copyLink.mockRejectedValueOnce('Start a new sign-in request.');
  await expect(client.copyLink()).rejects.toThrow('Start a new sign-in request.');
  host.copyLink.mockRejectedValueOnce('Start a new sign-in request. #request=private');
  await expect(client.copyLink()).rejects.toThrow('Could not complete the desktop sign-in request.');
});

it('uses the five fixed Tauri commands and ignores late channel notifications', async () => {
  class Channel { onmessage!: (value: unknown) => void; }
  let channel!: Channel;
  const invoke = vi.fn(async (command: string, args?: { progress: Channel }) => {
    if (command === 'login') {
      channel = args!.progress;
      channel.onmessage(waiting);
      return session;
    }
    return null;
  });
  vi.stubGlobal('window', { __TAURI__: { core: { invoke, Channel } } });
  const client = createTauriDesktopClient();
  const listener = vi.fn();
  await client.login(listener);
  channel.onmessage(waiting);
  expect(listener).toHaveBeenCalledOnce();
  await client.copyLink();
  await client.cancel();
  await client.restoreSession();
  await client.logout();
  expect(invoke.mock.calls).toEqual([
    ['login', { progress: channel }], ['copy_link'], ['cancel_login'], ['session'], ['logout'],
  ]);
});

it('requires the Tauri bridge and preserves a known cancellation without exposing raw failures', async () => {
  expect(() => createTauriDesktopClient()).toThrow('Tauri desktop bridge unavailable');
  const host = fixture();
  host.login.mockRejectedValueOnce('Sign-in cancelled.');
  await expect(createGhostlinkDesktop(host).login()).rejects.toThrow('Sign-in cancelled.');
});

const pending = {
  orderId: 'order-7', clientId: 'demo', accountId: session.accountId, network, fromAddress: address, toAddress: address,
  amountSompi: '987654321', status: 'pending', walletId: null, transactionIds: [],
  createdAt: session.issuedAt, updatedAt: session.issuedAt, expiresAt: session.expiresAt,
};
const submitted = { ...pending, status: 'submitted', walletId: 'kasten', transactionIds: ['a'.repeat(64), 'b'.repeat(64)] };

it('exposes only the order ID to the three native payment commands and freezes all receipt IDs', async () => {
  const invoke = vi.fn(async (cmd: string) => cmd === 'start_payment' ? { opened: true, payment: pending }
    : cmd === 'payment_status' ? { payment: submitted } : null);
  vi.stubGlobal('window', { __TAURI__: { core: { invoke, Channel: class {} } } });
  const client = createTauriDesktopClient();
  expect(await client.startPayment('order-7')).toEqual({ payment: pending, opened: true });
  await client.copyPaymentLink('order-7');
  const result = await client.paymentStatus('order-7');
  expect(result).toEqual(submitted);
  expect(Object.isFrozen(result!.transactionIds)).toBe(true);
  expect(invoke.mock.calls).toEqual(['start_payment', 'copy_payment_link', 'payment_status'].map(cmd => [cmd, { orderId: 'order-7' }]));
});

it('supports login-only hosts and never silently retries a payment or projects sensitive IPC results', async () => {
  await expect(createGhostlinkDesktop(fixture()).startPayment('order-7')).rejects.toThrow('does not support');
  const startPayment = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce('private launch link')
    .mockResolvedValueOnce({ opened: true, payment: pending, authorizationUrl: 'private' })
    .mockResolvedValueOnce({ opened: true, payment: submitted });
  const paymentStatus = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce({ payment: null })
    .mockResolvedValueOnce({ payment: { ...submitted, orderId: 'another' } })
    .mockResolvedValueOnce({ payment: { ...submitted, accessToken: 'secret' } });
  const client = createGhostlinkDesktop({ ...fixture(), startPayment, paymentStatus, copyPaymentLink: async () => 'private' });
  await expect(client.startPayment('../invalid')).rejects.toThrow('Invalid payment order ID');
  expect(startPayment).not.toHaveBeenCalled();
  await expect(client.startPayment('order-7')).rejects.toThrow(/^Could not complete the payment request\. Check the existing order status\.$/);
  expect(startPayment).toHaveBeenCalledTimes(1);
  await expect(client.startPayment('order-7')).rejects.toThrow('Invalid response');
  await expect(client.startPayment('order-7')).rejects.toThrow('Invalid response');
  expect(await client.paymentStatus('order-7')).toBeNull();
  await expect(client.paymentStatus('order-7')).rejects.toThrow('Invalid response');
  await expect(client.paymentStatus('order-7')).rejects.toThrow('invalid');
  await expect(client.copyPaymentLink('order-7')).rejects.toThrow('Invalid response');
  expect(startPayment).toHaveBeenCalledTimes(3);
});

it('requires an isolated Electron preload and never accepts a fallback generic IPC command', async () => {
  vi.stubGlobal('window', { ghostlinkDesktop: { invoke: vi.fn() } });
  expect(() => createElectronDesktopClient()).toThrow('Electron desktop bridge unavailable');
  vi.stubGlobal('window', { ghostlinkDesktop: fixture() });
  const client = createElectronDesktopClient();
  expect(await client.login()).toEqual(session);
  await expect(client.startGuestPayment('order')).rejects.toThrow('does not support');
});

const matrix = (['kasware', 'kastle', 'kasten'] as const).flatMap(walletId =>
  (['mainnet', 'testnet-10', 'testnet-11'] as const).flatMap(network =>
    (['Tauri', 'Electron'] as const).map(host => ({ network, walletId, host }))));
it.each(matrix)('$host parses $walletId $network receipts only for the intended checkout mode', async ({ network, walletId, host }) => {
  const payer = keyAccount(undefined, network);
  const toAddress = keyAccount('2'.padStart(64, '0'), network).address;
  const { accountId: _id, fromAddress: _from, ...terms } = submitted;
  const common = { ...terms, walletId, network, toAddress };
  const guest = { ...common, kind: 'guest' };
  const account = { ...common, fromAddress: payer.address, accountId: 'kaspa:' + network + ':' + payer.address.split(':')[1] };
  const transport = fixture();
  const invoke = vi.fn(async (operation: string, args: unknown) => {
    expect(args).toEqual({ orderId: pending.orderId });
    switch (operation) {
      case 'payment_status': return { payment: account };
      case 'guest_payment_status': return { payment: guest };
      case 'start_guest_payment': return { payment: account, opened: false };
      case 'start_payment': return { payment: guest, opened: false };
      case 'copy_guest_payment_link': return null;
      default: throw new Error('Unexpected operation');
    }
  });
  vi.stubGlobal('window', {
    __TAURI__: { core: { Channel: class {}, invoke } },
    ghostlinkDesktop: {
      ...transport,
      paymentStatus: (orderId: string) => invoke('payment_status', { orderId }),
      guestPaymentStatus: (orderId: string) => invoke('guest_payment_status', { orderId }),
      startGuestPayment: (orderId: string) => invoke('start_guest_payment', { orderId }),
      startPayment: (orderId: string) => invoke('start_payment', { orderId }),
      copyGuestPaymentLink: (orderId: string) => invoke('copy_guest_payment_link', { orderId }),
    },
  });
  const client = host === 'Tauri' ? createTauriDesktopClient() : createElectronDesktopClient();
  if (network === 'testnet-11' && walletId !== 'kasware') {
    await expect(client.paymentStatus(pending.orderId)).rejects.toThrow();
    await expect(client.guestPaymentStatus(pending.orderId)).rejects.toThrow();
  } else {
    expect(await client.paymentStatus(pending.orderId)).toEqual(account);
    expect(await client.guestPaymentStatus(pending.orderId)).toEqual(guest);
  }
  await expect(client.startGuestPayment(pending.orderId)).rejects.toThrow();
  await expect(client.startPayment(pending.orderId)).rejects.toThrow();
  await client.copyGuestPaymentLink(pending.orderId);
  expect(transport.login).not.toHaveBeenCalled();
  expect(transport.session).not.toHaveBeenCalled();
});
