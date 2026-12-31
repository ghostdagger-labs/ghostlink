import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// The complete suite can exceed the 180 requests/minute allowed for one peer.
// Use independent test servers and preserve all traces. Keep explicit CLI runs
// (filters, UI mode, etc.) as one normal Playwright invocation.
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const args = process.argv.slice(2);
const runs = args.length ? [args] : [1, 2].map(i => ['--shard=' + i + '/2', '--output=test-results/web-' + i]);
for (const run of runs) {
  const result = spawnSync(process.execPath, [cli, 'test', ...run], {
    stdio: 'inherit', env: { ...process.env, GHOSTLINK_FRESH_BROWSER_SERVER: args.length ? '' : '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
