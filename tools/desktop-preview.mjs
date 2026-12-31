// Local packaging rehearsal. Exercise the current OS without publishing, using
// signing identities, opening a browser or sharing a real account namespace.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packageElectron } from '../examples/electron/package-preview.mjs';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'examples/desktop');
const target = resolve(process.env.CARGO_TARGET_DIR ?? join(desktop, 'src-tauri/target'));
const bundles = { darwin: ['app', 'macos', '.app'], linux: ['deb', 'deb', '.deb'], win32: ['nsis', 'nsis', '.exe'] };
const [bundle, folder, suffix] = bundles[process.platform];
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(GHOSTLINK_|APPLE_|TAURI_|CSC_|WIN_CSC_|ELECTRON_|CARGO_BUILD_TARGET$|CARGO_PROFILE_RELEASE_|NODE_OPTIONS$)/i.test(key)) delete env[key];
}
env.CARGO_TARGET_DIR = target;
env.GHOSTLINK_ORIGIN = 'https://desktop.ghostlink.invalid';
env.GHOSTLINK_NETWORK = 'testnet-10';
const base = join(root, '.data', 'desktop-preview');
mkdirSync(base, { recursive: true });
const output = mkdtempSync(join(base, process.platform + '-'));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

execFileSync(process.execPath, [
  join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--ci', '--config',
  JSON.stringify({ bundle: { active: true }, productName: 'Ghostlink Preview' }), '--bundles', bundle, '--', '--locked',
], { cwd: desktop, stdio: 'inherit', env });
const dir = join(target, 'release/bundle', folder);
const candidates = readdirSync(dir).filter(file => file.endsWith(suffix));
assert.equal(candidates.length, 1, 'Use an isolated Cargo target directory for the packaging check');
const artifact = join(output, candidates[0]);
cpSync(join(dir, candidates[0]), artifact, { recursive: true, verbatimSymlinks: true });
const tauri = bundle === 'app'
  ? { bundle, executableSha256: hash(join(artifact, 'Contents/MacOS/ghostlink-desktop-example')) }
  : { bundle, installerSha256: hash(artifact) };
const electron = await packageElectron(output, env);
const result = {
  purpose: 'Local rehearsal only. No publisher signature, acceptance or release approval.',
  revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')),
  platform: process.platform, arch: process.arch, origin: env.GHOSTLINK_ORIGIN, network: env.GHOSTLINK_NETWORK,
  tauri, electron,
};
const report = join(output, 'preview.json');
writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
console.log('Desktop packaging checks passed.', report);
