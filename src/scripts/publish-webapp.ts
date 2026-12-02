import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getWebappArtifactHash, promoteWebappRelease } from "./build-webapp";
import { runPostWebPromoteEdgeSync } from "./web-edge-sync";

interface Destination {
  appDir: string;
  host?: string;
}

type Preparation =
  | { unchanged: true }
  | { unchanged: false; stagingDir: string; baseline: string | null };

const repoDir = resolve(import.meta.dir, "../..");
const script = "src/scripts/publish-webapp.ts";
const lockName = ".publish.lock";

function activeRelease(webappDir: string): string | null {
  const dist = join(webappDir, "dist");
  return existsSync(dist) ? realpathSync(dist) : null;
}

function prepare(webappDir: string, hash: string): Preparation {
  const baseline = activeRelease(webappDir);
  if (baseline && existsSync(join(baseline, "index.html")) && getWebappArtifactHash(baseline, true) === hash) {
    return { unchanged: true };
  }
  const releases = join(webappDir, ".releases");
  mkdirSync(releases, { recursive: true });
  return { unchanged: false, stagingDir: mkdtempSync(join(releases, ".incoming-")), baseline };
}

function checkStagingDir(webappDir: string, path: string): void {
  if (
    path !== resolve(path) ||
    dirname(path) !== join(webappDir, ".releases") ||
    !/^\.incoming-[A-Za-z0-9]+$/.test(basename(path)) ||
    !lstatSync(path).isDirectory()
  ) {
    throw new Error(`Invalid Webapp staging directory: ${path}`);
  }
}

function activate(webappDir: string, path: string, hash: string, baseline: string | null): void {
  checkStagingDir(webappDir, path);
  if (getWebappArtifactHash(path) !== hash) {
    throw new Error("Transferred Webapp content failed SHA-256 verification");
  }
  const active = activeRelease(webappDir);
  if (active !== baseline) {
    if (active && getWebappArtifactHash(active, true) === hash) {
      rmSync(path, { recursive: true, force: true });
      console.info("Webapp already up to date");
      return;
    }
    throw new Error("Active release changed during transfer. Run web:publish again.");
  }
  const staging = join(dirname(path), `rel-${Date.now()}-${basename(path).slice(".incoming-".length)}`);
  renameSync(path, staging);
  try {
    const result = promoteWebappRelease({ webappDir, stagingDir: staging });
    console.info(`Webapp promoted: ${basename(result.releaseDir)} (retained ${result.retainedAssetCount} assets, pruned ${result.prunedReleases.length} releases)`);
  } catch (error) {
    if (activeRelease(webappDir) !== staging) rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function shellQuote(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

function run(cmd: string[], capture = false): string {
  const result = Bun.spawnSync(cmd, { stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${cmd[0]} failed (exit ${result.exitCode})`);
  return result.stdout?.toString().trim() ?? "";
}

function callDestination(destination: Destination, mode: string, args: string[]): string {
  const { appDir, host } = destination;
  const bun = host ? "bun" : process.execPath;
  const invoke = [bun, join(host ? appDir : repoDir, script), mode, appDir, ...args];
  const command = mode === "--activate"
    ? ["flock", "-w", "30", join(appDir, "webapp", ".releases", lockName), ...invoke]
    : invoke;
  const cmd = host
    ? ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host,
        `PATH="$HOME/.bun/bin:$PATH" ${command.map(shellQuote).join(" ")}`]
    : command;
  return run(cmd, mode === "--prepare");
}

function publish(artifactDir: string, destination: Destination, skipEdgeSync = false): void {
  const hash = getWebappArtifactHash(artifactDir);
  const plan = JSON.parse(callDestination(destination, "--prepare", [hash])) as Preparation;
  if (plan.unchanged) {
    console.info("Webapp already up to date; no transfer or release rotation");
    runPostWebPromoteEdgeSync({ appDir: destination.appDir, host: destination.host, skip: skipEdgeSync });
    return;
  }
  const { stagingDir, baseline } = plan;
  const to = destination.host ? `${destination.host}:${stagingDir}/` : `${stagingDir}/`;
  try {
    run([
      "rsync", "--recursive", "--checksum", "--compress", "--stats", "--secluded-args",
      ...(destination.host ? ["--timeout=30", "--rsh=ssh -o BatchMode=yes -o ConnectTimeout=10"] : []),
      ...(baseline ? [`--link-dest=${baseline}`] : []),
      "--", `${artifactDir}/`, to,
    ]);
    callDestination(destination, "--activate", [stagingDir, hash, baseline ?? ""]);
  } catch (error) {
    try {
      callDestination(destination, "--discard", [stagingDir]);
    } catch {
      // Report the original transfer or activation error.
    }
    throw error;
  }
  runPostWebPromoteEdgeSync({ appDir: destination.appDir, host: destination.host, skip: skipEdgeSync });
}

const rawArgs = process.argv.slice(2);
const skipEdgeSync = rawArgs.includes("--no-edge-sync");
const args = rawArgs.filter((a) => a !== "--no-edge-sync");
const [first, second, third, fourth] = args;
const tail = args.slice(4);
try {
  if (first === "--prepare" && second && third && !fourth) {
    console.log(JSON.stringify(prepare(join(second, "webapp"), third)));
  } else if (first === "--activate" && second && third && fourth && tail.length === 1) {
    activate(join(second, "webapp"), third, fourth, tail[0] || null);
  } else if (first === "--discard" && second && third && !fourth) {
    if (existsSync(third)) {
      checkStagingDir(join(second, "webapp"), third);
      rmSync(third, { recursive: true, force: true });
    }
  } else if (first && !first.startsWith("-") && !second) {
    publish(resolve(first), { appDir: repoDir }, skipEdgeSync);
  } else if (first && second === "--local" && third && !fourth) {
    publish(resolve(first), { appDir: resolve(third) }, skipEdgeSync);
  } else if (first && second === "--ssh" && third?.match(/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/) && fourth && isAbsolute(fourth) && tail.length === 0) {
    publish(resolve(first), { appDir: resolve(fourth), host: third }, skipEdgeSync);
  } else {
    throw new Error("Usage: bun run web:publish <fresh-build-dir> [--local <app-dir> | --ssh <host> <absolute-app-dir>] [--no-edge-sync]");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
