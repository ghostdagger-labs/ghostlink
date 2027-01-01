import type { DesktopPaymentVerification } from '@ghostdagger/ghostlink-core';
import type { StoredVerification } from './verification-storage.js';

/** Merchant risk policy for confirmed orders. Durations are in milliseconds. */
export interface DesktopObservationWindow {
  /** Minimum uninterrupted time since the first clean observation in the current run. */
  afterMs: number;
  /** Time before the next inspection, measured from the latest observation. */
  recheckMs: number;
  /** Deny access once the last positive observation reaches this age. */
  maxAgeMs: number;
}

/** Opt-in server scheduling. No tier grants perpetual access or changes the original invoice depth. */
export interface DesktopSettlementPolicy {
  extended: DesktopObservationWindow;
  /** Long-term access requires extended observation and this additional minimum depth. */
  settled: DesktopObservationWindow & { requiredBlueScoreDepth: number };
  /** Continue checking unresolved orders after the acceptance window, including lost reports. */
  recoveryRecheckMs: number;
  /** Simultaneous inspections within one scheduled batch. Default 1, maximum 16. */
  concurrency?: number;
}

/** Private scheduling facts persisted atomically with one verified observation. Times are Unix milliseconds. */
export interface DesktopConfirmationWindow {
  readonly phase: 'recent' | 'extended' | 'settled';
  readonly since: number;
  /** Frozen upper bound. A new policy cannot revive an expired observation. */
  readonly validUntil: number;
}

/** Diagnostic output of a committed scheduled check. Never an entitlement or a wallet receipt. */
export interface DesktopVerificationSchedule {
  readonly phase: 'active' | 'recovery' | DesktopConfirmationWindow['phase'];
  readonly nextCheckAt: number;
  readonly validUntil: number | null;
}

export const acceptanceGraceMs = 30 * 60_000;
const day = 86_400_000;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function createSettlement(input: DesktopSettlementPolicy, recent: { recheckMs: number; maxAgeMs: number },
  requiredDepth: number) {
  // Snapshot deployment policy once. Caller mutation must not extend an existing authorization.
  const extended = { ...input?.extended }, settled = { ...input?.settled };
  const recovery = input?.recoveryRecheckMs, concurrency = input?.concurrency ?? 1;
  const valid = (window: DesktopObservationWindow) => positive(window.afterMs) &&
    positive(window.recheckMs) && positive(window.maxAgeMs) && window.maxAgeMs > window.recheckMs &&
    window.maxAgeMs <= 7 * day;
  if (!valid(extended) || !valid(settled) || extended.afterMs < recent.recheckMs ||
      extended.recheckMs <= recent.recheckMs || extended.maxAgeMs < recent.maxAgeMs ||
      settled.afterMs < extended.afterMs + extended.recheckMs || settled.recheckMs <= extended.recheckMs ||
      settled.maxAgeMs < extended.maxAgeMs || !positive(settled.requiredBlueScoreDepth) ||
      settled.requiredBlueScoreDepth < requiredDepth || !positive(recovery) ||
      recovery < recent.recheckMs || recovery > day || !positive(concurrency) || concurrency > 16) {
    throw new Error('Configure increasing settlement intervals, bounded freshness, depth and worker concurrency.');
  }

  function phaseAt(since: number, at: number, depth: number, previous: DesktopConfirmationWindow['phase']) {
    const duration = at - since;
    if (duration < extended.afterMs) return 'recent';
    if (previous !== 'recent' && duration >= settled.afterMs && depth >= settled.requiredBlueScoreDepth) return 'settled';
    return 'extended';
  }

  const windows = { recent, extended, settled };
  function validUntil(row: StoredVerification) {
    const checkedAt = Date.parse(row.state.checkedAt ?? '');
    const window = row.confirmation;
    if (!window || row.state.status !== 'confirmed') return checkedAt + recent.maxAgeMs;
    // Never promote on reads, even when the stored grant is years old or policy changes.
    const allowed = phaseAt(window.since, checkedAt, row.state.blueScoreDepth, window.phase);
    return Math.min(window.validUntil, checkedAt + windows[window.phase].maxAgeMs, checkedAt + windows[allowed].maxAgeMs);
  }

  function schedule(row: StoredVerification, next: DesktopPaymentVerification) {
    const at = Date.parse(next.checkedAt!);
    let confirmation: DesktopConfirmationWindow | null = null;
    let phase: DesktopVerificationSchedule['phase'] = 'active';
    let interval = recent.recheckMs;
    if (next.status === 'confirmed') {
      const previous = row.confirmation;
      const continuous = previous && row.state.status === 'confirmed' &&
        next.transactionId === row.state.transactionId && next.acceptingBlockHash === row.state.acceptingBlockHash &&
        next.blueScoreDepth >= row.state.blueScoreDepth && at < validUntil(row);
      const since = continuous ? previous.since : at;
      phase = phaseAt(since, at, next.blueScoreDepth, continuous ? previous.phase : 'recent');
      interval = windows[phase].recheckMs;
      confirmation = { phase, since, validUntil: at + windows[phase].maxAgeMs };
    } else if (next.status !== 'confirming' && at > row.payment.expiresAt + acceptanceGraceMs) {
      // Retain reservations and immutable grants. A late observation can recover a timely transfer.
      phase = 'recovery';
      interval = recovery;
    }
    const result: DesktopVerificationSchedule = { phase, nextCheckAt: at + interval, validUntil: confirmation?.validUntil ?? null };
    return { confirmation, result };
  }
  return { validUntil, schedule, concurrency };
}
