---
description: "Bind a browser wallet signature to a native app using a one-time loopback code, S256 PKCE and a revocable desktop session."
updated: '2027-01-01'
---
# Hosted desktop authorization v1

**Desktop source preview.** The `0.1.0-beta.5` prerelease adds the browser handoff in Core and opt-in authorization endpoints in Server. The published `0.1.0-beta.4` packages lack these APIs. Use the [desktop integration guide](../integration/desktop.md) to build the private UI bridge, Rust client, host examples and HTTPS service from one matching source checkout.

A user signs in on the app's HTTPS origin in the system browser, then approves a session for a desktop client. A desktop session identifies a network-qualified Kaspa account. It gives the app no access to wallet keys or spending authority. The optional [desktop payment flow](desktop-payments-v1.md) requires a separate review and wallet approval for every order.

This Ghostlink-specific JSON protocol uses the external browser and loopback redirect patterns in [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3), S256 proof of possession from [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636.html#section-4) and authorization code guidance from [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1.1). It does not implement a general OAuth or OpenID Connect provider. The [Kaspa login message](kaspa-authentication-profile-v1.md) stays unchanged. The server binds each challenge and resulting verification receipt to a specific desktop request.

## Enable the hosted service

Omit `desktop` to leave desktop endpoints disabled. Enabling them requires an HTTPS origin, a storage adapter implementing `DesktopStorage` and a registry of public client IDs and display names.

<!-- docs-check: desktop-authorization-server.ts -->
```ts
import { createGhostlinkServer, createSqliteStorage } from '@ghostdagger/ghostlink-server';

const clientId = 'ghostlink-desktop';
export const auth = createGhostlinkServer({
  origin: 'https://app.example',
  loginUri: 'https://app.example/desktop',
  networks: ['testnet-10'],
  storage: createSqliteStorage('.data/ghostlink.sqlite'),
  desktop: { clients: [{ clientId, name: 'Ghostlink Desktop' }] },
});

// Call only on a native API route after validating the Host and request URL.
export async function account(request: Request) {
  const session = await auth.getDesktopSession(request, clientId);
  const headers = { 'Cache-Control': 'no-store' };
  if (!session) return new Response(null, { status: 401, headers });
  return Response.json({ accountId: session.accountId }, { headers });
}
```

Mount the server at `/auth/ghostlink` and serve a top-level approval page at `/desktop` on the same origin. The [example server](../../examples/desktop/server.ts) shows the Node adapter, Host checks, security headers and asset handling. The page calls `openDesktopAuthorization()` from core. A custom backend prefix or `desktop.approvalPath` must match the browser's `baseUrl` and `approvalPath`. The [Rust client](../../crates/ghostlink-desktop/README.md) currently requires the default paths.

Use a separate schema or database per application and environment. SQLite adds the tables on open. For [Postgres or Neon](../integration/postgres.md), rerun `migratePostgresStorage(pool)` with your migration role before enabling desktop login. Grant the runtime role `SELECT, INSERT, UPDATE, DELETE` on `desktop_requests` and `desktop_sessions` in the configured schema. These tables extend storage schema v1. Existing browser-only deployments can continue without the new tables. A custom store must preserve request bindings in challenges and receipts and implement atomic operations across all serving instances.

## Request and approval

All paths below are relative to `/auth/ghostlink`. POST requests use JSON. Use canonical origin and path strings, reject redirects on API calls and keep credentials out of logs.

1. **Native start.** Bind an ephemeral loopback port first. Generate independent random state and verifier values. The Rust client uses 32 random bytes each, encoded as lowercase hex. POST `/desktop/start` with `clientId`, `network`, `redirectUri`, `state`, `codeChallenge` and `codeChallengeMethod` set to `S256`. The challenge is the unpadded base64url SHA-256 digest of the ASCII verifier. The server allows only `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback` with port 1024–65535. It returns `authorizationUrl` and `expiresAt`. The request lasts five minutes.
2. **Browser handoff.** Open the validated `https://app.example/desktop#request=<requestId>` URL in the user's external browser. The page immediately removes the fragment from history. GET `/session` with `X-Ghostlink-Desktop: <requestId>` returns a CSRF token and a null session. POST `/desktop/inspect` with `requestId` to get the registered client name, ID, network and expiry. Display those details before requesting wallet access. Browser POSTs require the trusted Origin, matching browser cookie and `X-Ghostlink-CSRF`.
3. **Fresh signature.** On user action, call `connect(walletId)` to prepare the challenge. Show the address, network and exact message. Call `authenticate()` on a separate action. The helper tags `/challenge`, `/verify` and any proof logout with `X-Ghostlink-Desktop`. The server checks the original request, browser, network and signed challenge. Separate HttpOnly cookies isolate the temporary proof from the website login. A website login cannot satisfy desktop consent.
4. **Consent.** Show the verified address and registered client name. On explicit approval the helper rechecks the wallet account and network, then POSTs `requestId` and `accountId` to `/desktop/approve`. A matching proof can approve the pending request once. Denial POSTs only `requestId` to `/desktop/deny` and ends the request, even after signing. Use `location.replace` on the validated `redirectUri` returned by either action.
5. **Return and exchange.** The native listener accepts a single valid GET for the precise Host, path and state with either `code` or `error=access_denied`. The return page scrubs the query from history. POST `/desktop/token` with `clientId`, original `redirectUri`, `code` and `codeVerifier` over HTTPS. A code lives for at most 60 seconds, capped by request and session expiry. Proof revocation or rotation invalidates unexchanged codes. Successful exchange consumes the code and creates a desktop session atomically. Only this response contains the opaque `accessToken` alongside `session`.

## Session lifecycle

Native requests omit cookies, Origin, Fetch Metadata and browser-only Ghostlink headers. Send `Authorization: Bearer <accessToken>` on protected routes and to POST `/desktop/session` and `/desktop/logout`, each with a JSON body containing only `clientId`. The former returns `session`, the latter returns `ok: true`. Start and token exchange take no bearer credential.

The server stores hashes of request handles, codes and access tokens. It retains the callback, state, PKCE challenge and login receipt as needed for verification. Protect the database and backups. The native client keeps the bearer credential in the OS credential store and exposes public session metadata to the WebView. The default absolute expiry is 24 hours from verification. Successful session reads refresh the 30-minute idle window up to that deadline. There is no refresh token.

Use `getDesktopSession(request, expectedClientId)` for native routes and `getSession(request)` for browser cookie routes. Enforce application permissions for each operation. A desktop credential remains independent after exchange. Website logout and wallet disconnection do not revoke it. The Rust client attempts to persist pending revocation before logout. A network failure with a persisted marker blocks restoration until a later session check or logout completes revocation. If both storage and revocation fail, the live client blocks access in memory and reports a storage error. That block cannot survive process exit. The server credential can remain valid until revocation or expiry.

In the newer Rust source preview, handles in one process share a lock for the same credential scope. A locked keyring during logout blocks account use in memory. Keep a handle and the Tokio runtime alive, unlock the store and retry `logout()` or `session()`. The client can retry deleting a revoked credential offline. It also attempts revocation if a sign-in result is dropped before delivery. Abrupt termination can interrupt these steps. Use one process per credential and keep an independent server-side revocation procedure.

## Operational boundaries

See [desktop rate limits and incident response](../security/desktop-review.md#abuse-controls). A 429 response asks the caller to wait 60 seconds. The hosted login helper bounds individual HTTP requests to 15 seconds. A failed consent response can leave the exchange outcome uncertain. Check the native session before restarting.

- Use one pending sign-in per browser profile and one native instance per credential. Starting another challenge or replacing the proof can interrupt the first flow. Desktop cancellation stops waiting for the callback. If exchange has already started, await the original login result while the client attempts revocation. A wallet prompt can stay open and the hosted request can persist until expiry.
- The registered name identifies a public client ID. Any local program could claim that ID. PKCE binds redemption to the process holding the verifier and provides no binary attestation. Approve only requests you initiated on this computer. Treat copied sign-in links as sensitive. A generic wallet message signature may lack the origin checks a dedicated wallet sign-in prompt can provide.
- Serve the approval page without third-party scripts or analytics. Block framing, restrict scripts and connections to the trusted origin, use `no-store` and `no-referrer`, and protect all same-origin code. Redact headers, cookies, request bodies, URLs with fragments or callback queries, signatures and response credentials from telemetry and proxy logs.
- A stolen bearer token can be replayed until revoked or expired. Minimize native commands exposed to the WebView. Do not expose an arbitrary HTTP proxy, credentials, the PKCE verifier or a general wallet RPC bridge. Follow the [platform acceptance checklist](../testing/desktop-acceptance.md#acceptance-record-for-each-proposed-combination) before distribution.
