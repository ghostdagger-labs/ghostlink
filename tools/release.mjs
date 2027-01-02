import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

export const root = resolve(import.meta.dirname, '..');
export const repository = 'ghostdagger-labs/ghostlink';
export const registry = 'https://registry.npmjs.org/';
// Dependencies must be published before their consumers.
export const packageDirectories = ['ghostlink-core', 'ghostlink-server', 'ghostlink-react', 'ghostlink-vue'];
export const packageNames = packageDirectories.map(name => `@ghostdagger/${name}`);
const desktopDirectory = 'ghostlink-desktop';
const desktopName = '@ghostdagger/' + desktopDirectory;
const directories = desktop => desktop ? [...packageDirectories, desktopDirectory] : packageDirectories;
const desktopFiles = ['electron/README.md', 'electron/host.cjs', 'electron/main.cjs', 'electron/main.d.cts',
  'electron/preload.cjs', 'electron/preload.d.cts', 'electron/native/host.rs', 'electron/native/system.rs'];
const desktopEntries = ['index', 'tauri', 'electron'];
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, encoding: 'utf8' });
export const currentRevision = () => run('git', ['rev-parse', 'HEAD']).trim();
export const readPackages = (desktop = false) => directories(desktop).map(directory => JSON.parse(readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8')));
export const archiveName = pkg => `${pkg.name.slice(1).replace('/', '-')}-${pkg.version}.tgz`;
const integrity = file => `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;

export function releaseChannel(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/.exec(version ?? '');
  assert(match, 'Expected X.Y.Z or X.Y.Z-{alpha,beta,rc}.N');
  return match[4] ?? 'latest';
}

export function checkMetadata(packages, version, packed = false, desktop = false) {
  releaseChannel(version);
  const paths = directories(desktop);
  assert.equal(packages.length, paths.length, 'Expected the complete package set');
  for (const [index, pkg] of packages.entries()) {
    assert.equal(pkg.name, '@ghostdagger/' + paths[index], 'Unexpected package name/order');
    assert.equal(pkg.version, version, 'All packages must share a version');
    if (pkg.name === desktopName) {
      assert.equal(pkg.private, true, 'Desktop must remain private pending acceptance');
      assert.deepEqual(Object.keys(pkg.dependencies), [packageNames[0]], 'The bridge must depend on Core only');
      assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './electron', './electron/main', './electron/preload', './tauri']);
      for (const entry of desktopEntries) {
        const path = entry === 'index' ? '.' : './' + entry;
        assert.deepEqual(pkg.exports[path], { types: './dist/' + entry + '.d.ts', import: './dist/' + entry + '.js' });
      }
      for (const entry of ['main', 'preload']) {
        assert.deepEqual(pkg.exports['./electron/' + entry], {
          node: { types: './electron/' + entry + '.d.cts', default: './electron/' + entry + '.cjs' },
        }, 'Privileged Electron entries must be Node-only');
      }
    } else assert.notEqual(pkg.private, true, 'Publishable packages cannot be private');
    assert.equal(pkg.license, 'MIT', 'Project code must declare MIT');
    assert.equal(pkg.publishConfig?.registry, registry, 'Unexpected publication registry');
    assert.equal(pkg.publishConfig?.access, 'public', 'Packages must be public');
    assert.equal(pkg.publishConfig?.tag, 'candidate', 'Direct publication must use candidate');
    assert.equal(pkg.repository?.url, `git+https://github.com/${repository}.git`, 'Unexpected source repository');
    assert.equal(pkg.repository?.directory, `packages/${paths[index]}`);
    if (index > 0) assert.equal(pkg.dependencies?.[packageNames[0]], packed ? version : 'workspace:*', 'Core must match the release exactly');
    if (packed) for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const value of Object.values(pkg[field] ?? {})) assert(!/^(workspace:|file:|link:)/.test(value), 'Packed runtime dependencies must resolve from npm');
    }
  }
}

export function checkFiles(name, files) {
  assert.equal(new Set(files).size, files.length, 'Duplicate archive entries');
  for (const file of files) {
    assert(file.startsWith('package/') && !file.split('/').includes('..') && !file.includes('\\'), 'Unsafe archive path');
    const path = file.slice('package/'.length);
    const dist = name === desktopName
      ? /^dist\/(?:(?:index|tauri|electron)(?:\.js|\.d\.ts)|chunk-[\w-]+\.js|controller-[\w-]+\.d\.ts)$/.test(path)
      : /^dist(?:\/|$)/.test(path);
    assert(['package.json', 'README.md', 'LICENSE'].includes(path) || dist ||
      (name === desktopName && desktopFiles.includes(path)) ||
      (name.endsWith('/ghostlink-server') && /^vendor(?:\/|$)/.test(path)), `Unexpected package file: ${file}`);
    assert(!/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|node_modules|\.git)(?:\/|$)/.test(path), 'Configuration leaked into archive');
  }
  const required = ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'];
  if (name === desktopName) required.push(...desktopFiles, ...desktopEntries.slice(1).flatMap(entry => ['dist/' + entry + '.js', 'dist/' + entry + '.d.ts']));
  if (name.endsWith('/ghostlink-core')) required.push('dist/styles.css', 'dist/fonts.css', 'dist/assets/provenance.json', 'dist/assets/KasWare-LICENSE', 'dist/assets/Kastle-LICENSE', 'dist/assets/Kaspium-LICENSE', 'dist/assets/Kasten-NOTICE', 'dist/assets/kasten.png', ...['figtree', 'sora', 'jetbrains-mono'].map(font => `dist/assets/fonts/${font}-LICENSE`));
  if (name.endsWith('/ghostlink-server')) required.push('vendor/provenance.json', 'vendor/kaspa/LICENSE', 'vendor/kaspa/kaspa.js', 'vendor/kaspa/kaspa_bg.wasm', ...['server', 'postgres', 'sqlite'].flatMap(entry => [`dist/${entry}.js`, `dist/${entry}.d.ts`]));
  for (const file of required) assert(files.includes(`package/${file}`), `Missing packaged file: ${file}`);
}

function inspectArchive(file, name) {
  const files = run('tar', ['-tzf', file]).trim().split('\n').filter(Boolean).sort();
  checkFiles(name, files);
  if (name === desktopName) {
    const entries = run('tar', ['-tvzf', file]).trimEnd().split('\n');
    assert(entries.length === files.length && entries.every(line => line.startsWith('-')), 'Expected regular files in desktop archive');
  }
  const manifest = JSON.parse(run('tar', ['-xOf', file, 'package/package.json']));
  assert.equal(run('tar', ['-xOf', file, 'package/LICENSE']), readFileSync(join(root, 'LICENSE'), 'utf8'), 'Archive project license differs from source');
  return { files, manifest };
}

function checksums(directory, packages) {
  return packages.map(pkg => `${createHash('sha256').update(readFileSync(join(directory, pkg.filename))).digest('hex')}  ${pkg.filename}\n`).join('');
}

export function verifyArchives(release, directory, version, revision = currentRevision()) {
  const desktop = release.profile === 'desktop-preview';
  assert.equal(release.schemaVersion, desktop ? 2 : 1, 'Release schema does not match its profile');
  if (!desktop) assert.equal(release.profile, undefined, 'Unrecognized release profile');
  const packages = readPackages(desktop);
  checkMetadata(packages, version, false, desktop);
  assert.equal(release.repository, repository);
  assert.equal(release.revision, revision, 'Release source revision does not match checkout');
  assert.equal(release.version, version, 'Release version mismatch');
  assert.equal(typeof release.dirty, 'boolean', 'Missing source cleanliness record');
  assert.equal(release.packages?.length, packages.length, 'Expected the complete archive set');
  const manifests = [];
  for (const [index, pkg] of release.packages.entries()) {
    assert.equal(pkg.name, packages[index].name, 'Unexpected archive package/order');
    assert.equal(pkg.version, version);
    assert.equal(pkg.filename, archiveName(pkg), 'Unexpected archive filename');
    const file = join(directory, pkg.filename);
    assert.equal(integrity(file), pkg.integrity, `Archive integrity mismatch: ${pkg.name}`);
    const inspected = inspectArchive(file, pkg.name);
    assert.deepEqual(inspected.files, pkg.files, 'Archive file manifest mismatch');
    manifests.push(inspected.manifest);
  }
  checkMetadata(manifests, version, true, desktop);
  if (desktop) assert.equal(readFileSync(join(directory, 'SHA256SUMS'), 'utf8'), checksums(directory, release.packages), 'Desktop checksum file mismatch');
  return release;
}

export function prepareRelease(directory, version = readPackages()[0].version, desktop = false) {
  const packages = readPackages(desktop);
  checkMetadata(packages, version, false, desktop);
  const paths = directories(desktop);
  const revision = currentRevision();
  const dirty = () => Boolean(run('git', ['status', '--porcelain']).trim());
  const wasDirty = dirty();
  mkdirSync(directory, { recursive: true });
  const archives = packages.map((pkg, index) => {
    const source = join(root, 'packages', paths[index]);
    run('pnpm', ['pack', '--pack-destination', directory], source);
    const filename = archiveName(pkg);
    const file = join(directory, filename);
    const { files } = inspectArchive(file, pkg.name);
    // Two packs of the same dist cannot detect unstable generated declarations.
    // Rebuild each desktop rehearsal package before the second pack.
    const before = integrity(file);
    if (desktop) run('pnpm', ['run', 'build'], source);
    run('pnpm', ['pack', '--pack-destination', directory], source);
    assert.equal(integrity(file), before, `Non-reproducible archive: ${pkg.name}`);
    return { name: pkg.name, version, filename, integrity: before, files };
  });
  const release = { ...(desktop ? { schemaVersion: 2, profile: 'desktop-preview' } : { schemaVersion: 1 }),
    repository, version, revision, dirty: wasDirty || dirty(), packages: archives };
  writeFileSync(join(directory, 'SHA256SUMS'), checksums(directory, archives));
  verifyArchives(release, directory, version);
  writeFileSync(join(directory, 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
  return release;
}

export function checkPublishContext(release, env = process.env) {
  assert.equal(release.profile, undefined, 'Desktop rehearsals cannot be published or promoted');
  if (release.packages) assert.deepEqual(release.packages.map(pkg => pkg.name), packageNames, 'Only the four web packages are approved');
  assert.equal(env.GITHUB_ACTIONS, 'true', 'Automated publishing only runs in GitHub Actions');
  assert.equal(env.GITHUB_REPOSITORY, repository, 'Publishing repository mismatch');
  assert.equal(env.GITHUB_REF_TYPE, 'tag', 'Publishing requires a release tag');
  assert.equal(env.GITHUB_REF_NAME, `sdk-v${release.version}`, 'Tag must match the release version');
  assert.equal(release.dirty, false, 'Cannot publish archives prepared from a dirty checkout');
}

export function checkRegistryMetadata(actual, expected) {
  assert.equal(actual.name, expected.name);
  assert.equal(actual.version, expected.version);
  assert.equal(actual.dist?.integrity, expected.integrity, `Registry integrity mismatch: ${expected.name}`);
  assert(!actual.deprecated, `Release is deprecated: ${expected.name}`);
}

export async function checkRegistry(release, { absent = false, fetcher = fetch, attempts = 31, intervalMs = 10_000 } = {}) {
  if (absent) {
    for (const pkg of release.packages) {
      const response = await fetcher(`${registry}${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}`, { signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' } });
      if (response.status === 404) continue;
      assert(response.ok, `Registry lookup failed for ${pkg.name}: HTTP ${response.status}`);
      assert.fail(`${pkg.name}@${pkg.version} already exists; inspect partial releases before retrying`);
    }
    return;
  }
  // npm processes publications asynchronously. Version endpoints can become ready
  // before the install metadata, so check the same public URL/header as consumers.
  let pending = release.packages;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const next = [];
    for (const pkg of pending) {
      const response = await fetcher(`${registry}${pkg.name.replace('/', '%2f')}`, { signal: AbortSignal.timeout(30_000), headers: { Accept: 'application/vnd.npm.install-v1+json', 'Cache-Control': 'no-cache' } });
      if (response.status === 404) { next.push(pkg); continue; }
      assert(response.ok, `Registry lookup failed for ${pkg.name}: HTTP ${response.status}`);
      const actual = (await response.json()).versions?.[pkg.version];
      if (!actual) { next.push(pkg); continue; }
      checkRegistryMetadata(actual, pkg);
      const tarballUrl = new URL(actual.dist.tarball);
      assert.equal(tarballUrl.origin, new URL(registry).origin, 'Unexpected registry tarball origin');
      const tarball = await fetcher(tarballUrl.href, { signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' } });
      if (tarball.status === 404) { next.push(pkg); continue; }
      assert(tarball.ok, `Registry tarball lookup failed for ${pkg.name}: HTTP ${tarball.status}`);
      const downloadedIntegrity = `sha512-${createHash('sha512').update(Buffer.from(await tarball.arrayBuffer())).digest('base64')}`;
      assert.equal(downloadedIntegrity, pkg.integrity, `Downloaded registry tarball integrity mismatch: ${pkg.name}`);
    }
    pending = next;
    if (!pending.length) return;
    if (attempt + 1 < attempts) {
      console.log(`Waiting for npm install metadata and tarballs: ${pending.map(pkg => pkg.name).join(', ')}`);
      await delay(intervalMs);
    }
  }
  assert.fail(`npm install metadata or tarballs are not ready for ${pending.map(pkg => `${pkg.name}@${pkg.version}`).join(', ')}; inspect publication status before retrying`);
}

export async function checkDistTags(release, { fetcher = fetch, attempts = 31, intervalMs = 10_000 } = {}) {
  const channel = releaseChannel(release.version);
  let pending = release.packages;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const next = [];
    for (const pkg of pending) {
      // npm 11.21.3 prints plain text for `dist-tag ls` even with --json.
      // Read the public registry's JSON directly and allow tag propagation.
      const response = await fetcher(`${registry}-/package/${pkg.name.replace('/', '%2f')}/dist-tags`, {
        signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' },
      });
      if (response.status === 404) { next.push(pkg); continue; }
      assert(response.ok, `Registry tag lookup failed for ${pkg.name}: HTTP ${response.status}`);
      if ((await response.json())[channel] !== pkg.version) next.push(pkg);
    }
    pending = next;
    if (!pending.length) return;
    if (attempt + 1 < attempts) {
      console.log(`Waiting for npm ${channel} tags: ${pending.map(pkg => pkg.name).join(', ')}`);
      await delay(intervalMs);
    }
  }
  assert.fail(`npm ${channel} tags do not match ${release.version} for ${pending.map(pkg => pkg.name).join(', ')}; inspect promotion status before retrying`);
}

async function main() {
  const { values } = parseArgs({ options: { mode: { type: 'string', default: 'prepare' }, version: { type: 'string' },
    out: { type: 'string' }, desktop: { type: 'boolean', default: false } } });
  const version = values.version ?? readPackages()[0].version;
  const channel = releaseChannel(version);
  const directory = resolve(root, values.out ?? (values.desktop ? 'artifacts/desktop-npm' : 'artifacts'));
  assert(['prepare', 'verify', 'dry-run', 'registry', 'publish', 'promote'].includes(values.mode), 'Unknown release mode');
  if (values.desktop) assert(['prepare', 'verify'].includes(values.mode), 'Desktop rehearsals support local preparation and verification only');
  const release = values.mode === 'prepare' ? prepareRelease(directory, version, values.desktop) : verifyArchives(JSON.parse(readFileSync(join(directory, 'release.json'), 'utf8')), directory, version);
  assert.equal(release.profile === 'desktop-preview', values.desktop, 'Use --desktop only with a desktop rehearsal');
  if (['publish', 'promote'].includes(values.mode)) {
    checkPublishContext(release);
    assert.equal(run('git', ['status', '--porcelain']).trim(), '', 'Publishing checkout must be clean');
  }
  if (values.mode === 'publish') await checkRegistry(release, { absent: true });
  if (['publish', 'dry-run'].includes(values.mode)) for (const pkg of release.packages) {
    execFileSync('npm', ['publish', join(directory, pkg.filename), `--registry=${registry}`, '--access=public', '--tag=candidate', '--ignore-scripts', ...(values.mode === 'dry-run' ? ['--dry-run'] : ['--provenance'])], { cwd: root, stdio: 'inherit' });
  }
  if (['registry', 'promote'].includes(values.mode)) await checkRegistry(release);
  if (values.mode === 'promote') {
    for (const pkg of release.packages) execFileSync('npm', ['dist-tag', 'add', `${pkg.name}@${version}`, channel, `--registry=${registry}`], { cwd: root, stdio: 'inherit' });
    await checkDistTags(release);
  }
  console.log(`Release ${values.mode}: ${version} (${channel}), ${release.packages.length} packages${release.dirty ? '; local checkout has uncommitted changes' : ''}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
