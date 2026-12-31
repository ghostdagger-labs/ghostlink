import { parseDesktopPaymentVerification, type DesktopPaymentVerification } from '@ghostdagger/ghostlink-core';
import { insertPayment, paymentRecord, type DesktopPaymentRecord, type QueryOne } from './payment-storage.js';
import { hexToken } from './tokens.js';

/** Trusted server snapshot. A reorganization can change the observation but never replaces a previous grant. */
export interface StoredVerification {
  payment: DesktopPaymentRecord;
  state: DesktopPaymentVerification;
  version: number;
  grantedTransactionId: string | null;
  /** Network observation immediately before issuance. Never sent to the browser. */
  startBlueScore: number;
}

/** Durable verification and entitlement storage. Use a single writable primary across all clients. */
export interface DesktopVerificationStorage {
  /** Reserve a previously unused network and recipient pair and create the order atomically. */
  create(record: DesktopPaymentRecord, sessionHash: string, requestHash: string, now: number, idleMs: number,
    initial: DesktopPaymentVerification, startBlueScore: number): Promise<boolean>;
  /** Internal lookup, without caller authentication. Legacy orders return null. */
  load(clientId: string, orderId: string): Promise<StoredVerification | null>;
  /** Save one observation against an unchanged version. A first grant and its transaction attribution commit together. */
  save(current: StoredVerification, next: DesktopPaymentVerification, nextCheckAt: number): Promise<'saved' | 'stale' | 'duplicate'>;
  /** Orders due for checking, including previously confirmed payments. Concurrent workers may see the same keys. */
  due(now: number, limit: number): Promise<{ clientId: string; orderId: string }[]>;
}

// Add to the order itself. A single UPDATE persists the observation, polling
// schedule and immutable entitlement with one unique transaction constraint.
export const verificationColumns = {
  verification_state: 'TEXT',
  verification_version: 'BIGINT NOT NULL DEFAULT 0',
  start_blue_score: 'BIGINT',
  required_blue_score_depth: 'BIGINT',
  next_check_at: 'BIGINT',
  granted_transaction_id: 'TEXT',
  granted_at: 'TEXT',
};

const claimed = "status IN ('unknown','submitted','rejected')";
const grantIndex = 'desktop_payments_granted_tx';
export function verificationIndexes(schema?: string) {
  const table = (schema ? schema + '.' : '') + 'desktop_payments';
  return `
    CREATE UNIQUE INDEX IF NOT EXISTS ${grantIndex} ON ${table}(network, granted_transaction_id)
      WHERE granted_transaction_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS desktop_payments_due ON ${table}(next_check_at, client_id, order_id)
      WHERE verification_state IS NOT NULL AND ${claimed};
  `;
}

type QueryAll = (sql: string, values: number[]) => Promise<Record<string, unknown>[]>;
const nonnegative = (value: number) => Number.isSafeInteger(value) && value >= 0;
// PostgreSQL BIGINTs are returned as strings. Reject malformed or lossy values.
function integer(value: unknown): number {
  const n = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !nonnegative(n)) throw new Error('Invalid desktop verification number.');
  return n;
}

function observation(input: unknown, initial: boolean) {
  try {
    const state = parseDesktopPaymentVerification(input, initial);
    return initial || state.checkedAt !== null ? state : null;
  } catch { return null; }
}

export function verificationStorage(one: QueryOne, all: QueryAll, schema?: string): DesktopVerificationStorage {
  const table = (schema ? schema + '.' : '') + 'desktop_payments';
  return {
    async create(r, sessionHash, requestHash, now, idleMs, initial, startBlueScore) {
      const state = observation(initial, true);
      if (!nonnegative(startBlueScore) || !state) return false;
      return insertPayment(one, schema, r, sessionHash, requestHash, now, idleMs,
        { state: JSON.stringify(state), startBlueScore, requiredBlueScoreDepth: state.requiredBlueScoreDepth });
    },
    async load(clientId, orderId) {
      const row = await one(`SELECT * FROM ${table} WHERE client_id=$1 AND order_id=$2 AND verification_state IS NOT NULL`, [clientId, orderId]);
      if (!row) return null;
      const startBlueScore = integer(row.start_blue_score), version = integer(row.verification_version);
      const state = observation(JSON.parse(row.verification_state as string), version === 0);
      const createdAt = integer(row.created_at), expiresAt = integer(row.expires_at);
      const updatedAt = integer(row.updated_at), due = integer(row.next_check_at);
      if (!state || state.requiredBlueScoreDepth !== integer(row.required_blue_score_depth) ||
          expiresAt <= createdAt || updatedAt < createdAt || due < createdAt ||
          !Number.isFinite(new Date(Math.max(expiresAt, updatedAt, due)).valueOf()) ||
          (state.checkedAt !== null && Date.parse(state.checkedAt) < createdAt) ||
          (version > 0 && !['unknown', 'rejected', 'submitted'].includes(row.status as string)) ||
          state.grantedAt !== row.granted_at || (row.granted_transaction_id === null) !== (row.granted_at === null) ||
          (state.grantedAt !== null && (!hexToken(row.granted_transaction_id) || Date.parse(state.grantedAt) < createdAt ||
            (state.transactionId !== null && state.transactionId !== row.granted_transaction_id)))) {
        throw new Error('Inconsistent desktop verification record.');
      }
      return {
        payment: paymentRecord(row), state, startBlueScore, version,
        grantedTransactionId: row.granted_transaction_id as string | null,
      };
    },
    async save(current, input, nextCheckAt) {
      const { payment, grantedTransactionId, state, version, startBlueScore } = current;
      const next = observation(input, false);
      if (!next || !next.checkedAt || next.requiredBlueScoreDepth !== state.requiredBlueScoreDepth) return 'stale';
      const confirmed = next.status === 'confirmed';
      if (!nonnegative(nextCheckAt) || !Number.isFinite(new Date(nextCheckAt).valueOf()) || nextCheckAt < payment.createdAt ||
          Date.parse(next.checkedAt) < (state.checkedAt ? Date.parse(state.checkedAt) : payment.createdAt) ||
          next.grantedAt !== (state.grantedAt ?? (confirmed ? next.checkedAt : null))) return 'stale';
      if (grantedTransactionId && next.transactionId && grantedTransactionId !== next.transactionId) return 'duplicate';
      try {
        const row = await one(`UPDATE ${table} SET verification_version=verification_version+1,
            verification_state=$4, next_check_at=$5, granted_transaction_id=COALESCE(granted_transaction_id,$6),
            granted_at=COALESCE(granted_at,$7)
          WHERE client_id=$1 AND order_id=$2 AND verification_version=$3 AND verification_state IS NOT NULL
            AND ${claimed} AND status=$8 AND start_blue_score=$9
            AND granted_transaction_id IS NOT DISTINCT FROM $10 AND granted_at IS NOT DISTINCT FROM $11
            AND required_blue_score_depth=$12
          RETURNING verification_version`,
        [payment.clientId, payment.orderId, version, JSON.stringify(next), nextCheckAt,
          confirmed ? next.transactionId : null, next.grantedAt, payment.status, startBlueScore,
          grantedTransactionId, state.grantedAt, next.requiredBlueScoreDepth]);
        return row ? 'saved' : 'stale';
      } catch (cause) {
        // Map only this unique constraint. Other failures (including an
        // uncertain commit) must reach the caller without automatic retries.
        const err = cause as { code?: string; constraint?: string; errcode?: number; message?: string };
        if ((err?.code === '23505' && err.constraint === grantIndex) ||
            (err?.errcode === 2067 && err.message?.includes('desktop_payments.granted_transaction_id'))) return 'duplicate';
        throw cause;
      }
    },
    async due(now, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1) return [];
      const rows = await all(`SELECT client_id, order_id FROM ${table}
        WHERE verification_state IS NOT NULL AND ${claimed} AND next_check_at<=$1
        ORDER BY next_check_at, client_id, order_id LIMIT $2`, [now, limit]);
      return rows.map(row => ({ clientId: row.client_id as string, orderId: row.order_id as string }));
    },
  };
}
