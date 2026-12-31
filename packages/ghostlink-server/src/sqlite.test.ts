import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteStorage } from './sqlite';
import { assertStorageConformance } from './storage-conformance';
import { checkDesktopStorage } from '../../../tests/postgres/desktop-contract';
import { checkPaymentStorage, idle, login, now, order } from '../../../tests/postgres/payment-contract';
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
