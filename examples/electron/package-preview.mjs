// Package a minimal, local example. No dependency tree, test drivers or shell
// scripts are copied from the development app into the shipped renderer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractFile, listPackage } from '@electron/asar';
import { packager } from '@electron/packager';
import { FuseState, FuseV1Options as Fuse, FuseVersion, flipFuses, getCurrentFuseWire } from '@electron/fuses';
import checksums from 'electron/checksums.json' with { type: 'json' };
import project from './package.json' with { type: 'json' };
import { helperName, resolveHelper } from '../../packages/ghostlink-desktop/electron/host.cjs';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const name = 'Ghostlink Preview';
const version = project.devDependencies.electron;
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');

async function harden(binary) {
  const policy = {
    [Fuse.RunAsNode]: false,
    [Fuse.EnableCookieEncryption]: true,
    [Fuse.EnableNodeOptionsEnvironmentVariable]: false,
    [Fuse.EnableNodeCliInspectArguments]: false,
    [Fuse.EnableEmbeddedAsarIntegrityValidation]: mac || windows,
    [Fuse.OnlyLoadAppFromAsar]: true,
    [Fuse.LoadBrowserProcessSpecificV8Snapshot]: false,
    [Fuse.GrantFileProtocolExtraPrivileges]: false,
    [Fuse.WasmTrapHandlers]: true,
  };
  await flipFuses(binary, {
    version: FuseVersion.V1, strictlyRequireAllFuses: true, resetAdHocDarwinSignature: mac, ...policy,
  });
  const wire = await getCurrentFuseWire(binary);
  for (const [key, enabled] of Object.entries(policy)) {
    assert.equal(wire[key], enabled ? FuseState.ENABLE : FuseState.DISABLE, Fuse[key]);
  }
}

export async function packageElectron(output, env) {
  const root = import.meta.dirname;
  const target = join(root, 'native/target');
  execFileSync('cargo', ['build', '--release', '--locked', '--manifest-path', 'native/Cargo.toml',
    '--target-dir', target], { cwd: root, env, stdio: 'inherit' });
  const helper = join(target, 'release', helperName);
  const helperSha256 = hash(helper);
  const work = mkdtempSync(join(tmpdir(), 'ghostlink-package-'));
  try {
    const dir = join(work, 'app');
    mkdirSync(join(dir, 'ui/assets'), { recursive: true });
    const files = ['package.json', 'main.cjs', 'window.cjs', 'bridge.cjs'];
    writeFileSync(join(dir, files[0]), JSON.stringify({
      name: project.name, version: project.version, main: project.main, private: true, helperSha256,
      origin: env.GHOSTLINK_ORIGIN, network: env.GHOSTLINK_NETWORK,
    }));
    for (const file of files.slice(1)) copyFileSync(join(root, file), join(dir, file));
    mkdirSync(join(dir, 'sdk/electron'), { recursive: true });
    for (const file of ['package.json', 'electron/main.cjs', 'electron/host.cjs', 'electron/preload.cjs']) {
      files.push('sdk/' + file);
      copyFileSync(join(root, '../../packages/ghostlink-desktop', file), join(dir, 'sdk', file));
    }
    const dist = join(root, '../desktop/dist');
    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    const assets = [...html.matchAll(/(?:src|href)="\/(assets\/index-[\w-]+\.(js|css))"/g)];
    assert.deepEqual(assets.map(m => m[2]).sort(), ['css', 'js'], 'Recheck bundled renderer assets');
    for (const file of ['index.html', ...assets.map(m => m[1])]) {
      files.push('ui/' + file);
      copyFileSync(join(dist, file), join(dir, 'ui', file));
    }

    const [app] = await packager({
      dir, name, out: output, appBundleId: 'com.ghostlinksdk.electron-preview',
      electronVersion: version, download: { checksums }, extraResource: helper, asar: true, prune: false,
    });
    const binary = mac ? join(app, name + '.app/Contents/MacOS', name) : join(app, name + (windows ? '.exe' : ''));
    const resources = mac ? join(app, name + '.app/Contents/Resources') : join(app, 'resources');
    const archive = join(resources, 'app.asar');
    const entries = listPackage(archive).map(file => file.replaceAll('\\', '/').slice(1));
    assert.deepEqual(entries.sort(), [...files, 'sdk', 'sdk/electron', 'ui', 'ui/assets'].sort());
    assert.ok(!readdirSync(resources).some(file => ['app', 'app.asar.unpacked', 'default_app.asar'].includes(file)));
    assert.equal(JSON.parse(extractFile(archive, 'package.json')).helperSha256, helperSha256);
    await harden(binary);
    resolveHelper(resources, helperSha256);
    execFileSync(binary, ['--user-data-dir=' + join(work, 'profile'), '--check-desktop-package'],
      { env, stdio: 'inherit', timeout: 60_000 });
    return { version, helperSha256, archiveSha256: hash(archive), executableSha256: hash(binary),
      embeddedAsarIntegrity: mac || windows };
  } finally {
    rmSync(work, { force: true, recursive: true, maxRetries: 4 });
  }
}
