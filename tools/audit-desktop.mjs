import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Keyring 3's crypto-rust feature references the optional asynchronous Secret
// Service stack. Cargo locks it even though we only build sync-secret-service.
// Keep reporting those findings. Any activation or new vulnerability fails CI.
const optional = new Map([
  ['RUSTSEC-2026-0724', 'zbus v4.4.0'],
  ['RUSTSEC-2026-0740', 'zbus v4.4.0'],
  ['RUSTSEC-2026-0741', 'zvariant v4.2.0'],
  ['RUSTSEC-2026-0752', 'zbus v4.4.0'],
]);

export function inspectAudit(report, tree) {
  const active = new Set(tree.split(/\r?\n/).map(line => line.split(' ', 2).join(' ')));
  assert.ok([...active].some(pkg => pkg.startsWith('ghostlink-desktop v')), 'Unexpected dependency graph');
  assert.ok([...active].some(pkg => pkg.startsWith('dbus-secret-service v')),
    'Check Linux Secret Service selection');
  assert.ok(report.database['advisory-count'] > 0);
  assert.equal(report.vulnerabilities.count, report.vulnerabilities.list.length);
  const findings = [];
  for (const issue of report.vulnerabilities.list) {
    const id = issue.advisory.id;
    const pkg = issue.package.name + ' v' + issue.package.version;
    const blocked = optional.get(id) !== pkg || active.has(pkg);
    findings.push({ id, pkg, blocked });
  }
  for (const [type, entries] of Object.entries(report.warnings)) {
    for (const issue of entries) {
      const pkg = issue.package.name + ' v' + issue.package.version;
      findings.push({ id: issue.advisory?.id ?? type, pkg, blocked: active.has(pkg) });
    }
  }
  return findings;
}

if (import.meta.main) {
  for (const dir of ['crates/ghostlink-desktop', 'crates/tauri-plugin-ghostlink', 'examples/desktop/src-tauri', 'examples/electron/native']) {
    const tree = execFileSync('cargo', ['tree', '--locked', '--all-features', '--target', 'all',
      '--prefix', 'none', '--manifest-path', join(dir, 'Cargo.toml')], { encoding: 'utf8' });
    const audit = spawnSync('cargo', ['audit', '--json', '--file', join(dir, 'Cargo.lock')],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (audit.error) throw audit.error;
    const report = JSON.parse(audit.stdout);
    assert.equal(audit.status, report.vulnerabilities.count ? 1 : 0, 'Unexpected cargo-audit exit');
    const findings = inspectAudit(report, tree);
    console.log(dir, report.lockfile['dependency-count'], 'locked dependencies');
    for (const { id, pkg, blocked } of findings) console.log(id, pkg, blocked ? 'BLOCKED' : 'locked only');
    if (findings.some(finding => finding.blocked)) process.exitCode = 1;
  }
}
