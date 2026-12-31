import { paymentIds, validatePayment } from './payments.js';
import { accountId, addressPrefix, isNetwork } from './protocol.js';
import type { Network } from './protocol.js';
import { GhostlinkError } from './types.js';

/** Latest independent server observation. A previous entitlement grant can survive a reorganization. */
export interface DesktopPaymentVerification {
  readonly status: 'pending' | 'confirming' | 'confirmed' | 'reorged' | 'conflict' | 'unavailable';
  readonly transactionId: string | null;
  readonly acceptingBlockHash: string | null;
  readonly blueScoreDepth: number;
  readonly requiredBlueScoreDepth: number;
  readonly checkedAt: string | null;
  /** First server grant for this order. Downstream delivery is tracked separately. */
  readonly grantedAt: string | null;
}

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
  /** Optional when independent network verification is disabled. Never replaces the wallet report. */
  readonly verification?: DesktopPaymentVerification;
}

/** A guest order proves no wallet identity. It cannot be used as a sign-in receipt. */
export type DesktopGuestPayment = Omit<DesktopPayment, 'accountId' | 'fromAddress'> & { readonly kind: 'guest' };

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

/** Validate a public network snapshot. Set unclaimed for pending, denied or expired orders. */
export function parseDesktopPaymentVerification(input: unknown, unclaimed = false): DesktopPaymentVerification {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const keys = ['status', 'transactionId', 'acceptingBlockHash', 'blueScoreDepth', 'requiredBlueScoreDepth',
    'checkedAt', 'grantedAt'];
  if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) invalid();
  const { status, transactionId, acceptingBlockHash, blueScoreDepth, requiredBlueScoreDepth,
    checkedAt, grantedAt } = input as Record<string, unknown>;
  if (status !== 'pending' && status !== 'confirming' && status !== 'confirmed' &&
      status !== 'reorged' && status !== 'conflict' && status !== 'unavailable') invalid();
  if (typeof blueScoreDepth !== 'number' || !Number.isSafeInteger(blueScoreDepth) || blueScoreDepth < 0 ||
      typeof requiredBlueScoreDepth !== 'number' || !Number.isSafeInteger(requiredBlueScoreDepth) || requiredBlueScoreDepth <= 0 ||
      (checkedAt !== null && !timestamp(checkedAt)) || (grantedAt !== null && !timestamp(grantedAt)) ||
      (grantedAt !== null && (checkedAt === null || Date.parse(grantedAt) > Date.parse(checkedAt)))) invalid();
  const initial = status === 'pending' && checkedAt === null && grantedAt === null;
  if ((unclaimed || checkedAt === null) && !initial) invalid();
  if (status === 'confirming' || status === 'confirmed') {
    if (typeof transactionId !== 'string' || !/^[0-9a-f]{64}$/.test(transactionId) ||
        typeof acceptingBlockHash !== 'string' || !/^[0-9a-f]{64}$/.test(acceptingBlockHash) ||
        (status === 'confirmed' && (blueScoreDepth < requiredBlueScoreDepth || grantedAt === null)) ||
        (status === 'confirming' && blueScoreDepth >= requiredBlueScoreDepth)) invalid();
  } else if (transactionId !== null || acceptingBlockHash !== null || blueScoreDepth !== 0) invalid();
  return Object.freeze({ status, transactionId, acceptingBlockHash, blueScoreDepth, requiredBlueScoreDepth,
    checkedAt, grantedAt });
}

/** Validate and freeze public order metadata received from the host. Address checksum verification belongs to the server. */
export function parseDesktopPayment(value: unknown): Readonly<DesktopPayment> {
  return parseReceipt(value, false);
}

/** Reject account receipts and any identity, credential or unexpected field on guest orders. */
export function parseDesktopGuestPayment(value: unknown): Readonly<DesktopGuestPayment> {
  return parseReceipt(value, true);
}

function parseReceipt(value: unknown, guest: true): DesktopGuestPayment;
function parseReceipt(value: unknown, guest: false): DesktopPayment;
function parseReceipt(value: unknown, guest: boolean): DesktopPayment | DesktopGuestPayment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const keys = ['clientId', 'orderId', ...(guest ? ['kind'] : ['accountId', 'fromAddress']), 'network', 'toAddress', 'amountSompi',
    'createdAt', 'expiresAt', 'updatedAt', 'status', 'walletId', 'transactionIds'];
  const hasVerification = Object.hasOwn(value, 'verification');
  if (hasVerification) keys.push('verification');
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  const { kind, clientId, orderId, accountId: identity, network, fromAddress, toAddress, amountSompi,
    createdAt, expiresAt, updatedAt, status, walletId, transactionIds } = value as Record<string, unknown>;
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(clientId) ||
      typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(orderId) ||
      !isNetwork(network) || !address(toAddress, network) ||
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
  const verification = hasVerification ? parseDesktopPaymentVerification((value as Record<string, unknown>).verification, unclaimed) : undefined;
  if (verification && [verification.checkedAt, verification.grantedAt].some(date => date && Date.parse(date) < Date.parse(createdAt))) invalid();
  const receipt = { clientId, orderId, network, toAddress, amountSompi,
    createdAt, expiresAt, updatedAt, status, walletId, transactionIds: ids,
    ...(verification ? { verification } : {}) } as const;
  if (guest) {
    if (kind !== 'guest') invalid();
    return Object.freeze({ ...receipt, kind });
  }
  if (!address(fromAddress, network) || typeof identity !== 'string' || identity !== accountId(fromAddress, network)) invalid();
  return Object.freeze({ ...receipt, accountId: identity, fromAddress });
}
