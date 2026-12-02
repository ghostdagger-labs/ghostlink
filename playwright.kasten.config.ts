import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/kasten', testMatch: '**/*.spec.ts', workers: 1,
  timeout: 120_000, expect: { timeout: 15_000 }, outputDir: './test-results/kasten-production',
  // Wallet setup uses disposable secrets. Do not retain traces, videos or storage state.
  use: { actionTimeout: 15000, navigationTimeout: 20000, trace: 'off', screenshot: 'off', video: 'off' },
});
