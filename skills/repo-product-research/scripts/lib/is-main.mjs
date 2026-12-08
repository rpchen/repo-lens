import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function canonicalFsPath(p) {
  let out;
  try {
    out = realpathSync(p);
  } catch {
    out = resolve(p);
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * Reliable CLI entry check that handles Windows NTFS Junctions and POSIX symlinks.
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  return canonicalFsPath(argv1) === canonicalFsPath(fileURLToPath(metaUrl));
}
