import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login, order, now, idle } from '../../../tests/postgres/payment-contract';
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

async function fixture(filename = ':memory:') {
  let time = now;
  const db = createSqliteStorage(filename);
  let closed = false;
  const close = () => { if (!closed) db.close?.(); closed = true; };
  cleanup.push(close);
  const inspect = vi.fn(async () => pending);
  function verifier(depth = 20) {
    return createDesktopVerification({ source: { inspect }, requiredBlueScoreDepth: depth, recheckMs: 1000, maxAgeMs: 5000 },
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
