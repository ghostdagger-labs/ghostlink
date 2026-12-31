import { expect } from 'vitest';
import type { DesktopRequestRecord, GhostlinkStorage, SessionRecord } from '../../packages/ghostlink-server/src/storage';

// Run identical checks over independent SQLite, pg and Neon connections.
export async function checkDesktopStorage(store: GhostlinkStorage, peer: GhostlinkStorage) {
  const a = store.desktop!, b = peer.desktop!;
  const now = Date.parse('2026-12-01T00:00:00Z'), idle = 2000;
  const time = (offset: number) => new Date(now + offset).toISOString();
  const session: SessionRecord['session'] = {
    address: 'address', network: 'testnet-10', chainId: 'kaspa:testnet-10', accountId: 'account',
    issuedAt: time(0), expiresAt: time(4000), idleExpiresAt: time(idle),
  };
  const request = (hash: string): DesktopRequestRecord => ({
    hash, state: 'state-' + hash, clientId: 'app', redirectUri: 'http://127.0.0.1:50000/callback',
    codeChallenge: 'challenge', network: session.network, expiresAt: now + 3000,
  });
  const { clientId, redirectUri, codeChallenge } = request('fixture');
  await store.putBrowser({ hash: 'browser', csrf: 'csrf', expiresAt: now + 10000 });
  await store.putBrowser({ hash: 'other', csrf: 'csrf', expiresAt: now + 10000 });
  async function login(hash: string, desktopRequestHash?: string) {
    const profile = 'ghostlink-kaspa-v1', message = 'fixture';
    await store.putChallenge({ id: hash, browserHash: 'browser', profile, message, address: session.address,
      network: session.network, issuedAt: now, expiresAt: time(1000), desktopRequestHash });
    expect((await peer.getChallenge(hash, 'browser'))?.desktopRequestHash).toBe(desktopRequestHash);
    expect(await peer.commitLogin(hash, 'browser', now, {
      hash, browserHash: 'browser', lastSeen: now, session, receipt: { profile, message, signature: 'sig', desktopRequestHash },
    })).toBe(true);
  }
  const approve = (id: string, code: string, expiry = 1000) =>
    a.approveRequest(id, 'browser', id, code, now + expiry, now, idle);
  const exchange = (code: string, access: string, elapsed = 100) =>
    b.exchangeCode(code, clientId, redirectUri, codeChallenge, access, now + elapsed, idle);

  expect(await a.putRequest(request('first'))).toBe(true);
  expect(await b.putRequest({ ...request('first'), state: 'replacement' })).toBe(false);
  expect(await b.putRequest({ ...request('duplicate'), state: 'state-first' })).toBe(false);
  expect(await b.getRequest('first', now)).toEqual(request('first'));
  await login('ordinary');
  expect(await a.approveRequest('first', 'browser', 'ordinary', 'invalid', now + 1000, now, idle)).toBe(false);
  await login('first', 'first');
  await a.putRequest(request('second'));
  expect(await a.approveRequest('second', 'browser', 'first', 'invalid', now + 1000, now, idle)).toBe(false);
  expect(await b.approveRequest('first', 'other', 'first', 'invalid', now + 1000, now, idle)).toBe(false);
  expect(await b.approveRequest('first', 'browser', 'first', 'invalid', now + 3000, now + idle, idle)).toBe(false);
  expect(await approve('first', 'invalid', 0)).toBe(false);
  const approvals = await Promise.all([a, b].map((db, i) =>
    db.approveRequest('first', 'browser', 'first', 'code' + i, now + 1000, now, idle)));
  expect(approvals.filter(Boolean)).toHaveLength(1);
  expect(await a.getRequest('first', now)).toBeNull();
  expect(await b.denyRequest('first', now)).toBe(false);
  const code = 'code' + approvals.indexOf(true);
  expect(await b.exchangeCode(code, 'other', redirectUri, codeChallenge, 'bad', now, idle)).toBeNull();
  expect(await b.exchangeCode(code, clientId, redirectUri + '/', codeChallenge, 'bad', now, idle)).toBeNull();
  expect(await b.exchangeCode(code, clientId, redirectUri, 'wrong', 'bad', now, idle)).toBeNull();
  const exchanges = await Promise.all([a, b].map((db, i) =>
    db.exchangeCode(code, clientId, redirectUri, codeChallenge, 'access' + i, now + 100, idle)));
  expect(exchanges.filter(Boolean)).toEqual([{ ...session, idleExpiresAt: time(2100) }]);
  const access = 'access' + exchanges.findIndex(Boolean);
  expect(await exchange(code, 'replay')).toBeNull();
  await store.revokeBrowser('browser');
  await a.revokeSession(access, 'other');
  expect(await b.getSession(access, 'other', now, idle)).toBeNull();
  expect(await a.getSession(access, clientId, now + 1500, idle)).toEqual({ ...session, idleExpiresAt: time(3500) });
  expect((await b.getSession(access, clientId, now + 500, idle))?.idleExpiresAt).toBe(time(3500));
  expect((await b.getSession(access, clientId, now + 3000, idle))?.idleExpiresAt).toBe(time(4000));
  expect(await a.getSession(access, clientId, now + 4000, idle)).toBeNull();

  // An insertion error rolls back consumption. Only the original client can
  // revoke the independent credential and no stale read may resurrect it.
  await login('second', 'second');
  expect(await approve('second', 'collision')).toBe(true);
  await expect(exchange('collision', access)).rejects.toThrow();
  expect(await exchange('collision', 'new-access')).not.toBeNull();
  await Promise.all([a.getSession('new-access', clientId, now + 500, idle), b.revokeSession('new-access', clientId)]);
  expect(await a.getSession('new-access', clientId, now + 600, idle)).toBeNull();
  expect(await store.getSession('second', 'browser', now, idle)).not.toBeNull();
  for (const action of ['logout', 'rotation']) {
    await a.putRequest(request(action));
    await login(action, action);
    expect(await approve(action, action)).toBe(true);
    if (action === 'logout') await peer.revokeBrowser('browser');
    else await login('replacement');
    expect(await exchange(action, 'revoked')).toBeNull();
  }
  await a.putRequest({ ...request('wrong-network'), network: 'testnet-11' });
  await login('wrong-network', 'wrong-network');
  expect(await approve('wrong-network', 'bad')).toBe(false);
  expect(await b.denyRequest('wrong-network', now)).toBe(true);
  expect(await a.denyRequest('wrong-network', now)).toBe(false);
  expect(await a.getRequest('wrong-network', now)).toBeNull();

  await a.putRequest(request('idle'));
  await login('idle', 'idle');
  expect(await approve('idle', 'idle', 2500)).toBe(true);
  expect(await exchange('idle', 'stale-login', idle)).toBeNull();
  await a.putRequest(request('idle-access'));
  await login('idle-access', 'idle-access');
  expect(await approve('idle-access', 'idle-access')).toBe(true);
  expect(await exchange('idle-access', 'idle-access')).not.toBeNull();
  expect(await a.getSession('idle-access', clientId, now + 100 + idle, idle)).toBeNull();

  await a.putRequest(request('race'));
  await login('race', 'race');
  const race = await Promise.all([approve('race', 'race'), b.denyRequest('race', now)]);
  expect(race.filter(Boolean)).toHaveLength(1);
  expect(Boolean(await exchange('race', 'race'))).toBe(race[0]);

  await a.putRequest(request('expired'));
  await login('expired', 'expired');
  expect(await b.getRequest('expired', now + 3000)).toBeNull();
  expect(await b.denyRequest('expired', now + 3000)).toBe(false);
  expect(await b.approveRequest('expired', 'browser', 'expired', 'bad', now + 4000, now + 3000, 4000)).toBe(false);
  await a.putRequest(request('timeout'));
  await login('timeout', 'timeout');
  expect(await approve('timeout', 'timeout')).toBe(true);
  expect(await exchange('timeout', 'late', 1000)).toBeNull();
  await b.prune(now + 4000);
  expect(await a.getRequest('expired', now)).toBeNull();
  expect(await exchange('timeout', 'late')).toBeNull();
  expect(await b.getSession(access, clientId, now, idle)).toBeNull();
}
