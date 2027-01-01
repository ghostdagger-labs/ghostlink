// Read-only. An empty name lookup cannot reserve a name or establish ownership.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { checkRegistry, packageNames, registry, repository, root } from './release.mjs';

export function publishedBaseline() {
  const version = '0.1.0-beta.5';
  const { packages } = JSON.parse(readFileSync(resolve(root, 'docs/releases/evidence/' + version + '-registry.json'), 'utf8'));
  assert.deepEqual(packages.map(p => p.name), packageNames);
  for (const pkg of packages) {
    assert.equal(pkg.version, version);
    assert.equal(pkg.source, '4d3180405419b2b4b3733d3ee0d99bb2667e37b7');
    assert(pkg.npmPublishSignatureVerified && pkg.githubProvenanceVerified && pkg.archiveIdenticalToApproved);
    assert.match(pkg.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  }
  return { version, packages };
}

const names = [
  ['npm', '@ghostdagger/ghostlink-desktop', registry + '@ghostdagger%2fghostlink-desktop'],
  ...['ghostlink-desktop', 'tauri-plugin-ghostlink'].map(name => ['crates.io', name, 'https://crates.io/api/v1/crates/' + name]),
];

export async function inspectNames(fetcher = fetch) {
  const result = [];
  for (const [service, name, url] of names) {
    const response = await fetcher(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'User-Agent': 'ghostlink-release-check (https://github.com/' + repository + ')', 'Cache-Control': 'no-cache' },
    });
    const body = await response.json();
    if (response.status === 404) {
      assert(service === 'npm' ? body.error === 'Not found' : body.errors?.[0]?.detail === 'crate `' + name + '` does not exist',
        'Unrecognized registry response for ' + name);
      result.push({ service, name, status: 'not found' });
    } else {
      assert.equal(response.status, 200, 'Registry lookup failed for ' + name);
      assert.equal(service === 'npm' ? body.name : body.crate?.name, name);
      result.push({ service, name, status: 'registered, verify ownership' });
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const baseline = publishedBaseline();
  await checkRegistry(baseline, { attempts: 1 });
  const lookups = await inspectNames();
  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(), approvedWebTarballs: baseline.version, lookups,
    publication: 'blocked', ownership: 'unverified',
  }, null, 2));
  if (lookups.some(entry => entry.status !== 'not found')) process.exitCode = 1;
}
