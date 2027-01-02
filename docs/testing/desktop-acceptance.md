---
description: "Reproduce the desktop CI and packaging checks, review platform evidence and identify the remaining requirements for distribution."
updated: '2027-01-02'
---
# Desktop acceptance and distribution

**Source preview. Production release is blocked.** The [desktop integration guide](../integration/desktop.md) explains how to run the examples. A supported combination requires evidence for a specific signed app, OS, architecture, WebView, external browser, wallet version and network, plus independent security review. See the [security review](../security/desktop-review.md) and [wallet eligibility rules](../protocol/desktop-wallets.md).

## Recorded CI results

On 2026-12-31 UTC, [Desktop preview run 53049851690](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851690) passed on [revision `19000ab4d134b8866e04f883ec6c25aab8a14f1f`](https://github.com/ghostdagger-labs/ghostlink/commit/19000ab4d134b8866e04f883ec6c25aab8a14f1f). The [dependency audit](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851690/job/164269282995) passed with the documented [dependency findings](../security/desktop-review.md#dependency-review).

| Hosted runner | Disposable credential probe | Tauri output | Electron check |
| --- | --- | --- | --- |
| [macOS 15, ARM64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851690/job/164269283178) | Keychain passed | App bundle built | Packaged launch passed |
| [Windows Server 2025, x64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851690/job/164269283369) | Credential Manager passed | NSIS installer built | Packaged launch passed |
| [Ubuntu 24.04, x64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851690/job/164269283271) | Temporary Secret Service passed | Debian package built | Packaged launch under Xvfb passed |

All three jobs also ran the hosted flows with simulated wallets, Tauri permission checks and the Electron bridge tests. The packaged Electron check used configuration-only IPC. [SDK verification](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851666) and the [Postgres and Vercel example workflow](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53049851720) passed on the same revision. The latter covered Postgres 16 and 18.

These jobs exercised temporary credentials on the runners. They did not install signed products, test a user's clipboard or approve a real payment. The separate [Kasten extension walkthrough](../../examples/desktop/README.md#build-and-test) uses an unfunded wallet and rejects the send. Record the [interactive checks](#acceptance-record-for-each-proposed-combination) separately for each proposed release.

On 2027-01-01 UTC, [desktop run 53202301988](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301988) passed on [revision `6c4f0b0`](https://github.com/ghostdagger-labs/ghostlink/commit/6c4f0b02742f02ad1a57c59456f9cd2a4369bf84), including [macOS](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301988/job/164752026137), [Windows](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301988/job/164752025830), [Linux](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301988/job/164752026062) and the dependency audit. [SDK verification](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301981) and [Postgres 16 and 18](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53202301965) passed too. That revision includes the reusable plugin and credential recovery. It predates the separate-process test, wallet preflight and staged Tauri launches below.

The [next desktop run](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830) passed on `12c850e` across all three operating systems. The [archived reports and checksums](../../tests/desktop/platform-evidence/README.md) cover separate-process credential recovery, staged Tauri launches and Electron helper replacement. The Windows crate hashes differed from macOS and Ubuntu. A local reproduction traced the difference to line endings. The rehearsal now requires LF in archive members and exact source bytes for both lockfiles.

## macOS acceptance on 2027-01-02

The [redacted observations](../../tests/desktop/platform-evidence/2027-01-02.md) cover Testnet 10 on an Apple Silicon Mac. No funds moved.

| Check | Result and remaining work |
| --- | --- |
| Tauri and KasWare in Brave | Both denials kept the app signed out. Approval enabled protected access, which survived restart. Offline sign-out blocked access across a second restart. Retry revoked the only native session. **Repeat with a verified wallet version and no TLS warning.** The operator proceeded past a certificate warning. Only a page load was repeated with clean trust. |
| Kasten 0.3.0 ZIP in isolated Chromium | A disposable wallet completed login, account rejection, logout and guest rejection. Each link prompted once and neither order granted access. System-browser acceptance remains open. |
| Independent settlement | The [read-only Testnet check](../protocol/kaspa-rest-source.md#testnet-10-evidence) passed the empty control and rejected missing history for a known payment. Funded testing is deferred until a trusted indexer passes both controls. |
| Accessibility | The keyboard test retried all three link types after clipboard errors with forced colors and simulated Tauri commands. Test native clipboard settings and assistive technology on each proposed platform. |
| Local packaging | On clean revision [`9ab2341`](https://github.com/ghostdagger-labs/ghostlink/commit/9ab2341c34b5236439eedc16c35f19b227fcf042), both staged apps rejected changed metadata and passed strict verification after restoration. All five local npm archives passed clean npm and pnpm installs. Both Rust archives built in an external consumer. Signed installation and update checks remain open. |

## Reproduce the checks

Use Node 24, pnpm 11.7.0, npm, stable Rust, OpenSSL, the [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/) and a graphical desktop. Linux needs D-Bus headers. The [workflow](../../.github/workflows/desktop.yml) uses [Xvfb](https://www.electronjs.org/docs/latest/tutorial/testing-on-headless-ci) for Electron and a temporary Secret Service session for the credential probe.

```sh
pnpm install --frozen-lockfile
npm --prefix examples/electron ci
pnpm exec playwright install chromium
cargo install --locked cargo-audit --version 0.23.0
pnpm audit
pnpm audit:desktop
pnpm build:desktop
pnpm test:desktop
cargo test --locked --manifest-path examples/desktop/src-tauri/Cargo.toml
npm --prefix examples/electron run build
npm --prefix examples/electron test
npm --prefix examples/electron run smoke
pnpm check:desktop:distribution
```

For checkouts with the reusable Tauri plugin, also run `cargo test --locked --manifest-path crates/tauri-plugin-ghostlink/Cargo.toml --target-dir examples/desktop/src-tauri/target`. To check both framework integrations, run `pnpm build` followed by `pnpm test:browser tests/browser/desktop.spec.ts`. The tests use simulated hosts and cover keyboard navigation, session recovery and separate checkout actions. Repeat the interactive checks below with the target host and framework.

On headless Linux, prefix the final two commands with `xvfb-run -a`. Ubuntu 24.04 restricts [Chromium's sandbox namespaces](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md). The hosted runner loads AppArmor profiles for the two Electron executable paths on that disposable VM. For a distributed Linux app, arrange sandbox support for the protected installation path. Keep the Chromium sandbox enabled.

The default tests use in-memory credentials and simulated wallets and clipboard. On a disposable OS account with an unlocked store, explicitly opt in to the following probe. It creates a random test entry, reads it through a fresh handle, updates it to pending revocation, deletes it and verifies absence. A hard interruption can leave the disposable entry behind.

```sh
GHOSTLINK_RUN_KEYRING_PROBE=1 cargo test --locked --manifest-path crates/ghostlink-desktop/Cargo.toml disposable_os_credential_lifecycle -- --ignored
```

On Windows set `$env:GHOSTLINK_RUN_KEYRING_PROBE = '1'` in a disposable PowerShell session and run the same Cargo command. Use the [Kasten ZIP check](../../examples/desktop/README.md#build-and-test) separately for an unfunded Testnet 10 extension login and rejection.

## Additional acceptance checks

Use the pinned walkthrough revision or a matching newer checkout for the entire run. The following checks require the scripts in its root `package.json`.

### Restart and offline sign-out

`pnpm test:desktop` now restarts the local HTTPS service with the same origin, certificate and database. Local tests keep the native client in memory. The disposable CI credential step additionally launches five separate native processes. They sign in with a fixture, restore and fetch a protected resource, attempt logout offline, retry revocation after reconnecting and check credential absence offline. The server must retain exactly one session until revocation and none afterward. A pending logout must block access throughout. The OS-backed variant requires both the CI environment and explicit keyring opt-in.

### Browser extension preflight

After building desktop and installing Playwright Chromium, run `pnpm test:desktop:wallets` for simulated providers. Python 3 is required. On Linux the runner grants sandbox namespace support to the installed Playwright Chromium executable. For an actual extension, use a reviewed Manifest V3 ZIP with the manifest at its root and an extension service worker. Verify the expected version and SHA-256 independently. Run only trusted code on a disposable machine. This example uses the reviewed Kasten build.

```sh
pnpm check:desktop:wallet kasten 0.3.0 311d6ab84ad1cfd304400cf00b2e176d2742cb4709802a6170f2cb88efa3b7ec "$KASTEN_RELEASE_ZIP"
```

The command also accepts `kasware` and `kastle` with their own version, digest and archive. A fresh profile loads one extension and a local HTTPS page. The probe inspects adapter eligibility for each operation using a one-sompi example. It never requests accounts, changes networks, signs or initiates a send. Save the JSON output. A nonzero exit means a mismatch or an incomplete check.

The 2027-01-01 macOS ARM64 run used Chromium 159.0.8154.6. Kasten 0.3.0 matched the [eligibility matrix](../protocol/desktop-wallets.md). Kasten 0.2.0 correctly failed payment preflight while retaining login eligibility on Mainnet and Testnet 10. The reports are under `tests/desktop/wallet-evidence/`. The 0.3.0 login and payment rerun stopped when the idle desktop locked the wallet. The [next run](#macos-acceptance-on-2027-01-02) completed both rejection paths.

### Independent Kassette pilot

On an Apple Silicon Mac with a trusted local Kassette checkout and its build dependencies cached, run the following command from Ghostlink.

```sh
pnpm check:desktop:kassette /path/to/kassette
```

The runner exports committed consumer files into a temporary directory, installs local Core, Vue, Server and Desktop archives with npm and builds the native crates there. It checks Kassette's regular frontend and regression tests, then uses separate Vue and Tauri test entry points, a loopback merchant service and an isolated app identifier. It leaves the product checkout, existing wallet, database and distribution channel untouched. See `tests/desktop/kassette/README.md` in the same checkout for prerequisites and coverage.

The local pilot exercised account and guest orders using Kassette's pricing, a simulated Kasten provider and synthetic history. After suppressing the guest report, the runner replaced the first ad hoc signed app with a second build and supplied the original guest credential privately. Both orders required fresh confirmation, lost access during a simulated reorganization and recovered with one fixture delivery each. The report in `.data/kassette/` records both revisions, lockfiles and build digests. This covers an isolated integration. Production checkout, authenticated updates, guest credential delivery and funded settlement still need separate acceptance.

## What the packaging check proves

The [rehearsal](../../tools/desktop-preview.mjs) builds for the current OS with a reserved `https://desktop.ghostlink.invalid` origin and Testnet 10. It writes local outputs and a `preview.json` inventory in a fresh ignored `.data/desktop-preview/` subdirectory. The report records revision, dirty status, OS, architecture and component SHA-256 values. CI uploads only the report. The preview has no reachable backend or publisher signature. Ad hoc macOS signatures allow local execution. The normal Tauri developer configuration keeps bundling off.

- Tauri builds a macOS app, Windows NSIS installer or Linux Debian package. The check records the app executable or installer digest. It does not install the bundle.
- On macOS, the [signature check](../../tools/preview-macos.mjs) requires an ad hoc signature on each staged app. Strict verification must pass, reject a change to `Info.plist` and pass again after restoration. This checks bundle integrity only. Publisher identity and notarization require a separate signed build.
- [Electron packaging](../../examples/electron/package-preview.mjs) checks the ASAR file list, verifies the separately packaged release helper against its archived digest, sets and reads back [Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses), and starts a hidden window with a temporary profile. Only the configuration command is allowed. The renderer and preload must retrieve the expected origin and network from the helper. [Embedded ASAR integrity](https://www.electronjs.org/docs/latest/tutorial/asar-integrity) is enabled on macOS and Windows. Linux requires protection of the entire installation by the distribution channel.
- The workflow retains the three `preview.json` reports for 14 days. Save the reports alongside the revision and job URLs when collecting release evidence. A passing runner does not establish a consumer OS support claim.

In checkouts with the staged launch test, Tauri also opens the copied macOS bundle or extracted installer payload with an isolated, hidden WebView. Windows requires `7z` and Linux requires `dpkg-deb`. Before launch, the executable digest must match the build with [Tauri’s expected installer type marker](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-bundler/src/bundle.rs) applied on Windows and Linux. Only configuration and plugin capability discovery are permitted. Electron checks the relocated archive and executable, refuses a changed helper and must launch again after the original bytes are restored. The tests run entirely in scratch directories. Neither invokes an OS installer. Record publisher verification and the real update path separately.

## Acceptance record for each proposed combination

Retain one record per combination in controlled release evidence. Include UTC date, tester, source revision, clean build and installer SHA-256, signer identity, update path, OS build and CPU, host and WebView/runtime versions, browser, extension source and version, network, service revision, confirmation policy, result per scenario and redacted evidence references. Record missing results as pending. Repeat affected checks after changes.

| Scenario | Required observation |
| --- | --- |
| Install and update | Verify publisher, installer and helper on a clean machine. Exercise upgrade, interrupted update, rollback and uninstall. Reject corrupted or unsigned replacements. Check credential and receipt continuity. |
| Login | Use a real extension in the system browser. Confirm the origin, app, message and address. Reject before and after signing. Test stale, copied, expired and replayed links, missing extension, occupied loopback, sleep and resume. Restore after process restart, verify the protected account, then sign out. |
| Credential failure | Deny or lock the store, disconnect the service during logout, restart and reconnect. Confirm pending revocation prevents access and retry completes. Verify client, origin, network and development CA separation. Treat a storage error as unresolved. |
| Payments | Test account and guest separately. Verify exact recipient, network, sompi and wallet fee prompt. Reject. With separately authorized test funds, approve one Testnet payment through live confirmation and one delivery. Lose the report, restart and reconcile the same order. Confirm no repeat prompt, cross-account access or duplicate grant. |
| Accessibility | Complete all paths by keyboard and with the platform screen reader. Check focus and status announcements, long addresses, zoom, narrow windows, high contrast and recovery. Exercise clipboard denial and history settings. |
| Operations | Rehearse the [incident procedure](../security/desktop-review.md#incident-response), worker outage, stale evidence and recovery. Verify no sensitive telemetry or crash data. Verify quotas under expected shared-network load. |

Test Keychain and VoiceOver on macOS, Credential Manager and Narrator on Windows, and Secret Service and Orca on Linux. Review [Windows enterprise credential persistence](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw) for roaming profiles. The examples use X11 clipboard support on Linux. Test XWayland separately and keep native Wayland support unclaimed.

## Before distribution

1. Replace the example identifiers, guest environment variable and development service with the product's registered client, secure credential delivery and deployed HTTPS origin. Review TLS, proxy boundaries, browser permissions, entitlements and data retention.
2. Produce a clean, locked build with dependency inventory, licenses, checksums and provenance. Sign the final helper before recording its digest inside the archive. Set fuses before signing the outer app. Verify nested signatures after packaging. Follow [Tauri distribution guidance](https://v2.tauri.app/distribute/) and [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security). Verify notarization where required, Authenticode on Windows and authenticated packages or repository metadata on Linux.
3. Validate authenticated updates, downgrade protection and recovery with isolated signing identities. Recheck the exact installed packages against the records above.
4. Obtain a dated independent review of the hosted and native trust boundaries, payment verification, dependencies, packaging and update path. Track findings through fixes and retest. Require release-owner approval for each evidenced combination. Keep untested configurations out of support claims.
