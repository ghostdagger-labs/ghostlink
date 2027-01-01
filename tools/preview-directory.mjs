import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function withPreviewDirectory(prefix, check) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  let result;
  const failures = [];
  try {
    result = await check(directory);
  } catch (error) {
    failures.push(error);
  }
  try {
    // On Windows extracted files can be read-only and WebView2 may briefly
    // hold profile files after app exit. Async rm handles both cases per file.
    await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
  } catch (error) {
    if (failures.length) throw new AggregateError([...failures, error], 'Both the preview check and cleanup failed');
    throw error;
  }
  if (failures.length) throw failures[0];
  return result;
}
