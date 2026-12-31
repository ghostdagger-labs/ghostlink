import type { AuthSession } from '@ghostdagger/ghostlink-core';
import type { BrowserRecord, ChallengeRecord, DesktopRequestRecord, GhostlinkStorage } from './storage.js';
import { guestPaymentStorage, paymentSchema, paymentStorage, type QueryOne } from './payment-storage.js';
import { verificationColumns, verificationIndexes, verificationStorage } from './verification-storage.js';

/** Structural subset shared by pg and @neondatabase/serverless Pool clients. */
export interface PostgresConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(destroy?: boolean): void;
}
/** Supply a writable primary pool. Read replicas and HTTP-only query functions are not supported. */
export interface PostgresPool {
  connect(): Promise<PostgresConnection>;
}
/** Isolate each application/environment in its own schema or database. */
export interface PostgresStorageOptions {
  /** Owned schema, default ghostlink. Lowercase SQL identifier, at most 63 characters. */
  schema?: string;
}

function namespace(options: PostgresStorageOptions): string {
  const schema = options.schema ?? 'ghostlink';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || schema === 'public' || schema.startsWith('pg_') || schema === 'information_schema') {
    throw new Error('Use a dedicated lowercase Postgres schema name (at most 63 characters).');
  }
  return `"${schema}"`;
}

async function connection<T>(pool: PostgresPool, work: (client: PostgresConnection) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await work(client); }
  finally { client.release(); }
}

async function transaction<T>(pool: PostgresPool, work: (client: PostgresConnection) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    // A fresh snapshot after acquiring the browser lock is essential. Do not inherit
    // a pool/database default of REPEATABLE READ, or reuse a caller's transaction.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    // Never retry an ambiguous commit: the challenge may already be consumed.
    throw error;
  } finally { client.release(destroy); }
}

/** Apply the versioned schema once during deployment, using a migration role. Safe to call concurrently. The caller owns the pool and must await pool.end() when finished. */
export async function migratePostgresStorage(pool: PostgresPool, options: PostgresStorageOptions = {}): Promise<void> {
  const ns = namespace(options);
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ghostlink:migrate:${ns}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${ns}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${ns}.schema_version (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), version INTEGER NOT NULL)`);
    const version = (await client.query(`SELECT version FROM ${ns}.schema_version WHERE singleton=TRUE`)).rows[0]?.version;
    if (version !== undefined && version !== 1) throw new Error('Unsupported Ghostlink Postgres storage schema.');
    if (version === undefined) await client.query(`
      CREATE TABLE ${ns}.browsers (hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires BIGINT NOT NULL);
      CREATE INDEX ON ${ns}.browsers (expires);
      CREATE TABLE ${ns}.challenges (
        id TEXT PRIMARY KEY, browser TEXT NOT NULL UNIQUE REFERENCES ${ns}.browsers(hash) ON DELETE CASCADE,
        expires BIGINT NOT NULL, data JSONB NOT NULL
      );
      CREATE INDEX ON ${ns}.challenges (expires);
      CREATE TABLE ${ns}.sessions (
        hash TEXT PRIMARY KEY, browser TEXT NOT NULL UNIQUE REFERENCES ${ns}.browsers(hash) ON DELETE CASCADE,
        expires BIGINT NOT NULL, last_seen BIGINT NOT NULL, data JSONB NOT NULL, receipt JSONB NOT NULL
      );
      CREATE INDEX ON ${ns}.sessions (expires);
      CREATE TABLE ${ns}.limits (key TEXT PRIMARY KEY, expires BIGINT NOT NULL, count BIGINT NOT NULL);
      CREATE INDEX ON ${ns}.limits (expires);
      INSERT INTO ${ns}.schema_version (version) VALUES (1);
    `);
    // Additive to v1. Existing browser-only deployments can keep serving traffic
    // without these tables until they rerun migration to enable desktop support.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${ns}.desktop_requests (
        hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT NOT NULL,
        network TEXT NOT NULL, code_challenge TEXT NOT NULL, expires BIGINT NOT NULL,
        code_hash TEXT UNIQUE, session_hash TEXT REFERENCES ${ns}.sessions(hash) ON DELETE CASCADE,
        CHECK ((code_hash IS NULL) = (session_hash IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS desktop_requests_state ON ${ns}.desktop_requests (state);
      CREATE INDEX IF NOT EXISTS desktop_requests_session ON ${ns}.desktop_requests (session_hash);
      CREATE INDEX IF NOT EXISTS desktop_requests_expires ON ${ns}.desktop_requests (expires);
      CREATE TABLE IF NOT EXISTS ${ns}.desktop_sessions (
        hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, expires BIGINT NOT NULL, last_seen BIGINT NOT NULL, data JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS desktop_sessions_expires ON ${ns}.desktop_sessions (expires);
      ${paymentSchema(ns)}
    `);
    // Backfill all previous recipients before opening verification. The primary
    // key arbitrates concurrent writers across clients, including older SDKs.
    const additions = Object.entries(verificationColumns).map(([name, type]) => `ADD COLUMN IF NOT EXISTS ${name} ${type}`);
    await client.query(`
      ALTER TABLE ${ns}.desktop_payments ${additions.join(', ')};
      ${verificationIndexes(ns)}
      CREATE TABLE IF NOT EXISTS ${ns}.desktop_payment_recipients (
        network TEXT NOT NULL, to_address TEXT NOT NULL, reserved BOOLEAN NOT NULL,
        PRIMARY KEY (network, to_address)
      );
      INSERT INTO ${ns}.desktop_payment_recipients (network, to_address, reserved)
        SELECT network, to_address, bool_or(verification_state IS NOT NULL)
        FROM ${ns}.desktop_payments GROUP BY network, to_address ON CONFLICT DO NOTHING;
      CREATE OR REPLACE FUNCTION ${ns}.reserve_payment_recipient() RETURNS TRIGGER
      LANGUAGE plpgsql SET search_path = pg_catalog AS $reservation$
      BEGIN
        INSERT INTO ${ns}.desktop_payment_recipients AS recipient (network, to_address, reserved)
          VALUES (NEW.network, NEW.to_address, NEW.verification_state IS NOT NULL)
          ON CONFLICT (network, to_address) DO UPDATE SET reserved=FALSE
          WHERE NOT recipient.reserved AND NOT EXCLUDED.reserved;
        IF NOT FOUND THEN
          RAISE EXCEPTION USING ERRCODE = '23505', CONSTRAINT = 'desktop_payment_recipient_reserved',
            MESSAGE = 'A dedicated payment address cannot be reused.';
        END IF;
        RETURN NULL;
      END;
      $reservation$;
      DROP TRIGGER IF EXISTS desktop_payments_reserve ON ${ns}.desktop_payments;
      CREATE TRIGGER desktop_payments_reserve AFTER INSERT ON ${ns}.desktop_payments
        FOR EACH ROW EXECUTE FUNCTION ${ns}.reserve_payment_recipient();
    `);
  });
}

/** Create a Postgres/Neon adapter after migratePostgresStorage. No I/O or pool ownership: share a bounded pool, and await pool.end() at shutdown. All security operations use the writable primary. */
export function createPostgresStorage(pool: PostgresPool, options: PostgresStorageOptions = {}): GhostlinkStorage {
  const ns = namespace(options);
  const query = (sql: string, values?: unknown[]) => connection(pool, client => client.query(sql, values));
  const one: QueryOne = async (sql, values) => (await query(sql, values)).rows[0];
  // Every operation that replaces/consumes/revokes browser state takes this lock
  // first, so logout also orders against logins on other function instances.
  const lockBrowser = async (client: PostgresConnection, hash: string) =>
    (await client.query(`SELECT expires FROM ${ns}.browsers WHERE hash=$1 FOR UPDATE`, [hash])).rows[0];
  return {
    payments: paymentStorage(one, ns),
    guestPayments: guestPaymentStorage(one, ns),
    verification: verificationStorage(one, async (sql, values) => (await query(sql, values)).rows, ns),
    desktop: {
      async putRequest(r) {
        const result = await query(`INSERT INTO ${ns}.desktop_requests (hash, client_id, redirect_uri, state, network, code_challenge, expires)
          VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING hash`,
          [r.hash, r.clientId, r.redirectUri, r.state, r.network, r.codeChallenge, r.expiresAt]);
        return result.rows.length === 1;
      },
      async getRequest(hash, now) {
        const row = (await query(`SELECT hash, client_id AS "clientId", redirect_uri AS "redirectUri", state, network,
          code_challenge AS "codeChallenge", expires AS "expiresAt" FROM ${ns}.desktop_requests
          WHERE hash=$1 AND expires>$2 AND code_hash IS NULL`, [hash, now])).rows[0];
        return row ? { ...row, expiresAt: Number(row.expiresAt) } as DesktopRequestRecord : null;
      },
      async denyRequest(hash, now) {
        return (await query(`DELETE FROM ${ns}.desktop_requests WHERE hash=$1 AND expires>$2 AND code_hash IS NULL RETURNING hash`, [hash, now])).rows.length === 1;
      },
      async approveRequest(hash, browserHash, sessionHash, codeHash, codeExpiresAt, now, idleMs) {
        if (codeExpiresAt <= now) return false;
        return transaction(pool, async client => {
          const browser = await lockBrowser(client, browserHash);
          if (!browser || Number(browser.expires) <= now) return false;
          // The request becomes a single-use code tied to this exact login.
          // ON DELETE CASCADE invalidates it on browser logout or rotation.
          const approved = await client.query(`UPDATE ${ns}.desktop_requests r
            SET code_hash=$4, session_hash=s.hash, expires=$5 FROM ${ns}.sessions s
            WHERE r.hash=$1 AND r.expires>$6 AND r.code_hash IS NULL
              AND s.browser=$2 AND s.hash=$3 AND s.expires>$6 AND s.last_seen>$6::bigint-$7::bigint
              AND s.receipt->>'desktopRequestHash'=r.hash AND s.data->>'network'=r.network
            RETURNING r.hash`, [hash, browserHash, sessionHash, codeHash, codeExpiresAt, now, idleMs]);
          return approved.rows.length === 1;
        });
      },
      async exchangeCode(codeHash, clientId, redirectUri, codeChallenge, accessHash, now, idleMs) {
        return transaction(pool, async client => {
          // Take the same browser lock as login/logout, then recheck the code
          // and its session in a fresh snapshot. The new session is independent.
          const browser = (await client.query(`SELECT b.hash FROM ${ns}.desktop_requests r
            JOIN ${ns}.sessions s ON s.hash=r.session_hash JOIN ${ns}.browsers b ON b.hash=s.browser
            WHERE r.code_hash=$1 AND b.expires>$2 FOR UPDATE OF b`, [codeHash, now])).rows[0];
          if (!browser) return null;
          const row = (await client.query(`DELETE FROM ${ns}.desktop_requests r USING ${ns}.sessions s
            WHERE r.code_hash=$1 AND r.client_id=$2 AND r.redirect_uri=$3 AND r.code_challenge=$4
              AND r.expires>$5 AND s.hash=r.session_hash AND s.browser=$6 AND s.expires>$5 AND s.last_seen>$5::bigint-$7::bigint
            RETURNING s.data, s.expires`, [codeHash, clientId, redirectUri, codeChallenge, now, browser.hash, idleMs])).rows[0];
          if (!row) return null;
          const session = { ...row.data as AuthSession, idleExpiresAt: new Date(Math.min(Number(row.expires), now + idleMs)).toISOString() };
          await client.query(`INSERT INTO ${ns}.desktop_sessions (hash, client_id, expires, last_seen, data)
            VALUES ($1, $2, $3, $4, $5::jsonb)`, [accessHash, clientId, row.expires, now, JSON.stringify(session)]);
          return session;
        });
      },
      async getSession(accessHash, clientId, now, idleMs) {
        const row = (await query(`UPDATE ${ns}.desktop_sessions SET last_seen=GREATEST(last_seen, $3)
          WHERE hash=$1 AND client_id=$2 AND expires>$3 AND last_seen>$3::bigint-$4::bigint
          RETURNING data, expires, last_seen`, [accessHash, clientId, now, idleMs])).rows[0];
        return row ? { ...row.data as AuthSession, idleExpiresAt: new Date(Math.min(Number(row.expires), Number(row.last_seen) + idleMs)).toISOString() } : null;
      },
      async revokeSession(accessHash, clientId) {
        await query(`DELETE FROM ${ns}.desktop_sessions WHERE hash=$1 AND client_id=$2`, [accessHash, clientId]);
      },
      async prune(now) {
        await query(`DELETE FROM ${ns}.desktop_requests WHERE expires<=$1`, [now]);
        await query(`DELETE FROM ${ns}.desktop_sessions WHERE expires<=$1`, [now]);
      },
    },
    async getBrowser(hash, now) {
      const row = (await query(`SELECT hash, csrf, expires FROM ${ns}.browsers WHERE hash=$1 AND expires>$2`, [hash, now])).rows[0];
      return row ? { hash: row.hash, csrf: row.csrf, expiresAt: Number(row.expires) } as BrowserRecord : null;
    },
    async putBrowser(browser) {
      await query(`INSERT INTO ${ns}.browsers (hash, csrf, expires) VALUES ($1, $2, $3)`, [browser.hash, browser.csrf, browser.expiresAt]);
    },
    async putChallenge(challenge) {
      await transaction(pool, async client => {
        if (!await lockBrowser(client, challenge.browserHash)) throw new Error('Unknown Ghostlink browser.');
        await client.query(`DELETE FROM ${ns}.challenges WHERE browser=$1`, [challenge.browserHash]);
        await client.query(`INSERT INTO ${ns}.challenges (id, browser, expires, data) VALUES ($1, $2, $3, $4::jsonb)`,
          [challenge.id, challenge.browserHash, Date.parse(challenge.expiresAt), JSON.stringify(challenge)]);
      });
    },
    async getChallenge(id, browserHash) {
      const row = (await query(`SELECT data FROM ${ns}.challenges WHERE id=$1 AND browser=$2`, [id, browserHash])).rows[0];
      return row ? row.data as ChallengeRecord : null;
    },
    async commitLogin(id, browserHash, now, record) {
      return transaction(pool, async client => {
        const browser = await lockBrowser(client, browserHash);
        if (!browser || Number(browser.expires) <= now || record.browserHash !== browserHash) return false;
        const consumed = await client.query(`DELETE FROM ${ns}.challenges WHERE id=$1 AND browser=$2 AND expires>$3 RETURNING id`, [id, browserHash, now]);
        if (!consumed.rows.length) return false;
        await client.query(`DELETE FROM ${ns}.sessions WHERE browser=$1`, [browserHash]);
        await client.query(`INSERT INTO ${ns}.sessions (hash, browser, expires, last_seen, data, receipt) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
          [record.hash, browserHash, Date.parse(record.session.expiresAt), record.lastSeen, JSON.stringify(record.session), JSON.stringify(record.receipt)]);
        return true;
      });
    },
    async getSession(hash, browserHash, now, idleMs) {
      // UPDATE checks expiry and touches activity in one statement; a concurrent
      // logout cannot be undone by writing back a previously read session.
      const row = (await query(`UPDATE ${ns}.sessions SET last_seen=GREATEST(last_seen, $3)
        WHERE hash=$1 AND browser=$2 AND expires>$3 AND last_seen>$3::bigint-$4::bigint
        AND EXISTS (SELECT 1 FROM ${ns}.browsers WHERE hash=$2 AND expires>$3)
        RETURNING data, expires, last_seen`, [hash, browserHash, now, idleMs])).rows[0];
      return row ? { ...row.data as AuthSession, idleExpiresAt: new Date(Math.min(Number(row.expires), Number(row.last_seen) + idleMs)).toISOString() } : null;
    },
    async revokeBrowser(browserHash) {
      await transaction(pool, async client => {
        if (!await lockBrowser(client, browserHash)) return;
        await client.query(`DELETE FROM ${ns}.challenges WHERE browser=$1`, [browserHash]);
        await client.query(`DELETE FROM ${ns}.sessions WHERE browser=$1`, [browserHash]);
      });
    },
    async consumeRateLimit(key, now, windowMs, maximum) {
      const row = (await query(`INSERT INTO ${ns}.limits AS limits (key, expires, count) VALUES ($1, $2, 1)
        ON CONFLICT (key) DO UPDATE SET
          count=CASE WHEN limits.expires<=$3 THEN 1 ELSE limits.count+1 END,
          expires=CASE WHEN limits.expires<=$3 THEN EXCLUDED.expires ELSE limits.expires END
        RETURNING count`, [key, now + windowMs, now])).rows[0]!;
      return Number(row.count) <= maximum;
    },
    async prune(now) {
      // Separate deletes avoid holding locks across unrelated record classes.
      // Expiry is enforced on access even if maintenance fails or runs late.
      await query(`DELETE FROM ${ns}.browsers WHERE expires<=$1`, [now]);
      await query(`DELETE FROM ${ns}.challenges WHERE expires<=$1`, [now]);
      await query(`DELETE FROM ${ns}.sessions WHERE expires<=$1`, [now]);
      await query(`DELETE FROM ${ns}.limits WHERE expires<=$1`, [now]);
    },
  };
}
