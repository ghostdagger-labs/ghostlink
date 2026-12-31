import { afterEach, expect, it, vi } from 'vitest';
import { createGhostlinkDesktop, createTauriDesktopClient, type DesktopTransport } from './index';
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
