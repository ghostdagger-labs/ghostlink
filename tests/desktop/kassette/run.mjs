// Opt-in, offline external consumer. Run on an Apple Silicon Mac with a trusted
// local Kassette checkout. No product profile, production origin or signing keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = import.meta.dirname;
const sdk = resolve(here, '../../..');
assert(process.platform === 'darwin' && process.arch === 'arm64', 'Kassette requires Apple Silicon macOS.');
assert(process.argv.length === 3, 'Supply a trusted local Kassette git checkout.');
const source = resolve(process.argv[2]);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|TMPDIR|USER|LANG|LC_[A-Z]+|CARGO_HOME|RUSTUP_HOME|DEVELOPER_DIR|SDKROOT|PLAYWRIGHT_BROWSERS_PATH)$/.test(key)));
Object.assign(env, { CARGO_NET_OFFLINE: 'true', CARGO_PROFILE_DEV_DEBUG: '0', CARGO_INCREMENTAL: '0',
  npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' });
const run = (cwd, cmd, args, stdio = 'inherit') => execFileSync(cmd, args, { cwd, env, stdio });
const git = (cwd, ...args) => run(cwd, 'git', args, 'pipe').toString().trim();
const revision = git(source, 'rev-parse', 'HEAD');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const root = mkdtempSync(join(tmpdir(), 'ghostlink-consumer-'));
const desktop = join(root, 'apps/desktop');
const native = join(desktop, 'src-tauri');
const report = {
  purpose: 'External consumer fixture only. No publisher signature, real wallet, blockchain or release approval.',
  revision: git(sdk, 'rev-parse', 'HEAD'), dirty: Boolean(git(sdk, 'status', '--porcelain')),
  consumerRevision: revision, platform: process.platform, arch: process.arch, osRelease: release(), node: process.version,
  network: 'testnet-10', packages: {},
};

function pack(id) {
  const dir = join(sdk, 'packages/ghostlink-' + id);
  const manifest = read(join(dir, 'package.json'));
  const stage = join(root, 'archives', id);
  mkdirSync(stage, { recursive: true });
  for (const file of manifest.files ?? ['dist', 'electron', 'README.md']) {
    cpSync(join(dir, file), join(stage, file), { recursive: true });
  }
  const core = '@ghostdagger/ghostlink-core';
  if (id !== 'core') manifest.dependencies[core] = read(join(sdk, 'packages/ghostlink-core/package.json')).version;
  write(join(stage, 'package.json'), manifest);
  const tarball = run(stage, 'npm', ['pack', '--ignore-scripts', '--silent'], 'pipe').toString().trim();
  const path = join(stage, tarball);
  report.packages[manifest.name] = sha256(path);
  return [manifest.name, 'file:archives/' + id + '/' + tarball];
}

try {
  // Export only the committed app and selected regression tests. In particular,
  // do not copy .env, .data, node_modules, media tools, installers or target.
  const archive = join(root, 'source.tar');
  run(source, 'git', ['archive', '-o', archive, revision, '--', 'package.json', 'package-lock.json',
    'apps/desktop', 'apps/web/package.json', 'apps/web/server/utils/payment-validation.ts', 'packages', 'docs/legal',
    'vitest.config.ts', 'tests/domain.test.ts', 'tests/desktop-payment.test.ts']);
  run(root, 'tar', ['xf', archive]);
  assert.equal(read(join(root, 'package.json')).name, 'kassette');
  const deps = Object.fromEntries(['core', 'server', 'desktop', 'vue'].map(pack));
  for (const path of ['.', 'apps/desktop', 'apps/web', 'packages/domain']) {
    const file = join(root, path, 'package.json');
    const manifest = read(file);
    for (const [name, relative] of Object.entries(deps)) {
      if (path === '.' || name in manifest.dependencies || path === 'apps/desktop' && !name.endsWith('-server'))
        manifest.dependencies[name] = path === '.' ? relative : relative.replace('file:', 'file:../../');
    }
    write(file, manifest);
  }
  run(root, 'npm', ['install', '--ignore-scripts', '--offline']);
  const lock = read(join(root, 'package-lock.json'));
  for (const [name, archive] of Object.entries(deps)) {
    const paths = Object.keys(lock.packages).filter(key => key.endsWith('node_modules/' + name));
    assert.deepEqual(paths, ['node_modules/' + name], 'Expected a single installed copy of ' + name);
    assert.equal(lock.packages[paths[0]].resolved, archive);
  }
  run(root, 'npm', ['test', '--', 'tests/domain.test.ts', 'tests/desktop-payment.test.ts']);
  run(desktop, 'npm', ['run', 'build']);

  for (const name of ['ghostlink-desktop', 'tauri-plugin-ghostlink']) {
    const path = 'crates/' + name;
    for (const file of git(sdk, 'ls-files', path).split('\n')) {
      cpSync(join(sdk, file), join(root, file));
    }
  }
  const manifest = join(native, 'Cargo.toml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8') +
    '\n[dependencies.tauri-plugin-ghostlink]\npath = "../../../crates/tauri-plugin-ghostlink"\nfeatures = ["test-support"]\n');
  // Substitute the smoke entry points only in this export. Keep the product's
  // native modules and Vue app typechecked, without running its normal startup.
  cpSync(join(here, 'pilot.rs'), join(native, 'src/pilot.rs'));
  const main = join(native, 'src/main.rs');
  const code = readFileSync(main, 'utf8');
  assert.equal(code.split('fn main() {').length, 2);
  writeFileSync(main, code.replace('fn main() {', 'mod pilot;\nfn main() { pilot::run() }\n#[allow(dead_code)]\nfn product_main() {'));
  cpSync(join(here, 'Pilot.vue'), join(desktop, 'src/Pilot.vue'));
  cpSync(join(here, 'main.ts'), join(desktop, 'src/main.ts'));
  cpSync(join(sdk, 'examples/desktop/browser'), join(root, 'browser'), { recursive: true });
  cpSync(join(here, 'merchant.ts'), join(root, 'merchant.ts'));
  run(root, join(root, 'node_modules/.bin/tsc'), ['--noEmit', '--strict', '--skipLibCheck', '--types', 'node',
    '--module', 'ESNext', '--moduleResolution', 'bundler', '--target', 'ES2022', 'merchant.ts']);
  run(native, 'cargo', ['check', '--offline']);
  report.cargoLockSha256 = sha256(join(native, 'Cargo.lock'));
  report.npmLockSha256 = sha256(join(root, 'package-lock.json'));
  const conf = join(native, 'tauri.conf.json');
  const app = read(conf);
  app.productName = 'Kassette Pilot';
  app.identifier = 'invalid.ghostlink.kassette.pilot';
  app.app.windows[0].visible = false;
  app.app.windows[0].incognito = true;
  app.app.security = {
    capabilities: [{ identifier: 'pilot', webviews: ['main'], permissions: [
      'ghostlink:sign-in', 'ghostlink:account-payments', 'ghostlink:guest-payments',
    ] }],
    csp: "default-src 'none'; script-src 'self'; style-src 'self'; connect-src ipc: http://ipc.localhost",
  };
  app.bundle.resources = [];
  app.bundle.macOS.signingIdentity = '-';
  const bundle = 'Kassette Pilot.app';
  const binaries = {};
  for (const [stage, version] of [['Applications', '0.0.1'], ['Update', '0.0.2']]) {
    app.version = version;
    write(conf, app);
    run(desktop, 'npm', ['exec', '--offline', '--', 'tauri', 'build', '--ci', '--debug', '--bundles', 'app', '--', '--locked']);
    const installed = join(root, stage, bundle);
    cpSync(join(native, 'target/debug/bundle/macos', bundle), installed, { recursive: true, verbatimSymlinks: true });
    run(root, 'codesign', ['--verify', '--deep', '--strict', installed]);
    binaries[version] = sha256(join(installed, 'Contents/MacOS/kassette'));
  }
  assert.notEqual(binaries['0.0.1'], binaries['0.0.2']);
  report.pilotExecutableSha256 = binaries;
  run(sdk, process.execPath, ['--import', 'tsx', join(here, 'exercise.ts'), root]);
  assert.equal(git(sdk, 'rev-parse', 'HEAD'), report.revision, 'SDK changed during pilot');
  report.dirty ||= Boolean(git(sdk, 'status', '--porcelain'));
  const out = join(sdk, '.data/kassette');
  mkdirSync(out, { recursive: true });
  const file = join(mkdtempSync(join(out, 'pilot-')), 'result.json');
  write(file, { ...report, scenarios: read(join(root, 'scenarios.json')), testedAt: new Date().toISOString(), result: 'passed' });
  console.log('Consumer rehearsal passed.', file);
} finally {
  rmSync(root, { recursive: true, force: true });
}
