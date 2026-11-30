import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

export function safeRealpath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

export function isPathInsideRoot(target: string, root: string): boolean {
  const rootWithSep = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(rootWithSep);
}

export function directoryExistsSync(absPath: string): boolean {
  try {
    return existsSync(absPath) && statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

/** Realpath of an existing directory, or `null` if it cannot be resolved as a directory. */
export function realpathExistingDirectory(p: string): string | null {
  try {
    const real = realpathSync(resolve(p));
    if (!statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

export function resolveValidAllowedRoots(allowedRoots: string[]): string[] {
  return Array.from(
    new Set(
      allowedRoots
        .map((root) => realpathExistingDirectory(root))
        .filter((root): root is string => Boolean(root)),
    ),
  );
}
