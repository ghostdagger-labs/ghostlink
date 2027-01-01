// Installation diagnostics only. Run with a reviewed MV3 ZIP in a disposable environment.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

class ProbeError extends Error {}

const [wallet, version, sha256, zip] = process.argv.slice(2);
const networks = ['mainnet', 'testnet-10', 'testnet-11'];
const operations = ['login', 'payment', 'guest-payment'];

async function unpack(directory) {
  if (process.argv.length !== 6 || !['kasware', 'kastle', 'kasten'].includes(wallet) ||
      !/^\d{1,5}(\.\d{1,5}){0,3}$/.test(version) || !/^[a-f0-9]{64}$/.test(sha256) || !zip) {
    throw new ProbeError('Usage: node tools/desktop-wallet.mjs <kasware|kastle|kasten> <manifest-version> <sha256> <reviewed.zip>');
  }
  try {
    execFileSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-I', join(import.meta.dirname, 'desktop-wallet-unpack.py'), zip, sha256, directory], { stdio: 'ignore' });
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProbeError('Install Python 3 for ZIP verification.');
    if (error.status === 2) throw new ProbeError('ZIP SHA-256 mismatch or archive over 128 MiB.');
    throw new ProbeError('Cannot safely extract this ZIP.');
  }
  const manifest = await readFile(join(directory, 'manifest.json'), 'utf8').then(JSON.parse)
    .catch(() => { throw new ProbeError('Expected manifest.json at the root of the ZIP.'); });
  if (manifest?.version !== version || manifest.manifest_version !== 3 ||
      typeof manifest.background?.service_worker !== 'string' || !manifest.background.service_worker) {
    throw new ProbeError('Expected an MV3 extension with the requested version and a service worker.');
  }
  return new URL(manifest.background.service_worker, 'chrome-extension://probe/').pathname;
}

async function inspect(temp) {
  const extension = join(temp, 'extension');
  if (extension.includes(',')) throw new ProbeError('Use a temporary directory without commas.');
  const script = await unpack(extension);
  const core = await readFile(new URL('../packages/ghostlink-core/dist/index.js', import.meta.url))
    .catch(() => { throw new ProbeError('Run pnpm build:desktop first.'); });
  const context = await chromium.launchPersistentContext(join(temp, 'profile'), {
    channel: 'chromium', chromiumSandbox: true, headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://proxy.invalid', '--proxy-bypass-list=<-loopback>'],
  });
  try {
    context.setDefaultTimeout(12_000);
    const url = 'https://desktop.ghostlink.invalid/desktop';
    await context.route(/^https?:/, route => {
      if (route.request().url() === url) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Discovery</title>' });
      if (route.request().url() === url + '.js') return route.fulfill({ contentType: 'text/javascript', body: core });
      return route.abort();
    });
    const matches = worker => {
      const location = new URL(worker.url());
      return location.protocol === 'chrome-extension:' && location.pathname === script;
    };
    const worker = context.serviceWorkers().find(matches) ?? await context.waitForEvent('serviceworker', matches);
    if (!await worker.evaluate(expected => chrome.runtime.getManifest().version === expected &&
        chrome.runtime.id === location.hostname, version)) {
      throw new ProbeError('Loaded extension does not match the manifest.');
    }
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForFunction(id => !!window[id], wallet)
      .catch(() => { throw new ProbeError('Expected injected provider missing on the HTTPS page.'); });
    // Use the same live adapters as the hosted chooser. No RPC, account access or wallet prompts.
    const checks = await page.evaluate(async ({ wallet, networks, operations }) => {
      const { defaultAdapters, desktopWalletEligibility } = await import('/desktop.js');
      const found = defaultAdapters().filter(adapter => adapter.isAvailable());
      if (!isSecureContext || found.length !== 1 || found[0].id !== wallet) return null;
      return networks.flatMap(network => operations.map(operation => {
        const result = desktopWalletEligibility(found[0], network, operation, operation === 'login' ? undefined : 1n);
        return result.eligible ? 'eligible' : result.reason;
      }));
    }, { wallet, networks, operations });
    if (!checks || page.url() !== url) throw new ProbeError('Missing, ambiguous or unexpected provider.');
    const { desktopWalletEligibility } = await import('../packages/ghostlink-core/dist/index.js');
    let matchesPolicy = true;
    const eligibility = {};
    for (const network of networks) {
      eligibility[network] = {};
      for (const operation of operations) {
        const check = checks.shift();
        if (!['eligible', 'network', 'capability', 'unavailable'].includes(check)) {
          throw new ProbeError('Unexpected eligibility response.');
        }
        eligibility[network][operation] = check;
        const expected = desktopWalletEligibility(wallet, network, operation, operation === 'login' ? undefined : 1n);
        if (check !== (expected.eligible ? 'eligible' : expected.reason)) matchesPolicy = false;
      }
    }
    return {
      scope: 'Unpacked ZIP in an isolated profile. Provider discovery only. No account, network, signature or payment verified.',
      timestamp: new Date().toISOString(), platform: process.platform, osRelease: release(), arch: process.arch,
      chromium: context.browser().version(), coreSha256: createHash('sha256').update(core).digest('hex'),
      wallet, version, zipSha256: sha256, eligibility, matchesPolicy,
    };
  } finally {
    await context.close();
  }
}

const temp = await mkdtemp(join(tmpdir(), 'ghostlink-wallet-'));
try {
  const report = await inspect(temp);
  console.log(JSON.stringify(report, null, 2));
  if (!report.matchesPolicy) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof ProbeError ? error.message : 'Wallet discovery failed. Check Chromium installation, sandbox and extension startup.');
  process.exitCode = 1;
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 4 });
}
