# Ghostlink integration

For wallet integration tasks, start with the [Ghostlink integration skill](skills/ghostlink-integration/SKILL.md). The [agent guide](docs/integration/agents.md) has example requests and review criteria.

- [Web login](docs/getting-started/installation.md) uses the published packages. Match the application's installed versions.
- [Tauri, Electron and native Rust](docs/integration/desktop.md) use a source preview with a hosted HTTPS service. The workspace and published packages can have matching version numbers but different APIs. Keep the host, browser, UI and server on one revision.
- Keep credentials in the native host. A login signature grants no authority to spend. Require separate wallet approval for each payment and a current server entitlement for each purchase. Use fixtures for automated tests. Never sign or broadcast payments on a user's behalf.

Choose the host before the UI framework. See the [guided setup](website/app/data/setup.ts) for the supported combinations. [Desktop release checks](docs/releases/desktop-preview.md) produce local rehearsal artifacts. Preserve npm privacy and Cargo publication guards until the outstanding acceptance work and an explicit release decision.

For documentation changes, follow the [authoring guide](docs/website-authoring.md). Run `pnpm build:website` before `pnpm check:docs`. For desktop changes, see the [acceptance checklist](docs/testing/desktop-acceptance.md) for the host, browser and operating system checks.
