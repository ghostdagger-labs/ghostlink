import { GhostlinkError, type Network } from '@ghostdagger/ghostlink-core';
import type { DesktopOrder } from './desktop-payments.js';
import type { DesktopPaymentRecord } from './payment-storage.js';
import { equal, hash, hexToken, token } from './tokens.js';

/** Merchant-owned guest authorization. Keep this lookup available during receipt recovery. */
export interface DesktopGuestOrder extends DesktopOrder {
  /** Store the digest, never the plaintext credential. */
  tokenHash: string;
  /** Absolute expiry for starting, reading and accessing this order, in Unix milliseconds. */
  tokenExpiresAt: number;
  /**
   * Merchant-authorized, read-only recovery. Set only after validating a replacement
   * credential for an existing order. Keep the first token's digest here and the
   * replacement's digest in tokenHash. A recovery credential cannot launch checkout.
   */
  originalTokenHash?: string;
}

export type DesktopGuestResolver = (input: Readonly<{ clientId: string; orderId: string; network: Network }>) =>
  DesktopGuestOrder | null | Promise<DesktopGuestOrder | null>;

/** Digest a 256-bit merchant-issued credential for storage alongside one order. */
export function desktopGuestTokenHash(value: string): string {
  if (!hexToken(value)) throw new Error('Expected a 256-bit lowercase hexadecimal guest credential.');
  return hash('ghostlink-guest-v1|' + value);
}

/** Deliver token once via the merchant's trusted checkout channel. Persist only tokenHash. */
export function createDesktopGuestCredential() {
  const value = token();
  return { token: value, tokenHash: desktopGuestTokenHash(value) };
}

export function guestToken(request: Request): string | null {
  return /^Ghostlink-Guest ([0-9a-f]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
}

/** The internal owner is disjoint from all Kaspa account IDs. It never leaves trusted storage. */
export function guestAuthority(resolve: DesktopGuestResolver, origin: string, now: () => number) {
  return async (clientId: string, orderId: string, network: Network,
    proof: { token: string } | { owner: string }) => {
    const result = await resolve(Object.freeze({ clientId, orderId, network }));
    if (!result || result.network !== network || !hexToken(result.tokenHash) ||
      !Number.isSafeInteger(result.tokenExpiresAt) || result.tokenExpiresAt <= now()) return null;
    const { tokenHash, tokenExpiresAt, originalTokenHash, ...order } = result;
    const recovery = originalTokenHash !== undefined;
    // An existing browser link carries only the original owner binding. Rotation
    // must invalidate it even though recovery can read the same stored receipt.
    if (recovery && (!hexToken(originalTokenHash) || originalTokenHash === tokenHash || 'owner' in proof)) return null;
    const owner = 'guest:' + hash(JSON.stringify([origin, clientId, orderId, network, originalTokenHash ?? tokenHash]));
    if ('token' in proof ? !equal(desktopGuestTokenHash(proof.token), tokenHash) : owner !== proof.owner) return null;
    function canRead(payment: DesktopPaymentRecord) {
      if (payment.accountId !== owner || payment.clientId !== clientId || payment.orderId !== orderId ||
          payment.network !== network || payment.fromAddress !== '' || now() >= tokenExpiresAt) return false;
      return !recovery || (payment.status !== 'pending' && order.toAddress === payment.toAddress &&
        typeof order.amountSompi === 'bigint' && order.amountSompi.toString() === payment.amountSompi);
    }
    return { owner, order, tokenExpiresAt, recovery, canRead };
  };
}

export function guestDenied(): never {
  throw new GhostlinkError('UNAUTHENTICATED', 'Guest order unavailable. Check the original checkout.');
}
