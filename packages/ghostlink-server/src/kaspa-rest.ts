import { createRequire } from 'node:module';
import { isNetwork, type Network } from '@ghostdagger/ghostlink-core';
import type * as Kaspa from '../vendor/kaspa/kaspa.js';
import { validateKaspaAddress } from './crypto.js';
import { hexToken } from './tokens.js';
import type { KaspaPaymentSource, KaspaPaymentTransaction } from './verification.js';

const kaspa = createRequire(import.meta.url)('../vendor/kaspa/kaspa.js') as typeof Kaspa;
const MAX_AGE_MS = 60_000;
const MAX_SCORE_GAP = 600;
const HISTORY_LIMIT = 100;
const MAX_SOMPI = 2_870_000_000_000_000_000n;

export interface KaspaRestSourceOptions {
  /** Fixed, trusted HTTPS origin of a Kaspa REST server with complete address history. */
  origin: string;
  /** Checked against /info/network before disclosing the invoice address. */
  network: Network;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incomplete or inconsistent Kaspa REST evidence.');
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    !('error' in value) && !('detail' in value));
  return value as Record<string, unknown>;
}

function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Node 24 gives us the original JSON token. Converting a rounded Number back
// to a bigint can change an invoice amount by one or more sompi.
function revive(key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== 'number') return value;
  const raw = context?.source ?? '';
  if (key === 'amount') {
    check(/^[1-9]\d{0,18}$/.test(raw));
    return BigInt(raw);
  }
  // Ignore unrelated decimal fields such as network difficulty, but never
  // allow fractional/exponential tokens to round into valid integer evidence.
  return /^(0|[1-9]\d*)$/.test(raw) ? value : NaN;
}

async function read(url: string, signal: AbortSignal, maxBytes = 64 * 1024) {
  signal.throwIfAborted();
  const response = await fetch(url, {
    signal, redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { Accept: 'application/json' },
  });
  const { headers, body } = response;
  const reader = body?.getReader();
  try {
    check(reader && response.status === 200 && !response.redirected && (!response.url || response.url === url));
    check(headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json' && !headers.has('content-range'));
    const date = Date.parse(headers.get('date') ?? '');
    const age = headers.get('age') ?? '0';
    check(new Date(date).toUTCString() === headers.get('date') && Math.abs(Date.now() - date) <= MAX_AGE_MS &&
      /^\d+$/.test(age) && Number(age) * 1000 <= MAX_AGE_MS);
    const length = headers.get('content-length');
    check(length === null || (/^\d+$/.test(length) && Number(length) <= maxBytes));
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let json = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= maxBytes);
      json += decoder.decode(value, { stream: true });
    }
    check(length === null || headers.has('content-encoding') || size === Number(length));
    return { headers, data: JSON.parse(json + decoder.decode(), revive) as unknown };
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

function currentScore(health: unknown, virtualChain: unknown): number {
  const { database, kaspadServers } = record(health);
  const { blueScore } = record(virtualChain);
  const db = record(database);
  check(natural(blueScore) && blueScore > 0);
  const close = (score: unknown) => natural(score) && Math.abs(score - blueScore) <= MAX_SCORE_GAP;
  check(db.isSynced === true && close(db.blueScore) &&
    natural(db.blueScoreDiff) && db.blueScoreDiff <= MAX_SCORE_GAP &&
    natural(db.acceptedTxBlockTime) && Math.abs(Date.now() - db.acceptedTxBlockTime) <= MAX_AGE_MS &&
    natural(db.acceptedTxBlockTimeDiff) && db.acceptedTxBlockTimeDiff * 1000 <= MAX_AGE_MS);
  check(Array.isArray(kaspadServers) && kaspadServers.some(value => {
    const node = record(value);
    return node.isSynced === true && close(node.blueScore);
  }));
  return blueScore;
}

function entries(value: unknown, id: string) {
  check(Array.isArray(value) && value.length > 0 && value.length <= 10_000);
  const indexes = new Set<number>();
  return value.map(item => {
    const row = record(item);
    check(row.transaction_id === id && row.covenant_id === null &&
      natural(row.index) && row.index < value.length && !indexes.has(row.index));
    indexes.add(row.index);
    return row;
  });
}

function transaction(value: unknown, network: Network, address: string, tip: number): KaspaPaymentTransaction {
  const tx = record(value);
  const { transaction_id: transactionId, is_accepted: accepted, accepting_block_hash: acceptingBlockHash,
    accepting_block_blue_score: acceptingBlockBlueScore, accepting_block_time: acceptingBlockTime } = tx;
  check(hexToken(transactionId) && typeof accepted === 'boolean' &&
    tx.subnetwork_id === '0'.repeat(40) && (tx.version === 0 || tx.version === 1));
  const inputs = entries(tx.inputs, transactionId);
  let total = 0n;
  const outputs = entries(tx.outputs, transactionId).map(output => {
    const { amount, script_public_key_address: destination } = output;
    check(typeof amount === 'bigint' && amount > 0n && typeof destination === 'string' &&
      output.script_public_key_type === 'pubkey' && output.covenant_authorizing_input === null);
    total += amount;
    check(total <= MAX_SOMPI);
    validateKaspaAddress(destination, network);
    const script = kaspa.payToAddressScript(destination);
    try { check(script.version === 0 && script.script === output.script_public_key); }
    finally { script.free(); }
    return { address: destination, amountSompi: amount };
  });
  // Address history also includes spends. A payer may use any set of inputs.
  check(outputs.some(output => output.address === address) || inputs.some(input => input.previous_outpoint_address === address));
  if (accepted) {
    check(hexToken(acceptingBlockHash) && natural(acceptingBlockBlueScore) && acceptingBlockBlueScore <= tip &&
      natural(acceptingBlockTime) && acceptingBlockTime >= 1_000_000_000_000 && acceptingBlockTime <= Date.now());
    return { transactionId, accepted, acceptingBlockHash, acceptingBlockBlueScore, acceptingBlockTime, outputs };
  }
  check(acceptingBlockHash === null && acceptingBlockBlueScore === null && acceptingBlockTime === null);
  return { transactionId, accepted, acceptingBlockHash, acceptingBlockBlueScore, acceptingBlockTime, outputs };
}

/** Read-only evidence from a trusted Kaspa REST indexer. No wallet-reported IDs or fallback endpoints. */
export function createKaspaRestSource({ origin, network }: KaspaRestSourceOptions): KaspaPaymentSource {
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.origin !== origin || !isNetwork(network)) {
    throw new Error('Configure a canonical Kaspa REST HTTPS origin and network.');
  }
  return {
    async inspect({ network: requested, address, signal }) {
      check(requested === network);
      validateKaspaAddress(address, network);
      const info = await read(`${origin}/info/network`, signal);
      check(record(info.data).networkName === `kaspa-${network}`);
      const path = `${origin}/addresses/${address}`;
      const controller = new AbortController();
      const scope = AbortSignal.any([signal, controller.signal]);
      const [count, page, health, score] = await Promise.all([
        read(`${path}/transactions-count`, scope),
        read(`${path}/full-transactions-page?limit=${HISTORY_LIMIT + 1}&resolve_previous_outpoints=light`, scope, 8 * 1024 * 1024),
        read(`${origin}/info/health`, scope),
        read(`${origin}/info/virtual-chain-blue-score`, scope),
      ]).finally(() => controller.abort());
      signal.throwIfAborted();
      const blueScore = currentScore(health.data, score.data);
      const { headers, data } = page;
      for (const response of [count, page]) {
        const source = response.headers.get('x-data-source');
        check(source === null || source === 'database');
      }
      check(Array.isArray(data) && data.length <= HISTORY_LIMIT && data.length === record(count.data).total &&
        headers.get('x-page-count') === String(data.length) &&
        !headers.has('x-next-page-before') && !headers.has('x-next-page-after'));
      const transactions = data.map(value => transaction(value, network, address, blueScore));
      check(new Set(transactions.map(tx => tx.transactionId)).size === transactions.length);
      const blocks = new Map<string, KaspaPaymentTransaction>();
      for (const tx of transactions) {
        if (tx.acceptingBlockHash === null) continue;
        const previous = blocks.get(tx.acceptingBlockHash);
        check(!previous || (previous.acceptingBlockBlueScore === tx.acceptingBlockBlueScore &&
          previous.acceptingBlockTime === tx.acceptingBlockTime));
        blocks.set(tx.acceptingBlockHash, tx);
      }
      return { network, blueScore, transactions };
    },
  };
}
