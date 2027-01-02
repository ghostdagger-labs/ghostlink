import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only call on a throwaway copy, before launch. No signing identity, key or
// trust setting is involved. A valid ad hoc seal does not identify a publisher.
export function checkPreviewSeal(app) {
  const tool = '/usr/bin/codesign';
  const verify = ['--verify', '--strict', '--deep', app];
  const details = spawnSync(tool, ['--display', '--verbose=2', app], { encoding: 'utf8' });
  if (details.error) throw details.error;
  assert.equal(details.status, 0, 'Missing macOS preview signature');
  assert.match(details.stderr, /^Signature=adhoc$/m, 'Expected an ad hoc preview only');
  execFileSync(tool, verify);
  const plist = join(app, 'Contents/Info.plist');
  const original = readFileSync(plist);
  try {
    // Trailing whitespace keeps XML parseable while changing the sealed bytes.
    appendFileSync(plist, '\n');
    const rejected = spawnSync(tool, verify);
    if (rejected.error) throw rejected.error;
    assert.equal(rejected.status, 1, 'Expected codesign to reject changed bundle metadata');
  } finally {
    writeFileSync(plist, original);
  }
  execFileSync(tool, verify);
  return { signature: 'ad hoc', strictVerification: true, changedMetadataRejected: true, restored: true };
}
