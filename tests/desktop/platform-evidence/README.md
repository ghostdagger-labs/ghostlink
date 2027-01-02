# Desktop rehearsal evidence

The [2027-01-02 macOS record](2027-01-02.md) covers the interactive KasWare run and its TLS limitation, Kasten account and guest rejection, and the blocked live settlement check.

## Cross-platform verification on 2027-01-02

All seven jobs passed on [`450e1e0`](https://github.com/ghostdagger-labs/ghostlink/commit/450e1e09d8fd4038488438f9cb648ca8248e04c5) across [Desktop preview](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53268303223), [SDK verification](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53268303236) and [Postgres 16 and 18](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53268303187). The [macOS](450e1e0/macos-15.json), [Windows](450e1e0/windows-2025.json) and [Linux](450e1e0/ubuntu-24.04.json) jobs passed separate-process credential recovery and offline revocation. After the LF change, both [crate checksums](450e1e0/checksums.json) matched across the three runners and the local Mac. The [Kassette fixture](450e1e0/kassette.json) again delivered once per order after simulated report loss, app replacement and reorganization.

The local Core npm archive initially differed from the macOS runner. Six fresh builds produced two hashes. Only the order of the string literals in the generated `getDesktopPresentation` mode union varied. The follow-up declares that return type explicitly and rebuilds each preview package between packing passes. Ten fresh local Core builds then matched the original macOS CI checksum. The published web archives are separate.

## Local packaging on 2027-01-02

On clean revision [`9ab2341`](https://github.com/ghostdagger-labs/ghostlink/commit/9ab2341c34b5236439eedc16c35f19b227fcf042), both staged apps passed strict macOS signature verification, rejected changed metadata and passed again after restoration. The [launch report](9ab2341/macos-arm64.json) records ad hoc signatures only. The [checksums](9ab2341/checksums.json) cover the report, five npm archives and two Rust crates. Clean npm and pnpm installs, the external Rust consumer and documentation builds passed. These local checks used no publisher identity.

## Cross-platform automation on 2027-01-01

On 2027-01-01 UTC, [Desktop preview](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830), [SDK verification](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365899) and [Postgres 16 and 18](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365860) passed on [`12c850e`](https://github.com/ghostdagger-labs/ghostlink/commit/12c850e37b2e7a378bf9268c8c1200f1eea4bbc5). These records cover automated checks. [Interactive and release acceptance](../../../docs/testing/desktop-acceptance.md#acceptance-record-for-each-proposed-combination) remains separate.

| GitHub runner and job | Credential store | Staged Tauri payload | Original launch report |
| --- | --- | --- | --- |
| [macOS 15 ARM64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830/job/164777574807) | Keychain | Copied app | [macos-15.json](12c850e/macos-15.json) |
| [Windows Server 2025 x64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830/job/164777574729) | Credential Manager | Extracted NSIS payload | [windows-2025.json](12c850e/windows-2025.json) |
| [Ubuntu 24.04 x64](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830/job/164777574870) | Temporary Secret Service | Extracted Debian payload under Xvfb | [ubuntu-24.04.json](12c850e/ubuntu-24.04.json) |

Each runner exercised disposable OS credentials, restoration across processes and offline logout with a revocation retry. Tauri checked configuration and plugin capabilities. Packaged Electron 45.8.3 rejected a changed native helper and launched again with the original helper. The [dependency audit](https://github.com/ghostdagger-labs/ghostlink/actions/runs/53210365830/job/164777574477) passed with [documented lockfile findings](../../../docs/security/desktop-review.md#dependency-review).

The [Kassette pilot](12c850e/kassette.json) ran separately on a local Apple Silicon Mac. The [fixture](../kassette/README.md) used a simulated Kasten wallet and synthetic Testnet 10 history. It lost the guest report, replaced an ad hoc signed bundle, resumed the same order and exercised a reorganization. Two orders produced one fixture delivery each. Neither the pilot nor the staged launches establish live settlement, publisher signing, installation or update acceptance.

## Evidence checks

On 2027-01-02 UTC, all three downloaded report ZIPs matched GitHub's SHA-256 values. The retained JSON reports match the original bytes and record clean source trees. The [checksum record](12c850e/checksums.json) pairs each report with its digest and includes the CI artifact IDs, ZIP digests and package checksums. The workflow uploads reports only. No app binaries, credentials or consumer source are included here.

Both Rust crates passed repeat packaging and external compilation on each host. The macOS and Ubuntu crate hashes matched each other and local archives. Repacking the same commit in a clean local checkout with CRLF line endings reproduced both Windows hashes exactly. Only line endings differed in the extracted files, affecting 11 of 14 client files and 7 of 10 plugin files.

The follow-up [Git attributes](../../../.gitattributes) pin crate sources and project licenses to LF. Applying those rules before checking out the baseline in isolated clones with `core.autocrlf=false` and `true` produced byte-identical archives for both crates. This was a local comparison. The [crate check](../../../tools/check-crates.mjs) now rejects CRLF in any archive member.

The five npm rehearsal archives on macOS matched the local archives and passed fresh npm and pnpm installs. These are [local previews](../../../docs/releases/desktop-preview.md) despite matching public version labels.
