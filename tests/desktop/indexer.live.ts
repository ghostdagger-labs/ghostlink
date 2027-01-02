// Opt-in, read-only Testnet 10 checks. Only public fixture addresses leave
// this process. No native credentials, invoice generation or wallet access.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKaspaRestSource } from '../../packages/ghostlink-server/dist/index.js';
import receipt from '../../docs/testing/evidence/kasten-0.3.0/funded-testnet-10.json' with { type: 'json' };
import { keyAccount } from '../fixtures/keys.js';

const network = 'testnet-10';
const source = createKaspaRestSource({
  network, origin: process.env.GHOSTLINK_KASPA_REST_ORIGIN ?? 'https://api-tn10.kaspa.org',
});
async function inspect(address: string) {
  try {
    return await source.inspect({ network, address, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error('The SDK could not establish complete, current Testnet 10 history. Do not fund a test on this evidence.');
  }
}

test('the empty control has no transactions', async () => {
  // Public, valueless key. Never send to this address.
  const empty = keyAccount('8caa1'.padStart(64, '0'), network);
  const snapshot = await inspect(empty.address);
  assert.equal(snapshot.transactions.length, 0, 'Replace the empty control if it has acquired history.');
});

test('the published Testnet receipt appears in complete history with its accepted output', async () => {
  assert.equal(receipt.network, network);
  const snapshot = await inspect(receipt.recipient);
  const transfer = snapshot.transactions.find(tx => tx.transactionId === receipt.transactionIds[0]);
  assert(transfer?.accepted, 'Missing accepted transfer in the positive control.');
  assert.equal(transfer.acceptingBlockHash, receipt.acceptingBlockHash);
  assert.equal(transfer.acceptingBlockTime, receipt.acceptingBlockTime);
  const total = transfer.outputs.reduce((sum, output) =>
    output.address === receipt.recipient ? sum + output.amountSompi : sum, 0n);
  assert.equal(total, BigInt(receipt.amountSompi));
});
