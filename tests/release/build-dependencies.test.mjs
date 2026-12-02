import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import test from 'node:test';

// Resolve the dependency actually used by Nuxt's tracer, not an extra test copy.
let dependency = createRequire(new URL('../../website/package.json', import.meta.url));
for (const name of ['nuxt', '@nuxt/nitro-server', 'nitropack', '@vercel/nft', '@mapbox/node-pre-gyp']) {
  dependency = createRequire(dependency.resolve(`${name}/package.json`));
}
const pregyp = dependency('./lib/node-pre-gyp.js');
const versioning = dependency('./lib/util/versioning.js');
const pack = dependency('./lib/package.js');
const testPackage = dependency('./lib/testpackage.js');
const tar = dependency('tar');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ghostlink-build-dependency-'));
  const previous = process.cwd();
  process.chdir(directory);
  t.after(async () => { process.chdir(previous); await rm(directory, { recursive: true, force: true }); });
  const packageJson = {
    name: 'ghostlink-build-fixture', version: '1.0.0', main: 'index.js',
    binary: { module_name: 'fixture', module_path: './lib', host: pathToFileURL(`${directory}/`).href, package_name: 'fixture.tgz' },
  };
  await writeFile(join(directory, 'package.json'), JSON.stringify(packageJson));
  const gyp = { package_json: packageJson, opts: { module_root: directory, target_arch: 'fixture-archive-only' }, todo: [] };
  const options = versioning.evaluate(packageJson, gyp.opts);
  await mkdir(options.module_path, { recursive: true });
  const contents = Buffer.alloc(256 * 1024, 'archive-fixture');
  await writeFile(options.module, contents);
  return { directory, gyp, options, contents };
}

async function invoke(operation, gyp) {
  let calls = 0;
  let result;
  await new Promise(resolve => operation(gyp, [], error => { calls++; result = error; resolve(); }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1, 'operation must finish exactly once');
  if (result) throw result;
}

function installerWithFetch(t, fetch) {
  const fetchPath = dependency.resolve('node-fetch');
  const installPath = dependency.resolve('./lib/install.js');
  const originalFetch = dependency.cache[fetchPath];
  const originalInstall = dependency.cache[installPath];
  dependency.cache[fetchPath] = { id: fetchPath, filename: fetchPath, loaded: true, exports: fetch };
  delete dependency.cache[installPath];
  const install = dependency('./lib/install.js');
  t.after(() => {
    if (originalFetch) dependency.cache[fetchPath] = originalFetch; else delete dependency.cache[fetchPath];
    if (originalInstall) dependency.cache[installPath] = originalInstall; else delete dependency.cache[installPath];
  });
  return install;
}

test('patched dependency preserves native binary lookup and tar package/testpackage round trip', async t => {
  const { directory, gyp, options, contents } = await fixture(t);
  assert.equal(pregyp.find(join(directory, 'package.json'), gyp.opts), options.module);
  await invoke(pack, gyp);
  await rm(options.module);
  // Synthetic foreign-architecture bytes exercise archive validation, not native loading.
  await invoke(testPackage, gyp);
  assert.deepEqual(await readFile(options.module), contents);
});

test('local archive installation waits until every file is written', async t => {
  const { directory, gyp, options, contents } = await fixture(t);
  await tar.create({ file: join(directory, 'fixture.tgz'), gzip: true, cwd: directory }, ['lib']);
  await rm(options.module);
  const install = dependency('./lib/install.js');
  await invoke(install, gyp);
  assert.deepEqual(await readFile(options.module), contents);
  assert.deepEqual(gyp.todo, []);
});

test('download installation consumes the response stream before successful completion', async t => {
  const { directory, gyp, options, contents } = await fixture(t);
  const archive = join(directory, 'fixture.tgz');
  await tar.create({ file: archive, gzip: true, cwd: directory }, ['lib']);
  await rm(options.module);
  gyp.package_json.binary.host = 'https://fixtures.invalid/';
  const install = installerWithFetch(t, async () => ({ ok: true, body: createReadStream(archive, { highWaterMark: 512 }) }));
  await invoke(install, gyp);
  assert.deepEqual(await readFile(options.module), contents);
});

test('download extraction reports stream failure without successful completion or fallback', async t => {
  const { gyp, options } = await fixture(t);
  await rm(options.module);
  gyp.package_json.binary.host = 'https://fixtures.invalid/';
  const install = installerWithFetch(t, async () => ({
    ok: true,
    body: Readable.from((async function* () { yield Buffer.alloc(20); throw new Error('fixture stream interrupted'); })()),
  }));
  await assert.rejects(invoke(install, gyp), /fixture stream interrupted/);
  assert.deepEqual(gyp.todo, []);
});

test('authenticated download uses the same awaited extraction contract', async t => {
  const { directory, gyp, options, contents } = await fixture(t);
  const archive = join(directory, 'fixture.tgz');
  await tar.create({ file: archive, gzip: true, cwd: directory }, ['lib']);
  const bytes = await readFile(archive);
  await rm(options.module);
  gyp.package_json.binary.host = 'https://fixtures.invalid/';
  const s3 = dependency('./lib/util/s3_setup.js');
  const original = { detect: s3.detect, get_s3: s3.get_s3 };
  s3.detect = () => ({ prefix: '', bucket: 'fixture' });
  s3.get_s3 = () => ({ getObject: (_options, callback) => callback(null, { Body: bytes }) });
  const credentials = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
  const previous = credentials.map(key => process.env[key]);
  for (const key of credentials) process.env[key] = 'synthetic-test-fixture';
  t.after(() => {
    Object.assign(s3, original);
    credentials.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
    });
  });
  const install = installerWithFetch(t, async () => ({ ok: false, status: 403 }));
  await invoke(install, gyp);
  assert.deepEqual(await readFile(options.module), contents);
});

test('local malformed archive reports an error once', async t => {
  const { directory, gyp, options } = await fixture(t);
  await rm(options.module);
  await writeFile(join(directory, 'fixture.tgz'), 'not an archive');
  await assert.rejects(invoke(dependency('./lib/install.js'), gyp));
  assert.deepEqual(gyp.todo, []);
});
