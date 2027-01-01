import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Tauri replaces the first marker before packaging, then restores the build output.
// https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-bundler/src/bundle.rs
const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function stagedTauriPayload(stage, releaseDir, name, bundle) {
  assert(bundle === 'deb' || bundle === 'nsis', 'Unsupported Tauri installer');
  const windows = bundle === 'nsis';
  const bytes = readFileSync(join(releaseDir, name + (windows ? '.exe' : '')));
  const offset = bytes.indexOf(marker);
  assert(offset >= 0, 'Missing Tauri bundle type marker in the release build');
  bytes.write(windows ? '__TAURI_BUNDLE_TYPE_VAR_NSS' : '__TAURI_BUNDLE_TYPE_VAR_DEB', offset, 'ascii');
  const expected = digest(bytes);

  // NSIS may include other executables. Require exactly one regular file with
  // the full expected digest, regardless of the extracted Windows filename.
  const matches = readdirSync(stage, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && (windows ? /\.exe$/i.test(file.name) : file.name === name))
    .map(file => join(file.parentPath, file.name)).filter(file => digest(readFileSync(file)) === expected);
  assert.equal(matches.length, 1, 'Expected exactly one matching Tauri application in the package');
  return { binary: matches[0], expected };
}
