# Desktop SDK distribution rehearsal

**Publication is on hold.** The [public release process](publishing.md) still covers four web packages. The desktop rehearsal builds local archives without a registry write, signing identity or release tag. A passing run establishes that the archives work together. Production approval requires the [desktop acceptance record](../testing/desktop-acceptance.md) and [independent security review](../security/desktop-review.md).

## Choose one source

| Consumer | Source | Compatibility |
| --- | --- | --- |
| Existing web apps | Four public npm packages at [0.1.0-beta.5](0.1.0-beta.5-publication.md) | Keep Core, Server and the selected Vue or React binding at that exact version. Existing web hooks and providers remain supported. |
| Desktop integrators | [Pinned walkthrough](../integration/desktop.md) at [`9ab2341`](https://github.com/ghostdagger-labs/ghostlink/tree/9ab2341c34b5236439eedc16c35f19b227fcf042) | Build the host, UI, approval page and HTTPS service together. Standalone operation is deferred. |
| Release reviewers | Clean checkout containing the rehearsal tools below | Five local npm archives can carry the same version labels as public packages with different APIs. Use one matching Core throughout. Never upload the rehearsal files or mix them with the public release. |

The private [Desktop package](../../packages/ghostlink-desktop/README.md) provides the Tauri and Electron entry points. Keep Electron main and preload imports out of renderers. The Electron helper ships as source for the app owner to build and sign. The Tauri adapter keeps app-owned commands as its default. Pass `plugin: true` for the reusable plugin. Keep existing imperative clients and the v1 protocol compatible when adding host capabilities.

Both native crates are at unpublished version `0.1.0` with `publish = false`. The [Rust client](../../crates/ghostlink-desktop/README.md) requires Rust 1.88 or newer. The [Tauri v2 plugin](../../crates/tauri-plugin-ghostlink/README.md) requires Rust 1.92 or newer and pins the exact client version. Native Rust UIs can use the client alone. The [CI workflow](../../.github/workflows/desktop.yml) targets macOS 15 ARM64, Windows Server 2025 x64 and Ubuntu 24.04 x64. These are test environments. No signed product or production support matrix has been approved.

## Reproduce a rehearsal

Use the pinned Node and pnpm versions, npm, a current stable Rust toolchain, Git, tar and the [host prerequisites](../testing/desktop-acceptance.md#reproduce-the-checks). Run from the repository root. Fetch the locked Rust dependencies before the offline checks.

```sh
pnpm install --frozen-lockfile
cargo fetch --locked --manifest-path crates/ghostlink-desktop/Cargo.toml
cargo fetch --locked --manifest-path crates/tauri-plugin-ghostlink/Cargo.toml
pnpm test:release
pnpm check:desktop:release
pnpm check:package --published-baseline --manager both
pnpm check:desktop:registry
```

The final two checks require network access. They verify the approved web packages against the [beta.5 registry evidence](evidence/0.1.0-beta.5-registry.json) and check public registry names. On 2027-01-02 UTC the npm lookup for `@ghostdagger/ghostlink-desktop` and crates.io lookups for `ghostlink-desktop` and `tauri-plugin-ghostlink` returned no entries. **Ownership remains unverified.** A lookup reserves nothing. Stop for review if a name becomes registered.

`pnpm check:desktop:release` combines three steps. Each can also run separately.

| Command | Evidence |
| --- | --- |
| `pnpm release:desktop:prepare` | Builds and packs all five npm packages twice. Compares archive bytes, checks file lists, licenses, exports and exact dependencies. Writes `artifacts/desktop-npm/release.json`, `SHA256SUMS` and five tarballs. |
| `pnpm release:desktop:verify` | Checks the revision, archive integrity and checksums again. Installs in clean npm and pnpm consumers and tests web compatibility, desktop APIs, SSR and renderer bundles. |
| `pnpm check:desktop:crates` | Packages each locked crate twice. Checks source contents, license inventory and dependency versions. Compiles the archives and builds documentation and an external consumer with the unpublished crates patched locally. Writes `artifacts/rust/crates.json`, `SHA256SUMS` and both archives. |

Compare reports from the same commit and require `dirty: false` for release evidence. Use a checkout that rebuilds each desktop package between packing passes. Repacking the same generated files can miss unstable TypeScript declarations. See the [cross-platform checksum comparison](../../tests/desktop/platform-evidence/README.md#cross-platform-verification-on-2027-01-02). Separately run the host, browser, credential, recovery and packaged launch checks in the acceptance guide. Keep the original builds and evidence for each candidate separate.

On 2027-01-02 UTC, the [clean macOS rehearsal](../../tests/desktop/platform-evidence/README.md) passed on `9ab2341`. Both hosts passed the ad hoc signature checks. The npm and Rust checks passed with the publication guards in place. The [interactive results](../testing/desktop-acceptance.md#macos-acceptance-on-2027-01-02) leave the wallet and settlement gates open.

## Conditions for a future release

1. Complete interactive acceptance with a user present. Reproduce the [Kasten rejection paths](../testing/desktop-acceptance.md#macos-acceptance-on-2027-01-02) in the target system browser. Repeat KasWare without a certificate warning, record the exact extension version and exercise Kastle. Document each supported browser, wallet, host and network. Use a separately authorized funded Testnet run to verify independent settlement, recovery and exactly-once delivery. Automated fixtures cannot approve a payment.
2. Record signed installation, update, rollback, removal, credential storage, clipboard and accessibility results on each proposed platform. The application publisher owns signing, notarization, helper integrity and updates. Close the independent review findings and obtain explicit release-owner approval.
3. Confirm organization access, names and recovery owners. Review transitive licenses, advisories and notices. Select fresh coordinated versions, document any migrations and re-run compatibility checks. Keep Desktop private and both Cargo guards intact until a separately reviewed release change.
4. Review [Cargo publication](https://doc.rust-lang.org/cargo/reference/publishing.html), [crates.io trusted publishing](https://crates.io/docs/trusted-publishing) and [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) when preparing registry access. Use narrowly scoped registration permissions, protected release workflows and short-lived credentials. Verify a clean tagged commit. Release and independently verify the Rust client before its plugin, then Core before its npm dependents.
5. Compare downloaded bytes and provenance with the approved builds, repeat clean installs from the registries and review the published instructions. Require separate approval for tag promotion. If verification fails, stop promotion, keep consumers pinned to the last verified set and prepare a corrected version. For a security issue follow the [response procedure](../security/desktop-review.md).
