import { createRoot } from 'react-dom/client';
import { StrictMode, useEffect, useState } from 'react';
import { createGhostlink, parseKasAmount } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider, GhostlinkConnectButton, GhostlinkModal, useGhostlink } from '@ghostdagger/ghostlink-react';
import '@ghostdagger/ghostlink-core/styles.css';
import '@ghostdagger/ghostlink-core/fonts.css';
const client = createGhostlink({ app: { name: 'Ghostlink Example', url: location.origin }, network: 'testnet-10', closeOnAuthenticate: !new URLSearchParams(location.search).has('keep-open') });
function Harness() {
  const { snapshot: s } = useGhostlink();
  const [recipient, setRecipient] = useState(''), [amount, setAmount] = useState(''), [result, setResult] = useState('');
  const canPay = s.connection === 'connected' && s.wallets.find(w => w.id === s.walletId)?.capabilities.transfer;
  async function pay() { setResult(''); try { const receipt = await client.sendPayment({ toAddress: recipient, amountSompi: parseKasAmount(amount) }); setResult(receipt.transactionIds.join('\n')); } catch (error) { setResult(error instanceof Error ? error.message : 'Payment status unknown. Check wallet Activity.'); } }
  const [completions, setCompletions] = useState(0);
  useEffect(() => client.onAuthenticated(() => { setCompletions(count => count + 1); }), []);
  return <main className="gl-theme" style={{ padding: 32 }}><h1>React development harness</h1><GhostlinkConnectButton /><GhostlinkModal /><p>Completed sign-ins: <output aria-label="Authentication completions">{completions}</output></p>{s.session && <form onSubmit={e => { e.preventDefault(); void pay(); }}><label>Recipient<input aria-label="Recipient" value={recipient} onChange={e => setRecipient(e.target.value)} required /></label><label>Amount in KAS<input aria-label="Amount in KAS" value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal" required /></label><p>Fees calculated in your wallet. Review before approving.</p><button disabled={!canPay || s.busy}>Review payment in wallet</button></form>}<pre role="status" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{result}</pre></main>;
}
const root = createRoot(document.getElementById('app')!);
root.render(<StrictMode><GhostlinkProvider client={client}><Harness /></GhostlinkProvider></StrictMode>);
if (import.meta.hot) import.meta.hot.dispose(() => { root.unmount(); client.destroy(); });
