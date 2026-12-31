import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileDocs, repositoryRoot } from './docs-compiler';
import { desktopSources } from './docs-manifest';

const { pages, examples, symbols, releaseVersion } = await compileDocs();
assert(symbols.filter(item => !desktopSources.has(item.source)).length >= 4, 'All four package references must declare checked API symbols');
const buildDir = resolve(repositoryRoot, 'website/.nuxt');
await mkdir(buildDir, { recursive: true });
const checks = await mkdtemp(join(buildDir, 'docs-check-'));
// Preview APIs share the web packages' version strings but are absent from the published archives.
async function checkExamples(desktop: boolean) {
  const directory = join(checks, desktop ? 'desktop' : 'web');
  await mkdir(directory);
  const matches = (item: { source: string }) => desktopSources.has(item.source) === desktop;
  const snippets = examples.filter(matches);
  assert(snippets.length, `Missing ${desktop ? 'desktop' : 'web'} examples`);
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
  if (desktop) paths['@ghostdagger/ghostlink-desktop'] = [resolve(repositoryRoot, 'packages/ghostlink-desktop/src/index.ts')];
  for (const name of desktop ? ['core', 'server'] : ['core', 'vue', 'react', 'server']) {
    const packageDir = !desktop && process.env.GHOSTLINK_DOCS_PACKAGES
      ? resolve(process.env.GHOSTLINK_DOCS_PACKAGES, name, 'package')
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
  const target = desktop ? 'desktop workspace' : `web ${releaseVersion} (${process.env.GHOSTLINK_DOCS_PACKAGES ? 'published archives' : 'workspace declarations'})`;
  console.log(`${target}: ${index} symbols, ${snippets.length} compiled examples.`);
}
try {
  await checkExamples(false);
  await checkExamples(true);
  console.log(`Documentation checks passed for ${pages.length} pages.`);
} finally {
  // Only remove this invocation's generated scratch directory.
  await rm(checks, { recursive: true, force: true });
}
