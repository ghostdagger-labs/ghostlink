import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import receipt from '../../../docs/testing/evidence/kasten-0.3.0/funded-testnet-10-transaction.json';
import { createKaspaRestSource } from './kaspa-rest.js';
import { createDesktopVerification } from './verification.js';
import { createSqliteStorage } from './sqlite.js';
import { idle, login, order } from '../../../tests/postgres/payment-contract';

const origin = 'https://indexer.example';
const network = 'testnet-10' as const;
const address = receipt.outputs[0]!.script_public_key_address;
const source = createKaspaRestSource({ origin, network });
const query = { address, network, signal: new AbortController().signal };
const now = receipt.accepting_block_time + 60_000;
const blueScore = receipt.accepting_block_blue_score + 500;
const database = { isSynced: true, blueScore: blueScore - 45, blueScoreDiff: 45,
  acceptedTxBlockTime: now - 3_000, acceptedTxBlockTimeDiff: 3 };
const kaspadServers = [{ isSynced: true, blueScore }];

// Mock the wire format, including the original decimal JSON tokens.
function indexer(rows: unknown[] = [receipt]) {
  const count = { body: JSON.stringify({ total: rows.length }), status: 200 };
  const headers = new Headers({ 'x-page-count': String(rows.length), 'x-data-source': 'database' });
  const page = { body: JSON.stringify(rows), headers, status: 200 };
  const health = { body: JSON.stringify({ database, kaspadServers }) };
  const info = { body: JSON.stringify({ networkName: 'kaspa-testnet-10', difficulty: 42.2 }) };
  const score = { body: JSON.stringify({ blueScore }) };
  const endpoints: Record<string, { body: string; headers?: Headers; status?: number }> = {
    '/info/network': info,
    '/info/health': health,
    '/info/virtual-chain-blue-score': score,
    [`/addresses/${address}/transactions-count`]: count,
    [`/addresses/${address}/full-transactions-page?limit=101&resolve_previous_outpoints=light`]: page,
  };
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(url.startsWith(origin + '/')).toBe(true);
    expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(options.signal?.aborted).toBe(false);
    const item = endpoints[url.slice(origin.length)]!;
    return new Response(item.body, { status: item.status, headers: {
      'content-type': 'application/json', date: new Date().toUTCString(), ...Object.fromEntries(item.headers ?? []),
    } });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, info, health, score, page, count };
}

describe('Kaspa REST payment evidence', () => {
  beforeEach(() => { vi.useFakeTimers({ now }); });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('reads the funded Kasten Testnet 10 receipt and its accepting block, independently of input ownership', async () => {
    const { fetch } = indexer();
    expect(await source.inspect(query)).toEqual({ network, blueScore, transactions: [{
      transactionId: receipt.transaction_id, accepted: true, acceptingBlockHash: receipt.accepting_block_hash,
      acceptingBlockBlueScore: receipt.accepting_block_blue_score, acceptingBlockTime: receipt.accepting_block_time,
      outputs: receipt.outputs.map(o => ({ address: o.script_public_key_address, amountSompi: BigInt(o.amount) })),
    }] });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('requires an explicit empty history and a matching zero count', async () => {
    const { count, page } = indexer([]);
    await expect(source.inspect(query)).resolves.toEqual({ network, blueScore, transactions: [] });
    count.body = '{"total":3}'; // Public TN10 historical address with no retrievable rows.
    await expect(source.inspect(query)).rejects.toThrow();
    count.body = '{"total":0}';
    count.status = 404;
    await expect(source.inspect(query)).rejects.toThrow();
    count.status = 200;
    page.status = 404;
    await expect(source.inspect(query)).rejects.toThrow();
  });

  it('recovers the saved payment from address history and grants access once without a wallet report', async () => {
    const db = createSqliteStorage(':memory:');
    try {
      const issued = receipt.accepting_block_time - 2000;
      const baseline = receipt.accepting_block_blue_score - 20;
      vi.setSystemTime(issued);
      const empty = indexer([]);
      empty.score.body = JSON.stringify({ blueScore: baseline });
      empty.health.body = JSON.stringify({ database: {
        ...database, blueScore: baseline, blueScoreDiff: 0, acceptedTxBlockTime: issued - 3000,
      }, kaspadServers: [{ isSynced: true, blueScore: baseline }] });
      await login(db, 'access', 'app', network, issued);
      const verifier = createDesktopVerification({ source, requiredBlueScoreDepth: 500 }, {
        storage: db.verification, now: Date.now, networks: [network], clients: new Map([['app', 'Test']]),
      });
      const { initial, startBlueScore } = await verifier.prepare(network, address);
      const invoice = { ...order('saved'), createdAt: issued, updatedAt: issued, expiresAt: issued + 5000,
        toAddress: address, amountSompi: '100000000' };
      expect(await verifier.store.create(invoice, 'access', 'review', issued, idle, initial, startBlueScore)).toBe(true);
      expect(await db.payments!.claim('review', 'kasten', 'report', issued, idle)).toBe(true);
      vi.setSystemTime(now);
      indexer();
      expect(await verifier.worker.reconcileDue()).toMatchObject([{ newlyGranted: true, verification: {
        status: 'confirmed', transactionId: receipt.transaction_id, blueScoreDepth: 500,
      } }]);
      expect(await verifier.entitlement('app', 'saved', 'account')).toMatchObject({
        transactionId: receipt.transaction_id, amountSompi: invoice.amountSompi, toAddress: address,
      });
      expect((await verifier.worker.reconcile('app', 'saved'))?.newlyGranted).toBe(false);
    } finally { db.close?.(); }
  });

  it('preserves unaccepted and outgoing history for the unused-address check', async () => {
    indexer([{ ...receipt, is_accepted: false, accepting_block_hash: null,
      accepting_block_blue_score: null, accepting_block_time: null }]);
    expect((await source.inspect(query)).transactions[0]).toMatchObject({ accepted: false, acceptingBlockHash: null });
    const spend = { ...receipt, outputs: [{ ...receipt.outputs[1], index: 0 }],
      inputs: [{ ...receipt.inputs[0], previous_outpoint_address: address }] };
    indexer([spend]);
    expect((await source.inspect(query)).transactions[0]?.outputs[0]?.address).toBe(receipt.outputs[1]?.script_public_key_address);
    indexer([{ ...spend, inputs: receipt.inputs }]);
    await expect(source.inspect(query)).rejects.toThrow();
  });

  it('parses integer tokens beyond Number.MAX_SAFE_INTEGER without rounding', async () => {
    const { page } = indexer();
    page.body = page.body.replace('"amount":100000000', '"amount":9007199254740993');
    expect((await source.inspect(query)).transactions[0]?.outputs[0]?.amountSompi).toBe(9_007_199_254_740_993n);
  });

  it.each(['0', '-1', '1.00000000000000001', '1e8', '"100000000"', '2870000000000000001'])(
    'rejects invalid amount token %s', async amount => {
      const { page } = indexer();
      page.body = page.body.replace('"amount":100000000', '"amount":' + amount);
      await expect(source.inspect(query)).rejects.toThrow();
    });

  it('pins a canonical origin, validates addresses, and checks the explicit network before sending an address', async () => {
    for (const value of ['http://indexer.example', origin + '/', origin + '?a', origin + '#a', 'https://user@indexer.example']) {
      expect(() => createKaspaRestSource({ origin: value, network })).toThrow();
    }
    const { fetch, info } = indexer();
    await expect(source.inspect({ ...query, signal: AbortSignal.abort() })).rejects.toThrow();
    await expect(source.inspect({ ...query, network: 'testnet-11' })).rejects.toThrow();
    await expect(source.inspect({ ...query, address: address + '?path' })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    info.body = '{"networkName":"kaspa-testnet-11"}';
    await expect(source.inspect(query)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed on stale, unsynced or inconsistent chain and database evidence', async () => {
    const { health, score } = indexer();
    for (const change of [{ isSynced: false }, { blueScoreDiff: 601 }, { blueScore: blueScore - 601 },
      { acceptedTxBlockTime: now - 61_000 }, { acceptedTxBlockTimeDiff: 61 }]) {
      health.body = JSON.stringify({ database: { ...database, ...change }, kaspadServers });
      await expect(source.inspect(query)).rejects.toThrow();
    }
    health.body = JSON.stringify({ database, kaspadServers: [{ isSynced: false, blueScore }] });
    await expect(source.inspect(query)).rejects.toThrow();
    health.body = JSON.stringify({ database, kaspadServers });
    for (const value of [null, '1', blueScore + 700, receipt.accepting_block_blue_score - 1]) {
      score.body = JSON.stringify({ blueScore: value });
      await expect(source.inspect(query)).rejects.toThrow();
    }
  });

  it('rejects redirects, partial or stale responses, errors, and oversized streams', async () => {
    for (const status of [206, 301, 429, 503]) {
      indexer().page.status = status;
      await expect(source.inspect(query)).rejects.toThrow();
    }
    for (const [name, value] of Object.entries({ 'content-range': 'bytes 0-1/99', 'content-length': '1',
      'content-type': 'text/html', date: new Date(now - 61_000).toUTCString(), age: '61', 'x-data-source': 'unknown' })) {
      indexer().page.headers.set(name, value);
      await expect(source.inspect(query)).rejects.toThrow();
    }
    for (const body of ['{"total":1,"error":"indexing"}', '{"total":1', ' '.repeat(65_536) + '{"total":1}']) {
      indexer().count.body = body;
      await expect(source.inspect(query)).rejects.toThrow();
    }
  });

  it('rejects incomplete pages, inconsistent block metadata, duplicate IDs and excessive history', async () => {
    for (const key of ['x-next-page-before', 'x-next-page-after', 'x-page-count']) {
      indexer().page.headers.set(key, '2');
      await expect(source.inspect(query)).rejects.toThrow();
    }
    indexer().page.headers.delete('x-page-count');
    await expect(source.inspect(query)).rejects.toThrow();
    const other = JSON.parse(JSON.stringify(receipt).replaceAll(receipt.transaction_id, 'a'.repeat(64)));
    for (const rows of [[receipt, receipt], Array(101).fill(receipt),
      [receipt, { ...other, accepting_block_time: receipt.accepting_block_time + 1 }]]) {
      indexer(rows);
      await expect(source.inspect(query)).rejects.toThrow();
    }
  });

  it('checks acceptance, transaction type, output ownership, continuity, scripts and covenant fields', async () => {
    const output = receipt.outputs[0]!;
    const outputChanges = [{ transaction_id: 'a'.repeat(64) }, { index: 1 }, { script_public_key_type: 'scripthash' },
      { script_public_key: receipt.outputs[1]!.script_public_key }, { script_public_key_address: address + 'x' },
      { covenant_authorizing_input: 0 }, { covenant_id: 'b'.repeat(64) }, { covenant_id: undefined }];
    for (const change of [{ is_accepted: false }, { is_accepted: 'true' }, { accepting_block_time: now + 1 },
      { accepting_block_time: Math.floor(now / 1000) }, { accepting_block_hash: null }, { accepting_block_blue_score: null },
      { subnetwork_id: '1'.repeat(40) }, { inputs: [{ ...receipt.inputs[0], covenant_id: 'b'.repeat(64) }] },
      { outputs: [] }, { outputs: Array(10_001).fill(output) },
      ...outputChanges.map(fields => ({ outputs: [{ ...output, ...fields }, receipt.outputs[1]] }))]) {
      indexer([{ ...receipt, ...change }]);
      await expect(source.inspect(query)).rejects.toThrow();
    }
  });
});
