import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileDocs, repositoryRoot } from './docs-compiler';
import { desktopSources } from './docs-manifest';
import { setupExamples } from './setup-examples';

const { pages, examples, symbols, releaseVersion } = await compileDocs();
assert(symbols.filter(item => !desktopSources.has(item.source)).length >= 4, 'All four package references must declare checked API symbols');
const buildDir = resolve(repositoryRoot, 'website/.nuxt');
await mkdir(buildDir, { recursive: true });
const checks = await mkdtemp(join(buildDir, 'docs-check-'));
// Only the preview examples can reference the private desktop client.
async function checkExamples(desktop: boolean, archives?: string) {
  const directory = join(checks, desktop ? 'desktop' : 'web', archives ? 'published' : 'workspace');
  await mkdir(directory, { recursive: true });
  const matches = (item: { source: string }) => desktopSources.has(item.source) === desktop;
  const snippets: { code: string; file: string }[] = examples.filter(matches);
  assert(snippets.length, `Missing ${desktop ? 'desktop' : 'web'} examples`);
  // Public beta.5 cannot supply the desktop UI. Check its web choices against
  // the approved archives, and check desktop choices against this checkout.
  if (!desktop || !archives) snippets.push(...setupExamples(desktop).filter(s => !s.file.endsWith('.rs')));
  for (const example of snippets) await writeFile(join(directory, example.file), example.code + '\n');
  const imports: string[] = [];
  let index = 0;
  for (const check of symbols.filter(matches)) {
    const page = pages.find(page => page.source === check.source)!;
    for (const name of check.names) {
      assert(page.raw.slice(page.raw.indexOf('\n---', 4) + 4).includes(name), `${check.source}: describe ${name} in the reference body`);
      imports.push(`import type { ${name} as CheckedSymbol${index++} } from ${JSON.stringify(check.from)};`);
    }
  }
  await writeFile(join(directory, 'api-symbols.ts'), imports.join('\n'));
  const paths: Record<string, string[]> = {};
  if (desktop) {
    // The portable example uses only the imperative bridge. Published beta.5 Core
    // predates the reactive types. Also check the full entry point in the workspace.
    const entry = archives && releaseVersion === '0.1.0-beta.5' ? 'bridge.ts' : 'index.ts';
    paths['@ghostdagger/ghostlink-desktop'] = [resolve(repositoryRoot, 'packages/ghostlink-desktop/src', entry)];
    if (!archives) paths['@ghostdagger/ghostlink-desktop/*'] = [resolve(repositoryRoot, 'packages/ghostlink-desktop/src/*.ts')];
  }
  for (const name of desktop && archives ? ['core', 'server'] : ['core', 'vue', 'react', 'server']) {
    const packageDir = archives
      ? resolve(archives, name, 'package')
      : resolve(repositoryRoot, `packages/ghostlink-${name}`);
    const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
    assert.equal(manifest.version, releaseVersion, `${name}: documented version must match tested package`);
    paths[`@ghostdagger/ghostlink-${name}`] = [join(packageDir, manifest.types)];
    if (name === 'server') for (const subpath of ['server', 'postgres', 'sqlite']) {
      paths[`@ghostdagger/ghostlink-server/${subpath}`] = [join(packageDir, manifest.exports[`./${subpath}`].types)];
    }
  }
  await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, jsx: 'react-jsx', lib: ['ES2022', 'DOM'], types: ['node', 'react'], noEmit: true, paths },
    include: ['*.ts', '*.tsx', '*.vue'],
  }));
  execFileSync('pnpm', ['exec', 'vue-tsc', '--noEmit', '-p', join(directory, 'tsconfig.json')], { cwd: resolve(repositoryRoot, 'website'), stdio: 'inherit' });
  const target = `${desktop ? 'desktop preview' : 'web'} ${releaseVersion} (${archives ? 'published archives' : 'workspace declarations'})`;
  console.log(`${target}: ${index} symbols, ${snippets.length} compiled examples.`);
}
try {
  const archives = process.env.GHOSTLINK_DOCS_PACKAGES;
  await checkExamples(false, archives);
  await checkExamples(true);
  if (archives) await checkExamples(true, archives);
  console.log(`Documentation checks passed for ${pages.length} pages.`);
} finally {
  // Only remove this invocation's generated scratch directory.
  await rm(checks, { recursive: true, force: true });
}
