import { desktopWalletEligibility, GhostlinkError } from '@ghostdagger/ghostlink-core';
import type { DesktopWalletOperation, Network, WalletDescriptor } from '@ghostdagger/ghostlink-core';

export function showWallets(items: readonly WalletDescriptor[], network: Network, connect: (wallet: WalletDescriptor) => void,
  purpose: DesktopWalletOperation = 'login', amountSompi?: bigint) {
  const wallets = document.getElementById('wallets')!;
  const refresh = document.getElementById('refresh')!;
  const focused = document.activeElement;
  const selected = focused instanceof HTMLElement && wallets.contains(focused) ? focused.dataset.wallet : undefined;
  const options = items.map(wallet => {
    const result = desktopWalletEligibility(wallet, network, purpose, amountSompi);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'gl-wallet';
    row.dataset.wallet = wallet.id;
    row.disabled = !result.eligible;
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
    row.setAttribute('aria-describedby', badge.id);
    badge.dataset.installed = String(result.eligible);
    badge.textContent = result.eligible ? 'Connect' : {
      network: 'Unsupported network', unavailable: 'Not detected', amount: 'Amount too large',
      wallet: 'Unsupported wallet', operation: 'Unsupported request',
      capability: purpose === 'login' ? 'Sign-in unavailable' : 'Payment unavailable',
    }[result.reason];
    row.append(mark, name);
    if (result.eligible) row.onclick = () => void connect(wallet);
    // The visible status describes the button. Keep the wallet name as its complete label.
    const choice = document.createElement('div');
    choice.className = 'wallet-choice';
    choice.append(row, badge);
    return { choice, row };
  });
  wallets.replaceChildren(...options.map(option => option.choice));
  const first = options.find(({ row }) => !row.disabled)?.row;
  refresh.hidden = document.getElementById('help')!.hidden = !!first;
  // Returning from an extension or a delayed injection can rebuild this list mid-navigation.
  if (selected || focused === refresh) {
    (options.find(({ row }) => !row.disabled && row.dataset.wallet === selected)?.row ?? first ?? refresh).focus();
  }
}

export function walletFailure(cause: unknown, login: boolean) {
  // Provider and server messages can contain arbitrary data. Keep recovery instructions local.
  const code = cause instanceof GhostlinkError ? cause.code : null;
  if (code === 'USER_REJECTED') return 'The wallet request was declined. Choose a wallet to try again or deny this request.';
  if (code === 'NETWORK_MISMATCH') return 'Select the network shown above in your wallet, then reconnect.';
  if (code === 'ACCOUNT_CHANGED') return 'The account or network changed. Check your wallet and reconnect.';
  if (code === 'UNAUTHENTICATED' || code === 'UNAVAILABLE') return 'Unlock your wallet and reconnect, or choose another wallet.';
  if (code === 'UNSUPPORTED') return 'Choose a wallet that supports this request on the selected network.';
  if (code === 'BUSY') return 'Finish the open wallet request before trying again.';
  return login ? 'Could not verify this account. Check the wallet and connection, or start a new sign-in from the app.'
    : 'Could not prepare the payment. Check your wallet and the original order in the app.';
}
