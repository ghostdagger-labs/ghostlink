import { createTauriClient, createElectronClient } from '../../ghostlink-desktop/src/index';
import { expect, it, vi } from 'vitest';
import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createGhostlink, kastenAdapter, type Network } from '@ghostdagger/ghostlink-core';
import { GhostlinkPlugin, GhostlinkProvider, useGhostlink, useDesktopGhostlink, GhostlinkModal, GhostlinkConnectButton } from './index';

it.each(['provider', 'plugin'])('renders request-local idle state without activating the Vue %s', async mode => {
  const fetch = vi.fn(() => { throw new Error('SSR must not fetch a browser session'); });
  const adapter = kastenAdapter(); const discovery = vi.spyOn(adapter, 'isAvailable');
  const create = (network: Network) => createGhostlink({ app: { name: 'SSR', url: 'https://app.example' }, network, adapters: [adapter], auth: { fetch } });
  const first = create('mainnet'); const second = create('testnet-11');
  const State = defineComponent({ setup() {
    const { snapshot } = useGhostlink();
    return () => h('p', `${snapshot.value.initialization}|${snapshot.value.network}|${snapshot.value.session === null}`);
  } });
  function render(client: typeof first) {
    const app = mode === 'plugin' ? createSSRApp(State).use(GhostlinkPlugin, client)
      : createSSRApp({ render: () => h(GhostlinkProvider, { client }, { default: () => h(State) }) });
    return renderToString(app);
  }
  const [one, two] = await Promise.all([render(first), render(second)]);
  expect(one).toContain('<p>idle|mainnet|true</p>');
  expect(two).toContain('<p>idle|testnet-11|true</p>');
  expect(first.getSnapshot()).not.toBe(second.getSnapshot());
  expect(fetch).not.toHaveBeenCalled(); expect(discovery).not.toHaveBeenCalled();
  first.destroy(); second.destroy();
});

it.each([createTauriClient(), createElectronClient()])('renders a passive $runtime desktop plugin with a custom slot', async client => {
  const app = createSSRApp(defineComponent({ setup() {
    const { snapshot } = useDesktopGhostlink();
    return () => [
      h(GhostlinkConnectButton, {}, {
        default: () => { throw new Error('Web renderer selected'); },
        desktop: ({ client: current }: { client: typeof client }) => current.runtime + '|' + snapshot.value.initialization,
      }),
      h(GhostlinkModal),
    ];
  } })).use(GhostlinkPlugin, client);
  const html = await renderToString(app);
  expect(html).toContain(client.runtime + '|idle');
  expect(html).toContain('disabled');
  expect(client.capabilities.protocolVersion).toBeNull();
  client.destroy();
});
