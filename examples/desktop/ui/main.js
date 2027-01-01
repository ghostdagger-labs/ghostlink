import { createElectronClient, createTauriClient } from '@ghostdagger/ghostlink-desktop';
import { formatKas, isNetwork } from '@ghostdagger/ghostlink-core';

let desktop, checkApi;
let allowGuest = false, guest = false, configuredNetwork;
const element = id => document.getElementById(id);
let phase;
let timer;
let account;
let view = 0;

function render(next, title, description, actions = []) {
  view++;
  clearInterval(timer);
  phase = next;
  element('title').textContent = title;
  element('description').textContent = description;
  element('error').textContent = element('notice').textContent = '';
  element('countdown').hidden = next !== 'waiting';
  element('identity').hidden = next !== 'signedIn';
  element('checkout').hidden = next !== 'payment';
  element('order').removeAttribute('aria-invalid');
  element('order-help').hidden = element('order').readOnly;
  // A refresh or failure must never leave a prior confirmation visible as current.
  element('verification').hidden = true;
  delete element('verification').dataset.status;
  element('evidence').open = false;
  for (const id of ['verification-status', 'verification-detail', 'depth', 'checked-at', 'granted-at',
    'grant-note', 'chain-transaction', 'accepting-block']) element(id).textContent = '';
  element('checked-at').dateTime = element('granted-at').dateTime = '';
  if (next !== 'payment') element('order').value = '';
  element('details').hidden = true;
  for (const id of ['total', 'payer', 'recipient', 'ids']) element(id).textContent = '';
  element('address').textContent = next === 'signedIn' ? account.address : '';
  for (const button of document.querySelectorAll('button')) {
    button.disabled = false;
    button.hidden = !actions.includes(button.id);
  }
  element('title').focus();
}

function showSession(session) {
  if (session && session.network !== configuredNetwork) {
    recover('The session network does not match this app. Sign out and reconnect.');
    return;
  }
  account = session;
  guest = false;
  if (!session) {
    render('ready', 'Sign in with Kaspa', allowGuest
      ? 'Continue with your Kaspa account or pay a guest order without signing in.'
      : 'Use your browser wallet to verify your account, then approve access for Ghostlink Desktop.',
      allowGuest ? ['login', 'guest'] : ['login']);
    return;
  }
  render('signedIn', 'Signed in', 'Use this account for protected requests or review an order in your browser wallet.', desktop.capabilities.accountPayments ? ['logout', 'check', 'payments'] : ['logout', 'check']);
  // Check once when the known session expires. Never keep a session alive by polling.
  const delay = Math.min(Date.parse(session.idleExpiresAt), Date.parse(session.expiresAt)) - Date.now();
  timer = setTimeout(restore, Math.max(0, Math.min(delay, 2147483647)));
}

function recover(error) {
  account = null;
  render('unresolved', 'Check your session', 'Retry to verify the current status or sign out of this desktop app.', ['logout', 'retry']);
  element('error').textContent = error instanceof Error ? error.message : String(error);
}

async function restore(preserveFocus = false) {
  const previous = preserveFocus === true && document.activeElement;
  const previousId = account?.accountId;
  render('busy', 'Checking session…', '');
  try {
    await desktop.restoreSession();
    showSession(desktop.getSnapshot().session);
    if (previous && previousId === account?.accountId && !previous.hidden) previous.focus();
  }
  catch (error) { recover(error); }
}

element('login').onclick = async () => {
  // When a guest credential is provisioned, defer accessing the OS keyring
  // until the user explicitly chooses the account path.
  if (allowGuest) {
    await restore();
    if (phase !== 'ready') return;
  }
  render('starting', 'Opening browser…', 'Preparing your sign-in link.');
  const onWaiting = ({ opened, expiresAt }) => {
    if (phase !== 'starting') return;
    render('waiting', opened ? 'Continue in your browser' : 'Open the sign-in link',
      'Use a browser with your Kaspa wallet on this computer. Copy the link if you need another browser. Keep it private.',
      ['cancel', 'copy']);
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
      element('remaining').textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      element('copy').disabled = seconds === 0;
      if (!seconds) {
        clearInterval(timer);
        element('notice').textContent = 'The link expired. Cancel this request before starting a new sign-in.';
      }
    };
    timer = setInterval(tick, 1000);
    tick();
  };
  const unsubscribe = desktop.subscribe(() => {
    const { waiting } = desktop.getSnapshot();
    if (waiting) onWaiting(waiting);
  });
  try { showSession(await desktop.login()); }
  catch (error) {
    await restore();
    if (phase === 'ready') element('error').textContent = error.message;
  } finally { unsubscribe(); }
};

element('copy').onclick = async () => {
  const current = view;
  element('error').textContent = element('notice').textContent = '';
  try {
    await desktop.copyLink();
    if (view === current && !element('copy').disabled) element('notice').textContent = 'Link copied. Paste it into your browser’s address bar.';
  } catch (error) {
    if (view === current) element('error').textContent = error.message;
  }
};

element('cancel').onclick = async () => {
  render('busy', 'Cancelling sign-in…', '');
  const current = view;
  try { await desktop.cancel(); }
  catch {
    // The original login promise remains authoritative, even if cancellation fails.
    if (view === current) element('error').textContent = 'Could not confirm cancellation. Wait for the current sign-in to finish or expire.';
  }
};

element('check').onclick = async () => {
  const expected = account.accountId;
  render('busy', 'Checking access…', '');
  try {
    const accountId = await checkApi();
    await restore();
    if (phase !== 'signedIn') return;
    if (accountId !== expected || account.accountId !== expected) {
      recover('The protected endpoint returned a different account. Sign out and reconnect.');
      return;
    }
    element('notice').textContent = 'The protected API verified your desktop session.';
  } catch { recover('Could not verify access. Check your connection and retry the session check.'); }
};

element('logout').onclick = async () => {
  account = null;
  render('busy', 'Signing out…', '');
  try { await desktop.disconnect(); showSession(null); }
  catch (error) { recover(error); }
};

element('retry').onclick = () => phase === 'configuration' ? initialize() : restore();
const order = element('order');
const outcomes = {
  pending: ['Awaiting approval', 'Review the recipient, amount and final fee in your wallet. Check status when you return.'],
  submitted: ['Submission reported', 'These wallet-reported IDs are unverified. Network acceptance and payment remain unconfirmed.'],
  denied: ['Payment denied', 'This order was declined before wallet approval.'],
  rejected: ['Wallet declined', 'The wallet reported that this payment was declined.'],
  expired: ['Order expired', 'The link expired or the original session ended before wallet approval.'],
  unknown: ['Payment status unknown', 'Approval may still be in progress or funds may have moved. Check wallet Activity and the network. Do not send again.'],
};

const observations = {
  pending: ['Pending', 'The service has not yet matched a payment to this order.'],
  confirming: ['Confirming', 'The service found a matching transaction. It needs more blue score depth.'],
  confirmed: ['Confirmed at last check', 'The matching transaction reached the required blue score depth.'],
  reorged: ['Reorganization detected', 'The previous network acceptance no longer holds. Check with the service before taking action.'],
  conflict: ['Payment conflict', 'The service found conflicting payment evidence. Contact the service before taking action.'],
  unavailable: ['Verification unavailable', 'The service could not verify the current network state. Check again later. Do not resend.'],
};

function showVerification(snapshot) {
  if (!snapshot) return;
  const { status, blueScoreDepth, requiredBlueScoreDepth, checkedAt, grantedAt } = snapshot;
  const [heading, detail] = observations[status];
  element('verification').dataset.status = status;
  element('verification-status').textContent = heading;
  element('verification-detail').textContent = checkedAt ? detail : 'The service has not checked the network yet.';
  element('depth').textContent = snapshot.transactionId ? 'Depth ' + blueScoreDepth + ' / ' + requiredBlueScoreDepth : '';
  element('check-time').hidden = !checkedAt;
  if (checkedAt) {
    const check = element('checked-at');
    check.dateTime = checkedAt;
    const updateAge = () => {
      const minutes = Math.floor((Date.now() - Date.parse(checkedAt)) / 60_000);
      check.textContent = new Date(checkedAt).toLocaleString() +
        (minutes >= 1 ? ' · ' + minutes + ' min ago. Check status for a fresh result.' : '');
    };
    updateAge();
    // Update only the displayed age. The service owns network checks and grants.
    timer = setInterval(updateAge, 30_000);
  }
  element('grant').hidden = !grantedAt;
  if (grantedAt) {
    element('granted-at').dateTime = grantedAt;
    element('granted-at').textContent = new Date(grantedAt).toLocaleString();
    element('grant-note').textContent = status === 'confirmed'
      ? 'Delivery is tracked separately.'
      : 'A grant was already recorded. It does not establish current confirmation or delivery.';
  }
  element('evidence').hidden = !snapshot.transactionId;
  element('chain-transaction').textContent = snapshot.transactionId ?? '';
  element('accepting-block').textContent = snapshot.acceptingBlockHash ?? '';
  element('verification').hidden = false;
}

function checkout() {
  element('back').textContent = guest ? 'Back to sign-in' : 'Back to account';
  order.readOnly = false;
  render('payment', guest ? 'Guest checkout' : 'Payment orders', guest
    ? 'Enter your guest order ID. You can pay in your browser without signing in.'
    : 'Enter the order ID from your payment service. The service sets the recipient and amount.', ['back', 'lookup', 'review']);
  order.focus();
}
let checking = false;
async function updateOrder(start, preserveFocus = false) {
  if (checking || phase !== 'payment') return;
  const previous = preserveFocus && document.activeElement;
  const existing = order.readOnly;
  if (start && existing) return;
  const id = order.value;
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) {
    order.setAttribute('aria-invalid', 'true');
    element('error').textContent = 'Enter an order ID using letters, numbers, underscores or hyphens.';
    order.focus();
    return;
  }
  checking = true;
  order.readOnly = true;
  render('payment', start ? 'Opening payment…' : 'Checking order…', 'Contacting your payment service.');
  try {
    const begin = guest ? desktop.startGuestPayment : desktop.startPayment;
    const lookup = guest ? desktop.guestPaymentStatus : desktop.paymentStatus;
    const result = start ? await begin(id) : { payment: await lookup(id) };
    const { payment } = result;
    if (!payment) {
      if (existing) throw new Error('No current receipt is available. Check the original order before paying again.');
      checkout();
      element('notice').textContent = guest ? 'No payment found for this guest order.' : 'No payment found for this account and order.';
      return;
    }
    if (guest && (payment.kind !== 'guest' || payment.network !== configuredNetwork)) throw new Error('The guest order network changed.');
    if (!guest && (payment.accountId !== account.accountId || payment.network !== account.network)) {
      recover('The order belongs to a different account. Check your session.');
      return;
    }
    const actions = ['back', 'lookup'];
    if (payment.status === 'pending') actions.push('copy-payment');
    let outcome = outcomes[payment.status];
    if (payment.verification && payment.status === 'submitted') {
      outcome = ['Submission reported', 'Your wallet reported transaction IDs. The service checks network acceptance separately.'];
    } else if (payment.verification && payment.status === 'unknown') {
      outcome = ['Wallet outcome unknown', 'The wallet did not report a definite outcome. Check the independent network result. Do not send again.'];
    } else if (payment.verification && payment.status === 'rejected') {
      outcome = ['Wallet declined', 'The wallet reported a rejection. Check the independent network result before taking any action.'];
    }
    render('payment', ...outcome, actions);
    showVerification(payment.verification);
    if (payment.status === 'pending' && result.opened === false) {
      element('notice').textContent = 'Use the original browser tab or copy the link if it is still available on this device.';
    }
    element('details').hidden = false;
    element('total').textContent = formatKas(BigInt(payment.amountSompi)) + ' KAS · ' + payment.amountSompi + ' sompi';
    element('payer').textContent = guest ? 'Guest wallet selected in browser' : payment.fromAddress;
    element('recipient').textContent = payment.toAddress;
    element('receipt').hidden = !payment.transactionIds.length;
    element('ids').textContent = payment.transactionIds.join('\n');
    if (previous && !previous.hidden && previous.getClientRects().length) previous.focus();
  } catch (error) {
    if (!guest && (error.code === 'UNAUTHENTICATED' || error.code === 'ACCOUNT_CHANGED')) {
      render('payment', 'Check your session', 'Keep this order ID. Go back to verify your account, then check this same order before starting another payment.', ['back']);
    } else {
      render('payment', 'Check this order', 'Check the order ID and try checking its status again. No automatic retry will occur.', ['back', 'lookup']);
    }
    element('error').textContent = error.message;
  } finally { checking = false; }
}
order.oninput = () => {
  order.removeAttribute('aria-invalid');
  element('error').textContent = element('notice').textContent = '';
};
order.onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
    event.preventDefault();
    void updateOrder(false);
  }
};
element('payments').onclick = () => { guest = false; checkout(); };
element('guest').onclick = () => {
  if (phase !== 'ready' || !allowGuest) return;
  guest = true;
  checkout();
};
element('back').onclick = () => guest ? showSession(null) : restore();
element('review').onclick = () => updateOrder(true);
element('lookup').onclick = () => updateOrder(false);
element('copy-payment').onclick = async () => {
  if (checking || phase !== 'payment') return;
  checking = true;
  const current = view;
  const id = order.value;
  element('error').textContent = element('notice').textContent = '';
  try {
    await (guest ? desktop.copyGuestPaymentLink(id) : desktop.copyPaymentLink(id));
    if (view === current) element('notice').textContent = 'Private link copied. Open it on this computer.';
  } catch (error) {
    if (view === current) element('error').textContent = error.message;
  } finally { checking = false; }
};
window.addEventListener('focus', () => {
  if (phase === 'signedIn') void restore(true);
  else if (phase === 'payment' && order.readOnly) void updateOrder(false, true);
});

async function initialize() {
  render('busy', 'Checking configuration…', '');
  try {
    const electron = window.ghostlinkDesktop;
    desktop = electron ? createElectronClient() : createTauriClient({ plugin: true });
    checkApi = () => electron ? electron.checkApi() : window.__TAURI__.core.invoke('check_api');
    const { origin, network, guestCheckout, packageProbe } = await (electron ? electron.configuration() : window.__TAURI__.core.invoke('configuration'));
    const site = new URL(origin);
    if (site.protocol !== 'https:' || site.origin !== origin || !isNetwork(network) || typeof guestCheckout !== 'boolean') {
      throw new Error('Invalid configuration.');
    }
    const capabilities = await desktop.checkCapabilities();
    if (guestCheckout !== capabilities.guestPayments) throw new Error('Inconsistent guest configuration.');
    if (packageProbe) {
      // The staged Tauri package grants only configuration and capabilities.
      if (!electron && origin === 'https://desktop.ghostlink.invalid' && network === 'testnet-10' &&
          capabilities.protocolVersion === 1 && capabilities.accountPayments && !guestCheckout) {
        await window.__TAURI__.core.invoke('configuration', { probeReady: true });
      }
      return;
    }
    configuredNetwork = network;
    allowGuest = guestCheckout;
    element('origin').textContent = origin;
    element('network').textContent = network === 'mainnet' ? 'Kaspa Mainnet' : 'Kaspa Testnet ' + network.slice(8);
    if (allowGuest) return showSession(null);
    return restore();
  } catch {
    // Never display raw bridge exceptions or offer session commands before validating configuration.
    render('configuration', 'Desktop connection unavailable', 'Check the app installation and retry. No wallet request was opened.', ['retry']);
  }
}
void initialize();
