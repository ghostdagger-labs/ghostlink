import { createTauriDesktopClient } from '@ghostdagger/ghostlink-desktop';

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
  render('signedIn', 'Signed in', 'Your desktop session is active. Test access to the protected endpoint with this account.', ['logout', 'check']);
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
window.addEventListener('focus', () => { if (phase === 'signedIn') void restore(); });

invoke('configuration').then(({ origin, network }) => {
  element('origin').textContent = origin;
  element('network').textContent = network === 'mainnet' ? 'Kaspa Mainnet' : 'Kaspa Testnet ' + network.slice(8);
  return restore();
}).catch(recover);
