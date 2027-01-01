// Disposable MV3 extensions. The method stubs fail the probe if it tries to interact.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const version = '1.2.3';
const tool = resolve(import.meta.dirname, '../../tools/desktop-wallet.mjs');
function fixture(t, script, extra = {}) {
  const work = mkdtempSync(join(tmpdir(), 'ghostlink-provider-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const zip = join(work, 'fixture.zip');
  const files = {
    'manifest.json': JSON.stringify({
      manifest_version: 3, name: 'Discovery fixture', version, background: { service_worker: 'worker.js' },
      content_scripts: [{ matches: ['https://*/*'], js: ['inject.js'], run_at: 'document_start', world: 'MAIN' }],
    }),
    'worker.js': 'chrome.runtime.onInstalled.addListener(() => {});',
    'inject.js': `
      const forbidden = () => { location.hash = 'unwanted-call'; throw new Error('Unexpected wallet interaction'); };
      ${script}
    `,
    ...extra,
  };
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', [
    'import json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1], "w") as archive:',
    '    for path, data in json.load(sys.stdin).items(): archive.writestr(path, data)',
  ].join('\n'), zip], { input: JSON.stringify(files) });
  const digest = createHash('sha256').update(readFileSync(zip)).digest('hex');
  return (wallet, expected = version, sha256 = digest) => {
    const result = spawnSync(process.execPath, [tool, wallet, expected, sha256, zip], {
      encoding: 'utf8', timeout: 45_000, env: { ...process.env, TMPDIR: work, TMP: work, TEMP: work },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(work).filter(path => path.startsWith('ghostlink-wallet-')), [], 'Remove probe profile and release.');
    return result;
  };
}

test('requires reviewed archive, exact manifest version and supported wallet before launch', t => {
  const probe = fixture(t, '');
  assert.match(probe('kasware', version, '0'.repeat(64)).stderr, /SHA-256 mismatch/);
  assert.match(probe('kasware', '1.2.4').stderr, /requested version/);
  assert.match(probe('unknown').stderr, /Usage/);
});

test('rejects archive paths outside the temporary extension directory', t => {
  const result = fixture(t, '', { '../outside.js': '' })('kasten');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot safely extract/);
});

const providers = {
  kasware: 'requestAccounts: forbidden, getAccounts: forbidden, getPublicKey: forbidden, signMessage: forbidden',
  kastle: 'connect: forbidden, getAccount: forbidden, signMessage: forbidden',
  kasten: 'requestAccounts: forbidden, getAccounts: forbidden, isKasten: true, signIn: forbidden, capabilities: { paymentOutcomes: true }',
};
for (const [id, methods] of Object.entries(providers)) {
  test('injected ' + id + ' fixture matches expected networks without provider calls', t => {
    const result = fixture(t, `window.${id} = { getNetwork: forbidden, sendKaspa: forbidden, ${methods} };`)(id);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.wallet, id);
    assert.equal(report.version, version);
    assert.equal(report.matchesPolicy, true);
    for (const network of ['mainnet', 'testnet-10', 'testnet-11']) {
      const expected = network === 'testnet-11' && id !== 'kasware' ? 'network' : 'eligible';
      assert.deepEqual(report.eligibility[network], { login: expected, payment: expected, 'guest-payment': expected });
    }
  });
}

test('Kasten missing payment outcomes reports limited eligibility and fails preflight', t => {
  const result = fixture(t, `window.kasten = { getNetwork: forbidden, sendKaspa: forbidden,
    requestAccounts: forbidden, getAccounts: forbidden, isKasten: true, signIn: forbidden };`)('kasten');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.matchesPolicy, false);
  assert.deepEqual(report.eligibility['testnet-10'], { login: 'eligible', payment: 'capability', 'guest-payment': 'capability' });
});

test('refuses ambiguous providers from the same extension', t => {
  const result = fixture(t, 'window.kasware = {}; window.kastle = {};')('kasware');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ambiguous/);
});
