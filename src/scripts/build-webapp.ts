import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { runPostWebPromoteEdgeSync } from "./web-edge-sync";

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

const RELEASE_ASSET_LIST = ".release-assets.json";

function listAssets(dir: string): string[] {
  const assetsDir = join(dir, "assets");
  if (!existsSync(assetsDir)) return [];
  return readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

function getReleaseAssets(dir: string): string[] {
  try {
    const names: unknown = JSON.parse(readFileSync(join(dir, RELEASE_ASSET_LIST), "utf8"));
    if (Array.isArray(names) && names.every((name) =>
      typeof name === "string" && name.length > 0 && basename(name) === name && name !== "." && name !== ".."
    )) {
      return names;
    }
  } catch {
    // Older releases did not distinguish their build output from inherited assets.
  }
  return listAssets(dir);
}

/** Fingerprint the files in a fresh build, excluding any carry-over files in a published release. */
export function getWebappArtifactHash(dir: string, published = false): string {
  const index = join(dir, "index.html");
  if (!existsSync(index) || !lstatSync(index).isFile()) {
    throw new Error(`Missing regular index.html in ${dir}`);
  }
  if (!published && existsSync(join(dir, RELEASE_ASSET_LIST))) {
    throw new Error("Use fresh build output, not a published release with inherited files");
  }
  const ownedAssets = published ? new Set(getReleaseAssets(dir)) : null;
  const hash = new Bun.CryptoHasher("sha256");
  function scan(relativeDir: string): void {
    const entries = readdirSync(join(dir, relativeDir), { withFileTypes: true })
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (published && relativePath === RELEASE_ASSET_LIST) continue;
      if (entry.isDirectory()) {
        scan(relativePath);
      } else {
        if (relativeDir === "assets" && ownedAssets && !ownedAssets.has(entry.name)) continue;
        if (!entry.isFile()) throw new Error(`Unsupported build file: ${relativePath}`);
        const digest = new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, relativePath))).digest("hex");
        hash.update(JSON.stringify([relativePath, digest]));
      }
    }
  }
  scan("");
  return hash.digest("hex");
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
    if (existsSync(join(abs, "index.html")) && existsSync(join(abs, "assets"))) {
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
      .filter((p) => p !== resolvedStaging && existsSync(join(p, "index.html")))
      .sort((a, b) => {
        try {
          return lstatSync(b).mtimeMs - lstatSync(a).mtimeMs;
        } catch {
          return 0;
        }
      });
    for (const dir of relDirs) {
      pushDir(dir);
      if (candidates.length >= retainReleases) break;
    }
  }

  return candidates.slice(0, retainReleases);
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
  const keptReleaseDirs = new Set([stagingDir, ...priorDirs]);
  const targetAssetsDir = join(stagingDir, "assets");
  mkdirSync(targetAssetsDir, { recursive: true });
  const assetListPath = join(stagingDir, RELEASE_ASSET_LIST);
  if (!existsSync(assetListPath)) {
    // Record the fresh build before linking anything from older releases.
    const tempAssetListPath = `${assetListPath}.tmp`;
    writeFileSync(tempAssetListPath, JSON.stringify(listAssets(stagingDir)));
    renameSync(tempAssetListPath, assetListPath);
  }

  let retainedAssetCount = 0;
  for (const prevDir of priorDirs) {
    const prevAssetsDir = join(prevDir, "assets");
    for (const name of getReleaseAssets(prevDir)) {
      const dst = join(targetAssetsDir, name);
      const src = join(prevAssetsDir, name);
      if (existsSync(dst) || !existsSync(src) || !lstatSync(src).isFile()) continue;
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
    if (keptReleaseDirs.delete(distLink)) keptReleaseDirs.add(archivedLegacy);
  }

  renameSync(tmpLink, distLink);

  const prunedReleases: string[] = [];
  const staleReleaseDirs = readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("rel-"))
    .map((d) => join(releasesDir, d.name))
    .filter((p) => !keptReleaseDirs.has(p) && existsSync(join(p, "index.html")));

  for (const stale of staleReleaseDirs) {
    rmSync(stale, { recursive: true, force: true });
    prunedReleases.push(basename(stale));
  }

  return {
    releaseDir: stagingDir,
    retainedAssetCount,
    prunedReleases,
  };
}

function symlinkSyncRelative(target: string, linkPath: string): void {
  if (existsSync(linkPath)) {
    rmSync(linkPath, { recursive: true, force: true });
  }
  symlinkSync(target, linkPath);
}

if (import.meta.main) {
  const skipEdgeSync = process.argv.slice(2).includes("--no-edge-sync");
  const appDir = resolve(import.meta.dir, "../..");
  const webappDir = resolve(import.meta.dir, "../../webapp");
  const releasesDir = join(webappDir, ".releases");
  mkdirSync(releasesDir, { recursive: true });
  const buildDir = mkdtempSync(join(releasesDir, ".build-"));

  console.info(`[tele_bot] Building Mini App into staging directory: ${buildDir}`);
  const proc = Bun.spawnSync(
    ["bun", "run", "build", "--", "--outDir", buildDir, "--emptyOutDir"],
    {
      cwd: webappDir,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );

  if (proc.exitCode !== 0) {
    rmSync(buildDir, { recursive: true, force: true });
    process.exit(proc.exitCode || 1);
  }

  const activeDir = join(webappDir, "dist");
  if (existsSync(join(activeDir, "index.html")) &&
    getWebappArtifactHash(activeDir, true) === getWebappArtifactHash(buildDir)) {
    rmSync(buildDir, { recursive: true, force: true });
    console.info("[tele_bot] Mini App already up to date; no release rotation");
  } else {
    const stagingDir = join(releasesDir, `rel-${Date.now()}-${process.pid}`);
    renameSync(buildDir, stagingDir);
    const res = promoteWebappRelease({ webappDir, stagingDir, retainReleases: 3 });
    console.info(
      `[tele_bot] Mini App release promoted atomically -> ${basename(res.releaseDir)} ` +
        `(retained ${res.retainedAssetCount} prior assets, pruned ${res.prunedReleases.length} old releases)`,
    );
  }

  runPostWebPromoteEdgeSync({ appDir, skip: skipEdgeSync });
}
