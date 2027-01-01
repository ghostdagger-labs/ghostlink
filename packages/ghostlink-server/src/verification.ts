import { GhostlinkError } from '@ghostdagger/ghostlink-core';
import type { DesktopPaymentVerification, Network } from '@ghostdagger/ghostlink-core';
import type { DesktopPaymentRecord, DesktopVerificationStorage, StoredVerification } from './storage.js';
import { acceptanceGraceMs, createSettlement, type DesktopSettlementPolicy, type DesktopVerificationSchedule } from './settlement.js';
import { hash, hexToken } from './tokens.js';

/** Complete, current address history from a trusted Kaspa indexer, independent of the wallet. */
export interface KaspaPaymentSource {
  inspect(query: { network: Network; address: string; signal: AbortSignal }): Promise<KaspaPaymentSnapshot>;
}

export interface KaspaPaymentSnapshot {
  network: Network;
  /** Current virtual selected parent blue score. */
  blueScore: number;
  transactions: readonly KaspaPaymentTransaction[];
}

export interface KaspaPaymentTransaction {
  transactionId: string;
  accepted: boolean;
  acceptingBlockHash: string | null;
  acceptingBlockBlueScore: number | null;
  /** Unix milliseconds. */
  acceptingBlockTime: number | null;
  outputs: readonly { address: string | null; amountSompi: bigint }[];
}

export interface DesktopVerificationConfig {
  source: KaspaPaymentSource;
  /** Positive blue score difference required by the merchant. Frozen when the order is issued. */
  requiredBlueScoreDepth: number;
  /** Scheduling interval for subsequent observations, default 15 seconds. */
  recheckMs?: number;
  /** Entitlements fail closed when checks are older than this, default 60 seconds. */
  maxAgeMs?: number;
  /** Total budget per source snapshot, default 10 seconds. */
  timeoutMs?: number;
  /** Opt into staged freshness, durable worker leases and bounded batch parallelism. Omit for beta.5 behavior. */
  settlement?: DesktopSettlementPolicy;
}

/** Authoritative, repeatable access to a single durable grant. Use idempotencyKey for downstream effects. */
export interface DesktopPaymentEntitlement {
  readonly idempotencyKey: string;
  readonly clientId: string;
  readonly orderId: string;
  readonly accountId: string;
  readonly transactionId: string;
  readonly network: Network;
  readonly toAddress: string;
  readonly amountSompi: string;
  readonly grantedAt: string;
}

export interface ReconciliationResult {
  readonly clientId: string;
  readonly orderId: string;
  readonly verification: DesktopPaymentVerification;
  /** Only the worker that committed the first durable grant can observe true. */
  readonly newlyGranted: boolean;
  /** Only returned when this worker commits a check under a settlement policy. */
  readonly schedule?: DesktopVerificationSchedule;
}

/** Run on a trusted server or scheduled worker. Never expose these operations as public HTTP routes. */
export interface DesktopVerificationWorker {
  reconcile(clientId: string, orderId: string): Promise<ReconciliationResult | null>;
  reconcileDue(limit?: number): Promise<ReconciliationResult[]>;
}

const validScore = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const attempted = (payment: DesktopPaymentRecord) =>
  payment.status === 'unknown' || payment.status === 'submitted' || payment.status === 'rejected';
const iso = (time: number) => new Date(time).toISOString();

function assertSource(value: unknown): asserts value {
  if (!value) throw new Error('Unusable Kaspa verification evidence.');
}

// Treat integrations as untrusted at the data boundary. Do not round amounts or accept
// partial transaction records. An unavailable source is distinct from an empty history.
function validate(snapshot: KaspaPaymentSnapshot, network: Network) {
  assertSource(snapshot.network === network && validScore(snapshot.blueScore) &&
    Array.isArray(snapshot.transactions) && snapshot.transactions.length <= 100);
  const ids = new Set<string>();
  for (const tx of snapshot.transactions) {
    assertSource(hexToken(tx.transactionId) && !ids.has(tx.transactionId) && typeof tx.accepted === 'boolean');
    ids.add(tx.transactionId);
    if (tx.accepted) {
      assertSource(hexToken(tx.acceptingBlockHash) && validScore(tx.acceptingBlockBlueScore) &&
        tx.acceptingBlockBlueScore <= snapshot.blueScore && validScore(tx.acceptingBlockTime) && tx.acceptingBlockTime > 0);
    } else {
      assertSource(tx.acceptingBlockHash === null && tx.acceptingBlockTime === null && tx.acceptingBlockBlueScore === null);
    }
    assertSource(Array.isArray(tx.outputs) && tx.outputs.length > 0 && tx.outputs.length <= 10_000);
    for (const output of tx.outputs) {
      assertSource((output.address === null || typeof output.address === 'string') &&
        typeof output.amountSompi === 'bigint' && output.amountSompi > 0n && output.amountSompi <= 2_870_000_000_000_000_000n);
    }
  }
}

type Missing = 'pending' | 'reorged' | 'conflict' | 'unavailable';
function absent(previous: DesktopPaymentVerification, status: Missing, checkedAt: string | null): DesktopPaymentVerification {
  return { status, checkedAt, requiredBlueScoreDepth: previous.requiredBlueScoreDepth, grantedAt: previous.grantedAt,
    blueScoreDepth: 0, transactionId: null, acceptingBlockHash: null };
}

function evaluate(row: StoredVerification, snapshot: KaspaPaymentSnapshot, time: number): DesktopPaymentVerification {
  const { state, payment, grantedTransactionId, startBlueScore } = row;
  const checkedAt = iso(time);
  const missing = (status: Missing) => absent(state, status, checkedAt);
  assertSource(validScore(startBlueScore) && snapshot.blueScore >= startBlueScore);
  // An invoice can be paid by a rotating wallet or a third party. The one-use
  // deposit address attributes the payment, independently of any reported IDs.
  let match: KaspaPaymentTransaction | undefined;
  for (const tx of snapshot.transactions) {
    if (!tx.accepted) continue;
    let received = 0n;
    for (const output of tx.outputs) if (output.address === payment.toAddress) received += output.amountSompi;
    if (!received) continue;
    if (match || received !== BigInt(payment.amountSompi) || tx.acceptingBlockBlueScore! <= startBlueScore ||
        tx.acceptingBlockTime! < payment.createdAt || tx.acceptingBlockTime! > payment.expiresAt + acceptanceGraceMs ||
        (grantedTransactionId && tx.transactionId !== grantedTransactionId)) return missing('conflict');
    assertSource(tx.acceptingBlockTime! <= time);
    match = tx;
  }
  if (!match) {
    return missing(state.transactionId || grantedTransactionId || state.status === 'reorged' ? 'reorged' : 'pending');
  }
  // A different accepting block invalidates the previous observation. Require
  // another complete observation before granting or restoring access.
  if (state.transactionId && (state.transactionId !== match.transactionId || state.acceptingBlockHash !== match.acceptingBlockHash)) {
    return missing('reorged');
  }
  const blueScoreDepth = snapshot.blueScore - match.acceptingBlockBlueScore!;
  const confirmed = blueScoreDepth >= state.requiredBlueScoreDepth;
  return {
    status: confirmed ? 'confirmed' : 'confirming', transactionId: match.transactionId,
    acceptingBlockHash: match.acceptingBlockHash, blueScoreDepth, requiredBlueScoreDepth: state.requiredBlueScoreDepth,
    checkedAt, grantedAt: state.grantedAt ?? (confirmed ? checkedAt : null),
  };
}

export function createDesktopVerification(config: DesktopVerificationConfig, policy: {
  storage?: DesktopVerificationStorage; now(): number; clients: ReadonlyMap<string, string>; networks: readonly Network[];
}) {
  if (!policy.storage) throw new Error('Desktop payment verification requires verification storage.');
  const store = policy.storage;
  const { clients, networks, now } = policy;
  const { source, requiredBlueScoreDepth, recheckMs = 15_000, maxAgeMs = 60_000, timeoutMs = 10_000 } = config;
  if (typeof source?.inspect !== 'function' || !validScore(requiredBlueScoreDepth) || !requiredBlueScoreDepth ||
      !validScore(timeoutMs) || !timeoutMs || timeoutMs > 60_000 ||
      !validScore(recheckMs) || recheckMs < 1000 || !validScore(maxAgeMs) || maxAgeMs <= recheckMs || maxAgeMs > 86_400_000) {
    throw new Error('Configure a trusted source, positive blue score depth and bounded verification intervals.');
  }
  const settlement = config.settlement === undefined ? undefined :
    createSettlement(config.settlement, { recheckMs, maxAgeMs }, requiredBlueScoreDepth);
  const scheduling = store.scheduling;
  if (settlement && (typeof scheduling?.claimDue !== 'function' || typeof scheduling.save !== 'function')) {
    throw new Error('Settlement requires storage with atomic scheduling support.');
  }

  async function inspect(network: Network, address: string) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Verification timed out.')); }, timeoutMs);
      });
      const snapshot = await Promise.race([source.inspect({ network, address, signal: controller.signal }), timeout]);
      validate(snapshot, network);
      return snapshot;
    } finally { clearTimeout(timer); }
  }

  async function prepare(network: Network, address: string) {
    let snapshot: KaspaPaymentSnapshot;
    try { snapshot = await inspect(network, address); }
    catch { throw new GhostlinkError('SERVER_ERROR', 'Cannot check the receiving address. No payment link was issued.'); }
    if (snapshot.transactions.length) throw new GhostlinkError('INVALID_REQUEST', 'Verification requires an unused receiving address for each order.');
    const initial: DesktopPaymentVerification = {
      status: 'pending', transactionId: null, acceptingBlockHash: null, blueScoreDepth: 0,
      requiredBlueScoreDepth, checkedAt: null, grantedAt: null,
    };
    return { initial, startBlueScore: snapshot.blueScore };
  }

  function project(row: StoredVerification): DesktopPaymentVerification {
    const { state } = row;
    if (state.status !== 'confirmed' && state.status !== 'confirming') return state;
    const checked = Date.parse(state.checkedAt ?? '');
    const time = now();
    const expires = settlement?.validUntil(row) ??
      Math.min(checked + maxAgeMs, row.confirmation?.validUntil ?? Infinity);
    if (!(time >= checked && time < expires)) return absent(state, 'unavailable', state.checkedAt);
    return state;
  }

  async function reconcile(clientId: string, orderId: string): Promise<ReconciliationResult | null> {
    const current = await store.load(clientId, orderId);
    if (!current || !attempted(current.payment)) return null;
    return observe(current);
  }

  async function observe(current: StoredVerification): Promise<ReconciliationResult | null> {
    const { payment, state } = current;
    const { clientId, orderId } = payment;
    let next: DesktopPaymentVerification;
    try {
      assertSource(clients.has(clientId) && networks.includes(payment.network));
      const snapshot = await inspect(payment.network, payment.toAddress);
      next = evaluate(current, snapshot, now());
    } catch {
      next = absent(state, 'unavailable', iso(now()));
    }
    let plan = settlement?.schedule(current, next);
    const save = () => plan
      ? scheduling!.save(current, next, plan.result.nextCheckAt, plan.confirmation)
      : store.save(current, next, now() + recheckMs);
    let outcome = await save();
    if (outcome === 'duplicate') {
      next = absent(state, 'conflict', iso(now()));
      plan = settlement?.schedule(current, next);
      outcome = await save();
      if (outcome === 'duplicate') throw new Error('Payment verification storage rejected conflict state.');
    }
    if (outcome === 'stale') {
      const latest = await store.load(clientId, orderId);
      return latest && { clientId, orderId, verification: project(latest), newlyGranted: false };
    }
    return { clientId, orderId, verification: next, newlyGranted: !state.grantedAt && !!next.grantedAt,
      ...(plan && { schedule: plan.result }) };
  }

  const worker: DesktopVerificationWorker = {
    reconcile,
    async reconcileDue(limit = 20) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Use a batch size from 1 to 100.');
      const results: ReconciliationResult[] = [];
      const through = now();
      if (settlement && scheduling) {
        // Only lease work that can start immediately. Never hold database locks across source I/O.
        // Wait for all in-flight writes before reporting a storage error. Do not retry ambiguous commits.
        for (let offset = 0; offset < limit; offset += settlement.concurrency) {
          const count = Math.min(limit - offset, settlement.concurrency);
          const batch = await Promise.allSettled(Array.from({ length: count }, async () => {
            const current = await scheduling.claimDue(through, now() + timeoutMs + 5_000);
            return current && observe(current);
          }));
          let drained = false;
          for (const item of batch) {
            if (item.status === 'rejected') throw item.reason;
            if (item.value) results.push(item.value);
            else drained = true;
          }
          if (drained) break;
        }
        return results;
      }
      const orders = await store.due(through, limit);
      for (const { clientId, orderId } of orders) {
        const result = await reconcile(clientId, orderId);
        if (result) results.push(result);
      }
      return results;
    },
  };

  async function entitlement(clientId: string, orderId: string, accountId: string,
    authorizeUntil?: (payment: DesktopPaymentRecord) => Promise<number | null>): Promise<DesktopPaymentEntitlement | null> {
    const row = await store.load(clientId, orderId);
    if (!row || !clients.has(clientId) || row.payment.accountId !== accountId || !networks.includes(row.payment.network) ||
        row.payment.clientId !== clientId || row.payment.orderId !== orderId || row.state.status !== 'confirmed') return null;
    if (authorizeUntil) {
      const deadline = await authorizeUntil(row.payment);
      if (deadline === null) return null;
      // Session and merchant checks can wait on external services. Deny if a concurrent
      // worker changed the evidence or the credential expired during the final read.
      const latest = await store.load(clientId, orderId);
      if (latest?.version !== row.version || !(now() < deadline)) return null;
    }
    const { grantedAt, transactionId, status } = project(row);
    if (status !== 'confirmed' || !grantedAt || !transactionId || transactionId !== row.grantedTransactionId) return null;
    const { network, toAddress, amountSompi } = row.payment;
    return Object.freeze({
      idempotencyKey: hash(JSON.stringify(['ghostlink-payment-v1', clientId, orderId, network])),
      clientId, orderId, accountId, network, toAddress, amountSompi, transactionId, grantedAt,
    });
  }

  return { worker, prepare, project, entitlement, store };
}
