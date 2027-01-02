import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const directory = new URL('../desktop/platform-evidence/12c850e/', import.meta.url);
const { reports, revision } = JSON.parse(readFileSync(new URL('checksums.json', directory), 'utf8'));
const runners = { 'macos-15': 'darwin', 'windows-2025': 'win32', 'ubuntu-24.04': 'linux' };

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
