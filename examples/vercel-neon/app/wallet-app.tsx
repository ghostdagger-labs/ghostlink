'use client';

import { useState } from 'react';
import { createGhostlink, parseKasAmount, type Network } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider, GhostlinkConnectButton, GhostlinkModal, useGhostlink } from '@ghostdagger/ghostlink-react';

function Account() {
  const { client, snapshot } = useGhostlink();
  const [result, setResult] = useState('');
  const [recipient, setRecipient] = useState(''), [amount, setAmount] = useState('');
  const wallet = snapshot.wallets.find(w => w.id === snapshot.walletId);
  async function pay() { setResult(''); try { const receipt = await client.sendPayment({ toAddress: recipient.trim(), amountSompi: parseKasAmount(amount) }); setResult(`Submitted (confirmation pending): ${receipt.transactionIds.join(', ')}`); } catch (error) { setResult(error instanceof Error ? error.message : 'Payment status unknown. Check wallet Activity.'); } }
  const [pending, setPending] = useState(false);
  const [changingNetwork, setChangingNetwork] = useState(false);
  const ready = snapshot.initialization === 'ready';
  async function changeNetwork(network: Network) {
    setResult('');
    setChangingNetwork(true);
    try {
      await client.setNetwork(network);
      // Remember only the selected public network. Authentication still comes
      // from the server; keeping this choice prevents a mismatch after reload.
      const url = new URL(window.location.href);
      url.searchParams.set('network', network);
      window.history.replaceState(null, '', url);
    } catch { setResult('Could not change network.'); }
    finally { setChangingNetwork(false); }
  }
  async function protectedRequest() {
    setPending(true);
    try {
      const response = await fetch('/api/private', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      setResult(response.ok ? `${data.message} ${data.accountId}` : data.error);
    } catch { setResult('The request could not reach the server.'); }
    finally { setPending(false); }
  }
  return <main className="gl-theme">
    <p className="eyebrow">Ghostlink / Vercel + Neon</p>
    <h1>Your wallet. Your session.</h1>
    <p>Sign in with KasWare, Kastle, or Kasten. Reload to restore your session, then try a protected request. Login requires no funds.</p>
    <fieldset disabled={!ready || changingNetwork} aria-label="Wallet actions">
      <label>Network <select aria-label="Network" value={snapshot.network} disabled={snapshot.busy || snapshot.open} onChange={event => void changeNetwork(event.target.value as Network)}>
        <option value="testnet-11">Testnet 11 · KasWare</option><option value="testnet-10">Testnet 10 · Kastle / Kasten</option>
      </select></label>
      <div className="actions"><GhostlinkConnectButton />
        <button disabled={!ready || !snapshot.session || pending} onClick={() => void protectedRequest()}>Test protected request</button>
        {ready && snapshot.session && <button onClick={() => { setResult(''); void client.disconnect().catch(() => setResult('Sign-out could not complete.')); }}>Sign out</button>}
      </div>
    </fieldset>
    <p role="status">{!ready ? (snapshot.initialization === 'error' ? 'Session restoration failed.' : 'Checking your session…') : snapshot.session ? `Signed in: ${snapshot.session.address}` : 'Signed out.'}</p>
    {snapshot.initialization === 'error' && <button onClick={() => void client.restoreSession().catch(() => setResult('Session restoration failed.'))}>Retry session check</button>}
    {snapshot.revocationPending && <p role="alert">Sign-out is waiting for the server. Reconnect to finish revoking the session.</p>}
    <p role="status" className="result">{result}</p>
    {ready && snapshot.session && <form onSubmit={event => { event.preventDefault(); void pay(); }}>
      <h2>Pay KAS</h2><p>Fees calculated in {wallet?.name ?? 'your wallet'}. Review the recipient, amount and final fee there.</p>
      <label>Recipient<input aria-label="Recipient" value={recipient} onChange={e => setRecipient(e.target.value)} required /></label>
      <label>Amount in KAS<input aria-label="Amount in KAS" value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal" required /></label>
      {wallet?.id === 'kasten' && !wallet.capabilities.transfer && <p>Update to Kasten 0.3.0 or later, then reload to enable payments.</p>}
      <button disabled={snapshot.busy || snapshot.connection !== 'connected' || !wallet?.capabilities.transfer}>Review payment in wallet</button>
    </form>}
    <GhostlinkModal />
  </main>;
}

export default function WalletApp({ origin, network }: { origin: string; network: Network }) {
  // Passive construction is safe during SSR; the provider restores after mount.
  const [client] = useState(() => createGhostlink({ app: { name: 'Ghostlink Vercel Example', url: origin }, network, auth: { baseUrl: '/auth/ghostlink' } }));
  return <GhostlinkProvider client={client}><Account /></GhostlinkProvider>;
}
