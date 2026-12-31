import { GhostlinkError, openDesktopAuthorization, remainingTime } from '@ghostdagger/ghostlink-core';
import type { DesktopAuthorization, WalletDescriptor } from '@ghostdagger/ghostlink-core';
import '@ghostdagger/ghostlink-core/fonts.css';
import '@ghostdagger/ghostlink-core/styles.css';
import './style.css';
import { showWallets, walletFailure } from './chooser';
import { showPayment } from './payment';

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const title = element('title');
const description = element('description');
const status = element('status');
const error = element('error');
const lifetime = new AbortController();
let flow: DesktopAuthorization;
let timer: number;
let stage: 'loading' | 'choose' | 'busy' | 'sign' | 'approve' | 'returning' | 'closed' = 'loading';

function end(heading: string, detail: string) {
  stage = 'closed';
  lifetime.abort();
  clearInterval(timer);
  flow?.destroy();
  for (const id of ['meta', 'chooser', 'review', 'warning', 'actions']) element(id).hidden = true;
  status.textContent = error.textContent = element('message').textContent = element('address').textContent = '';
  title.textContent = heading;
  description.textContent = detail;
  title.focus();
}

function discover() {
  if (stage !== 'choose') return;
  if (Date.parse(flow.request.expiresAt) <= Date.now()) return expired();
  showWallets(flow.wallets(), flow.request.network, connect);
}

function choose() {
  stage = 'choose';
  title.textContent = 'Sign in to ' + flow.request.clientName;
  description.textContent = 'Choose a wallet to verify your Kaspa account for the desktop app.';
  element('chooser').hidden = false;
  element('review').hidden = button('sign').hidden = button('approve').hidden = true;
  (element('challenge') as HTMLDetailsElement).open = false;
  status.textContent = element('message').textContent = element('address').textContent = '';
  discover();
  title.focus();
}

function recover(cause: unknown) {
  if (stage === 'returning' || stage === 'closed') return;
  if (cause instanceof GhostlinkError && cause.code === 'EXPIRED') return expired();
  choose();
  if (!lifetime.signal.aborted) error.textContent = walletFailure(cause, true);
}

async function connect(wallet: WalletDescriptor) {
  if (stage !== 'choose') return;
  stage = 'busy';
  element('chooser').hidden = true;
  error.textContent = '';
  title.focus();
  status.textContent = 'Waiting for ' + wallet.name + '…';
  try {
    const challenge = await flow.connect(wallet.id);
    if (lifetime.signal.aborted || stage !== 'busy') return;
    stage = 'sign';
    title.textContent = 'Review your account';
    description.textContent = 'Check the site and message in your wallet. You’ll approve the desktop app separately.';
    element('wallet').textContent = wallet.name;
    element('address').textContent = challenge.address;
    element('message').textContent = challenge.message;
    element('review').hidden = element('challenge').hidden = button('sign').hidden = false;
    status.textContent = '';
    title.focus();
  } catch (cause) { recover(cause); }
}

button('sign').onclick = async () => {
  if (stage !== 'sign') return;
  stage = 'busy';
  button('sign').hidden = true;
  title.focus();
  status.textContent = 'Waiting for your wallet signature…';
  try {
    const session = await flow.authenticate();
    if (lifetime.signal.aborted || stage !== 'busy') return;
    stage = 'approve';
    title.textContent = 'Approve desktop sign-in?';
    description.textContent = 'Allow ' + flow.request.clientName + ' to sign in with this Kaspa account. This won’t change your website sign-in.';
    element('address').textContent = session.address;
    element('challenge').hidden = true;
    element('message').textContent = status.textContent = '';
    button('approve').hidden = false;
    title.focus();
  } catch (cause) { recover(cause); }
};

async function decide(approve: boolean) {
  if (!flow || stage === 'returning' || stage === 'closed' || (approve && stage !== 'approve')) return;
  stage = 'returning';
  clearInterval(timer);
  element('actions').hidden = element('chooser').hidden = true;
  title.focus();
  status.textContent = 'Returning to the desktop app…';
  try {
    const redirect = approve ? await flow.approve() : await flow.deny();
    if (!lifetime.signal.aborted) window.location.replace(redirect);
  } catch {
    end('Sign-in stopped', 'Return to your desktop app and start a new request.');
  }
}
button('approve').onclick = () => void decide(true);
button('deny').onclick = () => void decide(false);

function expired() { end('Request expired', 'Start a new sign-in from your desktop app.'); }
function tick() {
  const time = remainingTime(flow.request.expiresAt, Date.now());
  if (time === '0:00') return expired();
  element('time').textContent = time;
}

async function start() {
  element('domain').textContent = window.location.host;
  flow = await openDesktopAuthorization();
  if (lifetime.signal.aborted) return flow.destroy();
  const { clientName, network } = flow.request;
  element('app').textContent = clientName;
  element('network').textContent = network === 'mainnet' ? 'Kaspa Mainnet' : 'Kaspa Testnet ' + network.slice(8);
  element('meta').hidden = element('warning').hidden = element('actions').hidden = false;
  choose();
  button('refresh').onclick = () => {
    discover();
    if (!lifetime.signal.aborted) status.textContent = button('refresh').hidden ? 'Wallet detected.' : 'No compatible wallet detected yet.';
  };
  timer = window.setInterval(tick, 1000);
  tick();
  for (const event of ['focus', 'kasware#initialized', 'kasten#initialized', 'kastle#initialized']) {
    window.addEventListener(event, discover, { signal: lifetime.signal });
  }
}

// Pasting a second private link into this tab changes only the fragment. Start a
// fresh page so the previous order cannot remain on screen under the new URL.
window.addEventListener('hashchange', () => { if (window.location.hash) window.location.reload(); });
if (/^#(?:payment|guest)=/.test(window.location.hash)) {
  void showPayment();
} else {
  window.addEventListener('pagehide', () => end('Request closed', 'Start a new sign-in from your desktop app.'));
  void start().catch(() => end('Sign-in unavailable', 'Open a new request from the desktop app in a browser with your wallet installed.'));
}
