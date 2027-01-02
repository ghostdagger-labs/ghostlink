// Package a minimal, local example. No dependency tree, test drivers or shell
// scripts are copied from the development app into the shipped renderer.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { extractFile, listPackage } from '@electron/asar';
import { packager } from '@electron/packager';
import { FuseState, FuseV1Options as Fuse, FuseVersion, flipFuses, getCurrentFuseWire } from '@electron/fuses';
import checksums from 'electron/checksums.json' with { type: 'json' };
import project from './package.json' with { type: 'json' };
import { helperName, resolveHelper } from '../../packages/ghostlink-desktop/electron/host.cjs';
import { withPreviewDirectory } from '../../tools/preview-directory.mjs';
import { checkPreviewSeal } from '../../tools/preview-macos.mjs';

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
  return withPreviewDirectory('ghostlink-package-', async work => {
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

    const [source] = await packager({
      dir, name, out: join(work, 'build'), appBundleId: 'com.ghostlinksdk.electron-preview',
      electronVersion: version, download: { checksums }, extraResource: helper, asar: true, prune: false,
    });
    const executable = mac ? join(name + '.app/Contents/MacOS', name) : name + (windows ? '.exe' : '');
    const resourcesDir = mac ? name + '.app/Contents/Resources' : 'resources';
    await harden(join(source, executable));
    // The relocated path matches the CI AppArmor profile. Never launch from
    // the build tree or disable the Chromium sandbox for a packaging check.
    const app = join(output, basename(source));
    cpSync(source, app, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    const macOSSeal = mac ? checkPreviewSeal(join(app, name + '.app')) : undefined;
    const binary = join(app, executable);
    const resources = join(app, resourcesDir);
    const archive = join(resources, 'app.asar');
    const executableSha256 = hash(join(source, executable));
    const archiveSha256 = hash(join(source, resourcesDir, 'app.asar'));
    assert.equal(hash(binary), executableSha256);
    assert.equal(hash(archive), archiveSha256);
    const entries = listPackage(archive).map(file => file.replaceAll('\\', '/').slice(1));
    assert.deepEqual(entries.sort(), [...files, 'sdk', 'sdk/electron', 'ui', 'ui/assets'].sort());
    assert.ok(!readdirSync(resources).some(file => ['app', 'app.asar.unpacked', 'default_app.asar'].includes(file)));
    assert.equal(JSON.parse(extractFile(archive, 'package.json')).helperSha256, helperSha256);
    const installedHelper = resolveHelper(resources, helperSha256);
    const args = ['--user-data-dir=' + join(work, 'profile'), '--check-desktop-package'];
    const options = { cwd: work, env, timeout: 60_000 };
    execFileSync(binary, args, options);
    try {
      // Use an inert placeholder. Check both the digest gate and the packaged
      // main process, then restore the known bytes and relaunch the same profile.
      rmSync(installedHelper, { recursive: true, maxRetries: 5 });
      writeFileSync(installedHelper, 'invalid helper', { flag: 'wx' });
      assert.throws(() => resolveHelper(resources, helperSha256), /Invalid desktop helper/);
      const rejected = spawnSync(binary, args, options);
      if (rejected.error) throw rejected.error;
      assert.equal(rejected.status, 1, 'Packaged Electron did not refuse a changed native helper');
    } finally {
      copyFileSync(join(source, resourcesDir, helperName), installedHelper);
    }
    resolveHelper(resources, helperSha256);
    execFileSync(binary, args, options);
    return { version, helperSha256, archiveSha256, executableSha256, embeddedAsarIntegrity: mac || windows, macOSSeal,
      stagedLaunch: 'configuration', changedHelperRejected: true, restoredLaunch: true };
  });
}
