import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stagedTauriPayload } from '../../tools/tauri-payload.mjs';
import { withPreviewDirectory } from '../../tools/preview-directory.mjs';

test('preview cleanup removes read-only files and preserves the original launch result', async () => {
  let directory;
  const stage = work => {
    directory = work;
    const profile = join(work, 'WebView2', 'Default');
    mkdirSync(profile, { recursive: true });
    const file = join(profile, 'Preferences');
    writeFileSync(file, '{}');
    chmodSync(file, 0o444);
    return 42;
  };
  assert.equal(await withPreviewDirectory('ghostlink-cleanup-', stage), 42);
  assert(!existsSync(directory));
  const launch = new Error('launch failed');
  await assert.rejects(withPreviewDirectory('ghostlink-cleanup-', async work => {
    stage(work);
    throw launch;
  }), error => error === launch);
  assert(!existsSync(directory));
});

const payload = type => Buffer.from('\xff\0__TAURI_BUNDLE_TYPE_VAR_' + type + '\0__TAURI_BUNDLE_TYPE_VAR_UNK\0', 'latin1');

for (const [bundle, token, name] of [['deb', 'DEB', 'example'], ['nsis', 'NSS', 'Preview App.EXE']]) {
  test(bundle + ' requires the exact Tauri payload with only its first marker patched', t => {
    const dir = mkdtempSync(join(tmpdir(), 'tauri-check-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stage = join(dir, 'stage');
    const bin = join(stage, 'usr', 'bin');
    mkdirSync(bin, { recursive: true });
    const release = join(dir, bundle === 'deb' ? 'example' : 'example.exe');
    const binary = join(bin, name);
    writeFileSync(release, payload('UNK'));
    writeFileSync(join(stage, 'installer.exe'), 'other executable');
    const check = () => stagedTauriPayload(stage, dir, 'example', bundle);

    for (const invalid of [payload('UNK'), payload(token === 'NSS' ? 'DEB' : 'NSS'), payload(token).subarray(1)]) {
      writeFileSync(binary, invalid);
      assert.throws(check, /exactly one matching/);
    }
    const modified = payload(token);
    modified[0] ^= 1;
    writeFileSync(binary, modified);
    assert.throws(check, /exactly one matching/);

    writeFileSync(binary, payload(token));
    assert.deepEqual(check(), { binary, expected: createHash('sha256').update(payload(token)).digest('hex') });
    assert.deepEqual(readFileSync(release), payload('UNK'));
    writeFileSync(join(stage, name), payload(token));
    assert.throws(check, /exactly one matching/);
    writeFileSync(release, 'no bundle marker');
    assert.throws(check, /Missing Tauri/);
  });
}
