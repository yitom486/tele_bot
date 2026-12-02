import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";

export interface EdgeSiteEntry {
  site: string;
  host: string;
  distDir: string;
}

export interface ParsedEdgeConfig {
  syncCmd?: string;
  sites: EdgeSiteEntry[];
}

export interface PostWebPromoteSyncOptions {
  appDir: string;
  host?: string;
  skip?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runner?: (cmd: string[], env: NodeJS.ProcessEnv) => number;
}

export interface PostWebPromoteSyncResult {
  ran: boolean;
  sites: string[];
  command?: string;
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function normalizePosixPath(p: string): string {
  const resolved = posix.resolve(p);
  return resolved === "/" ? "/" : resolved.replace(/\/+$/, "");
}

/**
 * Parses a shell-style edge sync configuration file (e.g. `~/.config/tele_bot/edge.conf`),
 * extracting optional `EDGE_SYNC_CMD` and `SITE_<NAME>_SRC` source mappings.
 */
export function parseEdgeConfig(raw: string): ParsedEdgeConfig {
  let syncCmd: string | undefined;
  const sites: EdgeSiteEntry[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    const key = match[1];
    const value = unquoteEnvValue(match[2]);
    if (key === "EDGE_SYNC_CMD") {
      if (value) syncCmd = value;
      continue;
    }

    const siteMatch = key.match(/^SITE_([A-Z0-9_]+)_SRC$/);
    if (!siteMatch || !value) continue;

    const colonIdx = value.indexOf(":");
    if (colonIdx <= 0) continue;

    const host = value.slice(0, colonIdx).trim();
    const rawDist = value.slice(colonIdx + 1).trim();
    if (!host || !rawDist) continue;

    sites.push({
      site: siteMatch[1].toLowerCase().replaceAll("_", "-"),
      host,
      distDir: normalizePosixPath(rawDist),
    });
  }

  return { ...(syncCmd ? { syncCmd } : {}), sites };
}

/**
 * Finds all configured edge site names whose source `(host, distDir)` matches the promoted app target.
 */
export function findMatchingEdgeSites(
  config: ParsedEdgeConfig,
  target: { appDir: string; host?: string },
): string[] {
  const targetHost = target.host?.trim() || "local";
  const targetDist = normalizePosixPath(posix.resolve(target.appDir, "webapp", "dist"));
  return config.sites
    .filter((entry) => entry.host === targetHost && entry.distDir === targetDist)
    .map((entry) => entry.site);
}

function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  appDir: string,
  host: string,
): NodeJS.ProcessEnv {
  const localBin = join(home, ".local", "bin");
  const currentPath = baseEnv.PATH ?? "";
  const pathParts = currentPath.split(":").filter(Boolean);
  const nextPath = pathParts.includes(localBin)
    ? currentPath
    : [localBin, ...pathParts].join(":");

  return {
    ...baseEnv,
    PATH: nextPath,
    TELE_BOT_PROMOTED_APP_DIR: resolve(appDir),
    TELE_BOT_PROMOTED_DIST_DIR: resolve(appDir, "webapp", "dist"),
    TELE_BOT_PROMOTED_HOST: host,
  };
}

function defaultRunner(cmd: string[], env: NodeJS.ProcessEnv): number {
  const res = Bun.spawnSync(cmd, {
    stdio: ["inherit", "inherit", "inherit"],
    env,
  });
  return res.exitCode ?? 1;
}

/**
 * Runs optional post-build/post-publish edge CDN/Caddy static synchronization when a local hook
 * (`TELE_BOT_WEB_SYNC_CMD`) or matching `SITE_*_SRC` entry in `~/.config/tele_bot/edge.conf` exists.
 */
export function runPostWebPromoteEdgeSync(
  options: PostWebPromoteSyncOptions,
): PostWebPromoteSyncResult {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  if (options.skip || env.TELE_BOT_SKIP_EDGE_SYNC === "1") {
    return { ran: false, sites: [] };
  }

  const targetHost = options.host?.trim() || "local";
  const childEnv = buildAugmentedEnv(env, home, options.appDir, targetHost);
  const runCmd = options.runner ?? defaultRunner;

  const customCmd = env.TELE_BOT_WEB_SYNC_CMD?.trim();
  if (customCmd) {
    console.info(`[tele_bot] Running TELE_BOT_WEB_SYNC_CMD hook...`);
    const exitCode = runCmd(["bash", "-lc", customCmd], childEnv);
    if (exitCode !== 0) {
      throw new Error(`TELE_BOT_WEB_SYNC_CMD failed with exit code ${exitCode}`);
    }
    return { ran: true, sites: [], command: customCmd };
  }

  const confPath = env.TELE_BOT_EDGE_CONF?.trim() || join(home, ".config", "tele_bot", "edge.conf");
  if (!existsSync(confPath)) {
    return { ran: false, sites: [] };
  }

  const parsed = parseEdgeConfig(readFileSync(confPath, "utf8"));
  const sites = findMatchingEdgeSites(parsed, {
    appDir: options.appDir,
    host: targetHost,
  });
  if (sites.length === 0) {
    return { ran: false, sites: [] };
  }

  const syncCmd = parsed.syncCmd?.trim() || "tele-bot-sync-edge";
  if (!options.runner && !syncCmd.includes("/") && !Bun.which(syncCmd, { PATH: childEnv.PATH })) {
    throw new Error(
      `Edge sync command "${syncCmd}" not found in PATH (${childEnv.PATH}). ` +
        `Install it or bypass with --no-edge-sync / TELE_BOT_SKIP_EDGE_SYNC=1.`,
    );
  }

  for (const site of sites) {
    console.info(`[tele_bot] Auto-syncing edge site "${site}" via ${syncCmd}...`);
    const exitCode = runCmd([syncCmd, site], childEnv);
    if (exitCode !== 0) {
      throw new Error(`Edge sync for site "${site}" failed (exit ${exitCode})`);
    }
  }

  return { ran: true, sites, command: syncCmd };
}
