import type { Network } from '@ghostdagger/ghostlink-core';

/** Immutable order details and the last wallet-reported outcome. All times are Unix milliseconds. */
export interface DesktopPaymentRecord {
  clientId: string;
  orderId: string;
  accountId: string;
  network: Network;
  fromAddress: string;
  toAddress: string;
  /** Exact decimal integer, never converted to a JavaScript number. */
  amountSompi: string;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
  status: 'pending' | 'denied' | 'expired' | 'unknown' | 'rejected' | 'submitted';
  walletId: 'kasware' | 'kastle' | 'kasten' | null;
  transactionIds: readonly string[];
}

type Wallet = NonNullable<DesktopPaymentRecord['walletId']>;
type Outcome = 'submitted' | 'rejected' | 'unknown';

/** Durable desktop payment intents. Store only hashes of session, request and report secrets.
 * An order ID is single-use per client, including after denial, expiry or an uncertain outcome.
 */
export interface DesktopPaymentStorage {
  /** Insert a pending order exactly once, bound to its active originating desktop session. */
  create(record: DesktopPaymentRecord, sessionHash: string, requestHash: string, now: number, idleMs: number): Promise<boolean>;
  /** Read by verified identity. Pending orders expire if the original session becomes invalid. */
  read(clientId: string, orderId: string, accountId: string, now: number, idleMs: number): Promise<DesktopPaymentRecord | null>;
  /** Look up an unclaimed, unexpired order with an active originating session. */
  inspect(requestHash: string, now: number, idleMs: number): Promise<DesktopPaymentRecord | null>;
  /** Deny an eligible pending order atomically, before any wallet handoff. */
  deny(requestHash: string, now: number, idleMs: number): Promise<boolean>;
  /** Atomically claim an eligible order before prompting. A lost response leaves it unknown and blocks another attempt. */
  claim(requestHash: string, walletId: Wallet, reportHash: string, now: number, idleMs: number): Promise<boolean>;
  /** Accept one wallet outcome within 30 minutes of claim, including after logout. Submission never implies confirmation. */
  report(reportHash: string, status: Outcome, transactionIds: readonly string[], now: number): Promise<boolean>;
}

type Row = Record<string, unknown>;
export type QueryOne = (sql: string, values: (string | number | null)[]) => Promise<Row | undefined>;
const reportWindowMs = 30 * 60_000;

// Both engines support BIGINT timestamps, numbered parameters, ->> and RETURNING.
// Only the Postgres adapter supplies a validated, quoted schema name.
export function paymentSchema(schema?: string) {
  const prefix = schema ? schema + '.' : '';
  // Deliberately no session FK. Receipts and duplicate-order protection outlive
  // logout and session pruning. A report hash stays reserved after consumption.
  return `CREATE TABLE IF NOT EXISTS ${prefix}desktop_payments (
    client_id TEXT NOT NULL, order_id TEXT NOT NULL, account_id TEXT NOT NULL,
    network TEXT NOT NULL, from_address TEXT NOT NULL, to_address TEXT NOT NULL, amount_sompi TEXT NOT NULL,
    created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
    session_hash TEXT NOT NULL, request_hash TEXT NOT NULL UNIQUE, report_hash TEXT UNIQUE, report_expires BIGINT,
    status TEXT NOT NULL CHECK (status IN ('pending','denied','expired','unknown','rejected','submitted')),
    wallet_id TEXT CHECK (wallet_id IN ('kasware','kastle','kasten')), transaction_ids TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (client_id, order_id),
    CHECK (report_expires IS NULL OR (status='unknown' AND report_hash IS NOT NULL))
  );`;
}

export function paymentRecord(row: Row): DesktopPaymentRecord {
  // Project public fields explicitly so neither private hash nor report authority
  // can be returned by read() or inspect(). Both drivers return JSON text here.
  return {
    clientId: row.client_id as string, orderId: row.order_id as string, accountId: row.account_id as string,
    network: row.network as Network, fromAddress: row.from_address as string, toAddress: row.to_address as string,
    amountSompi: row.amount_sompi as string, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
    updatedAt: Number(row.updated_at), status: row.status as DesktopPaymentRecord['status'],
    walletId: row.wallet_id as Wallet | null, transactionIds: JSON.parse(row.transaction_ids as string),
  };
}

// Verification is opt-in. Keep the original INSERT shape for ordinary payments
// so existing Postgres installations can still run without the new migration.
export async function insertPayment(one: QueryOne, schema: string | undefined, r: DesktopPaymentRecord,
  sessionHash: string, requestHash: string, now: number, idleMs: number,
  verification?: { state: string; startBlueScore: number; requiredBlueScoreDepth: number }): Promise<boolean> {
  if (r.status !== 'pending' || r.walletId !== null || r.transactionIds.length || r.expiresAt <= now) return false;
  const prefix = schema ? schema + '.' : '';
  const values = [r.clientId, r.orderId, r.accountId, r.network, r.fromAddress, r.toAddress, r.amountSompi,
    r.createdAt, r.expiresAt, r.updatedAt, sessionHash, requestHash, now, now - idleMs];
  if (verification) values.push(verification.state, verification.startBlueScore, verification.requiredBlueScoreDepth);
  try {
    const row = await one(`INSERT INTO ${prefix}desktop_payments (
        client_id, order_id, account_id, network, from_address, to_address, amount_sompi,
        created_at, expires_at, updated_at, session_hash, request_hash, status
        ${verification ? ', verification_state, start_blue_score, required_blue_score_depth, next_check_at' : ''})
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,s.hash,$12,'pending'${verification ? ',$15,$16,$17,$8' : ''}
      FROM ${prefix}desktop_sessions s
      WHERE s.hash=$11 AND s.client_id=$1 AND s.data->>'accountId'=$3
        AND s.data->>'network'=$4 AND s.data->>'address'=$5 AND s.expires>$13 AND s.last_seen>$14
        ${schema ? 'FOR UPDATE OF s' : ''}
      ON CONFLICT DO NOTHING RETURNING order_id`, values);
    return !!row;
  } catch (cause) {
    // The Postgres recipient reservation trigger aborts the entire insert.
    const err = cause as { code?: string; constraint?: string };
    if (err?.code === '23505' && err.constraint === 'desktop_payment_recipient_reserved') return false;
    throw cause;
  }
}

export function paymentStorage(one: QueryOne, schema?: string): DesktopPaymentStorage {
  const prefix = schema ? schema + '.' : '';
  const orders = prefix + 'desktop_payments', sessions = prefix + 'desktop_sessions';
  // Each transition is one statement. Postgres locks the original session until
  // commit to serialize with DELETE on logout. SQLite serializes writers itself.
  const lock = schema ? ' FOR UPDATE OF s' : '';
  const owner = `s.hash=p.session_hash AND s.client_id=p.client_id AND s.data->>'accountId'=p.account_id
    AND s.data->>'network'=p.network AND s.data->>'address'=p.from_address`;
  const pending = `request_hash=$1 AND status='pending' AND expires_at>$2`;
  const eligible = `${pending} AND EXISTS (SELECT 1 FROM ${sessions} s
    WHERE ${owner} AND s.expires>$2 AND s.last_seen>$3${lock})`;
  return {
    create: (r, sessionHash, requestHash, now, idleMs) => insertPayment(one, schema, r, sessionHash, requestHash, now, idleMs),
    async read(clientId, orderId, accountId, now, idleMs) {
      const key = [clientId, orderId, accountId];
      const match = 'client_id=$1 AND order_id=$2 AND account_id=$3';
      // Persist expiry. A subsequent login for the same account can inspect the
      // order but can never replace or reactivate the original payment request.
      const expired = await one(`UPDATE ${orders} AS p SET status='expired', updated_at=$4
        WHERE ${match} AND status='pending' AND (expires_at<=$4 OR NOT EXISTS (
          SELECT 1 FROM ${sessions} s WHERE ${owner} AND s.expires>$4 AND s.last_seen>$5))
        RETURNING *`, [...key, now, now - idleMs]);
      const row = expired ?? await one(`SELECT * FROM ${orders} WHERE ${match}`, key);
      return row ? paymentRecord(row) : null;
    },
    async inspect(requestHash, now, idleMs) {
      const row = await one(`SELECT p.* FROM ${orders} p JOIN ${sessions} s ON ${owner}
        WHERE ${pending} AND s.expires>$2 AND s.last_seen>$3`, [requestHash, now, now - idleMs]);
      return row ? paymentRecord(row) : null;
    },
    async deny(requestHash, now, idleMs) {
      return !!await one(`UPDATE ${orders} AS p SET status='denied', updated_at=$2
        WHERE ${eligible} RETURNING order_id`, [requestHash, now, now - idleMs]);
    },
    async claim(requestHash, walletId, reportHash, now, idleMs) {
      return !!await one(`UPDATE ${orders} AS p SET status='unknown', updated_at=$2,
          wallet_id=$4, report_hash=$5, report_expires=$6
        WHERE ${eligible} AND NOT EXISTS (SELECT 1 FROM ${orders} WHERE report_hash=$5)
        RETURNING order_id`, [requestHash, now, now - idleMs, walletId, reportHash, now + reportWindowMs]);
    },
    async report(reportHash, status, transactionIds, now) {
      if (!['submitted', 'rejected', 'unknown'].includes(status) || (status === 'submitted') !== (transactionIds.length > 0)) return false;
      return !!await one(`UPDATE ${orders} SET status=$2, transaction_ids=$3, updated_at=$4, report_expires=NULL
        WHERE report_hash=$1 AND status='unknown' AND report_expires>$4 RETURNING order_id`,
      [reportHash, status, JSON.stringify(transactionIds), now]);
    },
  };
}
