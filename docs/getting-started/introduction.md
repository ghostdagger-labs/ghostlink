---
description: "Explore Kaspa wallet login and payments for web apps and the Tauri and Electron source preview."
updated: '2026-12-31'
---
# Introduction

## Why this exists

Ghostlink lets people use their existing Kaspa browser wallet to sign in to your app and approve payments. Your Node backend verifies a login signature and issues a revocable session. Signing in never authorizes a payment.

- **Web apps** can follow the [installation guide](installation.md) for Vue, React or a custom TypeScript UI.
- **Tauri and Electron apps** can try the [desktop source preview](../integration/desktop.md). Your app opens a hosted HTTPS page in the system browser. Users can authorize a desktop session or pay a guest order without signing in.

## What the web SDK includes

- A framework-neutral controller for connecting wallets and managing authentication.
- Native Vue and React providers, a connect button, and a modal with review and error states.
- Same-origin, HttpOnly cookie sessions with server-side verification, expiry, and revocation.
- SQLite for persistent Node deployments, or Postgres and Neon for shared storage.
- Capability-checked message signatures, transaction signing, and transfers with wallet approval.

## How the pieces fit

| Package | Runs in | Responsibility |
| --- | --- | --- |
| `@ghostdagger/ghostlink-core` | Browser, passive construction during SSR | Controller, adapters, hosted desktop handoff, protocol types, shared styles |
| `@ghostdagger/ghostlink-vue` | Vue 3.5+ | Plugin/provider, reactive hook, native components |
| `@ghostdagger/ghostlink-react` | React 18.3 or 19 | Provider, external-store hook, native components |
| `@ghostdagger/ghostlink-server` | Node 24 | Signature verification, Web/Node handlers, durable sessions, desktop orders and payment verification |

## What it does not do

Ghostlink does not hold funds, collect private keys, build transaction payloads, or assign application roles. Connecting a wallet is not authentication. Your server remains responsible for authorization and for protecting your own mutations.

The default chooser contains KasWare, Kastle, and Kasten browser extensions. It does not provide a WalletConnect relay, automatic mobile pairing, or a standalone Nuxt module. See [networks and capabilities](../concepts/networks.md) for the evidence and limits of each integration.

> [!NOTE]
> These guides target the four-package `0.1.0-beta.5` prerelease. Core and Server add hosted desktop support beyond the published `0.1.0-beta.4` packages. The desktop UI bridge, Rust client and native examples remain source-only and await [release acceptance](../testing/desktop-acceptance.md). Ghostlink's original code is MIT licensed. Bundled third-party assets retain their own terms. No independent security audit is claimed.

## Next

Choose a walkthrough in the [Quickstart](quickstart.md). If you use a coding assistant, see [Integrating with an agent](../integration/agents.md). Wallet authors can begin with the [adapter contract](../integration/wallet-adapters.md).
