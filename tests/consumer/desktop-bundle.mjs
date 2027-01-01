// Bundle only installed exports. No workspace aliases or native runtimes.
import assert from 'node:assert/strict';
import { writeFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'vite';

const entry = resolve('renderer.js');
const config = {
  configFile: false, publicDir: false, logLevel: 'silent',
  build: { write: false, minify: false, rollupOptions: { input: entry } },
};
// A renderer must fail resolution even when it tries to import a privileged subpath directly.
for (const name of ['main', 'preload']) {
  writeFileSync(entry, `import '@ghostdagger/ghostlink-desktop/electron/${name}';`);
  await assert.rejects(build(config), new RegExp('No known conditions for "./electron/' + name + '"'));
}
writeFileSync(entry, `
  import { DESKTOP_PROTOCOL_VERSION } from '@ghostdagger/ghostlink-desktop';
  import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri';
  import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';
  import { GhostlinkPlugin } from '@ghostdagger/ghostlink-vue';
  import { GhostlinkProvider } from '@ghostdagger/ghostlink-react';
  window.fixture = { DESKTOP_PROTOCOL_VERSION, createTauriClient, createElectronClient, GhostlinkPlugin, GhostlinkProvider };
`);
const core = realpathSync('node_modules/@ghostdagger/ghostlink-core/dist/index.js');
const result = await build({
  ...config,
  plugins: [{
    name: 'renderer-boundaries', enforce: 'pre',
    resolveId(id) {
      assert.ok(!isBuiltin(id) && id !== 'electron' && !id.startsWith('@ghostdagger/ghostlink-server'),
        'Unexpected renderer dependency: ' + id);
    },
  }],
});
const chunks = result.output.filter(file => file.type === 'chunk');
assert.ok(chunks.length);
const modules = new Set(chunks.flatMap(file => Object.keys(file.modules)));
const cores = [...modules].filter(id => id.endsWith('/@ghostdagger/ghostlink-core/dist/index.js'));
assert.deepEqual(cores.map(id => realpathSync(id)), [core], 'Every renderer package must share the locally installed Core');
for (const chunk of chunks) {
  assert.doesNotMatch(chunk.code, /kaspa_bg\.wasm|DatabaseSync|ipcRenderer|contextBridge|bindElectronHost|ghostlink-electron-host|__vite-browser-external/);
}
console.log('Installed browser bundle uses one Core and excludes privileged Electron and Node entry points.');
