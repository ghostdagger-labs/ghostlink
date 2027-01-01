// Keep this consumer runnable without edits against the published beta.5 packages.
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createSSRApp, h } from 'vue';
import { renderToString as renderVue } from 'vue/server-renderer';
import { createGhostlink, Ghostlink, type AuthSession, type GhostlinkSnapshot } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider, useGhostlink as useReact } from '@ghostdagger/ghostlink-react';
import { GhostlinkPlugin, useGhostlink as useVue } from '@ghostdagger/ghostlink-vue';
import { createGhostlinkServer, createSqliteStorage } from '@ghostdagger/ghostlink-server';

const origin = 'https://app.example';
const storage = createSqliteStorage(':memory:');
const server = createGhostlinkServer({ origin, loginUri: origin + '/login', storage });
const paths: string[] = [];
let browserCookie = '';
// In-process browser fixture. Exercise the default cookie and CSRF handshake without network access.
const client: Ghostlink = createGhostlink({
  app: { name: 'Web consumer', url: origin }, adapters: [],
  auth: { async fetch(input, init) {
    assert.equal(init?.credentials, 'same-origin');
    const request = new Request(new URL(String(input), origin), init);
    request.headers.set('origin', origin);
    if (browserCookie) request.headers.set('cookie', browserCookie);
    paths.push(new URL(request.url).pathname);
    const response = await server.handle(request);
    if (!browserCookie) browserCookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
    return response;
  } },
});

// Existing framework hooks must retain the full web client and its original snapshot.
function inspect(web: Ghostlink, snapshot: GhostlinkSnapshot) {
  assert.equal(web, client);
  assert.equal(snapshot, web.getSnapshot());
  return snapshot.initialization;
}
function ReactState() {
  const { client, snapshot } = useReact();
  return createElement('p', null, inspect(client, snapshot));
}
const vue = createSSRApp({ setup() {
  const { client, snapshot } = useVue();
  return () => h('p', inspect(client, snapshot.value));
} }).use(GhostlinkPlugin, client);

try {
  assert.ok(client instanceof Ghostlink);
  assert.equal(renderToString(createElement(GhostlinkProvider, { client, children: createElement(ReactState) })), '<p>idle</p>');
  assert.equal(await renderVue(vue), '<p>idle</p>');
  assert.deepEqual(paths, []);
  const states: string[] = [];
  const unsubscribe = client.subscribe(() => states.push(client.getSnapshot().initialization));
  const restore: Promise<void> = client.restoreSession();
  assert.equal(await restore, undefined);
  unsubscribe();
  assert.ok(states.includes('restoring'));
  assert.equal(states.at(-1), 'ready');
  assert.equal(client.getSnapshot().session, null);
  const session: AuthSession | null = await server.getSession(new Request(origin));
  assert.equal(session, null);
  await client.connect();
  assert.equal(client.getSnapshot().step, 'choose');
  assert.equal(client.getSnapshot().open, true);
  client.close();
  await client.disconnect();
  assert.equal(client.getSnapshot().revocationPending, false);
  assert.deepEqual(paths, ['/auth/ghostlink/session', '/auth/ghostlink/logout']);
  console.log('Installed web client passed Vue and React hook, session restoration and CSRF logout checks.');
} finally {
  client.destroy();
  storage.close?.();
}
