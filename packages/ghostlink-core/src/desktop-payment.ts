import { defaultAdapters } from './adapters.js';
import { parseDesktopPayment } from './desktop-payment-types.js';
import type { DesktopPayment } from './desktop-payment-types.js';
import { paymentIds } from './payments.js';
import { GhostlinkError } from './types.js';
import type { WalletAccount, WalletAdapter, WalletDescriptor } from './types.js';

/** The server receives a wallet report only. Always keep known IDs, including when reporting fails. */
export interface DesktopPaymentOutcome {
  readonly status: 'submitted' | 'rejected' | 'unknown';
  readonly transactionIds: readonly string[];
  readonly reported: boolean;
}

/** Single-use payment review for the top-level HTTPS wallet page. */
export interface DesktopPaymentAuthorization {
  /** Display the full immutable terms and registered app name before asking for approval. */
  readonly request: Readonly<{ clientName: string; payment: Readonly<DesktopPayment> }>;
  /** Inspect the installed browser adapters without asking for account access. */
  wallets(): readonly WalletDescriptor[];
  /** Ask the selected wallet for account access only. */
  connect(walletId: string): Promise<Readonly<WalletAccount>>;
  /** After a separate user gesture, claim once and ask the wallet to sign and broadcast the exact order. Never retry. */
  sendPayment(): Promise<DesktopPaymentOutcome>;
  /** Deny an unclaimed order. Unavailable once the claim begins. */
  deny(): Promise<void>;
  /** Stop new actions. Cannot reverse a wallet handoff or discard an eventual receipt. */
  destroy(): void;
}

const path = /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
const token = (input: unknown): input is string => typeof input === 'string' && /^[0-9a-f]{64}$/.test(input);
const invalid = () => new GhostlinkError('INVALID_REQUEST', 'Check the original payment in your desktop app.');
const changed = () => new GhostlinkError('ACCOUNT_CHANGED', 'Select the original desktop account and network in your wallet.');
const busy = () => new GhostlinkError('BUSY', 'This payment is already in progress or has ended.');

async function requestJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...init, cache: 'no-store', credentials: 'same-origin', mode: 'same-origin',
    redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw invalid();
  const data = await response.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
  return data;
}

/** Consume /desktop#payment=… on a top-level HTTPS page. This never starts a wallet prompt or restores a website login. */
export async function openDesktopPayment(options: {
  /** Same-origin auth prefix matching the server. Defaults to /auth/ghostlink. */
  baseUrl?: string;
  /** Same-origin hosted approval page path. Defaults to /desktop. */
  approvalPath?: string;
} = {}): Promise<DesktopPaymentAuthorization> {
  const { baseUrl = '/auth/ghostlink', approvalPath = '/desktop' } = options;
  if (typeof window === 'undefined') throw invalid();
  const page = new URL(window.location.href);
  if (page.hash) window.history.replaceState(null, '', page.origin + page.pathname);
  const requestId = /^#payment=([a-f0-9]{64})$/.exec(page.hash)?.[1];
  if (!requestId || !path.test(baseUrl) || !path.test(approvalPath) || window.top !== window ||
      page.protocol !== 'https:' || page.href !== page.origin + approvalPath + page.hash) throw invalid();

  const { csrfToken } = await requestJson(baseUrl + '/session', { method: 'GET', headers: { 'X-Ghostlink-Desktop': requestId } });
  if (!token(csrfToken)) throw invalid();
  const post = (action: 'inspect' | 'deny' | 'claim' | 'report', body: object) =>
    requestJson(baseUrl + '/desktop/payments/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ghostlink-CSRF': csrfToken },
      body: JSON.stringify(body),
    });
  const details = await post('inspect', { requestId });
  const { clientName } = details;
  const payment = parseDesktopPayment(details.payment);
  if (typeof clientName !== 'string' || !clientName.trim() || clientName.length > 100 || payment.status !== 'pending') throw invalid();
  const expected = Object.freeze({ address: payment.fromAddress, network: payment.network });
  const transfer = Object.freeze({ toAddress: payment.toAddress, amountSompi: BigInt(payment.amountSompi) });
  const adapters = defaultAdapters();
  let selected: WalletAdapter | undefined;
  let unsubscribe: (() => void) | undefined;
  let connecting = false, sending = false, closed = false, accountChanged = false;
  function active() {
    if (closed) throw busy();
    if (Date.parse(payment.expiresAt) <= Date.now()) throw new GhostlinkError('EXPIRED', 'This payment request expired.');
  }
  active();

  function supported(wallet: WalletAdapter) {
    return !!wallet.sendPayment && wallet.capabilities.transfer &&
      (payment.network !== 'testnet-11' || wallet.id === 'kasware') &&
      (wallet.id === 'kasten' || transfer.amountSompi <= BigInt(Number.MAX_SAFE_INTEGER));
  }
  function check(account: WalletAccount | null) {
    active();
    if (accountChanged || account?.network !== expected.network || account.address !== expected.address) throw changed();
  }
  function releaseWallet() {
    try { unsubscribe?.(); } catch { /* Provider cleanup cannot invalidate a known submission. */ }
    unsubscribe = undefined;
  }
  function destroy() {
    closed = true;
    releaseWallet();
  }
  async function connect(walletId: string) {
    active();
    if (connecting || sending) throw busy();
    const wallet = adapters.find(adapter => adapter.id === walletId);
    if (!wallet || !wallet.isAvailable() || !supported(wallet)) {
      throw new GhostlinkError('UNSUPPORTED', 'This wallet cannot send this payment. Check the wallet version, amount and network.');
    }
    connecting = true;
    selected = undefined;
    releaseWallet();
    accountChanged = false;
    try {
      check(await wallet.connect(payment.network));
      unsubscribe = wallet.subscribe?.(() => { accountChanged = true; });
      check(await wallet.getAccount());
      selected = wallet;
      return expected;
    } finally { connecting = false; }
  }

  async function sendPayment(): Promise<DesktopPaymentOutcome> {
    active();
    if (sending || connecting) throw busy();
    const wallet = selected;
    if (!wallet?.sendPayment || !supported(wallet)) throw invalid();
    sending = true;
    try {
      check(await wallet.getAccount());
    } catch (error) {
      // No claim was attempted. Require the user to explicitly reconnect.
      sending = false;
      selected = undefined;
      throw error;
    }

    // From here the attempt is final, including a lost claim response. Never let
    // a second click, another tab, or a report failure cause a second handoff.
    let status: DesktopPaymentOutcome['status'] = 'unknown';
    let transactionIds: readonly string[] = Object.freeze([]);
    let reported = false;
    try {
      const { reportToken } = await post('claim', { requestId, walletId: wallet.id, accountId: payment.accountId });
      if (!token(reportToken)) throw invalid();
      let handedOff = false;
      try {
        active();
        check(await wallet.getAccount());
        if (!supported(wallet)) throw invalid();
        // Each built-in adapter checks the expected account again immediately before prompting.
        handedOff = true;
        transactionIds = paymentIds(await wallet.sendPayment(transfer, expected));
        status = 'submitted';
      } catch (error) {
        if (handedOff && error instanceof GhostlinkError && error.code === 'USER_REJECTED') status = 'rejected';
      }
      reported = (await post('report', { reportToken, status, transactionIds })).ok === true;
    } catch { /* Reconcile the original order. A missing reply never authorizes a retry. */ }
    finally { destroy(); }
    return Object.freeze({ status: reported ? status : 'unknown', transactionIds, reported });
  }

  return Object.freeze({
    request: Object.freeze({ clientName, payment }),
    wallets() {
      active();
      return adapters.map(wallet => ({
        id: wallet.id, name: wallet.name, kind: wallet.kind, mark: wallet.mark, icon: wallet.icon,
        installUrl: wallet.installUrl, available: wallet.isAvailable(), capabilities: { ...wallet.capabilities, transfer: supported(wallet) },
      }));
    },
    connect, sendPayment,
    async deny() {
      active();
      if (sending) throw busy();
      destroy();
      if ((await post('deny', { requestId })).ok !== true) throw invalid();
    },
    destroy,
  });
}
