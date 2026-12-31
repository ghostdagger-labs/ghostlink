import { isNetwork, type Network } from './protocol.js';
import type { WalletAdapter, WalletDescriptor } from './types.js';

/** The hosted desktop bridge only supports these operations. */
export type DesktopWalletOperation = 'login' | 'payment' | 'guest-payment';
export type DesktopWalletEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: 'wallet' | 'operation' | 'network' | 'amount' | 'unavailable' | 'capability' };

/**
 * A wallet ID checks the server's static policy only. A descriptor checks the last discovery
 * snapshot. Pass the live built-in adapter and exact payment amount again before each handoff.
 * Eligibility never establishes identity, provider authenticity, or approval.
 */
export function desktopWalletEligibility(
  wallet: string | WalletDescriptor | WalletAdapter, network: Network,
  operation: DesktopWalletOperation, amountSompi?: bigint,
): DesktopWalletEligibility {
  const id = typeof wallet === 'string' ? wallet : wallet?.id;
  // KCC-12 announcements and manual signers cannot authorize desktop operations.
  if (id !== 'kasware' && id !== 'kastle' && id !== 'kasten') return { eligible: false, reason: 'wallet' };
  if (operation !== 'login' && operation !== 'payment' && operation !== 'guest-payment') return { eligible: false, reason: 'operation' };
  if (!isNetwork(network) || (network === 'testnet-11' && id !== 'kasware')) return { eligible: false, reason: 'network' };
  if (amountSompi !== undefined && (operation === 'login' || typeof amountSompi !== 'bigint' || amountSompi <= 0n ||
    amountSompi > 2_870_000_000_000_000_000n || (id !== 'kasten' && amountSompi > BigInt(Number.MAX_SAFE_INTEGER)))) {
    return { eligible: false, reason: 'amount' };
  }
  if (typeof wallet === 'string') return { eligible: true };
  if (wallet.kind !== 'injected') return { eligible: false, reason: 'wallet' };
  const live = 'isAvailable' in wallet;
  const available = live ? typeof wallet.isAvailable === 'function' && wallet.isAvailable() : wallet.available;
  if (available !== true) return { eligible: false, reason: 'unavailable' };
  const caps = wallet.capabilities;
  if (!caps) return { eligible: false, reason: 'capability' };
  const login = id === 'kasten'
    ? caps.authentication === 'native' && (!live || typeof wallet.signIn === 'function')
    : caps.authentication === 'compatibility' && caps.messageSigning === true && (!live || typeof wallet.signMessage === 'function');
  const payment = caps.transfer === true && (!live || typeof wallet.sendPayment === 'function');
  if ((live && (typeof wallet.connect !== 'function' || typeof wallet.getAccount !== 'function')) ||
    !(operation === 'login' ? login : payment)) return { eligible: false, reason: 'capability' };
  return { eligible: true };
}

/** Untrusted display metadata only. Neither optional RPC can be inferred from an announcement. */
export interface Kcc12ProviderDiagnostic {
  readonly uuid: string;
  readonly name: string;
  readonly rdns: string;
  readonly conflict: boolean;
  readonly signMessage: 'unknown';
  readonly sendTransaction: 'unknown';
}

interface Announcement {
  uuid: string;
  name: string;
  rdns: string;
  icon: string;
  provider: WeakRef<object>;
  conflict: boolean;
}

// Only inspect data properties. Do not run provider getters, fetch icons or ask for permissions.
function field(value: unknown, key: string, inherited = false): unknown {
  for (let i = 0; i < (inherited ? 8 : 1) && value && typeof value === 'object'; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor) return descriptor.value;
    value = Object.getPrototypeOf(value);
  }
}

function announcement(detail: unknown): Announcement | undefined {
  const info = field(detail, 'info'), provider = field(detail, 'provider');
  const uuid = field(info, 'uuid'), name = field(info, 'name'), rdns = field(info, 'rdns'), icon = field(info, 'icon');
  if (typeof uuid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid) ||
    typeof name !== 'string' || name.length > 80 || !name.trim() || /[\p{Cc}\p{Cf}<>]/u.test(name) ||
    typeof rdns !== 'string' || rdns.length > 253 || !rdns.includes('.') ||
    !rdns.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
    typeof icon !== 'string' || icon.length > 65_536 || !/^data:image\/[a-z0-9.+-]+(?:;[^,\s]{1,64})?,.+$/i.test(icon) ||
    !provider || typeof provider !== 'object' ||
    !['request', 'on', 'removeListener'].every(key => typeof field(provider, key, true) === 'function')) return;
  return { uuid, name, rdns, icon, provider: new WeakRef(provider), conflict: false };
}

const discovery = new WeakMap<Window, { seen: Announcement[]; refreshing: boolean }>();

/**
 * Opt in to KCC-12 draft discovery on a top-level HTTPS page. Installs one page-lifetime
 * listener, then requests announcements. Call again for a fresh snapshot including late arrivals.
 * Returns at most 16 records. Never exposes providers or icons and never makes an RPC call.
 */
export function discoverKcc12Providers(): readonly Kcc12ProviderDiagnostic[] {
  if (typeof window === 'undefined' || window.top !== window || window.location.protocol !== 'https:') return Object.freeze([]);
  let state = discovery.get(window);
  if (!state) {
    const seen: Announcement[] = [];
    state = { seen, refreshing: false };
    discovery.set(window, state);
    window.addEventListener('kaspa:announceProvider', event => {
      try {
        if (!(event instanceof CustomEvent)) return;
        // Read the browser's internal detail, bypassing shadowing accessors on a synthetic event.
        const next = announcement(Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail')?.get?.call(event));
        if (!next) return;
        for (const prior of seen) {
          if (prior.uuid === next.uuid || prior.rdns.toLowerCase() === next.rdns.toLowerCase()) {
            if (prior.uuid !== next.uuid || prior.rdns !== next.rdns || prior.icon !== next.icon ||
                prior.name !== next.name || prior.provider.deref() !== next.provider.deref()) {
              prior.conflict = next.conflict = true;
            }
          }
        }
        if (seen.length < 16 && !seen.some(prior => prior.uuid === next.uuid)) seen.push(next);
      } catch { /* A malformed announcement must not suppress other wallets. */ }
    });
  }
  if (!state.refreshing) {
    state.refreshing = true;
    try { window.dispatchEvent(new Event('kaspa:requestProvider')); }
    finally { state.refreshing = false; }
  }
  return Object.freeze(state.seen.map(({ uuid, name, rdns, conflict }) =>
    Object.freeze({ uuid, name, rdns, conflict, signMessage: 'unknown' as const, sendTransaction: 'unknown' as const })));
}
