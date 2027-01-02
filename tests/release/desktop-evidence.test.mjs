import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const directory = new URL('../desktop/platform-evidence/12c850e/', import.meta.url);
const { reports, revision } = JSON.parse(readFileSync(new URL('checksums.json', directory), 'utf8'));
const runners = { 'macos-15': 'darwin', 'windows-2025': 'win32', 'ubuntu-24.04': 'linux' };

test('clean macOS rehearsal checked both ad hoc seals and recovery after metadata changes', () => {
  const local = new URL('../9ab2341/', directory);
  const sums = JSON.parse(readFileSync(new URL('checksums.json', local), 'utf8'));
  const bytes = readFileSync(new URL('macos-arm64.json', local));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sums.reportSha256);
  const report = JSON.parse(bytes);
  assert.equal(report.revision, '9ab2341c34b5236439eedc16c35f19b227fcf042');
  assert.equal(report.revision, sums.revision);
  assert.equal(report.dirty, false);
  assert.equal(report.platform, 'darwin');
  assert.equal(report.arch, 'arm64');
  for (const host of [report.tauri, report.electron]) {
    assert.deepEqual(host.macOSSeal, {
      signature: 'ad hoc', strictVerification: true, changedMetadataRejected: true, restored: true,
    });
  }
});

test('retained launch and pilot reports match their checksums and the clean source revision', () => {
  assert.equal(revision, '12c850e37b2e7a378bf9268c8c1200f1eea4bbc5');
  for (const [runner, platform] of Object.entries({ ...runners, kassette: 'darwin' })) {
    const name = runner + '.json';
    const bytes = readFileSync(new URL(name, directory));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), reports[name].reportSha256, name);
    const report = JSON.parse(bytes);
    assert.equal(report.revision, revision);
    assert.equal(report.dirty, false);
    assert.equal(report.platform, platform);
    assert.equal(report.network, 'testnet-10');
    if (runner === 'kassette') {
      assert.equal(report.result, 'passed');
      assert.equal(report.scenarios.history, 'synthetic');
      assert.equal(report.scenarios.fixtureDeliveries, report.scenarios.distinctOrders);
    } else {
      assert.equal(report.tauri.stagedLaunch, 'configuration-and-capabilities');
      assert.equal(report.electron.changedHelperRejected, true);
      assert.equal(report.electron.restoredLaunch, true);
    }
  }
});
