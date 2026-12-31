import { desktopWalletEligibility } from '@ghostdagger/ghostlink-core';
import type { DesktopWalletOperation, Network, WalletDescriptor } from '@ghostdagger/ghostlink-core';

export function showWallets(items: readonly WalletDescriptor[], network: Network, connect: (wallet: WalletDescriptor) => void,
  purpose: DesktopWalletOperation = 'login', amountSompi?: bigint) {
  const wallets = document.getElementById('wallets')!;
  const options = items.map(wallet => {
    const result = desktopWalletEligibility(wallet, network, purpose, amountSompi);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'gl-wallet';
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
    badge.setAttribute('aria-hidden', 'true');
    row.setAttribute('aria-describedby', badge.id);
    badge.dataset.installed = String(result.eligible);
    badge.textContent = result.eligible ? 'Connect' : {
      network: 'Unsupported network', unavailable: 'Not detected', amount: 'Amount too large',
      wallet: 'Unsupported wallet', operation: 'Unsupported request',
      capability: purpose === 'login' ? 'Sign-in unavailable' : 'Payment unavailable',
    }[result.reason];
    row.append(mark, name, badge);
    if (result.eligible) row.onclick = () => void connect(wallet);
    return row;
  });
  wallets.replaceChildren(...options);
  document.getElementById('help')!.hidden = options.some(option => !option.disabled);
}
