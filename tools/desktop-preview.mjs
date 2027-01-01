// Local packaging rehearsal. Exercise the current OS without publishing, using
// signing identities, opening a browser or sharing a real account namespace.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packageElectron } from '../examples/electron/package-preview.mjs';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'examples/desktop');
const target = resolve(process.env.CARGO_TARGET_DIR ?? join(desktop, 'src-tauri/target'));
const bundles = { darwin: ['app', 'macos', '.app'], linux: ['deb', 'deb', '.deb'], win32: ['nsis', 'nsis', '.exe'] };
const [bundle, folder, suffix] = bundles[process.platform];
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(GHOSTLINK_|APPLE_|TAURI_|CSC_|WIN_CSC_|ELECTRON_|WEBKIT_|WEBVIEW2_|CARGO_BUILD_TARGET$|CARGO_PROFILE_RELEASE_|NODE_OPTIONS$)/i.test(key)) delete env[key];
}
env.CARGO_TARGET_DIR = target;
env.GHOSTLINK_ORIGIN = 'https://desktop.ghostlink.invalid';
env.GHOSTLINK_NETWORK = 'testnet-10';
const base = join(root, '.data', 'desktop-preview');
mkdirSync(base, { recursive: true });
const output = mkdtempSync(join(base, process.platform + '-'));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const dirty = () => Boolean(git('status', '--porcelain'));
const startedDirty = dirty();

// Exercise the payload away from its build tree. Never invoke the installer,
// request elevation, use a real profile or point the WebView at a service.
function checkTauri(artifact) {
  const work = mkdtempSync(join(tmpdir(), 'ghostlink-staged-'));
  try {
    const name = 'ghostlink-desktop-example';
    const stage = join(work, 'Staged Applications');
    let binary, expected;
    if (bundle === 'app') {
      const app = join(stage, 'Ghostlink Preview.app');
      cpSync(artifact, app, { recursive: true, verbatimSymlinks: true });
      binary = join(app, 'Contents/MacOS', name);
      expected = hash(join(artifact, 'Contents/MacOS', name));
    } else {
      const windows = bundle === 'nsis';
      if (windows) execFileSync('7z', ['x', '-y', '-o' + stage, artifact], { cwd: work, env });
      else execFileSync('dpkg-deb', ['--extract', artifact, stage], { cwd: work, env });
      // An NSIS archive can also contain installer plugins or other executables.
      // Only launch a regular file identical to this build's release binary.
      expected = hash(join(target, 'release', name + (windows ? '.exe' : '')));
      const matches = readdirSync(stage, { recursive: true, withFileTypes: true })
        .filter(file => file.isFile() && (windows ? /\.exe$/i.test(file.name) : file.name === name))
        .map(file => join(file.parentPath, file.name)).filter(file => hash(file) === expected);
      assert.equal(matches.length, 1, 'Expected exactly one matching Tauri application in the package');
      binary = matches[0];
    }
    assert.equal(hash(binary), expected);
    const profile = bundle === 'nsis' ? { WEBVIEW2_USER_DATA_FOLDER: join(work, 'WebView2') } : {};
    const probe = spawnSync(binary, [], { cwd: work, env: { ...env, ...profile }, encoding: 'utf8', timeout: 60_000 });
    if (probe.error) throw probe.error;
    assert.equal(probe.status, 42, 'Staged Tauri application did not confirm configuration and plugin capabilities');
    const webview = /^probe-webview=([0-9.]{1,64})\r?$/m.exec(probe.stdout)?.[1] ?? null;
    return { bundle, executableSha256: expected, webview, stagedLaunch: 'configuration-and-capabilities',
      ...(bundle === 'app' ? {} : { installerSha256: hash(artifact) }) };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10 });
  }
}

const config = {
  bundle: { active: true }, productName: 'Ghostlink Preview', identifier: 'com.ghostlinksdk.tauri-preview',
  app: {
    windows: [{ label: 'main', visible: false, incognito: true }],
    security: { capabilities: [{ identifier: 'package-check', webviews: ['main'],
      permissions: ['allow-configuration', 'ghostlink:allow-desktop-capabilities'] }] },
  },
};
execFileSync(process.execPath, [
  join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--ci', '--config',
  JSON.stringify(config), '--bundles', bundle, '--', '--locked',
], { cwd: desktop, stdio: 'inherit', env: { ...env, GHOSTLINK_PACKAGE_PROBE: '1' } });
const dir = join(target, 'release/bundle', folder);
const candidates = readdirSync(dir).filter(file => file.endsWith(suffix));
assert.equal(candidates.length, 1, 'Use an isolated Cargo target directory for the packaging check');
const artifact = join(output, candidates[0]);
cpSync(join(dir, candidates[0]), artifact, { recursive: true, verbatimSymlinks: true });
const tauri = checkTauri(artifact);
const electron = await packageElectron(output, env);
assert.equal(git('rev-parse', 'HEAD'), revision, 'Source revision changed during rehearsal');
const result = {
  purpose: 'Staged launch rehearsal only. No OS installer, publisher signature, live wallet or release approval.',
  completedAt: new Date().toISOString(), revision, dirty: startedDirty || dirty(),
  platform: process.platform, osRelease: release(), arch: process.arch, origin: env.GHOSTLINK_ORIGIN, network: env.GHOSTLINK_NETWORK,
  tauri, electron,
};
const report = join(output, 'preview.json');
writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
console.log('Desktop packaging checks passed.', report);
