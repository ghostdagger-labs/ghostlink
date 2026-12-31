import type { Network, WalletDescriptor } from '@ghostdagger/ghostlink-core';

export function showWallets(items: readonly WalletDescriptor[], network: Network, connect: (wallet: WalletDescriptor) => void, purpose: 'login' | 'payment' = 'login') {
  const wallets = document.getElementById('wallets')!;
  const payment = purpose === 'payment';
  const options = items.map(wallet => {
    const supported = network !== 'testnet-11' || wallet.id === 'kasware';
    const ready = supported && wallet.available && (payment ? wallet.capabilities.transfer : wallet.capabilities.authentication !== 'unavailable');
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
    badge.textContent = !supported ? 'Unsupported network' : !wallet.available ? 'Not detected' : ready ? 'Connect' : payment ? 'Unavailable' : 'Update required';
    row.append(mark, name, badge);
    row.onclick = () => void connect(wallet);
    return row;
  });
  wallets.replaceChildren(...options);
  document.getElementById('help')!.hidden = options.some(option => !option.disabled);
}
