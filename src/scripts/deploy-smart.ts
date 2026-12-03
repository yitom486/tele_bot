import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  classifyChangedPaths,
  detectGitChangedFiles,
  runTasksInParallel,
  type ParallelTaskSpec,
} from "./check-changed";

export interface DeployTarget {
  host: string;
  appDir: string;
  service?: string;
}

export interface SmartDeployPlan {
  runBackendCheck: boolean;
  runWebappCheck: boolean;
  buildAndPublishWebapp: boolean;
  syncAndReloadRemoteBackends: boolean;
  reloadLocalBackend: boolean;
  targets: DeployTarget[];
  reason: string;
}

/**
 * Parse target specs of the form `host:/absolute/app/dir[:systemd-service]`.
 */
export function parseDeployTargets(rawSpecs: string[]): DeployTarget[] {
  const targets: DeployTarget[] = [];
  for (const raw of rawSpecs) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(":");
    if (parts.length < 2) continue;
    const host = parts[0]?.trim() ?? "";
    const appDir = parts[1]?.trim() ?? "";
    const service = parts[2]?.trim() || undefined;
    if (!host || !appDir.startsWith("/")) continue;
    targets.push({ host, appDir, ...(service ? { service } : {}) });
  }
  return targets;
}

function loadDeployTargetsFromEnvAndConfig(cliSpecs: string[]): DeployTarget[] {
  const specs = [...cliSpecs];
  const envRaw = process.env.TELE_BOT_DEPLOY_TARGETS?.trim();
  if (envRaw) {
    specs.push(...envRaw.split(/[\n,;]+/));
  }
  const configPath = join(homedir(), ".config", "tele_bot", "deploy.conf");
  if (specs.length === 0 && existsSync(configPath)) {
    const lines = readFileSync(configPath, "utf8").split(/\r?\n/);
    specs.push(...lines);
  }
  return parseDeployTargets(specs);
}

export function planSmartDeploy(opts: {
  changedFiles: string[];
  forceAll?: boolean;
  frontendOnly?: boolean;
  backendOnly?: boolean;
  reloadLocal?: boolean;
  targets: DeployTarget[];
}): SmartDeployPlan {
  if (opts.frontendOnly) {
    return {
      runBackendCheck: false,
      runWebappCheck: true,
      buildAndPublishWebapp: true,
      syncAndReloadRemoteBackends: false,
      reloadLocalBackend: false,
      targets: opts.targets,
      reason: "forced --frontend-only",
    };
  }
  if (opts.backendOnly) {
    return {
      runBackendCheck: true,
      runWebappCheck: false,
      buildAndPublishWebapp: false,
      syncAndReloadRemoteBackends: opts.targets.length > 0,
      reloadLocalBackend: Boolean(opts.reloadLocal),
      targets: opts.targets,
      reason: "forced --backend-only",
    };
  }
  if (opts.forceAll) {
    return {
      runBackendCheck: true,
      runWebappCheck: true,
      buildAndPublishWebapp: true,
      syncAndReloadRemoteBackends: opts.targets.length > 0,
      reloadLocalBackend: Boolean(opts.reloadLocal),
      targets: opts.targets,
      reason: "forced --all",
    };
  }

  const cls = classifyChangedPaths(opts.changedFiles);
  if (cls.changedFiles.length === 0 || cls.docsOnly) {
    return {
      runBackendCheck: false,
      runWebappCheck: false,
      buildAndPublishWebapp: false,
      syncAndReloadRemoteBackends: false,
      reloadLocalBackend: false,
      targets: opts.targets,
      reason: cls.docsOnly ? "docs-only changes (nothing to deploy)" : "no changes detected",
    };
  }

  return {
    runBackendCheck: cls.backend || cls.shared,
    runWebappCheck: cls.webapp || cls.shared,
    buildAndPublishWebapp: cls.webapp || cls.shared,
    syncAndReloadRemoteBackends: (cls.backend || cls.shared) && opts.targets.length > 0,
    reloadLocalBackend: (cls.backend || cls.shared) && Boolean(opts.reloadLocal),
    targets: opts.targets,
    reason: `auto-detected (backend=${cls.backend}, webapp=${cls.webapp}, shared=${cls.shared})`,
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function main(): Promise<void> {
  const repoDir = resolve(import.meta.dir, "../..");
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const forceAll = args.includes("--all");
  const frontendOnly = args.includes("--frontend-only");
  const backendOnly = args.includes("--backend-only");
  const reloadLocal = args.includes("--reload-local");
  const skipChecks = args.includes("--skip-checks");

  const baseIdx = args.indexOf("--base");
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : undefined;

  const cliTargets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ssh" && args[i + 1]) {
      cliTargets.push(args[i + 1]!);
      i += 1;
    }
  }

  const targets = loadDeployTargetsFromEnvAndConfig(cliTargets);
  const changedFiles = detectGitChangedFiles(repoDir, baseRef);
  const plan = planSmartDeploy({
    changedFiles,
    forceAll,
    frontendOnly,
    backendOnly,
    reloadLocal,
    targets,
  });

  console.log(`[deploy:smart] Plan: ${plan.reason}`);
  console.log(
    `  checks: backend=${plan.runBackendCheck} webapp=${plan.runWebappCheck} | buildWeb=${plan.buildAndPublishWebapp} | remoteBackend=${plan.syncAndReloadRemoteBackends} | localReload=${plan.reloadLocalBackend} | remoteTargets=${plan.targets.length}`,
  );

  if (dryRun) {
    return;
  }

  if (
    !plan.runBackendCheck &&
    !plan.runWebappCheck &&
    !plan.buildAndPublishWebapp &&
    !plan.syncAndReloadRemoteBackends &&
    !plan.reloadLocalBackend
  ) {
    console.log("[deploy:smart] Nothing to deploy. Pass --base <ref> or --all to override.");
    return;
  }

  const wallStart = performance.now();

  // Stage 1: Parallel verification gate (skipping untouched scopes)
  if (!skipChecks) {
    const checkArgs = [process.execPath, "src/scripts/check-changed.ts", "--gate"];
    if (forceAll) checkArgs.push("--all");
    else if (baseRef) checkArgs.push("--base", baseRef);
    const proc = Bun.spawnSync(checkArgs, { cwd: repoDir, stdout: "inherit", stderr: "inherit" });
    if (proc.exitCode !== 0) {
      process.exit(proc.exitCode ?? 1);
    }
  }

  // Stage 2: Single fresh Vite build + parallel publish (local + all remote targets)
  if (plan.buildAndPublishWebapp) {
    const freshBuildDir = mkdtempSync(join(tmpdir(), "tele-bot-web-fresh-"));
    try {
      console.log(`\n[deploy:smart] Building fresh Mini App once -> ${freshBuildDir}`);
      const buildStart = performance.now();
      const buildProc = Bun.spawnSync(
        [process.execPath, "x", "vite", "build", "--outDir", freshBuildDir, "--emptyOutDir"],
        { cwd: join(repoDir, "webapp"), stdout: "inherit", stderr: "inherit" },
      );
      if (buildProc.exitCode !== 0) {
        process.exit(buildProc.exitCode ?? 1);
      }
      console.log(
        `[deploy:smart] Single Vite build finished in ${((performance.now() - buildStart) / 1000).toFixed(2)}s`,
      );

      const publishTasks: ParallelTaskSpec[] = [
        {
          name: "publish:local",
          cmd: [process.execPath, "src/scripts/publish-webapp.ts", freshBuildDir],
        },
        ...plan.targets.map((t) => ({
          name: `publish:${t.host}:${t.appDir.split("/").pop()}`,
          cmd: [
            process.execPath,
            "src/scripts/publish-webapp.ts",
            freshBuildDir,
            "--ssh",
            t.host,
            t.appDir,
          ],
        })),
      ];

      console.log(
        `[deploy:smart] Publishing to ${publishTasks.length} target(s) in parallel...`,
      );
      const pubResults = await runTasksInParallel(publishTasks, repoDir);
      for (const r of pubResults) {
        console.log(
          `  [${r.exitCode === 0 ? "PASS" : "FAIL"}] ${r.name.padEnd(28)} ${(r.durationMs / 1000).toFixed(2)}s`,
        );
        if (r.exitCode !== 0) {
          console.error(r.output);
          process.exit(1);
        }
      }
    } finally {
      rmSync(freshBuildDir, { recursive: true, force: true });
    }
  }

  // Stage 3: Parallel remote backend sync + SIGUSR2 reload
  if (plan.syncAndReloadRemoteBackends && plan.targets.length > 0) {
    const remoteTasks: ParallelTaskSpec[] = plan.targets.map((t) => {
      const reloadSnippet = t.service
        ? `pid=$(systemctl --user show -p MainPID --value ${shellQuote(t.service)}); if [ -n "$pid" ] && [ "$pid" -gt 1 ]; then kill -USR2 "$pid"; fi;`
        : "";
      const remoteCmd = [
        'PATH="$HOME/.bun/bin:$PATH"',
        "set -e",
        `cd ${shellQuote(t.appDir)}`,
        "git pull --ff-only origin main",
        "bun install --frozen-lockfile",
        reloadSnippet,
      ]
        .filter(Boolean)
        .join("; ");

      return {
        name: `backend:${t.host}:${t.service ?? t.appDir.split("/").pop()}`,
        cmd: ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", t.host, remoteCmd],
      };
    });

    console.log(
      `\n[deploy:smart] Syncing & reloading ${remoteTasks.length} remote backend(s) in parallel...`,
    );
    const remoteResults = await runTasksInParallel(remoteTasks, repoDir);
    for (const r of remoteResults) {
      console.log(
        `  [${r.exitCode === 0 ? "PASS" : "FAIL"}] ${r.name.padEnd(28)} ${(r.durationMs / 1000).toFixed(2)}s`,
      );
      if (r.exitCode !== 0) {
        console.error(r.output);
        process.exit(1);
      }
    }
  }

  // Stage 4: Optional local graceful SIGUSR2 reload (only when explicitly requested)
  if (plan.reloadLocalBackend) {
    const reloadProc = Bun.spawnSync([process.execPath, "run", "deploy:reload"], {
      cwd: repoDir,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (reloadProc.exitCode !== 0) {
      process.exit(reloadProc.exitCode ?? 1);
    }
  }

  console.log(
    `\n[deploy:smart] Done in ${((performance.now() - wallStart) / 1000).toFixed(2)}s total wall time.`,
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[deploy:smart] Fatal:", err);
    process.exit(1);
  });
}
