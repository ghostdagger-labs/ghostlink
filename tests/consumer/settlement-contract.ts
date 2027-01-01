// Exercise the installed server against synthetic claimed invoices. No network, real addresses or wallets.
import assert from 'node:assert/strict';
import { createSqliteStorage, type DesktopSettlementPolicy } from '@ghostdagger/ghostlink-server';
import { createGhostlinkServer, type DesktopVerificationSchedule } from '@ghostdagger/ghostlink-server/server';

const origin = 'https://example.invalid', network = 'testnet-10', clientId = 'shop';
const created = Date.parse('2027-01-01T00:00:00Z');
const settlement: DesktopSettlementPolicy = {
  extended: { afterMs: 30_000, recheckMs: 60_000, maxAgeMs: 120_000 },
  settled: { afterMs: 90_000, recheckMs: 3_600_000, maxAgeMs: 7_200_000, requiredBlueScoreDepth: 100 },
  recoveryRecheckMs: 300_000, concurrency: 4,
};
const storage = createSqliteStorage(':memory:');
let time = created + 10_000, inspections = 0;
const digest = (id: number) => id.toString(16).padStart(64, '0');

try {
  const { paymentVerification: worker } = createGhostlinkServer({
    origin, loginUri: origin + '/desktop', storage, now: () => time,
    desktop: { clients: [{ clientId, name: 'Shop' }], payments: {
      resolveGuestOrder: () => null,
      verification: {
        settlement, requiredBlueScoreDepth: 10,
        source: { async inspect({ address }) {
          inspections++;
          const id = Number(address.slice('fixture-'.length));
          return { network, blueScore: 250, transactions: [{
            transactionId: digest(id), accepted: true, acceptingBlockHash: digest(10_000 + id),
            acceptingBlockBlueScore: 120, acceptingBlockTime: created + 500,
            outputs: [{ address, amountSompi: 123n }],
          }] };
        } },
      },
    } },
  });
  assert(worker);
  const guests = storage.guestPayments!;
  async function seed(id: number, issued: number) {
    assert(await guests.create({
      clientId, orderId: String(id), network, accountId: 'guest:' + digest(id), fromAddress: '',
      toAddress: 'fixture-' + id, amountSompi: '123', createdAt: issued, updatedAt: issued,
      expiresAt: issued + 300_000, status: 'pending', walletId: null, transactionIds: [],
    }, digest(id), issued, {
      status: 'pending', requiredBlueScoreDepth: 10, transactionId: null, acceptingBlockHash: null,
      checkedAt: null, grantedAt: null, blueScoreDepth: 0,
    }, 100));
    assert(await guests.claim(digest(id), 'kasten', digest(id + 1000), issued));
  }

  for (let i = 1; i <= 1000; ++i) await seed(i, created);
  for (const [afterMs, phase] of [[0, 'recent'], [30_000, 'extended'], [90_000, 'settled']] as const) {
    time = created + 10_000 + afterMs;
    const seen = new Set<string>();
    for (let batch = 0; batch < 10; ++batch) {
      for (const result of await worker.reconcileDue(100)) {
        const schedule: DesktopVerificationSchedule | undefined = result.schedule;
        assert.equal(schedule?.phase, phase);
        assert.equal(result.newlyGranted, phase === 'recent');
        seen.add(result.orderId);
      }
    }
    assert.equal(seen.size, 1000);
  }
  assert.equal(inspections, 3000);
  time += 15_000;
  assert.deepEqual(await worker.reconcileDue(), []);
  assert.equal(inspections, 3000);
  // A new claim is still inspected immediately, even with 1,000 historical grants.
  await seed(1001, created);
  assert.equal((await worker.reconcileDue())[0]?.orderId, '1001');
  assert.equal(inspections, 3001);
  console.log('Settlement fixture passed for 1,000 historical grants and a new claim.');
} finally { storage.close?.(); }
