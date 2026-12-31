# Desktop acceptance and distribution

**Production release is blocked.** Automated runs check the examples. A supported combination requires evidence for a specific signed app, OS, architecture, WebView, external browser, wallet version and network, plus independent security review. See the [security review](../security/desktop-review.md) and [wallet eligibility rules](../protocol/desktop-wallets.md).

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
npm --prefix examples/electron test
npm --prefix examples/electron run smoke
pnpm check:desktop:distribution
```

Ubuntu 24.04 restricts [Chromium's sandbox namespaces](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md). The hosted runner loads AppArmor profiles for the two Electron executable paths on that disposable VM. For a distributed Linux app, arrange sandbox support for the protected installation path. Keep the Chromium sandbox enabled.

The default tests use in-memory credentials and simulated wallets and clipboard. On a disposable OS account with an unlocked store, explicitly opt in to the following probe. It creates a random test entry, reads it through a fresh handle, updates it to pending revocation, deletes it and verifies absence. A hard interruption can leave the disposable entry behind.

```sh
GHOSTLINK_RUN_KEYRING_PROBE=1 cargo test --locked --manifest-path crates/ghostlink-desktop/Cargo.toml disposable_os_credential_lifecycle -- --ignored
```

On Windows set `$env:GHOSTLINK_RUN_KEYRING_PROBE = '1'` in a disposable PowerShell session and run the same Cargo command. Use the [Kasten ZIP check](../../examples/desktop/README.md#build-and-test) separately for an unfunded Testnet 10 extension login and rejection.

## What the packaging check proves

The [rehearsal](../../tools/desktop-preview.mjs) builds for the current OS with a reserved `https://desktop.ghostlink.invalid` origin and Testnet 10. It writes local outputs and a `preview.json` inventory in a fresh ignored `.data/desktop-preview/` subdirectory. The report records revision, dirty status, OS, architecture and component SHA-256 values. CI uploads only the report. The preview has no reachable backend or publisher signature. Ad hoc macOS signatures allow local execution. The normal Tauri developer configuration keeps bundling off.

- Tauri builds a macOS app, Windows NSIS installer or Linux Debian package. The check records the app executable or installer digest. It does not install the bundle.
- [Electron packaging](../../examples/electron/package-preview.mjs) checks the ASAR file list, verifies the separately packaged release helper against its archived digest, sets and reads back [Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses), and starts a hidden window with a temporary profile. Only the configuration command is allowed. The renderer and preload must retrieve the expected origin and network from the helper. [Embedded ASAR integrity](https://www.electronjs.org/docs/latest/tutorial/asar-integrity) is enabled on macOS and Windows. Linux requires protection of the entire installation by the distribution channel.
- The workflow uses hosted macOS 15, Windows Server 2025 and Ubuntu 24.04 runners. A passing runner does not establish a consumer OS support claim. Verify the actual run and revision before recording a pass.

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
