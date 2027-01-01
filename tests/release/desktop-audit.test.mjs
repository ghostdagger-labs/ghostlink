import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectAudit } from '../../tools/audit-desktop.mjs';

const tree = 'ghostlink-desktop v0.1.0 (/project)\r\ndbus-secret-service v4.2.0\r\n';
const issue = { advisory: { id: 'RUSTSEC-2026-0740' }, package: { name: 'zbus', version: '4.4.0' } };
const report = {
  database: { 'advisory-count': 1 }, vulnerabilities: { count: 1, list: [issue] }, warnings: {},
};
test('desktop dependency review fails if a locked-only advisory becomes active on any target', () => {
  assert.equal(inspectAudit(report, tree)[0].blocked, false);
  assert.equal(inspectAudit(report, tree + 'zbus v4.4.0 (*)\n')[0].blocked, true);
  assert.throws(() => inspectAudit(report, ''));
  assert.throws(() => inspectAudit({ ...report, database: {} }, tree));
});
test('the optional zbus deadlock finding only applies to the reviewed inactive version', () => {
  const advisory = { id: 'RUSTSEC-2026-0752' };
  const inspect = (graph, version) => inspectAudit({
    ...report, vulnerabilities: { count: 1, list: [{ advisory, package: { name: 'zbus', version } }] },
  }, graph)[0];
  assert.equal(inspect(tree, '4.4.0').blocked, false);
  assert.equal(inspect(tree + 'zbus v4.4.0\n', '4.4.0').blocked, true);
  assert.equal(inspect(tree, '5.0.0').blocked, true);
});
test('unknown advisories and active warnings require review', () => {
  const unknown = { ...issue, advisory: { id: 'NEW' } };
  const findings = inspectAudit({ ...report, vulnerabilities: { count: 1, list: [unknown] },
    warnings: { yanked: [{ package: { name: 'dbus-secret-service', version: '4.2.0' } }] } }, tree);
  assert.deepEqual(findings.map(f => f.blocked), [true, true]);
});
