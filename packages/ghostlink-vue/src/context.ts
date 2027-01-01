import { computed, inject, onScopeDispose, shallowRef } from 'vue';
import type { App, InjectionKey, Plugin } from 'vue';
import { isDesktopClient, GhostlinkError, type Ghostlink, type DesktopController, type ClientSnapshot, type GhostlinkClient } from '@ghostdagger/ghostlink-core';
type Client = Ghostlink | DesktopController;
export const GhostlinkKey: InjectionKey<Client> = Symbol('Ghostlink');
/** Install once with app.use(GhostlinkPlugin, client). Borrows a stable client, initializes on root mount, and releases on unmount without destroying it or signing out. Passive during SSR; create a client per request. */
export const GhostlinkPlugin: Plugin<[Client]> = {
  install(app: App, client: Client) {
    app.provide(GhostlinkKey, client);
    let release: (() => void) | undefined;
    // Plugin installation also runs during SSR. Activate only when the app root mounts.
    app.mixin({
      mounted() { if (this.$parent === null) release = client.attach(); },
      // Root replacement during HMR can unmount the component without app.unmount().
      beforeUnmount() { if (this.$parent === null) { release?.(); release = undefined; } },
    });
    app.onUnmount(() => { release?.(); });
  },
};
export function useProvidedClient() {
  const client = inject(GhostlinkKey);
  if (!client) throw new Error('Install GhostlinkPlugin or wrap this component in GhostlinkProvider.');
  return client;
}

function useSnapshot<S extends ClientSnapshot>(client: GhostlinkClient<S>) {
  const state = shallowRef<S>(client.getSnapshot());
  const unsubscribe = client.subscribe(() => { state.value = client.getSnapshot(); });
  onScopeDispose(unsubscribe);
  return computed<S>(() => state.value);
}

/** Read the injected client and readonly snapshot ref; nested snapshot data is readonly too. Use snapshot.value in script and wait for initialization === 'ready' before using identity. Cleans up with the component scope; requires GhostlinkPlugin or GhostlinkProvider. */
export function useGhostlink() {
  const client = useProvidedClient();
  if (isDesktopClient(client)) throw new GhostlinkError('INVALID_REQUEST', 'Use useDesktopGhostlink() with a desktop client.');
  return { client, snapshot: useSnapshot(client) };
}

/** Subscribe to a desktop client with a readonly snapshot ref. Only start login or checkout from explicit user input. */
export function useDesktopGhostlink() {
  const client = useProvidedClient();
  if (!isDesktopClient(client)) throw new GhostlinkError('INVALID_REQUEST', 'Use useGhostlink() with a web client.');
  return { client, snapshot: useSnapshot(client) };
}
