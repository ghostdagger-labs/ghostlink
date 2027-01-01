import { expect } from 'vitest';
import type { GhostlinkStorage, StoredVerification } from '../../packages/ghostlink-server/src/storage';
import { idle, login, now, order } from './payment-contract';

export const initial: StoredVerification['state'] = {
  status: 'pending', requiredBlueScoreDepth: 12, blueScoreDepth: 0,
  transactionId: null, acceptingBlockHash: null, checkedAt: null, grantedAt: null,
};
const checkedAt = new Date(now + 10).toISOString();
export const confirmed: StoredVerification['state'] = {
  ...initial, status: 'confirmed', blueScoreDepth: 12, transactionId: 'e'.repeat(64),
  acceptingBlockHash: 'f'.repeat(64), checkedAt, grantedAt: checkedAt,
};

export async function checkVerificationStorage(store: GhostlinkStorage, peer: GhostlinkStorage) {
  const a = store.verification!, b = peer.verification!;
  await login(store);
  await login(peer, 'other-access', 'other');
  const create = (id: string, toAddress = id, other = false) =>
    (other ? b : a).create({ ...order(id), clientId: other ? 'other' : 'app', toAddress },
      other ? 'other-access' : 'access', id, now, idle, initial, 100);
  const legacy = (id: string, toAddress: string) =>
    store.payments!.create({ ...order(id), toAddress }, 'access', id, now, idle);
  const claim = (id: string) => peer.payments!.claim(id, 'kasten', 'report-' + id, now + 1, idle);
  expect(await legacy('old', 'shared')).toBe(true);
  expect(await legacy('other-old', 'shared')).toBe(true);
  expect(await a.load('app', 'old')).toBeNull();
  expect(await create('reserved', 'shared', true)).toBe(false);
  expect(await create('reserved')).toBe(true);
  expect(await legacy('blocked', 'reserved')).toBe(false);
  expect(await store.payments!.deny('reserved', now, idle)).toBe(true);
  expect(await create('after-denial', 'reserved', true)).toBe(false);
  // Insert conflicts and failed authorization must not burn a fresh address.
  expect(await create('reserved', 'free')).toBe(false);
  expect(await a.create(order('invalid'), 'absent', 'invalid', now, idle, initial, 100)).toBe(false);
  expect(await create('free')).toBe(true);
  expect(await create('formerly-invalid', 'recipient')).toBe(true);
  expect(await a.create(order('bad-score'), 'access', 'bad-score', now, idle, initial, -1)).toBe(false);
  const exclusive = await Promise.all([create('exclusive', 'single-use'), create('rival', 'single-use', true)]);
  expect(exclusive.filter(Boolean)).toHaveLength(1);
  const mixed = await Promise.all([legacy('ordinary', 'mixed'), create('isolated', 'mixed', true)]);
  expect(mixed.filter(Boolean)).toHaveLength(1);

  expect(await create('alpha')).toBe(true);
  expect(await create('beta', 'beta', true)).toBe(true);
  const pending = (await b.load('app', 'alpha'))!;
  expect(pending).toEqual({
    payment: { ...order('alpha'), toAddress: 'alpha' }, state: initial,
    startBlueScore: 100, grantedTransactionId: null, version: 0,
  });
  expect(await a.save(pending, confirmed, now + 30)).toBe('stale');
  expect(await b.due(now, 10)).toEqual([]);
  expect(await claim('alpha')).toBe(true);
  expect(await claim('beta')).toBe(true);
  const alpha = { clientId: 'app', orderId: 'alpha' }, beta = { clientId: 'other', orderId: 'beta' };
  expect(await b.due(now + 1, 1)).toEqual([alpha]);
  expect(await a.due(now + 1, 10)).toEqual([alpha, beta]);
  const beforeReport = (await a.load('app', 'alpha'))!;
  expect(await peer.payments!.report('report-alpha', 'submitted', ['7'.repeat(64)], now + 2)).toBe(true);
  expect(await peer.payments!.report('report-beta', 'rejected', [], now + 2)).toBe(true);
  expect(await b.save(beforeReport, confirmed, now + 30)).toBe('stale');
  const left = (await a.load('app', 'alpha'))!, right = (await b.load('other', 'beta'))!;
  expect(await a.save(left, { ...confirmed, requiredBlueScoreDepth: 1 }, now + 30)).toBe('stale');
  expect(await a.save(left, { ...confirmed, blueScoreDepth: 11 }, now + 30)).toBe('stale');
  // One transaction cannot be used to grant both orders, even across clients.
  const results = await Promise.all([a.save(left, confirmed, now + 30), b.save(right, confirmed, now + 30)]);
  expect([...results].sort()).toEqual(['duplicate', 'saved']);
  const [won, lost] = results[0] === 'saved' ? [alpha, beta] : [beta, alpha];
  const granted = (await b.load(won.clientId, won.orderId))!;
  const duplicate = (await a.load(lost.clientId, lost.orderId))!;
  expect(granted).toMatchObject({ version: 1, state: confirmed, grantedTransactionId: confirmed.transactionId });
  expect(duplicate).toMatchObject({ version: 0, state: initial, grantedTransactionId: null });
  expect(await a.save(duplicate, { ...initial, status: 'conflict', checkedAt }, now + 40)).toBe('saved');
  expect(await b.due(now + 29, 20)).toEqual([]);
  expect(await a.due(now + 30, 20)).toEqual([won]);
  const reorged = { ...initial, status: 'reorged' as const, checkedAt: new Date(now + 30).toISOString(), grantedAt: checkedAt };
  const checks = await Promise.all([a.save(granted, reorged, now + 50), b.save(granted, reorged, now + 50)]);
  expect([...checks].sort()).toEqual(['saved', 'stale']);
  const rechecked = (await a.load(won.clientId, won.orderId))!;
  expect(rechecked).toMatchObject({ version: 2, state: reorged, grantedTransactionId: confirmed.transactionId });
  const restored = { ...confirmed, checkedAt: new Date(now + 50).toISOString(), acceptingBlockHash: 'a'.repeat(64) };
  expect(await a.save(rechecked, { ...restored, transactionId: 'b'.repeat(64) }, now + 60)).toBe('duplicate');
  expect(await b.save(rechecked, { ...restored, grantedAt: restored.checkedAt }, now + 60)).toBe('stale');
  expect(await b.save(rechecked, restored, now + 60)).toBe('saved');
  expect((await b.load(won.clientId, won.orderId))?.state).toEqual(restored);
  expect(await a.due(now + 60, 10)).toEqual([lost, won]);

  // Testnets share an address prefix. Independent networks do not share a reservation or a grant.
  await login(store, 'second-network', 'app', 'testnet-11');
  const otherNetwork = { ...order('elsewhere'), network: 'testnet-11' as const, toAddress: 'alpha' };
  expect(await a.create(otherNetwork, 'second-network', 'elsewhere', now, idle, initial, 100)).toBe(true);
  expect(await claim('elsewhere')).toBe(true);
  const other = (await b.load('app', 'elsewhere'))!;
  expect(await a.save(other, confirmed, now + 30)).toBe('saved');

  // Competing scheduled workers divide available work. Abandoned reservations expire.
  const queue = a.scheduling!, otherQueue = b.scheduling!;
  const leases = await Promise.all([queue.claimDue(now + 30, now + 90), otherQueue.claimDue(now + 30, now + 90)]);
  expect(leases.filter(Boolean)).toHaveLength(1);
  const lease = leases.find(Boolean)!;
  expect(lease.payment.orderId).toBe('elsewhere');
  expect(await a.due(now + 89, 3)).toEqual([lost, won]);
  const claimed = await Promise.all([queue.claimDue(now + 90, now + 150), otherQueue.claimDue(now + 90, now + 150)]);
  expect(claimed.map(r => r!.payment.orderId).sort()).toEqual(['alpha', 'beta']);
  const retry = (await queue.claimDue(now + 90, now + 150))!;
  expect(retry.payment.orderId).toBe('elsewhere');
  const latest = { ...confirmed, checkedAt: new Date(now + 95).toISOString() };
  const window = { phase: 'recent' as const, since: now + 95, validUntil: now + 500 };
  expect(await otherQueue.save(lease, confirmed, now + 200, { ...window, since: now + 10 })).toBe('stale');
  expect(await queue.save(retry, latest, now + 200, window)).toBe('saved');
  const persisted = (await b.load('app', 'elsewhere'))!;
  expect(persisted).toMatchObject({ state: latest, confirmation: window });
  expect(persisted).not.toHaveProperty('leaseUntil');
  // An older worker cannot inadvertently carry a longer freshness window forward.
  expect(await b.save(persisted, latest, now + 205)).toBe('saved');
  expect(await a.load('app', 'elsewhere')).not.toHaveProperty('confirmation');
}
