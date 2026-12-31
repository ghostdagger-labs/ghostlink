# @ghostdagger/ghostlink-core

Framework-neutral Kaspa wallet login controller, compatibility adapters, authentication client and shared presentation assets.

For [hosted desktop flows](https://www.ghostlinksdk.com/docs/desktop), run Core on your HTTPS approval page in the system browser. Choose `openDesktopAuthorization()`, `openDesktopPayment()` or `openDesktopGuestPayment()` for the incoming request. Check `desktopWalletEligibility` before prompting. Each transfer needs a separate wallet approval and server verification before delivery. The native host and UI bridge remain source-only.

Snapshots are read-only in TypeScript, including session/account data, errors, wallet descriptors, and capability arrays. Change state through client methods; copy values into your own objects when you need editable application state. Configuration and custom transport records remain ordinary editable inputs. Public declarations include editor hover guidance for defaults, units, lifecycle ownership, and operation side effects.

```ts
import { createGhostlink } from '@ghostdagger/ghostlink-core';
const client = createGhostlink({
  app: { name: 'Your dApp', url: 'https://app.example' },
  network: 'testnet-11',
  auth: { baseUrl: '/auth/ghostlink' },
});
const release = client.attach(); // Browser lifecycle; framework providers do this for you.
const unsubscribe = client.subscribe(() => { /* render client.getSnapshot() in your UI */ });
await client.restoreSession(); // Wait for the shared initialization before deciding whether to log in.
await client.connect('kasware');
const session = await client.authenticate(); // Verified readonly session.
// Cleanup: unsubscribe(); release();
// Only when permanently retiring this instance: client.destroy();
```

Use `@ghostdagger/ghostlink-server` to verify login and maintain the session. A connected provider alone is never authentication. Default adapters are the KasWare, Kastle, and Kasten browser wallets. Kasten requires extension 0.2.0 on HTTPS and supports native login and mature bigint balances on Mainnet/Testnet 10, with manual network selection. Payments require extension 0.3.0 / provider 1.2.0 and use `sendPayment` with wallet-managed fees. Arbitrary signing remains unavailable. Mobile and hardware options are hidden by default. Kaspium manual QR/paste signing remains available by explicitly passing `adapters: [...defaultAdapters(), kaspiumAdapter()]` (both functions are exported by this package). Capabilities are checked at runtime; they are not proof of wallet identity or real-wallet certification. Generic message signing does not provide wallet-side phishing resistance.

UI packages import `@ghostdagger/ghostlink-core/styles.css` and optional local `@ghostdagger/ghostlink-core/fonts.css`. Override scoped `--ghostlink-*` variables for branding. `createGhostlink` and imports are SSR safe. The client owns no keys and contains no server/WASM verifier code.

Construction is passive: no wallet discovery, timers, listeners or session requests. `attach()` acquires browser activity and begins session restoration; its returned release function is idempotent. Attachments share one active lifecycle. The final release stops browser/wallet listeners and timers, cancels pending work, and closes the UI without signing out an established backend session. A later attachment rechecks the session. `attach()` is passive on the server. `destroy()` is terminal; a destroyed client cannot be attached again. Explicit headless operations remain available, but background monitoring requires an attachment.

Check `snapshot.initialization` before using identity: `idle` means inactive or not checked, `restoring` means the check is pending, `ready` means identity has been resolved, and `error` means it could not be checked. A retained session in `idle`, `restoring`, or `error` is only the last known session. `initializationError` carries a typed failure separately from wallet-operation `error`; retry with `await client.restoreSession()`. Only `ready` with `session === null` is a resolved signed-out state. Successful login and explicit sign-out also resolve identity. Session restoration never triggers wallet approval or `onAuthenticated`.

Verified authentication closes the modal by default. Set `closeOnAuthenticate: false` in `createGhostlink` to keep session details open. The account button or `client.open()` still opens details and sign-out on demand. This policy applies only to login completion, not later wallet requests.

For UI-driven flows, register `const unsubscribe = client.onAuthenticated(session => { /* continue your site's flow */ })` before opening the modal. The readonly session is delivered once per fresh, backend-verified login after `busy` is cleared. Connection, cancellation, rejection, verification failure, restoration and other wallet requests never emit this signal. Unsubscribe when the host flow unmounts; `destroy()` removes all listeners. Listener exceptions and rejected promises are reported to the console without failing authentication or blocking other listeners; listeners are not awaited. Headless callers can use the session returned by `authenticate()` instead. Use one completion mechanism per continuation to avoid running it twice.

`restoreSession()` preserves a valid backend login when the saved wallet is locked, initializing, or temporarily returns no account. The snapshot reports `authenticated` with `connection: 'disconnected'`, and wallet signing remains unavailable. A later restoration (including browser focus) can recover the same account without another login signature. A confirmed account/network mismatch or provider change event still revokes authentication; server expiry and explicit sign-out remain authoritative.

`signTransaction` accepts explicitly tagged native transaction JSON or PSKT JSON and never broadcasts. `sendPayment({ toAddress, amountSompi })` returns a structured submitted receipt with every transaction ID. Fees are managed by the wallet; `PAYMENT_OUTCOME_UNKNOWN` requires inspecting Activity before any deliberate new request. The existing `sendTransaction` API stays available for legacy adapters. Amounts are bigint sompi; use `parseKasAmount`/`formatKas` for decimal conversion. Calls throw typed `GhostlinkError` values and approvals are serialized. Kaspium manual login has no automated transaction capability.

Pre-release. Ghostlink's original code is MIT licensed. Wallet assets and local fonts retain their upstream licenses and provenance; see [third-party notices](https://github.com/ghostdagger-labs/ghostlink/blob/main/THIRD_PARTY_NOTICES.md). See the repository's versioned compatibility record and security/profile documentation before deployment.

The [funded Kasten Testnet 10 checks](https://www.ghostlinksdk.com/docs/kasten) cover web payments. The [desktop preview](https://www.ghostlinksdk.com/docs/desktop-acceptance) still requires funded settlement tests, real platform acceptance and independent review. See the [compatibility record](https://github.com/ghostdagger-labs/ghostlink/blob/main/docs/testing/compatibility-v1.json).
