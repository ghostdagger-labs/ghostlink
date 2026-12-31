import { expect } from 'vitest';
import { createDesktopGuestCredential, createGhostlinkServer } from '../../packages/ghostlink-server/src/server';
import type { GhostlinkStorage } from '../../packages/ghostlink-server/src/storage';
import { account, keyAccount } from '../fixtures/keys';
import { idle, login, now, order } from './payment-contract';
import { confirmed, initial } from './verification-contract';

const owner = 'guest:' + 'a'.repeat(64);
const other = 'guest:' + 'b'.repeat(64);
export const guestOrder = (orderId: string) => ({ ...order(orderId), accountId: owner, fromAddress: '' });

/** Exercise the actual native route against two independent storage connections. */
export async function checkGuestPaymentLimits(store: GhostlinkStorage, peer: GhostlinkStorage) {
  const origin = 'https://checkout.example';
  const orderId = 'merchant-order';
  const first = createDesktopGuestCredential(), second = createDesktopGuestCredential();
  const otherAddress = keyAccount('2'.padStart(64, '0')).address;
  let time = now, inspections = 0;
  let outage = true;
  const counters = new Set<string>();
  const servers = [store, peer].map(storage => createGhostlinkServer({
    origin, loginUri: origin + '/login', now: () => time,
    storage: { ...storage, consumeRateLimit(key, at, window, max) {
      if (key.startsWith('payment-create:')) counters.add(key);
      return storage.consumeRateLimit(key, at, window, max);
    } },
    desktop: { clients: [{ clientId: 'app', name: 'Example' }], payments: {
      resolveGuestOrder: input => ({
        network: account.network, amountSompi: 100n,
        toAddress: input.orderId === orderId ? account.address : otherAddress,
        tokenHash: input.orderId === orderId ? first.tokenHash : second.tokenHash,
        tokenExpiresAt: now + 120_000,
      }),
      verification: { requiredBlueScoreDepth: 10, source: { inspect: async () => {
        inspections++;
        if (outage) throw new Error('offline');
        return { network: account.network, blueScore: 100, transactions: [] };
      } } },
    } },
  }));
  function post(i: number, action = 'start', id = orderId, credential = first) {
    const server = servers[i % 2]!;
    return server.handle(new Request(origin + server.prefix + '/desktop/guest-payments/' + action, {
      method: 'POST', headers: { Authorization: 'Ghostlink-Guest ' + credential.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'app', orderId: id, network: account.network }),
    }), { ip: '192.0.2.' + (i + 1) });
  }
  // A failed proof must never spend the genuine holder's creation budget.
  expect((await post(0, 'start', orderId, second)).status).toBe(401);
  expect(counters.size).toBe(0);
  const results = await Promise.all(Array.from({ length: 16 }, (_, i) => post(i)));
  expect(results.filter(r => r.status === 503)).toHaveLength(12);
  expect(results.filter(r => r.status === 429)).toHaveLength(4);
  expect(inspections).toBe(12);
  expect(counters.size).toBe(1);
  const [key] = counters;
  expect(key).toMatch(/^payment-create:[a-f0-9]{64}$/);
  expect(key).not.toContain(first.token);
  expect(key).not.toContain(first.tokenHash);
  outage = false;
  expect((await post(0, 'start', 'other', second)).status).toBe(200);
  expect(counters.size).toBe(2);
  expect(await (await post(1, 'status')).json()).toEqual({ payment: null });
  time += 59_999;
  expect((await post(1)).status).toBe(429);
  time += 1;
  const issued = await (await post(0)).json();
  expect(issued.authorizationUrl).toBeDefined();
  expect(await (await post(1)).json()).toEqual({ payment: issued.payment });
  expect(inspections).toBe(14);
}

export async function checkGuestPaymentStorage(store: GhostlinkStorage, peer: GhostlinkStorage) {
  const a = store.guestPayments!, b = peer.guestPayments!;
  const signed = store.payments!, verification = store.verification!;
  const read = (id: string, at = now) => b.read('app', id, owner, at);
  const create = (id: string) => a.create(guestOrder(id), id, now);
  const claim = (id: string, at = now) => b.claim(id, 'kasten', 'guest-report-' + id, at);

  // No desktop or browser session has been established.
  const first = guestOrder('first');
  for (const accountId of ['account', owner.slice(0, -1), owner.toUpperCase(), 'guest:' + 'A'.repeat(64), owner + '0']) {
    expect(await a.create({ ...first, accountId }, 'first', now)).toBe(false);
  }
  expect(await a.create({ ...first, fromAddress: 'sender' }, 'first', now)).toBe(false);
  expect(await a.create(first, 'first', first.expiresAt)).toBe(false);
  expect(await a.create(first, 'first', now, initial)).toBe(false);
  expect(await a.create(first, 'first', now, undefined, 1)).toBe(false);
  expect(await a.create(first, 'first', now, initial, -1)).toBe(false);
  expect(await a.create(first, 'first', now, confirmed, 1)).toBe(false);
  const inserted = await Promise.all([a, b].map((db, i) => db.create(first, 'key-' + i, now)));
  expect(inserted.filter(Boolean)).toHaveLength(1);
  const key = 'key-' + inserted.indexOf(true);
  expect(await a.create({ ...first, accountId: other }, 'replacement', now)).toBe(false);
  expect(await b.create(guestOrder('different'), key, now)).toBe(false);
  expect(await b.read('app', 'first', other, now)).toBeNull();
  expect(await b.read('other', 'first', owner, now)).toBeNull();
  expect(await store.desktop!.getSession('guest', 'app', now, idle)).toBeNull();
  expect(await signed.read('app', 'first', owner, now, idle)).toBeNull();
  expect(await signed.inspect(key, now, idle)).toBeNull();
  expect(await signed.claim(key, 'kasten', 'wrong', now, idle)).toBe(false);
  expect(await signed.deny(key, now, idle)).toBe(false);
  expect(await b.inspect(key, now)).toEqual(first);
  expect(await read('first')).toEqual(first);
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    (i % 2 ? a : b).claim(key, 'kasten', 'guest-report-' + i, now)));
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await b.inspect(key, now)).toBeNull();
  expect(await a.deny(key, now)).toBe(false);
  expect(await read('first')).toEqual({ ...first, status: 'unknown', walletId: 'kasten' });

  await login(store);
  expect(await signed.create(order('first'), 'access', 'duplicate', now, idle)).toBe(false);
  expect(await signed.create(guestOrder('bypass'), 'access', 'bypass', now, idle)).toBe(false);
  expect(await verification.create(guestOrder('bypass'), 'access', 'bypass', now, idle, initial, 1)).toBe(false);
  expect(await signed.create(order('session'), 'access', 'session', now, idle)).toBe(true);
  expect(await a.create(guestOrder('session'), 'other', now)).toBe(false);
  expect(await b.read('app', 'session', 'account', now)).toBeNull();
  expect(await b.inspect('session', now)).toBeNull();
  expect(await claim('session')).toBe(false);
  expect(await a.deny('session', now)).toBe(false);
  expect(await signed.inspect('session', now, idle)).toEqual(order('session'));

  expect(await create('denial')).toBe(true);
  expect(await b.deny('denial', now)).toBe(true);
  expect(await claim('denial')).toBe(false);
  expect((await read('denial'))?.status).toBe('denied');
  expect(await create('race')).toBe(true);
  expect((await Promise.all([a.deny('race', now), claim('race')])).filter(Boolean)).toHaveLength(1);
  expect(await create('expired')).toBe(true);
  expect(await a.inspect('expired', first.expiresAt)).toBeNull();
  expect(await b.deny('expired', first.expiresAt)).toBe(false);
  expect(await claim('expired', first.expiresAt)).toBe(false);
  expect((await read('expired', first.expiresAt))?.status).toBe('expired');
  expect(await claim('expired')).toBe(false);

  // The two modes share reservations and transaction attribution.
  const guest = { ...guestOrder('guest'), toAddress: 'guest-only' };
  const regular = { ...order('regular'), toAddress: 'regular-only' };
  expect(await a.create(guest, 'guest', now, initial, 100)).toBe(true);
  expect(await signed.create({ ...regular, toAddress: guest.toAddress }, 'access', 'regular', now, idle)).toBe(false);
  expect(await verification.create(regular, 'access', 'regular', now, idle, initial, 100)).toBe(true);
  expect(await b.create({ ...guestOrder('cross'), toAddress: regular.toAddress }, 'cross', now)).toBe(false);
  expect(await signed.claim('regular', 'kasten', 'regular-report', now, idle)).toBe(true);
  await peer.desktop!.revokeSession('access', 'app');
  await peer.revokeBrowser('browser-access');
  expect(await claim('guest')).toBe(true);
  const snapshot = (await verification.load('app', 'guest'))!;
  expect(snapshot).toMatchObject({ payment: { ...guest, status: 'unknown', walletId: 'kasten' }, state: initial, startBlueScore: 100 });
  expect(await verification.save(snapshot, confirmed, now + 100)).toBe('saved');
  const member = (await peer.verification!.load('app', 'regular'))!;
  expect(await peer.verification!.save(member, confirmed, now + 100)).toBe('duplicate');
  expect((await verification.due(now + 100, 20))).toContainEqual({ clientId: 'app', orderId: 'guest' });
  const report = 'guest-report-' + claims.indexOf(true);
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  expect(await signed.report('wrong', 'submitted', ids, now)).toBe(false);
  const reports = await Promise.all([signed, peer.payments!].map(db => db.report(report, 'submitted', ids, now + 20)));
  expect(reports.filter(Boolean)).toHaveLength(1);
  expect(await read('first', now + 20)).toEqual({ ...first, status: 'submitted', updatedAt: now + 20, walletId: 'kasten', transactionIds: ids });
  expect(await signed.read('app', 'first', owner, now + 20, idle)).toBeNull();
}
