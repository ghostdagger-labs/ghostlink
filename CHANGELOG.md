# Changelog

## 0.1.0-beta.5 — 2026-12-31

- Add a [Tauri and Electron source preview](docs/integration/desktop.md) for browser-wallet sign-in, explicit desktop consent and native session storage. The [four public packages](docs/releases/0.1.0-beta.5.md) advance together. Core and Server include the hosted APIs. The native host and desktop bridge remain source-only.
- Add merchant-defined account and guest orders with separate wallet approval, persistent receipts and optional [independent verification](docs/protocol/desktop-verification-v1.md) for purchase access.
- Document [wallet eligibility](docs/protocol/desktop-wallets.md), automated checks and [remaining desktop release requirements](docs/testing/desktop-acceptance.md).
- Add [coding agent guidance](docs/integration/agents.md) and a reusable [Ghostlink integration skill](skills/ghostlink-integration/SKILL.md).

## 0.1.0-beta.4 — 2026-12-02

- Add [Kasten wallet-managed KAS payments](docs/releases/0.1.0-beta.4-publication.md) with exact sompi amounts, wallet-managed fees and complete transaction ID lists.

## 0.1.0-beta.3 — 2026-12-01

- Add Kasten as the third default wallet with official branding, native website login, and mature bigint balances on Mainnet and Testnet 10. Requires Kasten 0.2.0 / provider API 1.1.0 on HTTPS.
- Add passive and delayed provider discovery, removable listeners, update guidance, and manual-network reconnection in Vue and React. Kasten does not expose general message signing or transactions through this adapter.
- Refresh balances when a connected session is restored. Preserve the existing authentication protocol and backend session behavior.
- Add submitted-production-ZIP acceptance coverage alongside Vue, React, Nuxt, Next.js, SSR, and clean package consumers. Store delivery verification remains pending Google review.
- Apply three compatible transitive security fixes; document one unreachable build-path tar advisory exception for release review.
- Publish all four packages together after human approval. Use `@beta` or exact `0.1.0-beta.3`; `latest` remains `0.1.0-beta.1`.

## 0.1.0-beta.2 — 2026-11-22

- Add transactional Postgres storage and migrations using a host-owned `pg.Pool` or Neon WebSocket `Pool`, with no required runtime database driver dependency.
- Preserve single-use challenges, session rotation/revocation, per-browser ordering, and atomic rate limits across server instances. Failed transactions roll back and authentication fails closed.
- Add `@ghostdagger/ghostlink-server/server`, `/postgres`, and `/sqlite` entry points. The server/Postgres entry points avoid importing `node:sqlite`; existing root and SQLite APIs remain compatible.
- Include a complete Next.js/Vercel + Neon example, deployment and migration guidance, WASM packaging checks, and Postgres 16/18 integration and browser tests in the release workflow.
- Advance all four SDK packages together. Use `@beta` or the exact `0.1.0-beta.2` version; `latest` remains on the initial beta until a deliberate promotion.

Automated Postgres/Neon-driver checks use real Postgres and a local WebSocket bridge. They do not certify a live Neon/Vercel account or real wallet extension. Live-wallet/protected-API and testnet transaction acceptance remains deferred; transaction APIs remain enabled.

## 0.1.0-beta.1 — 2026-11-20

- Publish the first public npm release as `@ghostdagger/ghostlink-core`, `@ghostdagger/ghostlink-server`, `@ghostdagger/ghostlink-react`, and `@ghostdagger/ghostlink-vue`.
- License Ghostlink's original code under MIT; preserve third-party licenses and provenance.
- Include framework-neutral Kaspa wallet login, Vue/React UI, and Node 24 verification with SQLite sessions.
- Add tag-selected GitHub Actions releases for `ghostdagger-labs/ghostlink`, verified archives, anonymous npm/pnpm consumer checks, and candidate-to-beta promotion.

This version is published on npm. Use the exact version or the `beta` tag; npm also retains `latest` for this initial release. The maintainer confirmed wallet-logo redistribution permission and deferred remaining live-wallet acceptance on 2026-11-20. Transaction APIs remain enabled with live protected-API and testnet transaction evidence still pending; see [the publishing guide](docs/releases/publishing.md).
