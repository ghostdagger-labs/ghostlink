// Offline source rehearsal only. Keep both manifests unpublished and use Cargo's
// local patch mechanism until the client exists in the registry.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const client = 'ghostlink-desktop', plugin = 'tauri-plugin-ghostlink';
const registry = 'registry+https://github.com/rust-lang/crates.io-index';
const required = ['.cargo_vcs_info.json', 'Cargo.toml', 'Cargo.toml.orig', 'Cargo.lock', 'LICENSE', 'README.md', 'src/lib.rs'];
const crates = {
  [client]: { minimum: '1.88', files: ['src/callback.rs', 'src/payment.rs', 'src/payment/tests.rs',
    'src/protocol.rs', 'src/return.html', 'src/store.rs', 'src/tests.rs'] },
  [plugin]: { minimum: '1.92', files: ['build.rs', 'permissions/ghostlink.toml', 'src/commands.rs'] },
};
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (cwd, cmd, args, env = {}) => execFileSync(cmd, args, {
  cwd, env: { ...process.env, CARGO_NET_OFFLINE: 'true', ...env }, encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
}).trimEnd();
const git = (...args) => run(root, 'git', args);
const metadata = (cwd, args) => JSON.parse(run(cwd, 'cargo', ['metadata', '--format-version', '1', ...args]));

export function checkCrateManifest(pkg, name, version, packed) {
  assert(Object.hasOwn(crates, name));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  assert.deepEqual(pkg.publish, [], 'Publishing must remain disabled during acceptance');
  assert.equal(pkg.rust_version, crates[name].minimum);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.readme, 'README.md');
  assert.equal(pkg.repository, 'https://github.com/ghostdagger-labs/ghostlink');
  assert.equal(pkg.homepage, 'https://www.ghostlinksdk.com');
  if (name === plugin) {
    assert.equal(pkg.links, name);
    const dep = pkg.dependencies.find(d => d.name === client);
    assert.equal(dep?.req, '=' + version, 'Pin the native client to the matching version');
    assert.equal(dep.source, packed ? registry : null);
    if (!packed) assert.equal(realpathSync(dep.path), realpathSync(join(root, 'crates', client)));
  }
  if (packed) for (const dep of pkg.dependencies) {
    assert(dep.source === registry && !dep.path && !dep.registry, 'Only crates.io dependencies may appear in a normalized manifest');
  }
}

export function checkCrateFiles(name, version, files) {
  assert(Object.hasOwn(crates, name));
  const expected = [...required, ...crates[name].files].map(file => name + '-' + version + '/' + file);
  assert.deepEqual([...files].sort(), expected.sort(), 'Unexpected, missing or duplicate crate files');
}

export function inventory(packages, minimum) {
  return packages.filter(pkg => !Object.hasOwn(crates, pkg.name)).map(pkg => {
    assert.equal(pkg.source, registry, 'Unexpected dependency source for ' + pkg.name);
    assert(pkg.license, 'Review missing license for ' + pkg.name);
    if (pkg.rust_version) {
      const rustVersion = v => v.split('.').map(Number).concat(0).slice(0, 3);
      const required = rustVersion(pkg.rust_version);
      const current = rustVersion(minimum);
      const index = required.findIndex((part, i) => part !== current[i]);
      assert(index === -1 || required[index] < current[index], pkg.name + ' requires Rust ' + pkg.rust_version);
    }
    return { name: pkg.name, version: pkg.version, license: pkg.license };
  }).sort((a, b) => (a.name + '@' + a.version).localeCompare(b.name + '@' + b.version, 'en'));
}

function checkConsumer(work, target, version, extracted, host, expected, examples) {
  // Use only the two unpacked archives, including the plugin's normalized
  // version-only dependency. Seed dependency versions from its own Cargo.lock.
  const consumer = join(work, 'consumer');
  mkdirSync(join(consumer, 'src'), { recursive: true });
  copyFileSync(join(extracted[plugin], 'Cargo.lock'), join(consumer, 'Cargo.lock'));
  writeFileSync(join(consumer, 'Cargo.toml'), `[package]
name = "ghostlink-archive-consumer"
version = "0.0.0"
edition = "2024"
publish = false

[dependencies]
ghostlink-desktop = "=${version}"
tauri-plugin-ghostlink = "=${version}"
tauri = { version = "2.13", default-features = false }

[patch.crates-io]
ghostlink-desktop = { path = "../ghostlink-desktop-${version}" }
tauri-plugin-ghostlink = { path = "../tauri-plugin-ghostlink-${version}" }
`);
  // Compile the actual Rust setup examples against the packaged client.
  assert(examples.length > 0, 'Expected native Rust examples');
  const modules = examples.map(({ code }, i) => `#[allow(dead_code)] mod setup_${i} {\n${code}\n}\n`);
  writeFileSync(join(consumer, 'src/lib.rs'), modules.join('') + `use ghostlink_desktop::DesktopClient;
use tauri_plugin_ghostlink::Builder;

pub fn configure<R: tauri::Runtime>(client: DesktopClient, guest: String)
    -> ghostlink_desktop::Result<tauri::plugin::TauriPlugin<R>> {
    let native: tauri_plugin_ghostlink::DesktopClient = client.clone();
    Ok(Builder::new(native).account_payments(true).guest_credential(guest)?.build())
}
`);
  const graph = metadata(consumer, ['--offline', '--filter-platform', host]);
  for (const [name, dir] of Object.entries(extracted)) {
    const matches = graph.packages.filter(pkg => pkg.name === name);
    assert.equal(matches.length, 1);
    assert.equal(realpathSync(matches[0].manifest_path), realpathSync(join(dir, 'Cargo.toml')));
    assert.deepEqual(graph.resolve.nodes.find(node => node.id === matches[0].id).features, []);
  }
  assert.deepEqual(inventory(graph.packages.filter(pkg => pkg.id !== graph.resolve.root), crates[plugin].minimum), expected,
    'External consumer dependency versions differ from the verified plugin');
  run(consumer, 'cargo', ['check', '--frozen', '--target-dir', target]);
  run(consumer, 'cargo', ['doc', '--frozen', '--target-dir', target, '--no-deps', '-p', client, '-p', plugin],
    { RUSTDOCFLAGS: '-Dwarnings' });
}

function rehearse(work, out, examples) {
  const target = resolve(process.env.CARGO_TARGET_DIR || join(root, 'examples/desktop/src-tauri/target'));
  const revision = git('rev-parse', 'HEAD');
  const rustc = run(root, 'rustc', ['-vV']);
  const host = /^host: (.+)$/m.exec(rustc)[1];
  const report = {
    schemaVersion: 1, purpose: 'Offline crate rehearsal only. Publication disabled.',
    revision, dirty: Boolean(git('status', '--porcelain')), host, rustc: rustc.split(/\r?\n/)[0],
    cargo: run(root, 'cargo', ['--version']), packages: [],
  };
  const extracted = {};
  let version;
  for (const name of Object.keys(crates)) {
    const source = join(root, 'crates', name);
    const graph = metadata(source, ['--frozen', '--filter-platform', host]);
    const pkg = graph.packages.find(p => p.id === graph.resolve.root);
    version ??= pkg.version;
    checkCrateManifest(pkg, name, version, false);
    const basename = name + '-' + version;
    const filename = basename + '.crate';
    const archive = join(work, filename);
    const args = ['package', '--frozen', '--allow-dirty'];
    // Cargo removes the path from a versioned path dependency during packaging.
    // Patch only Cargo's local verification graph. Never edit the archive.
    if (name === plugin) args.push('--config', 'patch.crates-io.ghostlink-desktop.path=' + JSON.stringify(join(root, 'crates', client)));
    run(source, 'cargo', [...args, '--target-dir', target]);
    copyFileSync(join(target, 'package', filename), archive);
    run(source, 'cargo', [...args, '--no-verify', '--target-dir', join(work, 'repeat')]);
    const sha256 = sha(archive);
    assert.equal(sha(join(work, 'repeat/package', filename)), sha256, 'Non-reproducible crate archive');
    const files = run(work, 'tar', ['-tzf', filename]).split(/\r?\n/);
    checkCrateFiles(name, version, files);
    assert(run(work, 'tar', ['-tvzf', filename]).split(/\r?\n/).every(line => line.startsWith('-')),
      'Crate archives may contain only regular files');
    run(work, 'tar', ['-xzf', filename]);
    const dir = extracted[name] = join(work, basename);
    const vcs = JSON.parse(readFileSync(join(dir, '.cargo_vcs_info.json'), 'utf8'));
    assert.equal(vcs.git.sha1, revision);
    assert.equal(vcs.path_in_vcs.replaceAll('\\', '/'), 'crates/' + name);
    report.dirty ||= Boolean(vcs.git.dirty);
    assert.equal(sha(join(dir, 'LICENSE')), sha(join(root, 'LICENSE')));
    for (const path of files) {
      const relative = path.slice(basename.length + 1);
      if (relative === '.cargo_vcs_info.json' || relative === 'Cargo.toml') continue;
      const original = relative === 'Cargo.toml.orig' ? 'Cargo.toml' : relative;
      // Cargo regenerates the lockfile with LF even for a CRLF checkout.
      if (relative === 'Cargo.lock') {
        const lock = path => readFileSync(join(path, 'Cargo.lock'), 'utf8').replaceAll('\r\n', '\n');
        assert.equal(lock(dir), lock(source), 'Packaged lockfile differs from the reviewed source lockfile');
      } else assert.equal(sha(join(dir, relative)), sha(join(source, original)), 'Archive differs from source: ' + relative);
    }
    checkCrateManifest(metadata(dir, ['--frozen', '--no-deps']).packages[0], name, version, true);
    report.packages.push({ name, version, filename, sha256, rustVersion: pkg.rust_version, license: pkg.license,
      files, dependencies: inventory(graph.packages, pkg.rust_version) });
  }
  checkConsumer(work, target, version, extracted, host, report.packages[1].dependencies, examples);
  assert.equal(git('rev-parse', 'HEAD'), revision, 'Source revision changed during verification');
  report.dirty ||= Boolean(git('status', '--porcelain'));
  mkdirSync(out, { recursive: true });
  for (const pkg of report.packages) copyFileSync(join(work, pkg.filename), join(out, pkg.filename));
  writeFileSync(join(out, 'SHA256SUMS'), report.packages.map(pkg => pkg.sha256 + '  ' + pkg.filename + '\n').join(''));
  writeFileSync(join(out, 'crates.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('Verified both Rust archives, reproducibility, docs and external consumer.', join(out, 'crates.json'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: 'artifacts/rust' } } });
  const { tsImport } = await import('tsx/esm/api');
  const { setupExamples } = await tsImport('../website/tools/setup-examples.ts', import.meta.url);
  const examples = setupExamples(true).filter(s => s.file.endsWith('.rs'));
  const work = mkdtempSync(join(tmpdir(), 'ghostlink-crates-'));
  try { rehearse(work, resolve(root, values.out), examples); }
  finally { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); }
}
