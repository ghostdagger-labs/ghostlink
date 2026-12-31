import { resolve } from 'node:path';
import { build } from 'vite';

await build({
  root: resolve(import.meta.dirname, 'ui'),
  configFile: false,
  resolve: { alias: {
    '@ghostdagger/ghostlink-desktop': resolve(import.meta.dirname, '../../packages/ghostlink-desktop/dist/index.js'),
    '@ghostdagger/ghostlink-core': resolve(import.meta.dirname, '../../packages/ghostlink-core/dist/index.js'),
  } },
  build: { outDir: resolve(import.meta.dirname, 'dist'), emptyOutDir: true },
});
