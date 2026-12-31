import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuthSession } from '@ghostdagger/ghostlink-core';
import type { BrowserRecord, ChallengeRecord, DesktopRequestRecord, GhostlinkStorage } from './storage.js';
import { guestPaymentStorage, paymentSchema, paymentStorage, type QueryOne } from './payment-storage.js';
import { verificationColumns, verificationIndexes, verificationStorage } from './verification-storage.js';

/** Open a Node 24 SQLite store, creating parent directories and schema as needed. Use :memory: for isolated tests; otherwise persist this file. The caller must close the store on shutdown. */
export function createSqliteStorage(filename: string): GhostlinkStorage {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  if (filename !== ':memory:') chmodSync(filename, 0o600);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > 1) { db.close(); throw new Error('Unsupported Ghostlink storage schema.'); }
  db.exec(`
    CREATE TABLE IF NOT EXISTS browsers (hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, browser TEXT NOT NULL REFERENCES browsers(hash) ON DELETE CASCADE, expires INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS challenges_browser ON challenges(browser);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, browser TEXT NOT NULL REFERENCES browsers(hash) ON DELETE CASCADE, expires INTEGER NOT NULL, last_seen INTEGER NOT NULL, data TEXT NOT NULL, receipt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_browser ON sessions(browser);
    CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, expires INTEGER NOT NULL, count INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS desktop_requests (
      hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT NOT NULL,
      network TEXT NOT NULL, code_challenge TEXT NOT NULL, expires INTEGER NOT NULL,
      code_hash TEXT UNIQUE, session_hash TEXT REFERENCES sessions(hash) ON DELETE CASCADE,
      CHECK ((code_hash IS NULL) = (session_hash IS NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS desktop_requests_state ON desktop_requests(state);
    CREATE INDEX IF NOT EXISTS desktop_requests_session ON desktop_requests(session_hash);
    CREATE INDEX IF NOT EXISTS desktop_requests_expires ON desktop_requests(expires);
    CREATE TABLE IF NOT EXISTS desktop_sessions (
      hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, expires INTEGER NOT NULL, last_seen INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS desktop_sessions_expires ON desktop_sessions(expires);
    ${paymentSchema()}
    PRAGMA user_version=1;
  `);
  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  transaction(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(desktop_payments)').all().map(row => row.name));
    for (const [name, type] of Object.entries(verificationColumns)) {
      if (!columns.has(name)) db.exec(`ALTER TABLE desktop_payments ADD COLUMN ${name} ${type}`);
    }
    // SQLite serializes writers. Guard both directions, including an ordinary
    // payment from an older SDK attempting to reuse a dedicated address.
    db.exec(`
      ${verificationIndexes()}
      CREATE INDEX IF NOT EXISTS desktop_payments_recipient ON desktop_payments(network, to_address);
      CREATE TRIGGER IF NOT EXISTS desktop_payments_reserve BEFORE INSERT ON desktop_payments
      WHEN EXISTS (SELECT 1 FROM desktop_payments p WHERE p.network=NEW.network AND p.to_address=NEW.to_address
        AND (NEW.verification_state IS NOT NULL OR p.verification_state IS NOT NULL))
      BEGIN SELECT RAISE(IGNORE); END;
    `);
  });
  // Node SQLite treats $1, $2, ... as named parameters.
  const bind = (values: (string | number | null)[]) => Object.fromEntries(values.map((value, i) => ['$' + (i + 1), value]));
  const one: QueryOne = async (sql, values) => db.prepare(sql).get(bind(values));
  return {
    payments: paymentStorage(one),
    guestPayments: guestPaymentStorage(one),
    verification: verificationStorage(one, async (sql, values) => db.prepare(sql).all(bind(values))),
    desktop: {
      async putRequest(r) {
        return db.prepare(`INSERT INTO desktop_requests (hash, client_id, redirect_uri, state, network, code_challenge, expires)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .run(r.hash, r.clientId, r.redirectUri, r.state, r.network, r.codeChallenge, r.expiresAt).changes === 1;
      },
      async getRequest(hash, now) {
        const row = db.prepare(`SELECT hash, client_id AS clientId, redirect_uri AS redirectUri, state, network,
          code_challenge AS codeChallenge, expires AS expiresAt FROM desktop_requests
          WHERE hash=? AND expires>? AND code_hash IS NULL`).get(hash, now);
        return row ? row as unknown as DesktopRequestRecord : null;
      },
      async denyRequest(hash, now) {
        return db.prepare('DELETE FROM desktop_requests WHERE hash=? AND expires>? AND code_hash IS NULL').run(hash, now).changes === 1;
      },
      async approveRequest(hash, browserHash, sessionHash, codeHash, codeExpiresAt, now, idleMs) {
        if (codeExpiresAt <= now) return false;
        // On approval the pending row becomes the code. Its foreign key ties it
        // to this exact login until exchange, including across browser logout.
        return db.prepare(`UPDATE desktop_requests AS r SET code_hash=?, session_hash=s.hash, expires=?
          FROM sessions s JOIN browsers b ON b.hash=s.browser
          WHERE r.hash=? AND r.expires>? AND r.code_hash IS NULL
            AND s.hash=? AND b.hash=? AND s.expires>? AND b.expires>? AND s.last_seen>?
            AND json_extract(s.receipt, '$.desktopRequestHash')=r.hash AND json_extract(s.data, '$.network')=r.network`)
          .run(codeHash, codeExpiresAt, hash, now, sessionHash, browserHash, now, now, now - idleMs).changes === 1;
      },
      async exchangeCode(codeHash, clientId, redirectUri, codeChallenge, accessHash, now, idleMs) {
        return transaction(() => {
          const row = db.prepare(`SELECT s.data, s.expires FROM desktop_requests r
            JOIN sessions s ON s.hash=r.session_hash JOIN browsers b ON b.hash=s.browser
            WHERE r.code_hash=? AND r.client_id=? AND r.redirect_uri=? AND r.code_challenge=?
              AND r.expires>? AND s.expires>? AND b.expires>? AND s.last_seen>?`)
            .get(codeHash, clientId, redirectUri, codeChallenge, now, now, now, now - idleMs) as { data: string; expires: number } | undefined;
          if (!row) return null;
          const session = { ...JSON.parse(row.data) as AuthSession, idleExpiresAt: new Date(Math.min(row.expires, now + idleMs)).toISOString() };
          db.prepare('DELETE FROM desktop_requests WHERE code_hash=?').run(codeHash);
          db.prepare('INSERT INTO desktop_sessions (hash, client_id, expires, last_seen, data) VALUES (?, ?, ?, ?, ?)')
            .run(accessHash, clientId, row.expires, now, JSON.stringify(session));
          return session;
        });
      },
      async getSession(accessHash, clientId, now, idleMs) {
        const row = db.prepare(`UPDATE desktop_sessions SET last_seen=MAX(last_seen, ?)
          WHERE hash=? AND client_id=? AND expires>? AND last_seen>? RETURNING data, expires, last_seen`)
          .get(now, accessHash, clientId, now, now - idleMs) as { data: string; expires: number; last_seen: number } | undefined;
        return row ? { ...JSON.parse(row.data) as AuthSession, idleExpiresAt: new Date(Math.min(row.expires, row.last_seen + idleMs)).toISOString() } : null;
      },
      async revokeSession(accessHash, clientId) {
        db.prepare('DELETE FROM desktop_sessions WHERE hash=? AND client_id=?').run(accessHash, clientId);
      },
      async prune(now) {
        db.prepare('DELETE FROM desktop_requests WHERE expires<=?').run(now);
        db.prepare('DELETE FROM desktop_sessions WHERE expires<=?').run(now);
      },
    },
    async getBrowser(hash, now) { const r = db.prepare('SELECT hash, csrf, expires AS expiresAt FROM browsers WHERE hash=? AND expires>?').get(hash, now); return r ? r as unknown as BrowserRecord : null; },
    async putBrowser(b) { db.prepare('INSERT INTO browsers VALUES (?, ?, ?)').run(b.hash, b.csrf, b.expiresAt); },
    async putChallenge(c) {
      transaction(() => { db.prepare('DELETE FROM challenges WHERE browser=?').run(c.browserHash); db.prepare('INSERT INTO challenges VALUES (?, ?, ?, ?)').run(c.id, c.browserHash, Date.parse(c.expiresAt), JSON.stringify(c)); });
    },
    async getChallenge(id, browserHash) { const r = db.prepare('SELECT data FROM challenges WHERE id=? AND browser=?').get(id, browserHash) as { data: string } | undefined; return r ? JSON.parse(r.data) as ChallengeRecord : null; },
    async commitLogin(id, browserHash, now, record) {
      return transaction(() => {
        const browser = db.prepare('SELECT hash FROM browsers WHERE hash=? AND expires>?').get(browserHash, now);
        if (!browser) return false;
        const consumed = db.prepare('DELETE FROM challenges WHERE id=? AND browser=? AND expires>? RETURNING id').get(id, browserHash, now);
        if (!consumed) return false;
        db.prepare('DELETE FROM sessions WHERE browser=?').run(browserHash);
        db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(record.hash, browserHash, Date.parse(record.session.expiresAt), record.lastSeen, JSON.stringify(record.session), JSON.stringify(record.receipt));
        return true;
      });
    },
    async getSession(hash, browserHash, now, idleMs) {
      return transaction(() => {
        const r = db.prepare('SELECT data, expires FROM sessions WHERE hash=? AND browser=? AND expires>? AND last_seen>?').get(hash, browserHash, now, now - idleMs) as { data: string; expires: number } | undefined;
        if (!r) return null;
        db.prepare('UPDATE sessions SET last_seen=? WHERE hash=?').run(now, hash);
        return { ...JSON.parse(r.data) as AuthSession, idleExpiresAt: new Date(Math.min(r.expires, now + idleMs)).toISOString() };
      });
    },
    async revokeBrowser(hash) { transaction(() => { db.prepare('DELETE FROM challenges WHERE browser=?').run(hash); db.prepare('DELETE FROM sessions WHERE browser=?').run(hash); }); },
    async consumeRateLimit(key, now, windowMs, maximum) {
      return transaction(() => {
        db.prepare('INSERT INTO limits VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires<=? THEN 1 ELSE count+1 END, expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END').run(key, now + windowMs, now, now);
        return Number((db.prepare('SELECT count FROM limits WHERE key=?').get(key) as { count: number }).count) <= maximum;
      });
    },
    async prune(now) { transaction(() => { db.prepare('DELETE FROM browsers WHERE expires<=?').run(now); db.prepare('DELETE FROM challenges WHERE expires<=?').run(now); db.prepare('DELETE FROM sessions WHERE expires<=?').run(now); db.prepare('DELETE FROM limits WHERE expires<=?').run(now); }); },
    close() { db.close(); },
  };
}
