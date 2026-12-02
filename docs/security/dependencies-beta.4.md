# Beta.4 release dependency fix

On December 2, 2026, publication verification surfaced additional `tar` advisories in the website build chain: Nuxt → Nitro → `@vercel/nft` → `@mapbox/node-pre-gyp@2.0.3` → `tar@7.5.23`. The tagged verification stopped at the audit before publishing any package. The [before report](evidence/beta.4/audit-before.json) retains the finding details. These dependencies are not included in the four SDK packages or Kasten's extension ZIP.

## Fix and compatibility

The workspace pins that exact node-pre-gyp dependency edge to `tar@8.1.0` and applies the [checked-in compatibility patch](../../patches/@mapbox__node-pre-gyp@2.0.3.patch). Upstream node-pre-gyp 2.0.3 still requests tar 7. Forcing tar 8 alone would break its installer and packager: the new API accepts archive input and returns promises instead of Node extraction streams and callback-based creation.

The patch adapts local, HTTP and authenticated-S3 extraction to `extract({ input, ... })`, and archive creation to its returned promise. Success waits for extraction completion, including disk writes. Native binary lookup and all other node-pre-gyp logic remain unchanged. Tests use synthetic native-binary contents and mocked HTTP/S3 responses; no external download, AWS access or native fixture execution occurs. The upstream [BSD license](../../patches/node-pre-gyp.LICENSE) is retained.

The lockfile pins tar's npm integrity and the patch hash. The exact `tar@8.1.0` release-age exclusion permits the reviewed security release; it is not a wildcard. This project already requires Node 24, satisfying tar 8's Node 22 minimum. Remove both override and patch when upstream supplies a compatible fixed release.

The previous single-advisory beta.3 audit exception is removed. No advisory is ignored. The [after report](evidence/beta.4/audit-after.json) reports zero known findings across the workspace. This is a point-in-time audit result, not a guarantee against future advisories.

## Verification

Six added dependency tests exercise native binary lookup, package/testpackage round trip, local installation, streamed HTTP download, authenticated download, malformed archives and interrupted streams. These run in the existing release-safety suite (19 total tests), with [results](evidence/beta.4/build-dependency-tests.txt). The website production build exercises Nitro's native-file tracer with the patched dependency. The release workflow repeats the full browser, website, backend and package-consumer checks before publication.

SDK source, public dependencies and approved tarball bytes remain the release contract. The publication record identifies the final source revision and compares all four archives with those originally approved at `92fc8ee29338809f32cb7ba5bbe57b428a38fb2d`. Kasten's submitted ZIP is unchanged.

References: [tar 8 migration](https://github.com/isaacs/node-tar#migration-from-version-7), [tar 8.1.0 release](https://github.com/isaacs/node-tar/releases/tag/v8.1.0), [updated containment advisory](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4).
