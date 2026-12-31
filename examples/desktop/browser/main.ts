import { GhostlinkError, openDesktopAuthorization, remainingTime } from '@ghostdagger/ghostlink-core';
import type { DesktopAuthorization, WalletDescriptor } from '@ghostdagger/ghostlink-core';
import '@ghostdagger/ghostlink-core/fonts.css';
import '@ghostdagger/ghostlink-core/styles.css';
import './style.css';

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const title = element('title');
const description = element('description');
const status = element('status');
const error = element('error');
const wallets = element('wallets');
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
  const options = flow.wallets().map(wallet => {
    const supported = flow.request.network !== 'testnet-11' || wallet.id === 'kasware';
    const ready = supported && wallet.available && wallet.capabilities.authentication !== 'unavailable';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'gl-wallet';
    row.disabled = !ready;
    const mark = document.createElement('span');
    mark.className = 'gl-wallet-mark';
    mark.dataset.wallet = wallet.id;
    const icon = document.createElement('img');
    icon.alt = '';
    icon.src = wallet.icon!;
    mark.append(icon);
    const name = document.createElement('span');
    name.className = 'gl-wallet-copy gl-wallet-name';
    name.textContent = wallet.name;
    const badge = document.createElement('span');
    badge.className = 'gl-badge';
    badge.id = wallet.id + '-status';
    badge.setAttribute('aria-hidden', 'true');
    row.setAttribute('aria-describedby', badge.id);
    badge.dataset.installed = String(ready);
    badge.textContent = !supported ? 'Unsupported network' : !wallet.available ? 'Not detected' : ready ? 'Connect' : 'Update required';
    row.append(mark, name, badge);
    row.onclick = () => void connect(wallet);
    return row;
  });
  wallets.replaceChildren(...options);
  element('help').hidden = options.some(option => !option.disabled);
}

function choose() {
  stage = 'choose';
  title.textContent = 'Sign in to ' + flow.request.clientName;
  description.textContent = 'Choose a wallet to verify your Kaspa account for the desktop app.';
  element('chooser').hidden = false;
  element('review').hidden = button('sign').hidden = button('approve').hidden = true;
  status.textContent = '';
  discover();
}

function recover(cause: unknown) {
  if (stage === 'returning' || stage === 'closed') return;
  if (cause instanceof GhostlinkError && cause.code === 'EXPIRED') return expired();
  choose();
  error.textContent = cause instanceof GhostlinkError ? cause.message : 'Could not verify this account. Choose a wallet to try again.';
  title.focus();
}

async function connect(wallet: WalletDescriptor) {
  if (stage !== 'choose') return;
  stage = 'busy';
  element('chooser').hidden = true;
  error.textContent = '';
  status.textContent = 'Waiting for ' + wallet.name + '…';
  try {
    const challenge = await flow.connect(wallet.id);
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
  status.textContent = 'Waiting for your wallet signature…';
  try {
    const session = await flow.authenticate();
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
  timer = window.setInterval(tick, 1000);
  tick();
  for (const event of ['focus', 'kasware#initialized', 'kasten#initialized', 'kastle#initialized']) {
    window.addEventListener(event, discover, { signal: lifetime.signal });
  }
}

window.addEventListener('pagehide', () => end('Request closed', 'Start a new sign-in from your desktop app.'));
void start().catch(() => end('Sign-in unavailable', 'Open a new request from the desktop app in a browser with your wallet installed.'));
