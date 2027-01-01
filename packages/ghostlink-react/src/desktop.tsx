import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Clock, Copy, ExternalLink, Link2, LoaderCircle, X } from 'lucide-react';
import { getDesktopPresentation, trapDialogFocus } from '@ghostdagger/ghostlink-core';
import { useDesktopGhostlink } from './context.js';

export type DesktopContent = (state: ReturnType<typeof useDesktopGhostlink>) => ReactNode;
interface Props {
  theme?: 'dark' | 'light';
  variables?: Record<string, string>;
  desktopContent?: DesktopContent;
}

export function DesktopButton({ theme = 'dark', variables, label = 'Connect wallet', desktopContent }: Props & { label?: string }) {
  const state = useDesktopGhostlink();
  const { session, address, disabled } = getDesktopPresentation(state.snapshot, Date.now());
  return <button type="button" className="gl-theme gl-connect" data-ghostlink-theme={theme} style={variables as CSSProperties}
    data-authenticated={!!session} disabled={disabled} onClick={state.client.open} aria-haspopup="dialog"
    aria-label={session ? 'Account ' + session.address : label}>
    {desktopContent ? desktopContent(state) : session
      ? <><span className="gl-wallet-mark" aria-hidden="true">K</span>{address}</>
      : <><Link2 size={16} aria-hidden="true" />{label}</>}
  </button>;
}

export function DesktopModal({ theme = 'dark', variables, desktopContent }: Props) {
  const state = useDesktopGhostlink();
  const { client, snapshot: s } = state;
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [mounted, setMounted] = useState(false);
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now);
  const view = getDesktopPresentation(s, now);
  useEffect(() => { setMounted(true); }, []);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (s.open && !node.open) node.showModal();
    if (!s.open && node.open) node.close();
  }, [mounted, s.open]);
  useEffect(() => {
    setNotice('');
    if (!s.open || !s.waiting) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [s.open, s.waiting]);

  async function act(action: () => Promise<unknown>) {
    setNotice('');
    try { await action(); } catch { /* Session failures appear in the snapshot. */ }
  }
  async function copy() {
    const waiting = s.waiting;
    let message = 'Link copied. Paste it into your browser on this computer.';
    try { await client.copyLink(); } catch { message = 'Could not copy the link. Check your browser or cancel and try again.'; }
    if (client.getSnapshot().waiting === waiting) setNotice(message);
  }
  if (!mounted) return null;
  return createPortal(<dialog ref={dialog} className="gl-theme gl-dialog" data-ghostlink-theme={theme}
    style={variables as CSSProperties} aria-labelledby={title}
    onKeyDown={e => trapDialogFocus(e.nativeEvent, e.currentTarget)}
    onCancel={e => { e.preventDefault(); client.close(); }}
    onClick={e => {
      if (e.target !== e.currentTarget) return;
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) client.close();
    }}>
    <header className="gl-header">
      <h2 id={title} className="gl-title" aria-live="polite">{view.title}</h2>
      <button type="button" className="gl-icon-button" aria-label="Close" onClick={client.close}><X size={15} /></button>
    </header>
    {desktopContent ? desktopContent(state) : <section className="gl-body">
      <p className={view.mode === 'error' ? 'gl-error' : 'gl-copy'} role={view.mode === 'error' ? 'alert' : undefined}>{view.description}</p>
      {view.session ? <>
        <div className="gl-rows">
          <div className="gl-row"><span className="gl-row-label">Account</span><span className="gl-row-value">{view.session.address}</span></div>
          <div className="gl-row"><span className="gl-row-label">Chain</span><span className="gl-row-value">{view.session.chainId}</span></div>
        </div>
        <button type="button" className="gl-button gl-danger gl-full" disabled={s.busy} onClick={() => void act(client.disconnect)}>Sign out</button>
      </> : view.mode === 'login' ? <>
        {s.waiting && <>
          <div className="gl-timer"><Clock size={14} />{view.timer}</div>
          <button type="button" className="gl-button gl-full" disabled={view.expired} onClick={() => void copy()}><Copy size={16} />Copy sign-in link</button>
        </>}
        <div className="gl-actions"><button type="button" className="gl-button" onClick={() => void act(client.cancel)}>Cancel</button></div>
        {notice && <p role="status" className="gl-copy">{notice}</p>}
      </> : view.mode === 'ready' ?
        <button type="button" className="gl-button gl-primary gl-full" disabled={s.busy} onClick={() => void act(client.login)}><ExternalLink size={16} />Continue in browser</button>
        : view.mode === 'restoring' ? <LoaderCircle className="gl-spin" size={18} /> :
        <button type="button" className="gl-button gl-primary gl-full" disabled={s.busy} onClick={() => void act(view.retryHost ? client.checkCapabilities : client.restoreSession)}>
          {view.mode === 'idle' ? 'Check session' : 'Retry'}
        </button>}
    </section>}
  </dialog>, document.body);
}
