---
description: "Configure a trusted Kaspa REST indexer and understand the history, acceptance, output and freshness checks for desktop invoices."
updated: '2027-01-02'
---
# Kaspa REST payment evidence

**Source preview.** Build the matching workspace packages in the [desktop integration guide](../integration/desktop.md). The read-only server adapter `createKaspaRestSource` looks up the merchant's invoice address independently of any wallet report. This lets [desktop payment verification](desktop-verification-v1.md) find an accepted transfer even if the browser closed before reporting a transaction ID.

## Configure the source

Use Node 24 and an HTTPS origin controlled by the operator. The [Kaspa REST server project](https://github.com/kaspa-ng/kaspa-rest-server#build-and-run) recommends that dependent applications run their own instance. Enable full address indexing, transaction bodies, acceptance data, and history retention for the lifetime of the orders you need to verify. Keep the server clock synchronized.

<!-- docs-check: desktop-kaspa-rest-source.ts -->
```ts
import { createKaspaRestSource, type DesktopVerificationConfig } from '@ghostdagger/ghostlink-server';

const source = createKaspaRestSource({
  origin: 'https://indexer.example',
  network: 'testnet-10',
});

// Supply the merchant's depth policy in desktop.payments.verification.
export function verification(requiredBlueScoreDepth: number): DesktopVerificationConfig {
  return { source, requiredBlueScoreDepth };
}
```

Configure one source per network. The origin is a fixed canonical origin with no credentials, path, trailing slash, query or fragment. Never accept it from the client. The indexer can observe each invoice address and lookup time. Keep those URLs out of analytics and public logs.

Allocate a fresh merchant-controlled address per order and retain that allocation independently. An empty response only describes the indexer's view. If an indexer loses both the transaction data and its count, a client cannot distinguish that loss from an unused address. Test the index with known funded and unused addresses before deployment. A malicious or incomplete indexer can mislead the verifier. The adapter performs consistency checks on a trusted service and does not validate consensus independently.

## What the adapter checks

Each complete inspection performs five GET requests using the verification worker's abort signal. The adapter checks the network first, then requests health, blue score, transaction count and address history in parallel. When calling `inspect` directly, provide a bounded signal such as `AbortSignal.timeout(10_000)`.

| Endpoint | Required evidence |
| --- | --- |
| [`/info/network`](https://api.kaspa.org/docs) | Exact `networkName` such as `kaspa-testnet-10`, before sending the address. Both supported testnets use the same address prefix. |
| [`/info/health`](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_health.py) | A synced database and at least one synced node. The latest indexed accepted transaction's block time must be within 60 seconds of the server clock. |
| [`/info/virtual-chain-blue-score`](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_virtual_chain_blue_score.py) | Current virtual selected parent blue score. A difference over 600 between the tip and database or the selected healthy node fails the check. |
| [`/addresses/{address}/transactions-count`](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_address_transactions_count.py) | A numeric total matching the entire returned history, including spends and unaccepted transactions. |
| [`/addresses/{address}/full-transactions-page`](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_address_transactions.py) | Request 101 rows with light previous-outpoint resolution. Require at most 100 unique transactions, a matching `X-Page-Count`, and no continuation headers. |

These are local availability limits. The merchant chooses the required blue score depth separately. The address page is capped at 8 MiB and other responses at 64 KiB each. The adapter requires HTTP 200, JSON and a valid HTTP `Date` within 60 seconds of the server clock. It rejects redirects, cache ages over 60 seconds, partial responses, HTTP errors including 404, and malformed evidence. If an address response includes `X-Data-Source`, it must be `database`. Only an explicit zero count and an empty page passing all checks qualify for the unused-address preflight.

For each [transaction](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_transactions.py), the adapter checks acceptance separately from block inclusion. Accepted transactions require an accepting block hash, blue score and timestamp in Unix milliseconds. Unaccepted transactions must have all three fields null. Each input and output must belong to the transaction and have a unique, contiguous index. The adapter supports native transactions with up to 10,000 inputs and 10,000 outputs, standard Schnorr public-key outputs and no covenants. It derives each output script with the Kaspa SDK and compares it to the returned bytes. It reads integer sompi from the original JSON tokens as `bigint` to avoid rounding.

The verifier counts only accepted outputs to the invoice address. Input addresses may rotate. A spend from the invoice address remains in its history. Unsupported scripts, excessive history or incomplete data can make a legitimate payment unavailable for automatic verification. Provide an operator review path and avoid prompting for a second payment. The separate requests can observe temporary differences during indexing, cache refresh or a reorganization. Keep the reconciliation worker running.

## Testnet 10 evidence

From the [pinned desktop checkout](../integration/desktop.md#run-a-testnet-10-sign-in), run the [read-only check](../../tests/desktop/indexer.live.ts) before considering a funded test.

```sh
pnpm build:desktop
pnpm check:desktop:indexer
```

The default origin is `https://api-tn10.kaspa.org`. Set `GHOSTLINK_KASPA_REST_ORIGIN` to a trusted HTTPS origin to check another Testnet 10 indexer. The command queries two public fixture addresses. It never needs a wallet, a private invoice or a transfer. The unused address must have a matching zero count and empty page. The known payment must appear in complete history with the recorded accepting block, time and exact recipient amount.

**Stop on either failure.** On 2027-01-02 UTC the public service passed the empty check but again reported three transactions and returned zero rows for the published recipient. A passing check only establishes that the indexer served both controls at that time. It cannot establish a live desktop settlement or authorize a payment.

The [adapter tests](../../packages/ghostlink-server/src/kaspa-rest.test.ts) replay the [published Kasten receipt](../testing/evidence/kasten-0.3.0/funded-testnet-10-transaction.json) from a recorded response, including a 100,000,000 sompi output and a distinct accepting block. The tests run offline.

On 2026-12-31 UTC a read-only check against the [public Testnet 10 API](https://api-tn10.kaspa.org/docs) returned a matching empty page and zero count for an unused test fixture at virtual blue score 652456018. For the funded receipt's address the API returned a count of three and an empty page. The adapter rejected the inconsistent history.

A separate sample of [recent public blocks](https://github.com/kaspa-ng/kaspa-rest-server/blob/main/endpoints/get_blocks.py) confirmed that the light address-history endpoint returned the required input, output, covenant and acceptance fields for standard transfers. Sampled histories exceeded the size limit, had mismatched counts or included unsupported script types. The complete positive case was verified from the saved receipt only. No transactions were sent. A funded desktop payment through live settlement remains a [release acceptance requirement](../testing/desktop-acceptance.md#acceptance-record-for-each-proposed-combination).
