import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ProvisionIsolatedCodexHomeOptions {
  dataDir: string;
  sourceHome?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProvisionIsolatedCodexHomeResult {
  home: string;
  sourceHome: string;
  authSynced: boolean;
  configProvisioned: boolean;
}

/**
 * Merge `code_mode = true` into the `[features]` table of a TOML document.
 * Preserves comments, ordering, and unrelated tables.
 */
export function withCodexCodeModeEnabled(toml: string): string {
  const eol = toml.includes("\r\n") ? "\r\n" : "\n";
  const lines = toml.split(/\r?\n/);
  const sectionHeaderRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;

  let featuresStart = -1;
  let featuresEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i]!.match(sectionHeaderRe);
    if (!match) continue;
    if (featuresStart >= 0) {
      featuresEnd = i;
      break;
    }
    if (match[1]!.trim() === "features") {
      featuresStart = i;
    }
  }

  if (featuresStart < 0) {
    const body = toml.replace(/\s+$/, "");
    return `${body}${body ? `${eol}${eol}` : ""}[features]${eol}code_mode = true${eol}`;
  }

  const keyRe = /^(\s*)code_mode\s*=/;
  for (let i = featuresStart + 1; i < featuresEnd; i += 1) {
    const match = lines[i]!.match(keyRe);
    if (match) {
      lines[i] = `${match[1]}code_mode = true`;
      return lines.join(eol);
    }
  }

  lines.splice(featuresStart + 1, 0, "code_mode = true");
  return lines.join(eol);
}

async function writeAtomicPrivate(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}

/**
 * Provision an app-isolated `CODEX_HOME` inside `dataDir/codex-home` with
 * `[features] code_mode = true` enabled, seeding credentials and base config from
 * the user's Codex home without ever modifying the source directory.
 */
export async function provisionIsolatedCodexHome(
  options: ProvisionIsolatedCodexHomeOptions,
): Promise<ProvisionIsolatedCodexHomeResult> {
  const env = options.env ?? process.env;
  const home = join(options.dataDir, "codex-home");
  const sourceHome =
    options.sourceHome?.trim() || env.CODEX_HOME?.trim() || join(homedir(), ".codex");

  await mkdir(home, { recursive: true });

  const sourceAuth = join(sourceHome, "auth.json");
  const targetAuth = join(home, "auth.json");
  let authSynced = false;
  if (existsSync(sourceAuth)) {
    let shouldCopy = !existsSync(targetAuth);
    if (!shouldCopy) {
      const [srcStat, dstStat] = await Promise.all([stat(sourceAuth), stat(targetAuth)]);
      if (srcStat.mtimeMs > dstStat.mtimeMs) {
        shouldCopy = true;
      }
    }
    if (shouldCopy) {
      await copyFile(sourceAuth, targetAuth);
      await chmod(targetAuth, 0o600).catch(() => undefined);
      authSynced = true;
    }
  }

  const sourceConfig = join(sourceHome, "config.toml");
  const targetConfig = join(home, "config.toml");
  let configProvisioned = false;
  if (!existsSync(targetConfig) && existsSync(sourceConfig)) {
    await copyFile(sourceConfig, targetConfig);
    await chmod(targetConfig, 0o600).catch(() => undefined);
    configProvisioned = true;
  }

  const hadTargetConfig = existsSync(targetConfig);
  const current = hadTargetConfig ? await readFile(targetConfig, "utf8") : "";
  const next = withCodexCodeModeEnabled(current);
  if (next !== current || !hadTargetConfig) {
    await writeAtomicPrivate(targetConfig, next);
    configProvisioned = true;
  }

  return {
    home,
    sourceHome,
    authSynced,
    configProvisioned,
  };
}
