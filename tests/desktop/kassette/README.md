# External Kassette acceptance

This opt-in macOS ARM64 test builds a trusted local Kassette revision outside the Ghostlink workspace. It needs no production services, credentials, signing identities, media, wallet extensions or test funds. No Kassette source or build artifacts belong in this repository.

## Prerequisites

Follow the [desktop build instructions](../../../docs/testing/desktop-acceptance.md#reproduce-the-checks). Use an interactive Apple Silicon Mac with Xcode command line tools, npm, Git, tar and codesign. Use a trusted, reviewed Kassette checkout. The test executes that revision's npm scripts, Vite config and Cargo build scripts with the current user's permissions.

The runner uses offline dependency resolution. Populate npm and Cargo caches from the approved lockfiles on the same architecture beforehand. If npm reports `ENOTCACHED` or Cargo reports a missing dependency, verify and cache the missing package from a trusted source. The external install also needs the npm dependencies of the local SDK archives. Keep the consumer's existing Ghostlink pins and production configuration unchanged.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm check:desktop:kassette /path/to/kassette
```

Run from Ghostlink. The argument must be the root of the external Git checkout. The build uses its committed HEAD. Stop if package names, checkout semantics, Testnet configuration, entry points or permissions change and review the mapping before accepting a new result.

## Boundaries and assertions

1. The runner exports only committed app sources, package manifests, shared packages, legal resources, payment validation and selected tests. It builds four local npm archives and checks the generated consumer lockfile for exactly one installation per package. It copies tracked native source into the export and resolves both crates there. Private packages stay private.
2. The regular Vue frontend builds with the new dependencies. Existing domain and built-in payment tests run with fixtures. The alternate test entry points then mount the reactive Vue client and register the real Tauri plugin. They use the app's network selection and native request helper. They never initialize product media tools, the embedded wallet or the product API.
3. The app launches from a temporary Applications directory with an isolated identifier and incognito WebView. The debug-only plugin fixture uses memory credentials and a local TLS certificate. A private pipe carries handoffs to an isolated Chromium profile. The merchant and approval page import the consumer's installed SDK packages. No renderer receives a URL or credential.
4. Account login covers cancellation, browser denial, approval, session recheck and logout. The guest path never requests a session. The server uses Kassette's real `priceTracks` with two new IDs, a duplicate and an owned track. The simulated provider must receive exactly one 200,000,000 sompi request per order, on Testnet 10, to the assigned address. The driver never supplies a transaction key or broadcasts.
5. The guest report is lost. The first process exits. The runner replaces pilot version 0.0.1 with 0.0.2, verifies its ad hoc signature and checks the version at launch. The runner reprovisions the same guest token and order privately. The new process must recover through status alone.
6. Synthetic address history uses an independently selected transaction ID. A protected native request must fail while pending, at depth nine and after removal of the accepting block. At depth ten, repeated requests use the same grant. Recovery of the original transfer restores access. One SQLite resource row per order is the complete fixture delivery. File downloads and external fulfillment are outside this check.

## Evidence and remaining work

The temporary export is removed on exit. Retain the ignored `.data/kassette/pilot-*/result.json` with the corresponding CI run. The report contains source revisions, dirty status, dependency and binary digests, runtime versions and scenario results. A dirty result is for development only.

These smoke versions exist only for bundle replacement. The pilot does not change or certify Kassette's shipped app. Its existing cookie-based routes, built-in wallet and manual checkout remain separate. A product integration must authorize orders on the merchant service, reserve unique invoice addresses, provide durable guest recovery and independently verify history before fulfillment. Keep desktop receipts separate from the existing built-in wallet submission format. Repeat [interactive and signed installation acceptance](../../../docs/testing/desktop-acceptance.md#acceptance-record-for-each-proposed-combination) for the real product.
