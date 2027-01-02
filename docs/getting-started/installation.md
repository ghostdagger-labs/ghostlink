---
description: "Pin matching Ghostlink web and Node packages or build the full Tauri and Electron preview from source."
updated: '2027-01-02'
---
# Installation

## Choose your frontend

Use the [guided setup](/setup) to choose your platform, framework and wallet operations. It shows the matching commands and where each part runs.

For a **web app**, use matching versions of Core, Server and your framework binding. The commands below pin the `0.1.0-beta.5` prerelease.

For **Tauri or Electron**, follow the [desktop source preview](../integration/desktop.md). This prerelease adds Core's browser handoff helpers and Server's desktop APIs. The published `0.1.0-beta.4` packages lack these exports. The private desktop UI bridge, Rust client and host examples still require source. Build the entire walkthrough from [revision `9ab2341`](https://github.com/ghostdagger-labs/ghostlink/tree/9ab2341c34b5236439eedc16c35f19b227fcf042).

```sh
# Vue
npm install --save-exact @ghostdagger/ghostlink-core@0.1.0-beta.5 @ghostdagger/ghostlink-vue@0.1.0-beta.5

# React
npm install --save-exact @ghostdagger/ghostlink-core@0.1.0-beta.5 @ghostdagger/ghostlink-react@0.1.0-beta.5

# Headless TypeScript
npm install --save-exact @ghostdagger/ghostlink-core@0.1.0-beta.5
```

Nuxt applications use the Vue binding. There is no `@ghostlink/nuxt` package or module.

## Install the backend

Run this in your server project or in the same project when your framework has server routes.

```sh
npm install --save-exact @ghostdagger/ghostlink-server@0.1.0-beta.5

# Only when using Postgres: choose one driver
npm install pg
# Or, for Neon:
npm install @neondatabase/serverless
```

SQLite uses Node's built-in `node:sqlite`. Postgres drivers are installed separately. Keep server imports and database credentials out of client code.

## Import styles

Import once in your browser entry point:

```ts
import '@ghostdagger/ghostlink-core/styles.css';
// Optional: locally bundled Figtree, Sora, and JetBrains Mono.
import '@ghostdagger/ghostlink-core/fonts.css';
```

Both the button and modal accept theme and CSS variable overrides. Read [Theming](../integration/theming.md) before replacing their default appearance.

## Requirements

| Component | Requirement |
| --- | --- |
| Verification backend | Node 24; the Kaspa verifier is not an edge-runtime implementation |
| Vue | 3.5 or newer within the declared Vue 3 peer range |
| React | React and React DOM 18.3 or 19 |
| Browser | Modern browser with Fetch, Web Crypto, and native dialog support |
| Wallet | A supported extension in the same browser; choose a supported network |
| Public hosting | HTTPS and a configured exact public origin |
| Local authentication | Explicit loopback HTTP configuration; frontend and backend share the public origin |

The repository itself uses Node 24 and pnpm 11.7.0. The [complete Vue](../integration/vue.md) and [React](../integration/react.md) guides provide compatible TypeScript and bundler configurations.

> [!WARNING]
> Installing a frontend package does not create a verification backend. A signed wallet message must be checked by your server before the application treats a user as signed in.

## Continue

Use the [Quickstart](quickstart.md) to choose a complete path. Existing servers can start with [Node setup](../backend/node.md).
