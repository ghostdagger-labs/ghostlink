import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login, order, now, idle } from '../../../tests/postgres/payment-contract';
import type { DesktopSettlementPolicy } from './settlement';
import { createSqliteStorage } from './sqlite';
import { createDesktopVerification, type KaspaPaymentSnapshot, type KaspaPaymentTransaction } from './verification';

const network = 'testnet-10';
const tx: KaspaPaymentTransaction = {
  transactionId: 'a'.repeat(64), accepted: true, acceptingBlockHash: 'b'.repeat(64),
  acceptingBlockBlueScore: 110, acceptingBlockTime: now + 100,
  outputs: [{ address: 'recipient', amountSompi: 2_870_000_000_000_000_000n }],
};
const snapshot = (transactions: readonly KaspaPaymentTransaction[] = [tx], blueScore = 130): KaspaPaymentSnapshot =>
  ({ network, blueScore, transactions });
const pending = snapshot([], 100);
const clients = new Map([['app', 'Test']]);
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

async function fixture(filename = ':memory:', policy?: DesktopSettlementPolicy) {
  let time = now;
  const db = createSqliteStorage(filename);
  let closed = false;
  const close = () => { if (!closed) db.close?.(); closed = true; };
  cleanup.push(close);
  const inspect = vi.fn(async () => pending);
  function verifier(depth = 20, settlement = policy) {
    return createDesktopVerification({ source: { inspect }, requiredBlueScoreDepth: depth, recheckMs: 1000, maxAgeMs: 5000, settlement },
      { storage: db.verification, networks: [network], clients, now: () => time });
  }
  const { worker, prepare, store, entitlement } = verifier();
  const check = () => worker.reconcile('app', 'invoice');
  const access = () => entitlement('app', 'invoice', 'account');
  async function create() {
    await login(db);
    const { initial, startBlueScore } = await prepare(network, 'recipient');
    expect(await store.create(order('invoice'), 'access', 'request', time, idle, initial, startBlueScore)).toBe(true);
    expect(await worker.reconcileDue()).toEqual([]);
    expect(await check()).toBeNull();
    expect(await db.payments!.claim('request', 'kasten', 'report', time, idle)).toBe(true);
  }
  return { db, inspect, close, verifier, store, worker, check, access, create, prepare, advance: (ms: number) => { time += ms; } };
}

describe('independent Kaspa verification', () => {
  it('requires explicit depth and a capable store, and bounds source work even when a source ignores cancellation', async () => {
    const f = await fixture();
    const policy = { storage: f.store, networks: [network] as const, clients, now: () => now };
    const config = { source: { inspect: f.inspect }, requiredBlueScoreDepth: 30 };
    for (const invalid of [{ requiredBlueScoreDepth: 0 }, { requiredBlueScoreDepth: 1.2 }, { timeoutMs: 0 },
      { recheckMs: 0 }, { recheckMs: 60_000 }, { maxAgeMs: Infinity }, { source: undefined }]) {
      expect(() => createDesktopVerification({ ...config, ...invalid } as typeof config, policy)).toThrow();
    }
    expect(() => createDesktopVerification(config, { ...policy, storage: undefined })).toThrow();
    const verifier = createDesktopVerification({ ...config, timeoutMs: 5 }, policy);
    f.inspect.mockImplementationOnce(() => new Promise(() => {}));
    await expect(verifier.prepare(network, 'recipient')).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    await expect(f.worker.reconcileDue(101)).rejects.toThrow();
  });

  it('rejects historical activity before issuing an order, including unaccepted transactions', async () => {
    const f = await fixture();
    for (const txs of [[tx], [{ ...tx, accepted: false, acceptingBlockHash: null, acceptingBlockTime: null, acceptingBlockBlueScore: null }]]) {
      f.inspect.mockResolvedValueOnce(snapshot(txs));
      await expect(f.prepare(network, 'recipient')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
  });

  it.each([
    ['network mismatch', { ...snapshot(), network: 'testnet-11' }],
    ['non-integral score', snapshot([tx], 123.5)],
    ['score regressed past issuance', snapshot([], 99)],
    ['score behind accepting block', snapshot([tx], 109)],
    ['missing acceptance evidence', snapshot([{ ...tx, acceptingBlockHash: null }])],
    ['unaccepted with acceptance evidence', snapshot([{ ...tx, accepted: false }])],
    ['future block', snapshot([{ ...tx, acceptingBlockTime: now + 5000 }])],
    ['unbounded history', snapshot(Array.from({ length: 101 }, () => tx))],
    ['duplicate IDs', snapshot([tx, tx])],
    ['invalid ID', snapshot([{ ...tx, transactionId: 'short' }])],
    ['unsafe numeric amount', { ...snapshot(), transactions: [{ ...tx, outputs: [{ address: 'recipient', amountSompi: Number(tx.outputs[0]!.amountSompi) }] }] }],
  ])('fails closed on %s', async (_, data) => {
    const f = await fixture();
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValueOnce(data as KaspaPaymentSnapshot);
    expect((await f.check())?.verification.status).toBe('unavailable');
    expect(await f.access()).toBeNull();
  });

  it('never assigns stale, late, ambiguous, partial, excess, or unrelated transfers to an order', async () => {
    const f = await fixture();
    await f.create();
    f.advance(2_000_000);
    const output = tx.outputs[0]!;
    for (const transactions of [
      [{ ...tx, acceptingBlockBlueScore: 100 }], [{ ...tx, acceptingBlockTime: now - 1 }],
      [{ ...tx, acceptingBlockTime: now + 1_805_001 }],
      [{ ...tx, outputs: [{ ...output, amountSompi: output.amountSompi - 1n }] }],
      [{ ...tx, outputs: [...tx.outputs, { ...output, amountSompi: 1n }] }],
      [tx, { ...tx, transactionId: 'c'.repeat(64) }],
    ]) {
      f.inspect.mockResolvedValueOnce(snapshot(transactions));
      expect((await f.check())?.verification.status).toBe('conflict');
      expect(await f.access()).toBeNull();
    }
    for (const transactions of [[], [{ ...tx, outputs: [{ ...output, address: 'other' }] }],
      [{ ...tx, accepted: false, acceptingBlockHash: null, acceptingBlockTime: null, acceptingBlockBlueScore: null }]]) {
      f.inspect.mockResolvedValueOnce(snapshot(transactions));
      expect((await f.check())?.verification.status).toBe('pending');
    }
    expect(await f.access()).toBeNull();
  });

  it('sums matching outputs exactly, freezes depth, survives restart and issues one grant across concurrent workers', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'verification-'));
    cleanup.push(() => rmSync(directory, { recursive: true }));
    const path = join(directory, 'db.sqlite');
    const first = await fixture(path);
    await first.create();
    first.advance(100);
    first.inspect.mockResolvedValueOnce(snapshot([tx], 129));
    expect(await first.worker.reconcileDue()).toMatchObject([{ newlyGranted: false, verification: { status: 'confirming', blueScoreDepth: 19 } }]);
    expect(await first.worker.reconcileDue()).toEqual([]);
    expect(await first.access()).toBeNull();
    first.close();

    const left = await fixture(path), right = await fixture(path);
    const split = { ...tx, outputs: [
      { address: 'other', amountSompi: 1n }, { address: 'recipient', amountSompi: 100n },
      { address: 'recipient', amountSompi: 2_869_999_999_999_999_900n },
    ] };
    for (const f of [left, right]) { f.advance(1200); f.inspect.mockResolvedValue(snapshot([split])); }
    const runs = await Promise.all([left.verifier(1000).worker.reconcileDue(), right.worker.reconcileDue()]);
    expect(runs.flat().filter(r => r.newlyGranted)).toHaveLength(1);
    const grant = await left.access();
    expect(grant).toMatchObject({ orderId: 'invoice', transactionId: tx.transactionId, idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await right.access()).toEqual(grant);
    expect((await left.check())?.newlyGranted).toBe(false);
    expect(await right.verifier().entitlement('app', 'invoice', 'other')).toBeNull();
    left.close(); right.close();
    const restarted = await fixture(path);
    restarted.advance(1400);
    expect(await restarted.access()).toEqual(grant);
    expect(await restarted.worker.reconcileDue()).toEqual([]);
  });

  it('suspends access on stale checks, outage, reorg or changed transaction without issuing a second grant', async () => {
    const f = await fixture();
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValue(snapshot());
    expect((await f.check())?.newlyGranted).toBe(true);
    const grant = await f.access();
    f.advance(5000);
    expect(await f.access()).toBeNull();
    f.inspect.mockRejectedValueOnce(new Error('private provider detail'));
    expect((await f.check())?.verification).toMatchObject({ status: 'unavailable', grantedAt: grant!.grantedAt });
    expect(await f.access()).toBeNull();
    expect((await f.check())?.newlyGranted).toBe(false);
    expect(await f.access()).toEqual(grant);
    const moved = { ...tx, acceptingBlockHash: 'd'.repeat(64) };
    f.inspect.mockResolvedValueOnce(snapshot([moved]));
    expect((await f.check())?.verification.status).toBe('reorged');
    expect(await f.access()).toBeNull();
    f.inspect.mockResolvedValueOnce(snapshot([moved], 115));
    expect((await f.check())?.verification.status).toBe('confirming');
    f.inspect.mockResolvedValueOnce(snapshot([]));
    expect((await f.check())?.verification.status).toBe('reorged');
    f.inspect.mockResolvedValueOnce(snapshot([{ ...tx, transactionId: 'e'.repeat(64) }]));
    expect((await f.check())?.verification.status).toBe('conflict');
    expect(await f.access()).toBeNull();
    expect((await f.check())?.newlyGranted).toBe(false);
    expect(await f.access()).toEqual(grant);
  });
});

const settlement: DesktopSettlementPolicy = {
  extended: { afterMs: 2_000, recheckMs: 3_000, maxAgeMs: 7_000 },
  settled: { afterMs: 5_000, requiredBlueScoreDepth: 50, recheckMs: 10_000, maxAgeMs: 15_000 },
  recoveryRecheckMs: 8_000,
  concurrency: 3,
};

describe('opt-in hosted settlement', () => {
  it('rejects unsupported adapters and invalid or unbounded policy', async () => {
    const f = await fixture();
    const policy = { storage: f.db.verification!, clients, networks: [network] as const, now: () => now };
    const config = { requiredBlueScoreDepth: 20, recheckMs: 1000, maxAgeMs: 5000, source: { inspect: f.inspect } };
    const legacy = { ...policy.storage, scheduling: undefined };
    expect(() => createDesktopVerification(config, { ...policy, storage: legacy })).not.toThrow();
    expect(() => createDesktopVerification({ ...config, settlement }, { ...policy, storage: legacy })).toThrow(/scheduling/);
    for (const overrides of [
      { extended: { ...settlement.extended, afterMs: 0 } },
      { extended: { ...settlement.extended, maxAgeMs: 3000 } },
      { settled: { ...settlement.settled, afterMs: 4999 } },
      { settled: { ...settlement.settled, maxAgeMs: 8 * 86_400_000 } },
      { settled: { ...settlement.settled, requiredBlueScoreDepth: 19 } },
      { concurrency: 0 }, { concurrency: 17 }, { concurrency: 1.5 }, { recoveryRecheckMs: Infinity },
    ]) expect(() => f.verifier(20, { ...settlement, ...overrides })).toThrow(/settlement/);
  });

  it('requires continuous confirmation and extra depth, persists across restart, and caps freshness at write and read time', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'settlement-'));
    cleanup.push(() => rmSync(directory, { recursive: true }));
    const path = join(directory, 'db.sqlite');
    const f = await fixture(path, settlement);
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValue(snapshot());
    const first = await f.worker.reconcileDue();
    expect(first).toMatchObject([{ newlyGranted: true, schedule: { phase: 'recent', nextCheckAt: now + 1100 } }]);
    expect(first[0]!.verification).not.toHaveProperty('schedule');
    const grant = await f.access();
    f.advance(2000);
    expect(await f.worker.reconcileDue()).toMatchObject([{ schedule: { phase: 'extended', nextCheckAt: now + 5100 } }]);
    f.advance(2999);
    expect(await f.worker.reconcileDue()).toEqual([]);
    f.advance(1);
    expect(await f.worker.reconcileDue()).toMatchObject([{ newlyGranted: false, schedule: { phase: 'extended' } }]);
    f.inspect.mockResolvedValue(snapshot([tx], 160));
    f.advance(3000);
    expect(await f.worker.reconcileDue()).toMatchObject([{ newlyGranted: false,
      schedule: { phase: 'settled', nextCheckAt: now + 18100, validUntil: now + 23100 } }]);
    f.close();

    const restarted = await fixture(path, settlement);
    restarted.advance(18100 - 1);
    expect(await restarted.worker.reconcileDue()).toEqual([]);
    expect(await restarted.access()).toEqual(grant);
    expect(restarted.inspect).not.toHaveBeenCalled();
    // A stricter policy takes effect immediately. Increasing maxAge cannot revive expired evidence.
    const stricter = { ...settlement, settled: { ...settlement.settled, requiredBlueScoreDepth: 200 } };
    expect(await restarted.verifier(20, stricter).entitlement('app', 'invoice', 'account')).toBeNull();
    restarted.advance(5001);
    expect(await restarted.access()).toBeNull();
    const longer = { ...settlement, settled: { ...settlement.settled, maxAgeMs: 30_000 } };
    expect(await restarted.verifier(20, longer).entitlement('app', 'invoice', 'account')).toBeNull();
    restarted.inspect.mockResolvedValue(snapshot([tx], 200));
    expect(await restarted.worker.reconcileDue()).toMatchObject([{ newlyGranted: false, schedule: { phase: 'recent' } }]);
    expect(await restarted.access()).toEqual(grant);
  });

  it.each(['outage', 'reorg', 'conflict', 'depth'] as const)('resets settled evidence after %s without a second grant', async failure => {
    const f = await fixture(':memory:', settlement);
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValue(snapshot([tx], 180));
    await f.check();
    const grant = await f.access();
    f.advance(2000);
    await f.check();
    f.advance(3000);
    expect((await f.check())?.schedule?.phase).toBe('settled');
    f.advance(100);
    if (failure === 'outage') f.inspect.mockRejectedValueOnce(new Error('private provider failure'));
    if (failure === 'reorg') f.inspect.mockResolvedValueOnce(snapshot([{ ...tx, acceptingBlockHash: 'e'.repeat(64) }], 181));
    if (failure === 'conflict') f.inspect.mockResolvedValueOnce(snapshot([{ ...tx, transactionId: 'e'.repeat(64) }], 181));
    if (failure === 'depth') f.inspect.mockResolvedValueOnce(snapshot([tx], 120));
    expect(await f.check()).toMatchObject({ newlyGranted: false, schedule: { phase: 'active', validUntil: null } });
    expect(await f.access()).toBeNull();
    expect(await f.store.load('app', 'invoice')).not.toHaveProperty('confirmation');
    expect(await f.check()).toMatchObject({ newlyGranted: false, schedule: { phase: 'recent' } });
    expect(await f.access()).toEqual(grant);
  });

  it('keeps a lost report recoverable after the invoice grace period with fewer scheduled checks', async () => {
    const f = await fixture(':memory:', settlement);
    await f.create();
    f.advance(1_805_001);
    expect(await f.worker.reconcileDue()).toMatchObject([{ schedule: { phase: 'recovery', nextCheckAt: now + 1_813_001 } }]);
    expect(await f.access()).toBeNull();
    f.advance(7999);
    expect(await f.worker.reconcileDue()).toEqual([]);
    f.inspect.mockResolvedValue(snapshot([tx], 200));
    expect(await f.check()).toMatchObject({ newlyGranted: true, schedule: { phase: 'recent' } });
    expect(await f.access()).toMatchObject({ transactionId: tx.transactionId });
  });

  it('bounds parallel source work, divides claims across workers, and preserves the batch limit', async () => {
    const f = await fixture(':memory:', settlement);
    await login(f.db);
    const { initial, startBlueScore } = await f.prepare(network, 'recipient');
    for (let i = 0; i < 20; i++) {
      const id = 'invoice-' + i;
      expect(await f.store.create({ ...order(id), toAddress: id }, 'access', id, now, idle, initial, startBlueScore)).toBe(true);
      expect(await f.db.payments!.claim(id, 'kasten', 'report-' + id, now, idle)).toBe(true);
    }
    let active = 0, peak = 0;
    f.inspect.mockClear().mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return pending;
    });
    const first = await f.worker.reconcileDue(7);
    expect(first).toHaveLength(7);
    expect(peak).toBe(3);
    const results = await Promise.all([f.worker.reconcileDue(), f.verifier().worker.reconcileDue()]);
    expect(new Set([...first, ...results.flat()].map(r => r.orderId)).size).toBe(20);
    expect(f.inspect).toHaveBeenCalledTimes(20);
    expect(await f.worker.reconcileDue()).toEqual([]);
  });

  it('never revives expired evidence on policy rollback or returns a grant suspended during authorization', async () => {
    const f = await fixture(':memory:', settlement);
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValue(snapshot());
    await f.check();
    const policy = { storage: f.store, clients, networks: [network] as const, now: () => now + 5_100 };
    const legacy = createDesktopVerification({ source: { inspect: f.inspect }, requiredBlueScoreDepth: 20 }, policy);
    expect(await legacy.entitlement('app', 'invoice', 'account')).toBeNull();
    expect(await f.access()).not.toBeNull();
    const service = f.verifier();
    const access = service.entitlement('app', 'invoice', 'account', async () => {
      f.inspect.mockResolvedValueOnce(snapshot([]));
      expect((await f.check())?.verification.status).toBe('reorged');
      return now + 50_000;
    });
    expect(await access).toBeNull();
    expect(await f.access()).toBeNull();
    expect((await f.check())?.newlyGranted).toBe(false);
    expect(await service.entitlement('app', 'invoice', 'account', async () => now + 100)).toBeNull();
  });

  it('does not retry an ambiguous commit and recovers the same grant after worker failure', async () => {
    const f = await fixture(':memory:', settlement);
    await f.create();
    f.advance(100);
    f.inspect.mockResolvedValue(snapshot([tx], 180));
    const queue = f.store.scheduling!;
    const save = queue.save;
    const spy = vi.spyOn(queue, 'save').mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('acknowledgment lost');
    });
    await expect(f.worker.reconcileDue()).rejects.toThrow('acknowledgment lost');
    expect(spy).toHaveBeenCalledTimes(1);
    const grant = await f.access();
    expect(grant?.transactionId).toBe(tx.transactionId);
    expect(await f.check()).toMatchObject({ newlyGranted: false });
    expect(await f.access()).toEqual(grant);
  });
});
