import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApp, defineComponent, h } from 'vue';
import {
  GhostlinkProvider as ReactProvider, GhostlinkConnectButton as ReactButton,
  GhostlinkModal as ReactModal, useDesktopGhostlink as useReactDesktop,
} from '@ghostdagger/ghostlink-react';
import {
  GhostlinkPlugin, GhostlinkProvider as VueProvider, GhostlinkConnectButton as VueButton,
  GhostlinkModal as VueModal, useDesktopGhostlink as useVueDesktop,
} from '@ghostdagger/ghostlink-vue';
import '@ghostdagger/ghostlink-core/styles.css';
import '@ghostdagger/ghostlink-core/fonts.css';
import {
  createElectronClient, createTauriClient, type DesktopController, type DesktopSnapshot,
} from '../../../packages/ghostlink-desktop/src/index.js';
import { installDesktopHost } from './desktop-host';

const query = new URLSearchParams(location.search);
const mode = query.get('mode');
const guest = query.has('guest');
const electron = query.get('runtime') === 'electron';
const host = installDesktopHost(electron, query.has('fail'), query.has('offline'));
const options = { restoreOnAttach: !guest };
const client = electron ? createElectronClient(options) : createTauriClient({ ...options, plugin: true });
let completions = 0;
client.onAuthenticated(() => { completions++; });

// The consumer explicitly starts each order. A receipt only describes the handoff.
function checkout(api: DesktopController, snapshot: DesktopSnapshot) {
  const receipt = guest ? snapshot.guestPayment : snapshot.accountPayment;
  const available = guest ? snapshot.capabilities.guestPayments :
    snapshot.capabilities.accountPayments && snapshot.initialization === 'ready' && snapshot.session;
  return {
    label: guest ? 'Review guest order' : 'Review account order',
    disabled: snapshot.busy || !available || !!receipt,
    start: () => guest ? api.startGuestPayment('guest-1') : api.startPayment('order-1'),
    state: [snapshot.initialization, snapshot.authentication, receipt?.status, snapshot.revocationPending].join('|'),
  };
}

function ReactApp() {
  const { client, snapshot } = useReactDesktop();
  const order = checkout(client, snapshot);
  return <>
    <ReactButton /><ReactModal />
    <button disabled={order.disabled} onClick={order.start}>{order.label}</button>
    <p data-testid="state">{order.state}</p>
  </>;
}

const VueApp = defineComponent({ setup() {
  const { client, snapshot } = useVueDesktop();
  return () => {
    const order = checkout(client, snapshot.value);
    return [h(VueButton), h(VueModal),
      h('button', { disabled: order.disabled, onClick: order.start }, order.label),
      h('p', { 'data-testid': 'state' }, order.state)];
  };
} });

const container = document.getElementById('app')!;
let unmount: () => void;
function mount() {
  if (mode === 'react') {
    const root = createRoot(container);
    root.render(<StrictMode><ReactProvider client={client}><ReactApp /></ReactProvider></StrictMode>);
    unmount = () => root.unmount();
  } else {
    const plugin = mode === 'vue-plugin';
    const app = createApp(plugin ? VueApp : { render: () => h(VueProvider, { client }, { default: () => h(VueApp) }) });
    if (plugin) app.use(GhostlinkPlugin, client);
    app.mount(container);
    unmount = () => app.unmount();
  }
}
const harness = {
  mount, unmount: () => unmount(), approve: host.approve, failCheck: host.failCheck,
  stats: () => ({ runtime: client.runtime, calls: host.calls, completions, snapshot: client.getSnapshot() }),
};
export type DesktopHarness = typeof harness;
Object.assign(window, { desktopHarness: harness });
mount();
if (import.meta.hot) import.meta.hot.dispose(() => { unmount(); client.destroy(); });
