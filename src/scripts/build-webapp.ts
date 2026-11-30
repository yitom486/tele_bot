import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

export interface PromoteWebappReleaseOptions {
  webappDir: string;
  stagingDir: string;
  retainReleases?: number;
}

export interface PromoteWebappReleaseResult {
  releaseDir: string;
  retainedAssetCount: number;
  prunedReleases: string[];
}

function collectOrderedReleaseDirs(
  webappDir: string,
  releasesDir: string,
  stagingDir: string,
  retainReleases: number,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const resolvedStaging = resolve(stagingDir);

  const pushDir = (dir: string) => {
    const abs = resolve(dir);
    if (abs === resolvedStaging || seen.has(abs)) return;
    if (existsSync(join(abs, "assets"))) {
      seen.add(abs);
      candidates.push(abs);
    }
  };

  // Current active dist (whether symlink target or legacy real directory) comes first
  const distPath = join(webappDir, "dist");
  try {
    const st = lstatSync(distPath);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(distPath);
      pushDir(resolve(webappDir, target));
    } else if (st.isDirectory()) {
      pushDir(distPath);
    }
  } catch {
    // dist does not exist yet
  }

  if (existsSync(releasesDir)) {
    const relDirs = readdirSync(releasesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("rel-"))
      .map((d) => join(releasesDir, d.name))
      .filter((p) => resolve(p) !== resolvedStaging)
      .sort((a, b) => {
        try {
          return lstatSync(b).mtimeMs - lstatSync(a).mtimeMs;
        } catch {
          return 0;
        }
      });
    for (const dir of relDirs.slice(0, retainReleases)) {
      pushDir(dir);
    }
  }

  return candidates;
}

/**
 * Carries forward hashed assets from recent previous releases into `stagingDir/assets`,
 * atomically switches `webapp/dist` symlink to the new release, and prunes older releases.
 */
export function promoteWebappRelease(
  options: PromoteWebappReleaseOptions,
): PromoteWebappReleaseResult {
  const webappDir = resolve(options.webappDir);
  const stagingDir = resolve(options.stagingDir);
  const retainReleases = Math.max(1, options.retainReleases ?? 3);
  const releasesDir = join(webappDir, ".releases");

  if (!existsSync(join(stagingDir, "index.html"))) {
    throw new Error(`Staging build missing index.html: ${stagingDir}`);
  }

  const priorDirs = collectOrderedReleaseDirs(webappDir, releasesDir, stagingDir, retainReleases);
  const targetAssetsDir = join(stagingDir, "assets");
  mkdirSync(targetAssetsDir, { recursive: true });

  let retainedAssetCount = 0;
  for (const prevDir of priorDirs) {
    const prevAssetsDir = join(prevDir, "assets");
    if (!existsSync(prevAssetsDir)) continue;
    for (const entry of readdirSync(prevAssetsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const dst = join(targetAssetsDir, entry.name);
      if (existsSync(dst)) continue;
      const src = join(prevAssetsDir, entry.name);
      try {
        linkSync(src, dst);
      } catch {
        copyFileSync(src, dst);
      }
      retainedAssetCount += 1;
    }
  }

  mkdirSync(releasesDir, { recursive: true });
  const distLink = join(webappDir, "dist");
  const tmpLink = join(webappDir, `.dist-next-${process.pid}-${Date.now()}`);
  const relTarget = join(".releases", basename(stagingDir));

  // Create new symlink pointing to .releases/<id>
  symlinkSyncRelative(relTarget, tmpLink);

  // One-time migration if dist is currently a legacy real directory
  let legacyDir = false;
  try {
    const st = lstatSync(distLink);
    legacyDir = st.isDirectory() && !st.isSymbolicLink();
  } catch {
    legacyDir = false;
  }

  if (legacyDir) {
    const archivedLegacy = join(releasesDir, `rel-legacy-${Date.now()}`);
    renameSync(distLink, archivedLegacy);
  }

  renameSync(tmpLink, distLink);

  const prunedReleases: string[] = [];
  const allRelDirs = readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("rel-"))
    .map((d) => join(releasesDir, d.name))
    .filter((p) => resolve(p) !== stagingDir)
    .sort((a, b) => {
      try {
        return lstatSync(b).mtimeMs - lstatSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

  for (const stale of allRelDirs.slice(retainReleases)) {
    rmSync(stale, { recursive: true, force: true });
    prunedReleases.push(basename(stale));
  }

  return {
    releaseDir: stagingDir,
    retainedAssetCount,
    prunedReleases,
  };
}

import { symlinkSync } from "node:fs";
function symlinkSyncRelative(target: string, linkPath: string): void {
  if (existsSync(linkPath)) {
    rmSync(linkPath, { recursive: true, force: true });
  }
  symlinkSync(target, linkPath);
}

if (import.meta.main) {
  const webappDir = resolve(import.meta.dir, "../../webapp");
  const releasesDir = join(webappDir, ".releases");
  const stagingDir = join(releasesDir, `rel-${Date.now()}-${process.pid}`);
  mkdirSync(releasesDir, { recursive: true });

  console.info(`[tele_bot] Building Mini App into staging release: ${stagingDir}`);
  const proc = Bun.spawnSync(
    ["bun", "run", "build", "--", "--outDir", stagingDir, "--emptyOutDir"],
    {
      cwd: webappDir,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );

  if (proc.exitCode !== 0) {
    rmSync(stagingDir, { recursive: true, force: true });
    process.exit(proc.exitCode || 1);
  }

  const res = promoteWebappRelease({
    webappDir,
    stagingDir,
    retainReleases: 3,
  });
  console.info(
    `[tele_bot] Mini App release promoted atomically -> ${basename(res.releaseDir)} ` +
      `(retained ${res.retainedAssetCount} prior assets, pruned ${res.prunedReleases.length} old releases)`,
  );
}
