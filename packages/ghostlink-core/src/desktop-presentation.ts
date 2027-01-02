import type { DesktopSnapshot } from './desktop-client.js';
import type { AuthSession } from './types.js';
import { remainingTime } from './presentation.js';
import { shortenAddress } from './protocol.js';

/** Derive the account dialog for a local renderer. No wallet discovery, requests or payment actions. */
export function getDesktopPresentation(snapshot: DesktopSnapshot, now: number): {
  readonly title: string;
  readonly description: string;
  // Inferred union order varied between clean declaration builds.
  readonly mode: "account" | "error" | "ready" | "idle" | "restoring" | "login";
  readonly session: Readonly<AuthSession> | null;
  readonly address: string;
  readonly expired: boolean;
  readonly retryHost: boolean;
  readonly timer: string;
  readonly disabled: boolean;
} {
  const { initialization, initializationError, waiting, authentication } = snapshot;
  const session = initialization === 'ready' ? snapshot.session : null;
  const address = session ? shortenAddress(session.address) : '';
  const retryHost = initialization === 'idle' && !snapshot.capabilities.protocolVersion && !!snapshot.error;
  const mode = authentication === 'authenticating' ? 'login'
    : initialization === 'error' || retryHost ? 'error'
    : initialization === 'restoring' ? 'restoring'
    : session ? 'account'
    : initialization === 'idle' ? 'idle' : 'ready';

  const title = {
    idle: 'Sign in with Kaspa',
    ready: 'Sign in with Kaspa',
    restoring: 'Checking your session',
    error: retryHost ? 'Check the desktop connection' : 'Check your session',
    login: !waiting ? 'Opening your browser' : waiting.opened ? 'Continue in your browser' : 'Open the sign-in link',
    account: 'Kaspa account',
  }[mode];

  const description = {
    idle: 'Check this device for a saved account before opening your browser.',
    ready: 'Choose your wallet in the system browser. Review the sign-in message and approve access for this app. Each payment needs a separate approval.',
    restoring: 'Checking the saved account on this device…',
    error: (retryHost ? snapshot.error : initializationError)?.message ?? 'Could not check your account. Try again.',
    login: !waiting ? 'Preparing a private sign-in link…' : waiting.opened
      ? 'Approve the request in your browser, then return here. Copy the private link if you need another browser on this computer.'
      : 'Copy the private link and open it in a browser with your wallet on this computer. Keep it private.',
    account: 'This session lets the app identify your account. Each payment needs a separate wallet approval.',
  }[mode];

  const expired = !!waiting && Date.parse(waiting.expiresAt) <= now;
  return {
    title, description, mode, session, address, expired, retryHost,
    timer: !waiting ? '' : expired ? 'Link expired' : 'Link expires in ' + remainingTime(waiting.expiresAt, now),
    // A guest-first client can choose the account path without triggering a keyring read on mount.
    disabled: initialization === 'restoring' || (initialization === 'idle' && !snapshot.capabilities.protocolVersion && !snapshot.error),
  } as const;
}
