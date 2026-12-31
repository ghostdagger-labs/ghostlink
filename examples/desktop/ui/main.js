import { createTauriDesktopClient } from '@ghostdagger/ghostlink-desktop';
import { formatKas } from '@ghostdagger/ghostlink-core';

const desktop = createTauriDesktopClient();
const { invoke } = window.__TAURI__.core;
const element = id => document.getElementById(id);
let phase;
let timer;
let account;

function render(next, title, description, actions = []) {
  clearInterval(timer);
  phase = next;
  element('title').textContent = title;
  element('description').textContent = description;
  element('error').textContent = element('notice').textContent = '';
  element('countdown').hidden = next !== 'waiting';
  element('identity').hidden = next !== 'signedIn';
  element('checkout').hidden = next !== 'payment';
  if (next !== 'payment') {
    element('order').value = '';
    element('details').hidden = true;
    for (const id of ['total', 'payer', 'recipient', 'ids']) element(id).textContent = '';
  }
  element('address').textContent = next === 'signedIn' ? account.address : '';
  for (const button of document.querySelectorAll('button')) {
    button.disabled = false;
    button.hidden = !actions.includes(button.id);
  }
}

function showSession(session) {
  account = session;
  if (!session) {
    render('ready', 'Sign in with Kaspa', 'Use your browser wallet to verify your account, then approve access for Ghostlink Desktop.', ['login']);
    return;
  }
  render('signedIn', 'Signed in', 'Use this account for protected requests or review an order in your browser wallet.', ['logout', 'check', 'payments']);
  // Check once when the known session expires. Never keep a session alive by polling.
  const delay = Math.min(Date.parse(session.idleExpiresAt), Date.parse(session.expiresAt)) - Date.now();
  timer = setTimeout(restore, Math.max(0, Math.min(delay, 2147483647)));
}

function recover(error) {
  account = null;
  render('unresolved', 'Check your session', 'Retry to verify the current status or sign out of this desktop app.', ['logout', 'retry']);
  element('error').textContent = error instanceof Error ? error.message : String(error);
}

async function restore() {
  render('busy', 'Checking session…', '');
  try { showSession(await desktop.restoreSession()); }
  catch (error) { recover(error); }
}

element('login').onclick = async () => {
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
    };
    tick();
    timer = setInterval(tick, 1000);
  };
  try { showSession(await desktop.login(onWaiting)); }
  catch (error) {
    await restore();
    if (phase === 'ready') element('error').textContent = error.message;
  }
};

element('copy').onclick = async () => {
  try {
    await desktop.copyLink();
    if (phase === 'waiting') element('notice').textContent = 'Link copied. Paste it into your browser’s address bar.';
  } catch (error) {
    if (phase === 'waiting') element('error').textContent = error.message;
  }
};

element('cancel').onclick = async () => {
  render('busy', 'Cancelling sign-in…', '');
  try { await desktop.cancel(); }
  catch (error) { recover(error); }
};

element('check').onclick = async () => {
  const expected = account.accountId;
  render('busy', 'Checking access…', '');
  try {
    const accountId = await invoke('check_api');
    await restore();
    if (phase !== 'signedIn') return;
    if (accountId !== expected || account.accountId !== expected) {
      recover('The protected endpoint returned a different account. Sign out and reconnect.');
      return;
    }
    element('notice').textContent = 'The protected API verified your desktop session.';
  } catch (error) { recover(error); }
};

element('logout').onclick = async () => {
  account = null;
  render('busy', 'Signing out…', '');
  try { await desktop.logout(); showSession(null); }
  catch (error) { recover(error); }
};

element('retry').onclick = restore;
const order = element('order');
const outcomes = {
  pending: ['Awaiting approval', 'Review the recipient, amount and final fee in your wallet. Check status when you return.'],
  submitted: ['Submission reported', 'These wallet-reported IDs are unverified. Network acceptance and payment remain unconfirmed.'],
  denied: ['Payment denied', 'This order was declined before wallet approval.'],
  rejected: ['Wallet declined', 'The wallet reported that this payment was declined.'],
  expired: ['Order expired', 'The link expired or the original session ended before wallet approval.'],
  unknown: ['Payment status unknown', 'Approval may still be in progress or funds may have moved. Check wallet Activity and the network. Do not send again.'],
};
function checkout() {
  render('payment', 'Payment orders', 'Enter the order ID from your payment service. The service sets the recipient and amount.', ['back', 'lookup', 'review']);
  order.readOnly = false;
  element('details').hidden = true;
  order.focus();
}
let checking = false;
async function updateOrder(start) {
  if (checking || phase !== 'payment') return;
  const id = order.value;
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) {
    element('error').textContent = 'Enter an order ID using letters, numbers, underscores or hyphens.';
    return;
  }
  checking = true;
  order.readOnly = true;
  render('payment', start ? 'Opening payment…' : 'Checking order…', 'Contacting your sign-in service.');
  try {
    const result = start ? await desktop.startPayment(id) : { payment: await desktop.paymentStatus(id) };
    const { payment } = result;
    if (!payment) {
      checkout();
      element('notice').textContent = 'No payment found for this account and order.';
      return;
    }
    if (payment.accountId !== account.accountId || payment.network !== account.network) {
      recover('The order belongs to a different account. Check your session.');
      return;
    }
    const actions = ['back', 'lookup'];
    if (payment.status === 'pending') actions.push('copy-payment');
    render('payment', ...outcomes[payment.status], actions);
    if (payment.status === 'pending' && result.opened === false) {
      element('notice').textContent = 'Use the original browser tab or copy the link if it is still available on this device.';
    }
    element('details').hidden = false;
    element('total').textContent = formatKas(BigInt(payment.amountSompi)) + ' KAS · ' + payment.amountSompi + ' sompi';
    element('payer').textContent = payment.fromAddress;
    element('recipient').textContent = payment.toAddress;
    element('receipt').hidden = !payment.transactionIds.length;
    element('ids').textContent = payment.transactionIds.join('\n');
  } catch (error) {
    render('payment', 'Check this order', 'Return to your account to verify the session, or check this order again. No automatic retry will occur.', ['back', 'lookup']);
    element('error').textContent = error.message;
  } finally { checking = false; }
}
element('payments').onclick = checkout;
element('back').onclick = restore;
element('review').onclick = () => updateOrder(true);
element('lookup').onclick = () => updateOrder(false);
element('copy-payment').onclick = async () => {
  if (checking || phase !== 'payment') return;
  checking = true;
  const id = order.value;
  try {
    await desktop.copyPaymentLink(id);
    if (phase === 'payment' && id === order.value) element('notice').textContent = 'Private link copied. Open it on this computer.';
  } catch (error) {
    if (phase === 'payment' && id === order.value) element('error').textContent = error.message;
  } finally { checking = false; }
};
window.addEventListener('focus', () => {
  if (phase === 'signedIn') void restore();
  else if (phase === 'payment' && order.readOnly) void updateOrder(false);
});

invoke('configuration').then(({ origin, network }) => {
  element('origin').textContent = origin;
  element('network').textContent = network === 'mainnet' ? 'Kaspa Mainnet' : 'Kaspa Testnet ' + network.slice(8);
  return restore();
}).catch(recover);
