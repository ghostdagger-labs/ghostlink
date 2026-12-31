import { expect } from 'vitest';
import type { DesktopPaymentRecord, GhostlinkStorage, SessionRecord } from '../../packages/ghostlink-server/src/storage';

export const now = Date.parse('2026-12-01T00:00:00Z');
export const idle = 10_000;
const absolute = 20_000;
const ids = ['a'.repeat(64), 'b'.repeat(64)];

export function order(orderId: string): DesktopPaymentRecord {
  return {
    clientId: 'app', accountId: 'account', fromAddress: 'sender', network: 'testnet-10',
    orderId, toAddress: 'recipient', amountSompi: '2870000000000000000',
    createdAt: now, updatedAt: now, expiresAt: now + 5000,
    status: 'pending', walletId: null, transactionIds: [],
  };
}

/** Establish an originating desktop session through the public storage APIs. */
export async function login(store: GhostlinkStorage, access = 'access', clientId = 'app',
  network: SessionRecord['session']['network'] = 'testnet-10', time = now) {
  const now = time;
  const iso = (offset: number) => new Date(now + offset).toISOString();
  const browserHash = 'browser-' + access, profile = 'ghostlink-kaspa-v1', message = 'fixture';
  const desktop = store.desktop!;
  const session: SessionRecord['session'] = {
    address: 'sender', accountId: 'account', network, chainId: `kaspa:${network}`,
    issuedAt: iso(0), expiresAt: iso(absolute), idleExpiresAt: iso(idle),
  };
  const request = { hash: 'request-' + access, state: 'state-' + access, clientId, redirectUri: 'http://127.0.0.1:50200/callback',
    codeChallenge: 'challenge', network: session.network, expiresAt: now + 5000 };
  const desktopRequestHash = request.hash;
  await store.putBrowser({ hash: browserHash, csrf: 'csrf', expiresAt: now + absolute });
  await desktop.putRequest(request);
  await store.putChallenge({ id: access, browserHash, profile, message, address: session.address,
    network: session.network, issuedAt: now, expiresAt: iso(1000), desktopRequestHash });
  const hash = 'proof-' + access;
  expect(await store.commitLogin(access, browserHash, now, {
    hash, browserHash, lastSeen: now, session, receipt: { profile, message, signature: 'sig', desktopRequestHash },
  })).toBe(true);
  expect(await desktop.approveRequest(request.hash, browserHash, hash, 'code', now + 1000, now, idle)).toBe(true);
  expect(await desktop.exchangeCode('code', clientId, request.redirectUri, request.codeChallenge, access, now, idle)).toEqual(session);
}

/** Same behavioral contract over independent SQLite connections, pg pools and Neon pools. */
export async function checkPaymentStorage(store: GhostlinkStorage, peer: GhostlinkStorage) {
  const a = store.payments!, b = peer.payments!;
  await login(store);
  const read = (id: string, offset = 100) => b.read('app', id, 'account', now + offset, idle);
  const create = (id: string, overrides: Partial<DesktopPaymentRecord> = {}) =>
    a.create({ ...order(id), ...overrides }, 'access', id, now, idle);
  const claim = (id: string, offset = 50) => b.claim(id, 'kasten', 'report-' + id, now + offset, idle);
  const until = now + 50 + 30 * 60_000;

  // Neither altered order identity nor an inactive originating session can create a grant.
  for (const input of [
    { clientId: 'other' }, { accountId: 'other' }, { network: 'mainnet' as const },
    { fromAddress: 'other' }, { status: 'unknown' as const }, { expiresAt: now },
  ]) expect(await create('invalid', input)).toBe(false);
  expect(await a.create(order('invalid'), 'missing', 'invalid', now, idle)).toBe(false);
  expect(await read('invalid')).toBeNull();
  const inserts = await Promise.all([a, b].map((db, i) => db.create(order('one'), 'access', 'key' + i, now, idle)));
  expect(inserts.filter(Boolean)).toHaveLength(1);
  const key = 'key' + inserts.indexOf(true);
  expect(await a.create(order('duplicate'), 'access', key, now, idle)).toBe(false);
  expect(await create('one', { amountSompi: '1', toAddress: 'changed' })).toBe(false);
  expect(await b.inspect(key, now, idle)).toEqual(order('one'));
  expect(await b.read('app', 'one', 'other', now, idle)).toBeNull();
  expect(await b.read('other', 'one', 'account', now, idle)).toBeNull();
  expect(await read('one')).toEqual(order('one'));
  await login(peer, 'access2', 'other');
  expect(await b.create({ ...order('one'), clientId: 'other' }, 'access2', 'other-key', now, idle)).toBe(true);

  // Only one caller can prompt the wallet, even when a prior response was lost.
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    (i % 2 ? a : b).claim(key, 'kasten', 'report-' + i, now + 50, idle)));
  expect(claims.filter(Boolean)).toHaveLength(1);
  const report = 'report-' + claims.indexOf(true);
  expect(await b.inspect(key, now + 60, idle)).toBeNull();
  expect(await b.deny(key, now + 60, idle)).toBe(false);
  expect(await a.report('report-' + claims.indexOf(false), 'submitted', ids, now + 60)).toBe(false);
  expect(await read('one')).toEqual({ ...order('one'), updatedAt: now + 50, status: 'unknown', walletId: 'kasten' });
  expect(await b.create(order('one'), 'access', 'retry', now + 70, idle)).toBe(false);
  expect(await create('denied')).toBe(true);
  expect(await b.deny('denied', now + 5, idle)).toBe(true);
  expect(await claim('denied')).toBe(false);
  expect(await read('denied')).toEqual({ ...order('denied'), updatedAt: now + 5, status: 'denied' });
  expect(await create('race')).toBe(true);
  const race = await Promise.all([a.deny('race', now + 50, idle), claim('race')]);
  expect(race.filter(Boolean)).toHaveLength(1);
  expect((await read('race'))?.status).toBe(race[0] ? 'denied' : 'unknown');

  for (const status of ['rejected', 'unknown'] as const) {
    expect(await create(status)).toBe(true);
    expect(await claim(status)).toBe(true);
    expect(await b.report('report-' + status, 'submitted', [], now + 51)).toBe(false);
    expect(await a.report('report-' + status, status, [], now + 60)).toBe(true);
    expect(await b.report('report-' + status, 'submitted', ids, now + 70)).toBe(false);
    expect(await read(status)).toEqual({ ...order(status), updatedAt: now + 60, status, walletId: 'kasten' });
  }
  expect(await create('timeout')).toBe(true);
  expect(await claim('timeout')).toBe(true);
  expect(await a.report('report-timeout', 'submitted', ids, until)).toBe(false);
  expect((await read('timeout', until))?.status).toBe('unknown');

  for (const [id, expiry, idleMs] of [['intent', 5000, idle], ['idle', idle, idle], ['absolute', absolute, absolute * 2]] as const) {
    const expiresAt = id === 'intent' ? now + 5000 : now + absolute * 2;
    expect(await create(id, { expiresAt })).toBe(true);
    const time = now + expiry;
    expect(await b.inspect(id, time, idleMs)).toBeNull();
    expect(await b.deny(id, time, idleMs)).toBe(false);
    expect(await a.claim(id, 'kasware', id, time, idleMs)).toBe(false);
    expect((await a.read('app', id, 'account', time, idleMs))?.status).toBe('expired');
    expect(await claim(id)).toBe(false);
  }
  expect(await create('revoked')).toBe(true);
  await peer.desktop!.revokeSession('access', 'app');
  await login(peer, 'fresh');
  expect(await create('missing')).toBe(false);
  expect(await b.inspect('revoked', now, idle)).toBeNull();
  expect(await claim('revoked')).toBe(false);
  expect((await read('revoked'))?.status).toBe('expired');
  expect(await b.create(order('revoked'), 'fresh', 'replacement', now, idle)).toBe(false);

  // The already claimed order still accepts exactly one outcome after both
  // sessions are gone. Neither pruning nor the delayed report permits a retry.
  await store.prune(until);
  await peer.desktop!.prune(until);
  const reports = await Promise.all([a, b].map(db => db.report(report, 'submitted', ids, until - 1)));
  expect(reports.filter(Boolean)).toHaveLength(1);
  expect(await a.report(report, 'rejected', [], until)).toBe(false);
  expect(await read('one', until)).toEqual({
    ...order('one'), updatedAt: until - 1, status: 'submitted', walletId: 'kasten', transactionIds: ids,
  });
}
