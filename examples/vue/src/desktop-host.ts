import type { VersionedDesktopTransport } from '../../../packages/ghostlink-desktop/src/index.js';

// Development fixture only. No browser launch, system clipboard, wallet or HTTP calls.
export function installDesktopHost(electron: boolean, failRestore: boolean, failHost: boolean) {
  const calls: string[] = [];
  const address = 'kaspatest:qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd';
  const identity = {
    address, accountId: 'kaspa:testnet-10:' + address.split(':')[1], network: 'testnet-10', chainId: 'kaspa:testnet-10',
    issuedAt: new Date().toISOString(), idleExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    expiresAt: new Date(Date.now() + 240_000).toISOString(),
  };
  let signedIn = false;
  let login: { resolve: (value: unknown) => void; reject: (value: string) => void } | undefined;
  let rejectCheck: ((reason: string) => void) | undefined;

  function order(orderId: string, guest: boolean) {
    calls.push((guest ? 'guest:' : 'account:') + orderId);
    return { opened: true, payment: {
      clientId: 'fixture', orderId, network: identity.network, toAddress: address, amountSompi: '123',
      status: 'pending', walletId: null, transactionIds: [], createdAt: identity.issuedAt,
      updatedAt: identity.issuedAt, expiresAt: identity.expiresAt,
      ...(guest ? { kind: 'guest' } : { accountId: identity.accountId, fromAddress: address }),
    } };
  }

  const unexpected = async () => { calls.push('unexpected'); throw new Error('Unexpected desktop operation'); };
  const host = {
    async capabilities() {
      calls.push('capabilities');
      if (failHost) {
        failHost = false;
        throw new Error('private-test-value');
      }
      return { protocolVersion: 1, accountPayments: true, guestPayments: true };
    },
    async session() {
      calls.push('session');
      if (failRestore) {
        failRestore = false;
        return new Promise((_, reject) => { rejectCheck = reject; });
      }
      return signedIn ? identity : null;
    },
    async login(notify) {
      calls.push('login');
      if (login) throw 'BUSY';
      return new Promise((resolve, reject) => {
        login = { resolve, reject };
        notify({ opened: false, expiresAt: identity.idleExpiresAt });
      });
    },
    async copyLink() { calls.push('copy'); },
    async cancel() { calls.push('cancel'); login?.reject('CANCELLED'); login = undefined; },
    async logout() { calls.push('logout'); signedIn = false; throw 'REVOCATION_PENDING'; },
    async startPayment(id) { return order(id, false); },
    async startGuestPayment(id) { return order(id, true); },
    paymentStatus: unexpected, guestPaymentStatus: unexpected,
    copyPaymentLink: unexpected, copyGuestPaymentLink: unexpected,
  } satisfies VersionedDesktopTransport;

  if (electron) Object.assign(window, { ghostlinkDesktop: host });
  else {
    class Channel { onmessage!: (value: unknown) => void; }
    function invoke(command: string, args?: { progress?: Channel; orderId?: string }) {
      switch (command) {
        case 'plugin:ghostlink|desktop_capabilities': return host.capabilities();
        case 'plugin:ghostlink|session': return host.session();
        case 'plugin:ghostlink|login': return host.login(value => args!.progress!.onmessage(value));
        case 'plugin:ghostlink|copy_link': return host.copyLink();
        case 'plugin:ghostlink|cancel_login': return host.cancel();
        case 'plugin:ghostlink|logout': return host.logout();
        case 'plugin:ghostlink|start_payment': return host.startPayment(args!.orderId!);
        case 'plugin:ghostlink|start_guest_payment': return host.startGuestPayment(args!.orderId!);
        default: return unexpected();
      }
    }
    Object.assign(window, { __TAURI__: { core: { invoke, Channel } } });
  }
  for (const name of ['kasware', 'kastle', 'kasten']) {
    Object.defineProperty(window, name, { configurable: true, get() { calls.push('web:' + name); } });
  }
  return {
    calls,
    failCheck() { rejectCheck!('https://fixture.invalid/#request=private-test-value'); },
    approve() { signedIn = true; login!.resolve(identity); login = undefined; },
  };
}
