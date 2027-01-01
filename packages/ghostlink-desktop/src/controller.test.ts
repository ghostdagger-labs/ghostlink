import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { createGhostlink, getDesktopPresentation, GhostlinkError, type GhostlinkClient, type DesktopErrorCode as CoreErrorCode } from '@ghostdagger/ghostlink-core';
import { createDesktopClient, createElectronClient, createTauriClient, createTauriDesktopClient, DesktopError, type DesktopErrorCode, type DesktopTransport } from './index';
import { keyAccount } from '../../../tests/fixtures/keys';

const { address, network } = keyAccount(undefined, 'testnet-10');
const session = {
  address, network, chainId: 'kaspa:testnet-10', accountId: 'kaspa:testnet-10:' + address.split(':')[1],
  issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
  idleExpiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const waiting = { opened: false, expiresAt: session.expiresAt };
const capabilities = { protocolVersion: 1, accountPayments: true, guestPayments: true };
const terms = {
  orderId: 'order-1', clientId: 'demo', network, toAddress: address, amountSompi: '900',
  status: 'pending', walletId: null, transactionIds: [], createdAt: session.issuedAt,
  updatedAt: session.issuedAt, expiresAt: session.expiresAt,
};
const account = { ...terms, accountId: session.accountId, fromAddress: address };
const guest = { ...terms, kind: 'guest' };

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  return {
    capabilities: vi.fn<() => Promise<unknown>>(async () => capabilities),
    session: vi.fn<DesktopTransport['session']>(async () => null),
    login: vi.fn<DesktopTransport['login']>(async progress => { progress(waiting); return session; }),
    logout: vi.fn(async () => null), cancel: vi.fn(async () => null), copyLink: vi.fn(async () => null),
    startPayment: vi.fn(async (_id: string) => ({ opened: true, payment: account })),
    paymentStatus: vi.fn(async (_id: string) => ({ payment: account })), copyPaymentLink: vi.fn(async () => null),
    startGuestPayment: vi.fn(async (_id: string) => ({ opened: true, payment: guest })),
    guestPaymentStatus: vi.fn(async (_id: string) => ({ payment: guest })), copyGuestPaymentLink: vi.fn(async () => null),
  } satisfies DesktopTransport;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('supports one passive external store contract without changing web snapshots or looking up host globals', () => {
  const web = createGhostlink({ app: { name: 'App', url: 'https://app.example' }, adapters: [] });
  const clients: GhostlinkClient[] = [web, createTauriClient(), createElectronClient(), createDesktopClient(fixture())];
  expect(clients.map(c => c.runtime)).toEqual(['web', 'tauri', 'electron', 'desktop']);
  expect(web.getSnapshot()).not.toHaveProperty('capabilities');
  for (const client of clients) {
    const snapshot = client.getSnapshot();
    const release = client.attach();
    expect(snapshot.initialization).toBe('idle');
    expect(client.getSnapshot()).toBe(snapshot);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(client.capabilities)).toBe(true);
    expect(client.capabilities.directPayments).toBe(client.runtime === 'web');
    const changed = vi.fn();
    const unsubscribe = client.subscribe(changed);
    client.open();
    expect(client.getSnapshot().open).toBe(true);
    expect(changed).toHaveBeenCalled();
    changed.mockClear();
    unsubscribe();
    client.close();
    expect(changed).not.toHaveBeenCalled();
    release(); release(); client.destroy();
    expect(() => client.attach()).toThrow(GhostlinkError);
  }
});

it.each([
  [{ ...capabilities, protocolVersion: 2 }, 'UNSUPPORTED_PROTOCOL'],
  [{ ...capabilities, guestPayments: 'true' }, 'INVALID_RESPONSE'],
  [{ ...capabilities, guestToken: 'private' }, 'INVALID_RESPONSE'],
  [null, 'INVALID_RESPONSE'],
] as const)('rejects incompatible or malformed capabilities before any privileged action (%#)', async (response, desktopCode) => {
  const host = fixture();
  host.capabilities.mockResolvedValue(response);
  const client = createDesktopClient(host);
  await expect(client.restoreSession()).rejects.toMatchObject({ desktopCode });
  await expect(client.startGuestPayment('order-1')).rejects.toMatchObject({ desktopCode });
  expect(host.session).not.toHaveBeenCalled();
  expect(host.startGuestPayment).not.toHaveBeenCalled();
  expect(client.capabilities.protocolVersion).toBeNull();
  expect(JSON.stringify(client.getSnapshot())).not.toContain('private');
});

it('requires a complete, advertised method set and never falls back to a different runtime', async () => {
  const host = fixture();
  vi.stubGlobal('window', { ghostlinkDesktop: { ...host, capabilities: undefined } });
  await expect(createElectronClient().restoreSession()).rejects.toMatchObject({ desktopCode: 'UNSUPPORTED_PROTOCOL' });
  await expect(createTauriClient().restoreSession()).rejects.toMatchObject({ desktopCode: 'TAURI_UNAVAILABLE' });
  const partial = createDesktopClient({ ...host, copyPaymentLink: undefined });
  await expect(partial.checkCapabilities()).rejects.toMatchObject({ desktopCode: 'INVALID_RESPONSE' });
  host.capabilities.mockResolvedValue({ ...capabilities, accountPayments: false, guestPayments: false });
  const client = createDesktopClient(host);
  await client.restoreSession();
  await expect(client.startPayment('order-1')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(client.startGuestPayment('order-1')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(host.startPayment).not.toHaveBeenCalled();
  expect(host.startGuestPayment).not.toHaveBeenCalled();
});

it('shares restoration across owners, rechecks at expiry and ignores a released generation', async () => {
  vi.stubGlobal('window', new EventTarget());
  vi.useFakeTimers();
  const host = fixture();
  const gate = deferred<unknown>();
  host.session.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(session);
  const client = createDesktopClient(host);
  const fresh = vi.fn();
  client.onAuthenticated(fresh);
  const first = client.attach(), second = client.attach();
  const stale = client.restoreSession();
  expect(client.restoreSession()).toBe(stale);
  await vi.advanceTimersByTimeAsync(0);
  expect(host.session).toHaveBeenCalledOnce();
  first(); first();
  expect(client.getSnapshot().initialization).toBe('restoring');
  second();
  const final = client.attach();
  gate.resolve(null);
  await expect(stale).rejects.toMatchObject({ code: 'CANCELLED' });
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getSnapshot()).toMatchObject({ initialization: 'ready', session });
  await vi.advanceTimersByTimeAsync(Date.parse(session.idleExpiresAt) - Date.now() - 1);
  expect(host.session).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(client.getSnapshot().session).toBeNull();
  expect(fresh).not.toHaveBeenCalled();
  final();
  window.dispatchEvent(new Event('focus'));
  expect(host.session).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('restores after mounting during an existing capabilities probe', async () => {
  vi.stubGlobal('window', new EventTarget());
  const host = fixture();
  const client = createDesktopClient(host);
  const probe = client.checkCapabilities();
  const release = client.attach();
  await probe;
  await vi.waitFor(() => expect(client.getSnapshot().initialization).toBe('ready'));
  expect(host.session).toHaveBeenCalledOnce();
  expect(host.capabilities).toHaveBeenCalledOnce();
  release();
});

it('keeps guest checkout independent of the keyring, including retries and focus changes', async () => {
  vi.stubGlobal('window', new EventTarget());
  const host = fixture();
  host.capabilities.mockRejectedValueOnce('TRANSPORT');
  const client = createDesktopClient(host, { restoreOnAttach: false });
  const release = client.attach();
  await expect(client.checkCapabilities()).rejects.toMatchObject({ desktopCode: 'TRANSPORT' });
  window.dispatchEvent(new Event('online'));
  await client.checkCapabilities();
  window.dispatchEvent(new Event('focus'));
  expect(client.getSnapshot()).toMatchObject({ initialization: 'idle', initializationError: null, error: null });
  await client.startGuestPayment('order-1');
  expect(client.getSnapshot()).toMatchObject({ guestPayment: guest, accountPayment: null, session: null });
  expect(host.session).not.toHaveBeenCalled();
  expect(host.login).not.toHaveBeenCalled();
  expect(host.startGuestPayment).toHaveBeenCalledExactlyOnceWith('order-1');
  release();
});

it('publishes progress and emits fresh identity only after the approval lock is released', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  await expect(client.login()).rejects.toMatchObject({ desktopCode: 'SESSION_UNRESOLVED' });
  await client.restoreSession();
  client.open();
  const ready = deferred<void>(), result = deferred<unknown>();
  host.login.mockImplementation(async onWaiting => { onWaiting(waiting); ready.resolve(); return result.promise; });
  const completed = vi.fn();
  client.onAuthenticated(() => { throw new Error('application failure'); });
  client.onAuthenticated(value => { completed(value, client.getSnapshot().busy); });
  const login = client.login();
  await ready.promise;
  expect(client.getSnapshot()).toMatchObject({ busy: true, waiting, authentication: 'authenticating', session: null });
  expect(completed).not.toHaveBeenCalled();
  await client.copyLink();
  await expect(client.login()).rejects.toMatchObject({ code: 'BUSY' });
  await expect(client.startGuestPayment('order-1')).rejects.toMatchObject({ code: 'BUSY' });
  result.resolve(session);
  expect(await login).toEqual(session);
  expect(client.getSnapshot()).toMatchObject({ busy: false, waiting: null, open: false, session });
  expect(completed).toHaveBeenCalledExactlyOnceWith(session, false);
  await expect(client.login()).rejects.toMatchObject({ desktopCode: 'ALREADY_SIGNED_IN' });
  expect(host.login).toHaveBeenCalledOnce();
});

it.each(['close', 'destroy'] as const)('cancels login before progress and revokes a late success on %s', async action => {
  const host = fixture();
  const client = createDesktopClient(host);
  await client.restoreSession();
  const fresh = vi.fn();
  client.onAuthenticated(fresh);
  const start = deferred<(value: unknown) => void>();
  const result = deferred<unknown>();
  host.login.mockImplementation(async progress => { start.resolve(progress); return result.promise; });
  const login = client.login();
  const progress = await start.promise;
  client[action]();
  progress(waiting);
  result.resolve(session);
  await expect(login).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(host.cancel).toHaveBeenCalledOnce();
  expect(host.logout).toHaveBeenCalledOnce();
  expect(client.getSnapshot().session).toBeNull();
  expect(fresh).not.toHaveBeenCalled();
});

it('revokes a resolved login with invalid progress but leaves an existing grant alone on refusal', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  await client.restoreSession();
  host.login.mockImplementationOnce(async progress => { progress({ ...waiting, link: 'private' }); return session; });
  await expect(client.login()).rejects.toMatchObject({ desktopCode: 'INVALID_RESPONSE' });
  expect(host.logout).toHaveBeenCalledOnce();
  await client.restoreSession();
  host.login.mockRejectedValueOnce('ALREADY_SIGNED_IN');
  await expect(client.login()).rejects.toMatchObject({ desktopCode: 'ALREADY_SIGNED_IN' });
  expect(host.logout).toHaveBeenCalledOnce();
});

it.each([
  ['DENIED', 'DENIED', 'USER_REJECTED'],
  ['Sign-in was declined in the browser.', 'DENIED', 'USER_REJECTED'],
  ['EXPIRED', 'EXPIRED', 'EXPIRED'],
  ['CANCELLED', 'CANCELLED', 'CANCELLED'],
  ['CANCELLED #private', 'SIGN_IN_FAILED', 'SERVER_ERROR'],
  [{ code: 'DENIED', message: 'private' }, 'SIGN_IN_FAILED', 'SERVER_ERROR'],
] as const)('maps fixed host errors to shared and desktop codes without forwarding IPC data (%#)', async (reason, desktopCode, code) => {
  const host = fixture();
  const client = createDesktopClient(host);
  await client.restoreSession();
  host.login.mockRejectedValueOnce(reason);
  await expect(client.login()).rejects.toMatchObject({ desktopCode, code });
  expect(client.getSnapshot()).toMatchObject({ busy: false, error: { desktopCode, code }, session: null });
  expect(Object.isFrozen(client.getSnapshot().error)).toBe(true);
  expect(JSON.stringify(client.getSnapshot())).not.toContain('private');
  expect(host.login).toHaveBeenCalledOnce();
  expect(host.logout).not.toHaveBeenCalled();
});

it('does not emit a stale login when a subscriber signs out at completion', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  await client.restoreSession();
  const fresh = vi.fn();
  client.onAuthenticated(fresh);
  let logout: Promise<void> | undefined;
  client.subscribe(() => {
    const { busy, session } = client.getSnapshot();
    if (!busy && session) logout = client.disconnect();
  });
  await client.login();
  await logout;
  expect(host.logout).toHaveBeenCalledOnce();
  expect(fresh).not.toHaveBeenCalled();
  expect(client.getSnapshot().session).toBeNull();
});

it.each(['release', 'destroy'] as const)('finishes an explicit logout across immediate %s', async action => {
  vi.stubGlobal('window', new EventTarget());
  const host = fixture();
  host.session.mockResolvedValueOnce(session);
  const client = createDesktopClient(host);
  const release = client.attach();
  await client.restoreSession();
  const logout = client.disconnect();
  if (action === 'release') release(); else client.destroy();
  await logout;
  expect(host.logout).toHaveBeenCalledOnce();
  expect(client.getSnapshot().session).toBeNull();
});

it('keeps failed revocation unresolved, sanitizes errors and allows explicit recovery', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  host.session.mockResolvedValueOnce(session);
  await client.restoreSession();
  host.logout.mockRejectedValueOnce('REVOCATION_PENDING');
  await expect(client.disconnect()).rejects.toBeInstanceOf(DesktopError);
  expect(client.getSnapshot()).toMatchObject({ session: null, revocationPending: true, initialization: 'error' });
  host.session.mockRejectedValueOnce('TRANSPORT: accessToken=private');
  await expect(client.restoreSession()).rejects.toMatchObject({ code: 'SERVER_ERROR', desktopCode: 'SIGN_IN_FAILED' });
  expect(client.getSnapshot().revocationPending).toBe(true);
  expect(JSON.stringify(client.getSnapshot())).not.toContain('private');
  await client.restoreSession();
  expect(client.getSnapshot()).toMatchObject({ initialization: 'ready', session: null, revocationPending: false });
});

it('keeps order observations separate, rejects account switches and never resubmits a lost report', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  await expect(client.startPayment('order-1')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  host.session.mockResolvedValueOnce(session);
  await client.restoreSession();
  await client.startGuestPayment('order-1');
  await client.startPayment('order-1');
  expect(client.getSnapshot()).toMatchObject({ accountPayment: account, guestPayment: guest });
  host.paymentStatus.mockRejectedValueOnce('private');
  await expect(client.paymentStatus('order-1')).rejects.toMatchObject({ desktopCode: 'PAYMENT_FAILED' });
  expect(client.getSnapshot().accountPayment).toBeNull();
  const other = keyAccount('2'.padStart(64, '0'), network).address;
  host.paymentStatus.mockResolvedValueOnce({ payment: { ...account, fromAddress: other, accountId: 'kaspa:testnet-10:' + other.split(':')[1] } });
  await expect(client.paymentStatus('order-1')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(client.getSnapshot()).toMatchObject({ initialization: 'error', session: null, accountPayment: null });
  expect(host.startPayment).toHaveBeenCalledExactlyOnceWith('order-1');
  await client.disconnect();
  expect(client.getSnapshot()).toMatchObject({ accountPayment: null, session: null, guestPayment: guest });
});

it('preserves a known payment result for the caller across teardown without publishing stale state', async () => {
  const host = fixture();
  const client = createDesktopClient(host);
  const gate = deferred<{ opened: boolean; payment: typeof guest }>();
  const started = deferred<void>();
  host.startGuestPayment.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
  const result = client.startGuestPayment('order-1');
  await started.promise;
  client.destroy();
  gate.resolve({ payment: guest, opened: true });
  expect((await result).payment).toEqual(guest);
  expect(client.getSnapshot().guestPayment).toBeNull();
});

class TestChannel {
  onmessage!: (message: unknown) => void;
}

it.each([true, false])('routes the supplied Tauri core through only the selected namespace (plugin=%s)', async plugin => {
  const prefix = plugin ? 'plugin:ghostlink|' : '';
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case prefix + 'desktop_capabilities': return capabilities;
      case prefix + 'session': return null;
      case prefix + 'login':
        (args?.progress as TestChannel).onmessage(waiting);
        return session;
      case prefix + 'start_payment': return { opened: true, payment: account };
      case prefix + 'guest_payment_status': return { payment: guest };
      default: throw new Error('Unexpected command');
    }
  });
  const core = { invoke, Channel: TestChannel };
  const client = createTauriClient({ core, plugin });
  expect(invoke).not.toHaveBeenCalled();
  await client.restoreSession();
  const progress = vi.fn();
  client.subscribe(() => { if (client.getSnapshot().waiting) progress(client.getSnapshot().waiting); });
  await client.login();
  expect(progress).toHaveBeenCalledWith(waiting);
  await client.startPayment('order-1');
  await client.guestPaymentStatus('order-1');
  expect(invoke.mock.calls).toEqual([
    [prefix + 'desktop_capabilities'], [prefix + 'session'], [prefix + 'login', { progress: expect.any(TestChannel) }],
    [prefix + 'start_payment', { orderId: 'order-1' }], [prefix + 'guest_payment_status', { orderId: 'order-1' }],
  ]);
  invoke.mockClear();
  const imperative = createTauriDesktopClient({ core, plugin });
  expect(await imperative.restoreSession()).toBeNull();
  expect(invoke.mock.calls).toEqual([[prefix + 'session']]);
  client.destroy();
});

it('keeps app-owned Tauri commands by default and never retries an unavailable plugin as an app command', async () => {
  const invoke = vi.fn(async (command: string) => {
    if (command.startsWith('plugin:')) throw new Error('private native diagnostic');
    return command === 'desktop_capabilities' ? capabilities : null;
  });
  vi.stubGlobal('window', { __TAURI__: { core: { invoke, Channel: TestChannel } } });
  await createTauriDesktopClient().restoreSession();
  await createTauriClient().restoreSession();
  const client = createTauriClient({ plugin: true });
  await expect(client.restoreSession()).rejects.toMatchObject({ desktopCode: 'UNSUPPORTED_PROTOCOL' });
  expect(JSON.stringify(client.getSnapshot())).not.toContain('private native diagnostic');
  expect(invoke.mock.calls.flat()).toEqual(['session', 'desktop_capabilities', 'session', 'plugin:ghostlink|desktop_capabilities']);
});

it('retries a failed guest-first host check after closing and reopening without touching the account', async () => {
  expectTypeOf<DesktopErrorCode>().toEqualTypeOf<CoreErrorCode>();
  const host = fixture();
  host.capabilities.mockRejectedValueOnce(new Error('private'));
  const client = createDesktopClient(host, { restoreOnAttach: false });
  await expect(client.checkCapabilities()).rejects.toMatchObject({ desktopCode: 'UNSUPPORTED_PROTOCOL' });
  client.open();
  client.close();
  const view = () => getDesktopPresentation(client.getSnapshot(), Date.now());
  expect(view()).toMatchObject({ disabled: false, mode: 'error', retryHost: true });
  client.open();
  expect(view().description).not.toContain('private');
  await client.checkCapabilities();
  expect(view()).toMatchObject({ disabled: false, mode: 'idle', retryHost: false });
  expect(host.session).not.toHaveBeenCalled();
  client.destroy();
});
