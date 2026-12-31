import { formatKas, GhostlinkError, openDesktopGuestPayment, openDesktopPayment, remainingTime } from '@ghostdagger/ghostlink-core';
import type { DesktopGuestPayment, DesktopPayment, DesktopPaymentAuthorization, WalletDescriptor } from '@ghostdagger/ghostlink-core';
import { showWallets, walletFailure } from './chooser';

const element = (id: string) => document.getElementById(id)!;

export async function showPayment() {
  const title = element('title'), description = element('description'), status = element('status');
  const error = element('error'), warning = element('warning'), pay = element('pay');
  const lifetime = new AbortController();
  const guest = window.location.hash.startsWith('#guest=');
  let flow: DesktopPaymentAuthorization<DesktopPayment | DesktopGuestPayment>;
  let timer: number;
  let stage: 'loading' | 'choose' | 'connecting' | 'review' | 'sending' | 'closed' = 'loading';

  function hideActions() {
    clearInterval(timer);
    element('expires').hidden = element('chooser').hidden = element('actions').hidden = true;
    status.textContent = error.textContent = '';
  }
  function finish(heading: string, detail: string, caution = '') {
    stage = 'closed';
    hideActions();
    lifetime.abort();
    flow?.destroy();
    title.textContent = heading;
    description.textContent = detail;
    warning.hidden = !caution;
    warning.textContent = caution;
    title.focus();
  }
  function tick() {
    const time = remainingTime(flow.request.payment.expiresAt, Date.now());
    element('time').textContent = time;
    if (time === '0:00') finish('Request expired', 'Check this order in the desktop app before starting a new payment.');
  }
  function discover() {
    if (stage !== 'choose') return;
    tick();
    if (!lifetime.signal.aborted) showWallets(flow.wallets(), flow.request.payment.network, connect, guest ? 'guest-payment' : 'payment', BigInt(flow.request.payment.amountSompi));
  }
  function choose() {
    stage = 'choose';
    title.textContent = guest ? 'Review guest payment' : 'Review payment';
    if (guest) element('from-address').textContent = 'Choose a wallet';
    description.textContent = guest ? 'Choose the wallet to pay this order. Guest checkout does not sign you in.' : 'Check the details from your desktop app. Connect the wallet for the sending account to continue.';
    warning.textContent = 'Continue only if you requested this payment on this computer. The wallet calculates the fee.';
    status.textContent = '';
    element('chooser').hidden = element('actions').hidden = element('expires').hidden = warning.hidden = false;
    pay.hidden = element('selected-wallet').hidden = element('payment-wallet').hidden = true;
    clearInterval(timer);
    timer = window.setInterval(tick, 1000);
    discover();
    title.focus();
  }
  function recover(cause: unknown) {
    if (lifetime.signal.aborted || stage === 'closed') return;
    if (cause instanceof GhostlinkError && cause.code === 'EXPIRED') return tick();
    choose();
    if (!lifetime.signal.aborted) error.textContent = walletFailure(cause, false);
  }
  async function connect(wallet: WalletDescriptor) {
    if (stage !== 'choose') return;
    stage = 'connecting';
    element('chooser').hidden = true;
    error.textContent = '';
    title.focus();
    status.textContent = 'Waiting for ' + wallet.name + '…';
    try {
      const connected = await flow.connect(wallet.id);
      if (lifetime.signal.aborted || stage !== 'connecting') return;
      element('from-address').textContent = connected.address;
      stage = 'review';
      status.textContent = '';
      title.textContent = 'Confirm payment';
      description.textContent = 'Verify the full recipient and amount. Your wallet will show the final fee before you approve.';
      warning.textContent = 'Approval in your wallet signs and broadcasts this payment. Check the network, amount, recipient and total fee there.';
      element('payment-wallet').textContent = wallet.name;
      element('selected-wallet').hidden = element('payment-wallet').hidden = pay.hidden = false;
      title.focus();
    } catch (cause) { recover(cause); }
  }

  const unknown = 'Check wallet Activity and the network before sending again. This request will not be retried.';
  pay.onclick = async () => {
    if (stage !== 'review') return;
    stage = 'sending';
    hideActions();
    title.textContent = 'Waiting for your wallet';
    description.textContent = 'Complete the request in your wallet. Keep this page open until it shows a result.';
    warning.textContent = 'Closing this tab cannot cancel a payment already handed to the wallet.';
    title.focus();
    // Only pre-claim failures reject. A lost claim or report is a terminal outcome.
    const result = await flow.sendPayment().catch(recover);
    if (!result || lifetime.signal.aborted) return;
    if (result.transactionIds.length) {
      element('transaction-ids').replaceChildren(...result.transactionIds.map(id => {
        const item = document.createElement('li');
        item.textContent = id;
        return item;
      }));
      element('receipt').hidden = false;
    }
    if (result.status === 'submitted') {
      finish('Payment submitted', 'Your wallet reported the transaction IDs below. Return to your desktop app.',
        'Unverified submission. Check network acceptance, recipient and amount independently.');
    } else if (result.status === 'rejected') {
      finish('Payment declined', 'Your wallet declined this payment. Return to your desktop app.');
    } else {
      finish('Payment status unknown', result.transactionIds.length ?
        'The wallet reported these unverified IDs, but the desktop service did not acknowledge them.' :
        'We could not verify whether this order was sent.', unknown);
    }
  };
  element('deny').onclick = async () => {
    if (!flow || stage === 'closed' || stage === 'sending') return;
    stage = 'closed';
    hideActions();
    title.focus();
    status.textContent = 'Declining this order…';
    try {
      await flow.deny();
      finish('Payment denied', 'This order was declined before the payment prompt. Return to your desktop app.');
    } catch { finish('Payment status unknown', 'The service did not confirm your denial.', unknown); }
  };

  document.title = 'Desktop payment · Ghostlink';
  title.textContent = 'Desktop payment';
  element('domain').textContent = window.location.host;
  window.addEventListener('pagehide', () => {
    if (stage === 'closed') return;
    finish('Payment page closed', 'Check your order in the desktop app.', unknown);
  }, { once: true });
  try {
    flow = await (guest ? openDesktopGuestPayment() : openDesktopPayment());
    if (lifetime.signal.aborted) return flow.destroy();
    const { clientName, payment } = flow.request;
    element('network').textContent = payment.network === 'mainnet' ? 'Kaspa Mainnet' : 'Kaspa Testnet ' + payment.network.slice(8);
    element('payment-app').textContent = clientName;
    element('order-id').textContent = payment.orderId;
    element('kas').textContent = formatKas(BigInt(payment.amountSompi)) + ' KAS';
    element('sompi').textContent = payment.amountSompi + ' sompi';
    if ('fromAddress' in payment) element('from-address').textContent = payment.fromAddress;
    element('to-address').textContent = payment.toAddress;
    element('meta').hidden = element('payment').hidden = false;
    element('help').textContent = 'Use a browser with a wallet that supports this network and payment amount.';
    choose();
    element('refresh').onclick = () => {
      discover();
      if (!lifetime.signal.aborted) status.textContent = element('refresh').hidden ? 'Wallet detected.' : 'No compatible wallet detected yet.';
    };
    for (const event of ['focus', 'kasware#initialized', 'kasten#initialized', 'kastle#initialized']) {
      window.addEventListener(event, discover, { signal: lifetime.signal });
    }
  } catch {
    finish('Payment unavailable', 'Check the original order in your desktop app. It may have expired or already been used.');
  }
}
