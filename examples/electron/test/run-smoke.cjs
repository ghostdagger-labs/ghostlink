'use strict';
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

delete process.env.GHOSTLINK_GUEST_TOKEN;
const profile = mkdtempSync(join(tmpdir(), 'ghostlink-electron-profile-'));
try {
  const result = spawnSync(require('electron'), ['--user-data-dir=' + profile, join(__dirname, 'smoke.cjs')],
    { stdio: 'inherit', timeout: 60_000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  // Chromium can write final preferences after Electron's quit event.
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
