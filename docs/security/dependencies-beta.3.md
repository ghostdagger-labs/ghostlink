# Beta.3 dependency review

Reviewed December 1, 2026. This is part of the human release review, not a claim that every transitive package is free of advisories.

The workspace pins compatible fixes for cross-spawn 7.1.0, node-forge 1.4.4, and terser 5.51.3. These resolve GHSA-ghv9-86vm-4v8m, GHSA-w73w-hhm4-q25p, and GHSA-6jpm-p5cq-9q44 without changing public SDK dependencies. The lockfile retains exact versions and integrity hashes.

## Scoped build dependency exception

`pnpm audit` excludes only [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm), the high-severity tar 7 synchronous extraction completion defect. The remaining path is Nuxt → Nitro → `@vercel/nft` → `@mapbox/node-pre-gyp@2.0.3` → `tar@7.5.23`.

The affected operation is `UnpackSync` / synchronous extraction. The file tracer uses node-pre-gyp's `find()` / `pre-binding` path to locate native binaries. Those modules do not import tar. node-pre-gyp's separate installer uses asynchronous stream extraction and contains no `UnpackSync` or `sync: true` call. Ghostlink does not import tar, expose archive extraction to website users, or include this dependency in its four SDK archives. The exception is based on this reachable-code review, not severity alone.

The upstream node-pre-gyp release still depends on tar `^7.4.0`. [tar 8](https://github.com/isaacs/node-tar/releases/tag/v8.0.0) fixes the advisory but removes Node stream and callback APIs used by that installer; forcing it into the dependency graph would break compatibility. No major-version override or archive code patch is applied.

Remove the exception when a compatible fixed upstream path is available. Re-evaluate it if Ghostlink adds archive extraction, changes native-install tooling, or upgrades the tracer. All other audit findings continue to fail the existing release workflow. Release approval includes review of this one documented exception.
