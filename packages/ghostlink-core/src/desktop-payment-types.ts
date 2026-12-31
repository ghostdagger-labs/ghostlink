import { paymentIds, validatePayment } from './payments.js';
import { accountId, addressPrefix, isNetwork } from './protocol.js';
import type { Network } from './protocol.js';
import { GhostlinkError } from './types.js';

/** Public desktop order metadata. A submitted payment is a wallet report, never proof of settlement. */
export interface DesktopPayment {
  readonly clientId: string;
  readonly orderId: string;
  readonly accountId: string;
  readonly network: Network;
  readonly fromAddress: string;
  readonly toAddress: string;
  /** Exact positive sompi in canonical decimal wire format. */
  readonly amountSompi: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
  readonly status: 'pending' | 'denied' | 'expired' | 'unknown' | 'rejected' | 'submitted';
  readonly walletId: 'kasware' | 'kastle' | 'kasten' | null;
  readonly transactionIds: readonly string[];
}

function invalid(): never {
  throw new GhostlinkError('INVALID_REQUEST', 'The desktop payment details are invalid.');
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function address(value: unknown, network: Network): value is string {
  const prefix = addressPrefix(network) + ':';
  return typeof value === 'string' && value.startsWith(prefix) && /^[a-z0-9]{61}$/.test(value.slice(prefix.length));
}

/** Validate and freeze public order metadata received from the host. Address checksum verification belongs to the server. */
export function parseDesktopPayment(value: unknown): Readonly<DesktopPayment> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const keys = ['clientId', 'orderId', 'accountId', 'network', 'fromAddress', 'toAddress', 'amountSompi',
    'createdAt', 'expiresAt', 'updatedAt', 'status', 'walletId', 'transactionIds'];
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  const { clientId, orderId, accountId: identity, network, fromAddress, toAddress, amountSompi,
    createdAt, expiresAt, updatedAt, status, walletId, transactionIds } = value as Record<string, unknown>;
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(clientId) ||
      typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(orderId) ||
      !isNetwork(network) || !address(fromAddress, network) || !address(toAddress, network) ||
      typeof identity !== 'string' || identity !== accountId(fromAddress, network) ||
      typeof amountSompi !== 'string' || !/^[1-9][0-9]{0,18}$/.test(amountSompi) ||
      !timestamp(createdAt) || !timestamp(expiresAt) || !timestamp(updatedAt) ||
      Date.parse(expiresAt) <= Date.parse(createdAt) || Date.parse(expiresAt) - Date.parse(createdAt) > 300_000 ||
      Date.parse(updatedAt) < Date.parse(createdAt)) invalid();
  validatePayment({ toAddress, amountSompi: BigInt(amountSompi) });
  if (status !== 'pending' && status !== 'denied' && status !== 'expired' &&
      status !== 'submitted' && status !== 'rejected' && status !== 'unknown') invalid();
  if (walletId !== null && walletId !== 'kasware' && walletId !== 'kastle' && walletId !== 'kasten') invalid();
  if (walletId && ((network === 'testnet-11' && walletId !== 'kasware') ||
      (walletId !== 'kasten' && BigInt(amountSompi) > BigInt(Number.MAX_SAFE_INTEGER)))) invalid();
  const unclaimed = status === 'pending' || status === 'denied' || status === 'expired';
  if (unclaimed !== (walletId === null) || !Array.isArray(transactionIds) ||
      (status !== 'submitted' && transactionIds.length !== 0)) invalid();
  let ids: readonly string[] = Object.freeze([]);
  if (status === 'submitted') {
    try { ids = paymentIds(transactionIds); } catch { invalid(); }
    for (const [index, id] of ids.entries()) {
      if (typeof id !== 'string' || id !== transactionIds[index]) invalid();
    }
  }
  return Object.freeze({ clientId, orderId, accountId: identity, network, fromAddress, toAddress, amountSompi,
    createdAt, expiresAt, updatedAt, status, walletId, transactionIds: ids });
}
