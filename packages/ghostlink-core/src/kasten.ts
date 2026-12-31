import { GhostlinkError } from './types.js';
import { paymentIds, unknownPayment, validatePayment } from './payments.js';
import type { AuthChallenge, WalletAccount, WalletAdapter, WalletCapabilities } from './types.js';
import type { Network } from './protocol.js';

type Provider = Record<string, unknown>;
const installUrl = 'https://chromewebstore.google.com/detail/kasten-%E2%80%94-kaspa-wallet/lahpnjkpkmpnoiamcciajffkgpjgjfoi';
function provider(): Provider | undefined {
  try {
    const value = typeof window === 'undefined' ? undefined : (window as unknown as { kasten?: Provider }).kasten;
    return value?.isKasten === true ? value : undefined;
  } catch { return undefined; }
}
function supportsLogin(p: Provider | undefined): boolean {
  try {
    return typeof p?.signIn === 'function' && typeof p.requestAccounts === 'function' &&
      typeof p.getAccounts === 'function' && typeof p.getNetwork === 'function';
  } catch { return false; }
}
function supportsPayments(p: Provider | undefined): boolean {
  try {
    return supportsLogin(p) && typeof p?.sendKaspa === 'function' && (p.capabilities as { paymentOutcomes?: unknown } | undefined)?.paymentOutcomes === true;
  } catch { return false; }
}
function requireLogin(p: Provider | undefined): Provider {
  if (!p) throw new GhostlinkError('UNAVAILABLE', 'Install Kasten from the Chrome Web Store, then reload this page.');
  if (!supportsLogin(p)) throw new GhostlinkError('UNSUPPORTED', 'Update Kasten to version 0.2.0 or later from the Chrome Web Store, then reload this page to sign in.');
  return p;
}
function supportedNetwork(network: Network): void {
  if (network !== 'mainnet' && network !== 'testnet-10') throw new GhostlinkError('UNSUPPORTED', 'Kasten supports Mainnet and Testnet 10. Select one of those networks in the application.');
}
async function call(p: Provider | undefined, method: string, ...args: unknown[]): Promise<unknown> {
  if (typeof p?.[method] !== 'function') throw new GhostlinkError('UNAVAILABLE', 'Kasten is unavailable. Reload this page and reconnect.');
  try { return await (p[method] as (...args: unknown[]) => Promise<unknown>).apply(p, args); }
  catch (error) {
    if (error instanceof GhostlinkError) throw error;
    switch ((error as { code?: unknown } | null)?.code) {
      case 4001: throw new GhostlinkError('USER_REJECTED', 'The request was declined or cancelled in Kasten.');
      case 4100: throw new GhostlinkError('UNAUTHENTICATED', 'Unlock Kasten and reconnect this website.');
      case 4200: throw new GhostlinkError('UNSUPPORTED', 'Update Kasten from the Chrome Web Store, then reload this page.');
      case 4900: throw new GhostlinkError('UNAVAILABLE', 'Kasten is unavailable. Reload this page and reconnect.');
      case 4901: throw new GhostlinkError('NETWORK_MISMATCH', 'Select the application network in Kasten, then reconnect.');
      case -32600: case -32602: throw new GhostlinkError('INVALID_REQUEST', 'Kasten could not approve this login request. Start a new sign-in request.');
      case -32002: case -32005: throw new GhostlinkError('BUSY', 'Finish or reject the pending request in Kasten, then try again.');
      default: throw new GhostlinkError('SERVER_ERROR', 'Kasten could not complete this request. Check the wallet and try again.');
    }
  }
}
function addresses(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1 || value.some(a => typeof a !== 'string' || !a)) throw new GhostlinkError('INVALID_REQUEST', 'Kasten returned an invalid account response.');
  return value;
}

/** Native Kasten login, mature balances and wallet-managed payments on Mainnet/Testnet 10. HTTPS and 0.2.0 are required for login; payments require 0.3.0 / API 1.2.0. */
export function kastenAdapter(): WalletAdapter {
  let lastAccount: WalletAccount | null = null;
  async function getAccount(): Promise<WalletAccount | null> {
    const p = provider();
    if (!p) return (lastAccount = null);
    try {
      const accounts = addresses(await call(p, 'getAccounts'));
      if (!accounts.length) return (lastAccount = null);
      const network = await call(p, 'getNetwork');
      if (network !== 'mainnet' && network !== 'testnet-10') throw new GhostlinkError('NETWORK_MISMATCH', 'Select Mainnet or Testnet 10 in Kasten.');
      const current = addresses(await call(p, 'getAccounts'));
      if (current[0] !== accounts[0]) throw new GhostlinkError('ACCOUNT_CHANGED', 'Your Kasten account changed. Reconnect to continue.');
      return (lastAccount = { address: accounts[0]!, network });
    } catch (error) {
      if (error instanceof GhostlinkError && ['UNAUTHENTICATED', 'UNAVAILABLE'].includes(error.code)) return (lastAccount = null);
      throw error;
    }
  }
  return {
    id: 'kasten', name: 'Kasten', mark: 'K', kind: 'injected', installUrl,
    icon: new URL('./assets/kasten.png', import.meta.url).href,
    isAvailable: () => !!provider(),
    get capabilities(): WalletCapabilities {
      const p = provider(), login = supportsLogin(p);
      return { messageSigning: false, transactionFormats: [], transfer: supportsPayments(p), networkSwitching: false,
        authentication: login ? 'native' : 'unavailable', domainBinding: login ? 'conformance-tested' : 'unknown' };
    },
    getAccount,
    async connect(network) {
      supportedNetwork(network);
      const p = requireLogin(provider());
      const shared = addresses(await call(p, 'requestAccounts'));
      const account = await getAccount();
      if (!account || !shared.length) throw new GhostlinkError('UNAUTHENTICATED', 'Unlock Kasten and approve this website connection.');
      if (account.address !== shared[0]) throw new GhostlinkError('ACCOUNT_CHANGED', 'Your Kasten account changed. Reconnect to continue.');
      if (account.network !== network) throw new GhostlinkError('NETWORK_MISMATCH', `Select ${network === 'mainnet' ? 'Mainnet' : 'Testnet 10'} in Kasten, then reconnect here.`);
      return account;
    },
    async signIn(challenge: AuthChallenge) {
      supportedNetwork(challenge.network);
      const p = requireLogin(provider());
      const account = await getAccount();
      if (provider() !== p || !account || account.address !== challenge.address || account.network !== challenge.network) throw new GhostlinkError('ACCOUNT_CHANGED', 'Your Kasten account or network changed. Reconnect to continue.');
      const result = await call(p, 'signIn', { message: challenge.message }) as { message?: unknown; signature?: unknown } | null;
      if (result?.message !== challenge.message || typeof result.signature !== 'string' || !/^[0-9a-f]{128}$/.test(result.signature)) throw new GhostlinkError('INVALID_SIGNATURE', 'Kasten returned an invalid login signature or changed the message.');
      return { message: challenge.message, signature: result.signature };
    },
    async signMessage() { throw new GhostlinkError('UNSUPPORTED', 'Kasten does not support arbitrary message signing through Ghostlink. Use authenticate for native sign-in.'); },
    async sendPayment(input, expected) {
      const request = validatePayment(input);
      supportedNetwork(expected.network);
      const p = requireLogin(provider());
      if (!supportsPayments(p)) throw new GhostlinkError('UNSUPPORTED', 'Update Kasten to 0.3.0 or later, then reload this page to make payments.');
      const account = await getAccount();
      if (provider() !== p || !account || account.address !== expected.address || account.network !== expected.network) throw new GhostlinkError('ACCOUNT_CHANGED', 'Your Kasten account or network changed. Reconnect before making a payment.');
      if (!request.toAddress.startsWith(expected.network === 'mainnet' ? 'kaspa:' : 'kaspatest:')) throw new GhostlinkError('NETWORK_MISMATCH', 'The recipient address must match this network.');
      try {
        return paymentIds(await (p.sendKaspa as Function).call(p, { address: request.toAddress, amountSompi: request.amountSompi.toString(), network: expected.network }));
      } catch (error) {
        // API 1.2 promises these errors occur before submission. All transport,
        // runtime, malformed-result and unrecognized failures remain uncertain.
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 4001) throw new GhostlinkError('USER_REJECTED', 'The payment was declined or cancelled before submission.');
        if (code === 4100) throw new GhostlinkError('UNAUTHENTICATED', 'Unlock Kasten and reconnect before making a payment.');
        if (code === 4901) throw new GhostlinkError('NETWORK_MISMATCH', 'Select the application network in Kasten, then reconnect.');
        if (code === 4200) throw new GhostlinkError('UNSUPPORTED', 'Update Kasten and reload this page to make payments.');
        if (code === -32600 || code === -32602) throw new GhostlinkError('INVALID_REQUEST', 'Kasten rejected the payment parameters. Check the recipient and amount.');
        if (code === -32002 || code === -32005) throw new GhostlinkError('BUSY', 'Finish the pending request in Kasten before making a payment.');
        throw unknownPayment();
      }
    },
    async getBalance() {
      const balance = await call(provider(), 'getBalance') as Record<string, unknown> | null;
      for (const key of ['mature', 'pending', 'outgoing']) {
        const value = balance?.[key];
        if (typeof value !== 'string' || value.length > 128 || !/^\d+$/.test(value)) throw new GhostlinkError('INVALID_REQUEST', 'Kasten returned an invalid balance.');
      }
      return BigInt(balance!.mature as string);
    },
    async getVersion() {
      const version = provider()?.version;
      if (typeof version !== 'string' || !version) throw new GhostlinkError('UNAVAILABLE', 'Kasten is unavailable.');
      return version;
    },
    async disconnect() { await call(provider(), 'disconnect'); lastAccount = null; },
    subscribe(listener) {
      const p = provider();
      if (typeof p?.on !== 'function' || typeof p.removeListener !== 'function') return () => {};
      // Kasten repeats account events during balance/state refreshes. Only a changed
      // signing identity (or loss of authorization) invalidates the application session.
      const account = lastAccount;
      let active = true;
      const changed = () => { if (active) listener(); };
      const handlers: Record<string, (...args: unknown[]) => void> = {
        accountsChanged: value => { if (!account || !Array.isArray(value) || value.length !== 1 || value[0] !== account.address) changed(); },
        networkChanged: value => { if (!account || value !== account.network) changed(); },
        disconnect: changed,
      };
      for (const [event, handler] of Object.entries(handlers)) (p.on as Function).call(p, event, handler);
      return () => {
        if (!active) return;
        active = false;
        for (const [event, handler] of Object.entries(handlers)) (p.removeListener as Function).call(p, event, handler);
      };
    },
  };
}
