import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteStorage } from './sqlite';
import { assertStorageConformance } from './storage-conformance';
import { checkDesktopStorage } from '../../../tests/postgres/desktop-contract';
import { checkPaymentStorage, idle, login, now, order } from '../../../tests/postgres/payment-contract';
import { checkVerificationStorage, confirmed, initial } from '../../../tests/postgres/verification-contract';
import { checkGuestPaymentLimits, checkGuestPaymentStorage, guestOrder } from '../../../tests/postgres/guest-payment-contract';
import { paymentSchema } from './payment-storage';
describe('SQLite storage contract', () => {
  it('passes the reusable asynchronous contract', async () => { const store = createSqliteStorage(':memory:'); try { await assertStorageConformance(store); } finally { store.close?.(); } });
  it('persists across reopen with private file permissions', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-storage-test-')); const path = join(directory, 'state.sqlite');
    try { const a = createSqliteStorage(path); await a.putBrowser({ hash: 'hash', csrf: 'csrf', expiresAt: 1000 }); a.close?.();
      const b = createSqliteStorage(path); expect(await b.getBrowser('hash', 0)).toMatchObject({ csrf: 'csrf' }); b.close?.(); expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally { rmSync(directory, { recursive: true }); }
  });
  it('keeps rate limits atomic across independent database connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-concurrent-test-')); const path = join(directory, 'state.sqlite'); const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).consumeRateLimit('same', 1, 1000, 5))); expect(results.filter(Boolean)).toHaveLength(5); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('passes the shared contract across independent file connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-contract-test-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { await assertStorageConformance(a, b); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('binds and consumes desktop authorizations across independent file connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-desktop-test-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { await checkDesktopStorage(a, b); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('protects desktop payments across independent file connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-payment-test-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { await checkPaymentStorage(a, b); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('arbitrates grants, recipients and stale reconciliation across file connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-verify-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { await checkVerificationStorage(a, b); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('isolates guest orders across independent file connections and restarts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-guest-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try {
      try { await checkGuestPaymentStorage(a, b); } finally { a.close?.(); b.close?.(); }
      const reopened = createSqliteStorage(path);
      try {
        const first = guestOrder('first');
        expect((await reopened.guestPayments!.read('app', 'first', first.accountId, now + 30))?.status).toBe('submitted');
        expect(await reopened.guestPayments!.create(first, 'repeat', now + 30)).toBe(false);
        expect((await reopened.verification!.load('app', 'guest'))?.state).toEqual(confirmed);
      } finally { reopened.close?.(); }
    } finally { rmSync(directory, { recursive: true }); }
  });
  it('limits guest preflight attempts across payment servers', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-limits-')); const path = join(directory, 'state.sqlite');
    const a = createSqliteStorage(path), b = createSqliteStorage(path);
    try { await checkGuestPaymentLimits(a, b); }
    finally { a.close?.(); b.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('upgrades legacy recipients, restores polling and refuses corrupted grants', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-migration-')); const path = join(directory, 'state.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(paymentSchema() + `
      INSERT INTO desktop_payments(client_id, order_id, account_id, network, from_address, to_address, amount_sompi,
        created_at, expires_at, updated_at, session_hash, request_hash, status)
      VALUES ('old', 'old', 'old', 'testnet-10', 'sender', 'recipient', '100', 1, 2, 1, 'old', 'old', 'expired');
      PRAGMA user_version=1;`);
    legacy.close();
    let db = createSqliteStorage(path);
    try {
      await login(db);
      expect(await db.verification!.create(order('a'), 'access', 'a', now, idle, initial, 10)).toBe(false);
      expect(await db.verification!.create({ ...order('a'), toAddress: 'new' }, 'access', 'a', now, idle, initial, 10)).toBe(true);
      expect(await db.payments!.claim('a', 'kasten', 'report', now, idle)).toBe(true);
      const current = (await db.verification!.load('app', 'a'))!;
      expect(await db.verification!.save(current, confirmed, now + 20)).toBe('saved');
      db.close?.();
      db = createSqliteStorage(path);
      expect(await db.verification!.due(now + 20, 2)).toEqual([{ clientId: 'app', orderId: 'a' }]);
      expect(await db.verification!.load('app', 'a')).toMatchObject({ state: confirmed, startBlueScore: 10, version: 1 });
      const raw = new DatabaseSync(path);
      try {
        for (const bad of [false, 0, null, {}, { version: 0 }, { version: 1, phase: 'settled' }, { version: 2 }]) {
          raw.prepare("UPDATE desktop_payments SET verification_window=? WHERE order_id='a'").run(JSON.stringify(bad));
          await expect(db.verification!.load('app', 'a')).rejects.toThrow();
        }
        raw.exec("UPDATE desktop_payments SET verification_window=NULL WHERE order_id='a'");
        for (const changed of [{ checkedAt: 'invalid' }, { grantedAt: null }, { requiredBlueScoreDepth: 1 },
          { transactionId: 'a'.repeat(64) }, { blueScoreDepth: 11 }, { extra: 'field' }]) {
          raw.prepare("UPDATE desktop_payments SET verification_state=? WHERE order_id='a'").run(JSON.stringify({ ...confirmed, ...changed }));
          await expect(db.verification!.load('app', 'a')).rejects.toThrow();
        }
      } finally { raw.close(); }
    } finally { db.close?.(); rmSync(directory, { recursive: true }); }
  });
  it('keeps the unknown outcome after a restart and the receipt after logout', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ghostlink-restart-test-')); const path = join(directory, 'state.sqlite');
    let db = createSqliteStorage(path);
    try {
      await login(db);
      expect(await db.payments!.create(order('restart'), 'access', 'request', now, idle)).toBe(true);
      expect(await db.payments!.claim('request', 'kasten', 'report', now, idle)).toBe(true);
      db.close?.();
      db = createSqliteStorage(path);
      expect(await db.payments!.claim('request', 'kasten', 'retry', now, idle)).toBe(false);
      expect((await db.payments!.read('app', 'restart', 'account', now, idle))?.status).toBe('unknown');
      await db.desktop!.revokeSession('access', 'app');
      expect(await db.payments!.report('report', 'submitted', ['a'.repeat(64)], now)).toBe(true);
      db.close?.();
      db = createSqliteStorage(path);
      expect((await db.payments!.read('app', 'restart', 'account', now, idle))?.transactionIds).toEqual(['a'.repeat(64)]);
    } finally { db.close?.(); rmSync(directory, { recursive: true }); }
  });
});
