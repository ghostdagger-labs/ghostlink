import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { isDesktopClient, GhostlinkError, type DesktopController, type Ghostlink } from '@ghostdagger/ghostlink-core';

type Client = Ghostlink | DesktopController;
const Context = createContext<Client | null>(null);

/** Borrow a stable client, initialize on mount, and release on cleanup. SSR is passive and Strict Mode replay is supported. Cleanup preserves established sessions. */
export function GhostlinkProvider({ client, children }: {
  /** Stable web or reactive desktop client for this provider lifetime. Use a new provider key to deliberately replace it. */
  client: Client;
  /** Descendants that consume useGhostlink, useDesktopGhostlink or the supplied UI. */
  children: ReactNode;
}) {
  const initialClient = useRef(client);
  if (initialClient.current !== client) throw new GhostlinkError('INVALID_REQUEST', 'GhostlinkProvider requires a stable client. Remount the provider with a new key to replace it.');
  useEffect(() => client.attach(), [client]);
  return <Context.Provider value={client}>{children}</Context.Provider>;
}

export function useProvidedClient() {
  const client = useContext(Context);
  if (!client) throw new Error('Wrap this component in GhostlinkProvider.');
  return client;
}

/** Read the web client and nested-readonly snapshot from the nearest provider. Identity is unresolved until snapshot.initialization === 'ready'. For desktop use useDesktopGhostlink(). */
export function useGhostlink() {
  const client = useProvidedClient();
  if (isDesktopClient(client)) throw new GhostlinkError('INVALID_REQUEST', 'Use useDesktopGhostlink() with a desktop client.');
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  return { client, snapshot };
}

/** Subscribe to the reactive desktop client. Wait for ready before using identity. Only start login and orders on explicit user action. */
export function useDesktopGhostlink() {
  const client = useProvidedClient();
  if (!isDesktopClient(client)) throw new GhostlinkError('INVALID_REQUEST', 'Use useGhostlink() with a web client.');
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  return { client, snapshot };
}
