import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { checkFiles, checkMetadata, checkPublishContext, packageNames, readPackages, repository, verifyArchives } from '../../tools/release.mjs';
import { inspectNames, publishedBaseline } from '../../tools/check-desktop-registry.mjs';

const version = readPackages()[0].version;
const desktop = '@ghostdagger/ghostlink-desktop';

test('local desktop distribution is explicit, version aligned, private and Node-only for privileged entry points', () => {
  const pkgs = readPackages(true);
  assert.deepEqual(pkgs.map(p => p.name), [...packageNames, desktop]);
  assert.equal(readPackages().length, 4);
  checkMetadata(pkgs, version, false, true);
  assert.throws(() => checkMetadata(pkgs, version));
  for (const update of [
    p => { p.private = false; },
    p => { p.version = '0.1.0'; },
    p => { p.dependencies[packageNames[0]] = '^' + version; },
    p => { p.dependencies.electron = '*'; },
    p => { p.exports['./electron/main'].import = './electron/main.cjs'; },
    p => { delete p.exports['./electron/preload']; },
  ]) {
    const changed = structuredClone(pkgs);
    update(changed.at(-1));
    assert.throws(() => checkMetadata(changed, version, false, true));
  }
  for (const pkg of pkgs.slice(1)) pkg.dependencies[packageNames[0]] = version;
  checkMetadata(pkgs, version, true, true);
});

test('desktop file allowlist includes helper sources and excludes binaries, local secrets and unreviewed entries', () => {
  const files = [
    'package.json', 'README.md', 'LICENSE', 'dist/chunk-EXAMPLE.js', 'dist/controller-X.d.ts',
    ...['index', 'tauri', 'electron'].flatMap(entry => ['dist/' + entry + '.d.ts', 'dist/' + entry + '.js']),
    'electron/README.md', 'electron/main.cjs', 'electron/main.d.cts', 'electron/host.cjs',
    'electron/preload.cjs', 'electron/preload.d.cts', 'electron/native/host.rs', 'electron/native/system.rs',
  ].map(file => 'package/' + file);
  checkFiles(desktop, files);
  for (const file of ['dist/extra.js', 'dist/.env', 'electron/node_modules/test', 'electron/native/helper',
    'electron/native/target/release/helper.exe', 'electron/host.rs', 'dist/index.js.map']) {
    assert.throws(() => checkFiles(desktop, [...files, 'package/' + file]));
  }
  assert.throws(() => checkFiles(desktop, files.slice(0, -1)));
});

test('a clean tag, valid release environment and CLI options cannot authorize desktop registry operations', () => {
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repository, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'sdk-v' + version };
  const preview = { schemaVersion: 2, profile: 'desktop-preview', version, dirty: false, packages: readPackages(true) };
  assert.throws(() => checkPublishContext(preview, env), /Desktop rehearsals/);
  assert.throws(() => checkPublishContext({ ...preview, profile: undefined }, env), /four web packages/);
  assert.throws(() => verifyArchives({ ...preview, profile: undefined }, '.', version, 'fixture'), /schema/);
  assert.throws(() => verifyArchives({ ...preview, schemaVersion: 1 }, '.', version, 'fixture'), /schema/);
  for (const mode of ['publish', 'promote', 'registry', 'dry-run']) {
    assert.throws(() => execFileSync(process.execPath, ['tools/release.mjs', '--desktop', '--mode', mode],
      { stdio: 'pipe' }), /support local preparation and verification only/);
  }
});

test('registry diagnostics pin approved bytes and distinguish absent names from conflicts and outages', async () => {
  const approved = publishedBaseline();
  assert.equal(approved.version, '0.1.0-beta.5');
  assert.deepEqual(approved.packages.map(p => p.name), packageNames);
  const absent = await inspectNames(async (url, init) => {
    assert.equal(init.method, 'GET');
    const { hostname, pathname } = new URL(url);
    if (hostname === 'registry.npmjs.org') return Response.json({ error: 'Not found' }, { status: 404 });
    assert.equal(hostname, 'crates.io');
    return Response.json({ errors: [{ detail: 'crate `' + pathname.split('/').at(-1) + '` does not exist' }] }, { status: 404 });
  });
  assert.equal(absent.length, 3);
  assert(absent.every(entry => entry.status === 'not found'));
  const taken = await inspectNames(async url => Response.json(url.includes('npmjs') ? { name: desktop } :
    { crate: { name: url.split('/').at(-1) } }));
  assert(taken.every(entry => entry.status === 'registered, verify ownership'));
  for (const status of [404, 403, 429, 500]) {
    await assert.rejects(inspectNames(async () => Response.json({}, { status })));
  }
});
