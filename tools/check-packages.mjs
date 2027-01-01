import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { publishedBaseline } from './check-desktop-registry.mjs';
import { root, registry, readPackages, prepareRelease, verifyArchives, checkRegistry } from './release.mjs';

const { values } = parseArgs({ options: {
  artifacts: { type: 'string' }, 'published-baseline': { type: 'boolean' }, 'registry-version': { type: 'string' },
  manager: { type: 'string', default: 'pnpm' },
} });
if (!['npm', 'pnpm', 'both'].includes(values.manager)) throw new Error('Choose npm, pnpm or both');
if (values['registry-version'] && !values.artifacts) throw new Error('Registry checks require the tested --artifacts directory');
const destination = resolve(root, values.artifacts ?? 'artifacts');
const baseline = values['published-baseline'] ? publishedBaseline() : null;
if (baseline && (values.artifacts || values['registry-version'])) throw new Error('Use --published-baseline by itself or with --manager');
const fromRegistry = baseline?.version ?? values['registry-version'];
const version = fromRegistry ?? readPackages()[0].version;
const release = baseline ?? (values.artifacts
  ? verifyArchives(JSON.parse(readFileSync(join(destination, 'release.json'), 'utf8')), destination, version)
  : prepareRelease(destination, version));
const preview = release.profile === 'desktop-preview';
if (preview && fromRegistry) throw new Error('Desktop preview archives are local only.');
if (fromRegistry) await checkRegistry(release);
const dependencies = Object.fromEntries(release.packages.map(pkg => [pkg.name, fromRegistry ? version : `file:${join(destination, pkg.filename)}`]));
const installedVersion = (directory, name, fallback) => {
  const path = join(directory, 'node_modules', name, 'package.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).version : fallback;
};
const example = JSON.parse(readFileSync(join(root, 'examples/vue/package.json'), 'utf8'));
const workspace = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const name of ['vue', 'react', 'react-dom']) dependencies[name] = installedVersion(join(root, 'examples/vue'), name, example.dependencies[name]);
const devDependencies = {};
for (const name of ['typescript', '@types/react', '@types/react-dom', '@types/node', 'pg', '@types/pg', '@neondatabase/serverless']) devDependencies[name] = installedVersion(root, name, workspace.devDependencies[name]);
if (preview) devDependencies.vite = installedVersion(root, 'vite', workspace.devDependencies.vite);

for (const manager of values.manager === 'both' ? ['npm', 'pnpm'] : [values.manager]) {
const consumer = mkdtempSync(join(tmpdir(), `ghostlink-${manager}-consumer-`));
const manifest = { name: 'ghostlink-packed-consumer', private: true, type: 'module', dependencies, devDependencies };
if (manager === 'npm' && !fromRegistry) manifest.overrides = Object.fromEntries(release.packages.map(pkg => [pkg.name, `$${pkg.name}`]));
writeFileSync(join(consumer, 'package.json'), JSON.stringify(manifest, null, 2));
writeFileSync(join(consumer, 'pnpm-workspace.yaml'), JSON.stringify({ packages: [], ...(!fromRegistry ? { overrides: Object.fromEntries(release.packages.map(pkg => [pkg.name, dependencies[pkg.name]])) } : { storeDir: join(consumer, '.pnpm-store') }) }));
writeFileSync(join(consumer, '.npmrc'), `registry=${registry}\n@ghostdagger:registry=${registry}\n`);
writeFileSync(join(consumer, 'empty-global.npmrc'), '');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key) && !/^(NODE_AUTH_TOKEN|NPM_TOKEN)$/i.test(key)));
env.npm_config_userconfig = join(consumer, '.npmrc');
env.npm_config_globalconfig = join(consumer, 'empty-global.npmrc');
if (fromRegistry) env.npm_config_cache = join(consumer, '.npm-cache');
const run = args => execFileSync(manager, manager === 'npm' && args[0] === 'exec' ? ['exec', '--', ...args.slice(1)] : args, { cwd: consumer, env, stdio: 'inherit' });
run(['install', '--ignore-scripts', ...(process.env.GHOSTLINK_PACK_OFFLINE ? ['--offline'] : []), ...(manager === 'npm' ? ['--no-audit', '--no-fund'] : ['--config.confirmModulesPurge=false'])]);
if (baseline) {
  const lock = manager === 'npm' ? JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'))
    : createRequire(join(root, 'website/package.json'))('yaml').parse(readFileSync(join(consumer, 'pnpm-lock.yaml'), 'utf8'));
  for (const pkg of baseline.packages) {
    const actual = manager === 'npm' ? lock.packages['node_modules/' + pkg.name]?.integrity
      : lock.packages[pkg.name + '@' + pkg.version]?.resolution?.integrity;
    if (actual !== pkg.integrity) throw new Error('Installed baseline differs from approved archive: ' + pkg.name);
  }
}
if (!process.env.GHOSTLINK_PACK_OFFLINE) run(['audit', manager === 'npm' ? '--omit=dev' : '--prod']);
const modules = realpathSync(join(consumer, 'node_modules'));
for (const pkg of release.packages) {
  if (preview && !realpathSync(join(modules, pkg.name)).startsWith(modules + sep)) throw new Error(`Package resolved outside the consumer: ${pkg.name}`);
  const installed = JSON.parse(readFileSync(join(modules, pkg.name, 'package.json'), 'utf8'));
  if (installed.name !== pkg.name || installed.version !== version) throw new Error(`Unexpected installed package: ${pkg.name}`);
}
writeFileSync(join(consumer, 'verify.mjs'), `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createGhostlink, defaultAdapters, kastenAdapter } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider as ReactProvider, GhostlinkConnectButton as ReactButton, GhostlinkModal as ReactModal } from '@ghostdagger/ghostlink-react';
import { GhostlinkProvider as VueProvider, GhostlinkConnectButton as VueButton, GhostlinkModal as VueModal } from '@ghostdagger/ghostlink-vue';
import { createSqliteStorage, createGhostlinkServer, verifyKaspaSignature } from '@ghostdagger/ghostlink-server';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createSSRApp, h } from 'vue';
import { renderToString as renderVue } from 'vue/server-renderer';
assert.equal(kastenAdapter().id, 'kasten');
assert.deepEqual(defaultAdapters().map(adapter => adapter.id), ['kasware', 'kastle', 'kasten']);
const client = createGhostlink({ app: { name: 'SSR consumer', url: 'https://app.example' } });
assert.match(renderToString(createElement(ReactProvider, { client }, createElement(ReactButton), createElement(ReactModal))), /Connect wallet/);
assert.match(await renderVue(createSSRApp({ render: () => h(VueProvider, { client }, { default: () => [h(VueButton),h(VueModal)] }) })), /Connect wallet/);
assert.equal(typeof client.sendPayment, 'function');
assert.equal(client.getSnapshot().initialization, 'idle');
assert.equal(client.getSnapshot().initializationError, null);
assert.deepEqual(client.getSnapshot().wallets, []);
const release = client.attach(); release(); release();
assert.equal(client.getSnapshot().initialization, 'idle');
client.destroy();
const cssPath = new URL(import.meta.resolve('@ghostdagger/ghostlink-core/styles.css'));
const fontPath = new URL(import.meta.resolve('@ghostdagger/ghostlink-core/fonts.css'));
assert.ok(fs.readFileSync(cssPath, 'utf8').includes('--ghostlink-font-body'));
for (const match of fs.readFileSync(fontPath, 'utf8').matchAll(/url\\('([^']+)'\\)/g)) assert.ok(fs.statSync(new URL(match[1], fontPath)).size > 1000);
for (const adapter of defaultAdapters()) assert.ok(fs.statSync(new URL(adapter.icon)).size > 500);
const assetProvenance = JSON.parse(fs.readFileSync(new URL('./assets/provenance.json', cssPath), 'utf8'));
for (const asset of assetProvenance) assert.equal(createHash('sha256').update(fs.readFileSync(new URL('./assets/' + asset.wallet + '.png', cssPath))).digest('hex'), asset.sha256, 'Wallet asset checksum mismatch: ' + asset.wallet);
const serverPath = new URL(import.meta.resolve('@ghostdagger/ghostlink-server'));
const provenance = JSON.parse(fs.readFileSync(new URL('../vendor/provenance.json', serverPath), 'utf8'));
for (const [file, expected] of Object.entries(provenance.files)) assert.equal(createHash('sha256').update(fs.readFileSync(new URL('../vendor/kaspa/' + file, serverPath))).digest('hex'), expected);
const require = createRequire(import.meta.url);
const sdk = require(new URL('../vendor/kaspa/kaspa.js', serverPath).pathname);
assert.equal(sdk.version(), '2.0.1');
const key = new sdk.PrivateKey('3'.padStart(64,'0')); const publicKey = key.toPublicKey(); const address = publicKey.toAddress('testnet-11');
assert.ok(verifyKaspaSignature({ address: address.toString(), network: 'testnet-11', message: 'Hello Kaspa!', signature: '40b9bb2be0ae02607279eda64015a8d86e3763279170340b8243f7ce5344d77aff1191598baf2fd26149cac3b4b12c2c433261c00834db6098cb172aa48ef522' }));
address.free(); publicKey.free(); key.free();
const storage = createSqliteStorage(':memory:'); const server = createGhostlinkServer({ origin: 'https://app.example', loginUri: 'https://app.example/login', storage });
assert.equal((await server.handle(new Request('https://app.example/auth/ghostlink/session'))).status, 200); storage.close();
console.log('Clean consumer: Vue/React SSR, CSS, fonts, wallet assets, Node SQLite and official WASM verification passed.');
`);
execFileSync(process.execPath, ['verify.mjs'], { cwd: consumer, stdio: 'inherit' });
writeFileSync(join(consumer, 'verify-storage-entrypoints.mjs'), `
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  assert.notEqual(specifier, 'node:sqlite', 'Remote storage entry points must not load SQLite');
  return nextResolve(specifier, context);
} });
const server = await import('@ghostdagger/ghostlink-server/server');
const postgres = await import('@ghostdagger/ghostlink-server/postgres');
assert.equal(typeof server.createGhostlinkServer, 'function');
assert.equal(typeof postgres.createPostgresStorage, 'function');
assert.equal(typeof postgres.migratePostgresStorage, 'function');
hooks.deregister();
const sqlite = await import('@ghostdagger/ghostlink-server/sqlite');
const root = await import('@ghostdagger/ghostlink-server');
assert.equal(sqlite.createSqliteStorage, root.createSqliteStorage);
assert.equal(postgres.createPostgresStorage, root.createPostgresStorage);
console.log('Installed storage entry points preserve SQLite compatibility and remote-only imports.');
`);
execFileSync(process.execPath, ['verify-storage-entrypoints.mjs'], { cwd: consumer, stdio: 'inherit' });
writeFileSync(join(consumer, 'verify.ts'), `
import { createGhostlink, type AuthSession, type AuthenticationListener, type InitializationState, type TransactionRequest } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider as VueProvider, useGhostlink as useVue } from '@ghostdagger/ghostlink-vue';
import { GhostlinkProvider as ReactProvider, useGhostlink as useReact } from '@ghostdagger/ghostlink-react';
import { createGhostlinkServer, createSqliteStorage } from '@ghostdagger/ghostlink-server';
import { createPostgresStorage, migratePostgresStorage } from '@ghostdagger/ghostlink-server/postgres';
import { createGhostlinkServer as remoteServer } from '@ghostdagger/ghostlink-server/server';
import { createSqliteStorage as sqliteSubpath } from '@ghostdagger/ghostlink-server/sqlite';
declare const pgPool: import('pg').Pool;
declare const neonPool: import('@neondatabase/serverless').Pool;
createPostgresStorage(pgPool);
createPostgresStorage(neonPool, { schema: 'typed_app' });
void [migratePostgresStorage(pgPool), migratePostgresStorage(neonPool), remoteServer, sqliteSubpath];
const client = createGhostlink({ app: { name: 'Typed consumer', url: 'https://app.example' }, closeOnAuthenticate: false });
const onAuthenticated: AuthenticationListener = async session => { const address: string = session.address; void address; };
const unsubscribe: () => void = client.onAuthenticated(onAuthenticated);
const authenticate: () => Promise<Readonly<AuthSession>> = () => client.authenticate();
const release: () => void = client.attach();
const initialization: InitializationState = client.getSnapshot().initialization;
void [unsubscribe, authenticate, release, initialization];
const request: TransactionRequest = { format: 'pskt-json', payload: '{}', network: 'testnet-11', address: 'kaspatest:fixture' };
void [client, request, VueProvider, ReactProvider, useVue, useReact, createGhostlinkServer, createSqliteStorage];
`);
// Require the hosted APIs from beta.5 onward, even if a broken archive omits every new export.
const desktop = !/^0\.1\.0-beta\.[1-4]$/.test(version);
const contracts = ['snapshot-contract.ts', 'web-contract.ts'];
if (desktop) contracts.push('desktop-contract.ts');
// The released beta.5 and the current source preview share a version string.
// Preserve replay of the published archives while checking the new renderer types.
const coreTypes = readFileSync(join(consumer, 'node_modules/@ghostdagger/ghostlink-core/dist/index.d.ts'), 'utf8');
if (preview || !/^0\.1\.0-beta\.[1-5]$/.test(version) || coreTypes.includes('DesktopController')) {
  contracts.push('desktop-framework-contract.ts');
}
if (preview) contracts.push('desktop-app-contract.ts');
const serverTypes = readFileSync(join(consumer, 'node_modules/@ghostdagger/ghostlink-server/dist/index.d.ts'), 'utf8');
const settlement = preview || !/^0\.1\.0-beta\.[1-5]$/.test(version) || serverTypes.includes('DesktopSettlementPolicy');
if (settlement) contracts.push('settlement-contract.ts');
for (const file of contracts) writeFileSync(join(consumer, file), readFileSync(join(root, 'tests/consumer', file)));
run(['exec', 'tsc', '--noEmit', '--strict', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', 'false', 'verify.ts', ...contracts]);
execFileSync(process.execPath, ['web-contract.ts'], { cwd: consumer, stdio: 'inherit' });
if (desktop) execFileSync(process.execPath, ['desktop-contract.ts'], { cwd: consumer, stdio: 'inherit' });
if (settlement) execFileSync(process.execPath, ['settlement-contract.ts'], { cwd: consumer, stdio: 'inherit' });
if (preview) {
  execFileSync(process.execPath, ['desktop-app-contract.ts'], { cwd: consumer, stdio: 'inherit' });
  writeFileSync(join(consumer, 'desktop-bundle.mjs'), readFileSync(join(root, 'tests/consumer/desktop-bundle.mjs')));
  execFileSync(process.execPath, ['desktop-bundle.mjs'], { cwd: consumer, stdio: 'inherit' });
}
writeFileSync(join(consumer, 'public-api-docs.mjs'), readFileSync(join(root, 'tests/consumer/public-api-docs.mjs')));
execFileSync(process.execPath, ['public-api-docs.mjs'], { cwd: consumer, stdio: 'inherit' });
console.log(`${manager} clean consumer passed: ${consumer}`);
}
if (!preview && !fromRegistry) {
  const frontendFiles = readdirSync(join(root, 'examples/vue/dist/assets')).filter(file => file.endsWith('.js'));
  for (const file of frontendFiles) if (/node:(?:sqlite|fs|crypto)|kaspa_bg\.wasm|DatabaseSync/.test(readFileSync(join(root, 'examples/vue/dist/assets', file), 'utf8'))) throw new Error('Server dependency leaked into the browser bundle.');
}
// Consumer checks must never replace or repack the release job's verified artifacts.
if (baseline) console.log('Verified published web baseline: ' + baseline.version);
else {
  verifyArchives(release, destination, version);
  console.log(`Verified release artifacts: ${destination}`);
}
