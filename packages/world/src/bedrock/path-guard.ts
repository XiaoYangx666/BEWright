import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

/** True when `candidate` is equal to `root` or lies strictly inside it. */
export function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return (
    rel === '' ||
    (!rel.startsWith('../') && !rel.startsWith('..\\') && rel !== '..' && !isAbsolute(rel))
  );
}

/**
 * Resolve the deepest existing ancestor of `target` via `realpath` and
 * re-append the non-existent tail components. This detects symlinked parent
 * directories pointing inside a protected source world even before the output
 * path itself exists.
 */
export async function resolveGuardPath(target: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(target);
  for (;;) {
    let exists = true;
    try {
      await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) {
      const real = await realpath(current);
      return resolve(real, ...missing);
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`Cannot resolve path: ${target}`);
    missing.unshift(basename(current));
    current = parent;
  }
}
