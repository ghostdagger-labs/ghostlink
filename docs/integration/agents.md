---
description: "Give a coding agent the Ghostlink integration skill, choose the right SDK build and review its work on web login or desktop checkout."
updated: '2027-01-01'
---
# Ghostlink for coding agents

Use the [Ghostlink integration skill](../../skills/ghostlink-integration/SKILL.md) to help an agent add Kaspa wallet access to an existing app. Start by telling it your framework, backend, network and which action needs authorization.

## Give the agent context

- **Project skill.** For tools that read `.agents/skills`, save [SKILL.md](../../skills/ghostlink-integration/SKILL.md) as `.agents/skills/ghostlink-integration/SKILL.md` in your project. Optionally save [openai.yaml](../../skills/ghostlink-integration/agents/openai.yaml) as `.agents/skills/ghostlink-integration/agents/openai.yaml`. If your Ghostlink checkout includes `skills/ghostlink-integration/`, you can copy that whole folder into `.agents/skills/`.
- **Chat or editor context.** Attach the skill file or paste its contents. Share the [Markdown guide index](https://www.ghostlinksdk.com/llms.txt) and the relevant guide. If your tool cannot open links, attach those guides too.

Ask the agent to inspect your lockfile, installed declarations and existing routes before editing. [Web integrations](../getting-started/installation.md) target matching `0.1.0-beta.5` prerelease packages. Core and Server add hosted desktop APIs that the published `0.1.0-beta.4` packages lack. For [Tauri and Electron](desktop.md), use the pinned source checkout for the private UI bridge, Rust client, host examples and matching HTTPS service.

The [guided setup](/setup) and skill use the same decisions. Select Web, Tauri, Electron or Native Rust first, then select the UI framework where applicable. Desktop Vue and React both use the host transport. Native Rust uses the client crate directly. Account payments require authentication. Guest checkout can skip login. Both need independent server verification before delivery.

## Example prompts

If you attached the file directly, replace `$ghostlink-integration` with “the attached skill”.

### Web login

```text
Use $ghostlink-integration to add Kaspa sign-in to my React app
and Node 24 API on Testnet 10. Keep my existing account routes.
Show the challenge before signing and verify it on the server.
Protect GET /api/library with the verified session and my access rules.
Test denial, reload, an unreachable API and sign-out with fixtures.
```

### Desktop guest checkout

```text
Use $ghostlink-integration to add guest checkout for one track in
my Electron app and Node 24 API. We use Ghostlink 0.1.0-beta.4 from npm.
Identify the hosted API upgrade and the private desktop components first.
Keep the guest credential in native code. Review the order in the
system browser and require wallet approval. Gate playback on fresh
server verification for that track. Simulate a closed wallet tab,
an app restart and a lost wallet report without sending funds.
```

### Vue in a Tauri app

```text
Use $ghostlink-integration to add a Tauri v2 login and account checkout
to our Vue app. Keep our existing web build working. Use a single
matching source revision and restrict the plugin to the local window.
Require a fresh server entitlement to deliver a purchase. Test loss of
the wallet report and recovery after restart with simulated data.
```

## Review the result

Ask for the changed files, resolved SDK versions or source revision, commands run, test results and remaining manual checks.

- **Distribution.** Verify published web versions separately from the native source pin. Local npm and Cargo rehearsal archives do not establish registry availability or production approval.
- **Web login.** A connected wallet alone cannot read protected data. The server checks the session on each request. Signing out or losing the ability to verify the session hides protected content.
- **Checkout.** Closing the tab never triggers another send. The app checks the original order ID. The API matches the track to that order and checks the guest entitlement on each request. Missing, stale or conflicting evidence blocks playback. A wallet transaction ID alone cannot unlock access.
- **Test boundaries.** Use simulated wallets and disposable credentials. Keep secrets and private launch links out of prompts and logs. Record live wallet, signed installation and independent security checks separately in the [desktop acceptance review](../testing/desktop-acceptance.md).
