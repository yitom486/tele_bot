import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export type CheckMode = "fast" | "gate";

export interface ChangeClassification {
  backend: boolean;
  webapp: boolean;
  shared: boolean;
  docsOnly: boolean;
  changedFiles: string[];
  touchedTestFiles: string[];
}

export interface TestSelectionPlan {
  runAllTests: boolean;
  testFiles: string[];
  reason: string;
}

export interface ParallelTaskSpec {
  name: string;
  cmd: string[];
  cwd?: string;
}

export interface ParallelTaskResult {
  name: string;
  exitCode: number;
  durationMs: number;
  output: string;
}

const WEBAPP_TEST = /^(tests\/webapp-|webapp\/tests\/).*\.test\.ts$/;
const DOCS_ONLY_PATTERNS = [/\.md$/i, /^docs\//, /^\.gitignore$/, /^LICENSE$/, /^config\.example\.yaml$/, /^\.env\.example$/];

function isDocOrExampleFile(path: string): boolean {
  return DOCS_ONLY_PATTERNS.some((re) => re.test(path));
}

export function classifyChangedPaths(rawPaths: string[]): ChangeClassification {
  const changedFiles = [...new Set(rawPaths.map((p) => p.trim().replace(/^\.\//, "")).filter(Boolean))];
  let backend = false;
  let webapp = false;
  let shared = false;
  let hasNonDoc = false;
  const touchedTestFiles: string[] = [];

  for (const file of changedFiles) {
    if (isDocOrExampleFile(file)) {
      continue;
    }
    hasNonDoc = true;
    if ((file.startsWith("tests/") || file.startsWith("webapp/tests/")) && file.endsWith(".test.ts")) {
      touchedTestFiles.push(file);
    }

    if (
      file.startsWith("src/shared/") ||
      file === "package.json" ||
      file === "bun.lock" ||
      file === ".github/workflows/ci.yml"
    ) {
      shared = true;
      backend = true;
      webapp = true;
    } else if (file.startsWith("webapp/") || WEBAPP_TEST.test(file)) {
      webapp = true;
    } else if (
      file.startsWith("src/") ||
      file.startsWith("tests/") ||
      file === "tsconfig.json"
    ) {
      backend = true;
    } else {
      // Unknown root config/script -> treat conservatively as backend
      backend = true;
    }
  }

  return {
    backend,
    webapp,
    shared,
    docsOnly: changedFiles.length > 0 && !hasNonDoc,
    changedFiles,
    touchedTestFiles,
  };
}

const MODULE_TEST_HINTS: Array<{ match: RegExp; testPatterns: RegExp[] }> = [
  {
    match: /^src\/acp\//,
    testPatterns: [/compatibility/, /session-manager/, /acp-041/, /mcp-and-codemode/],
  },
  {
    match: /^src\/telegram\//,
    testPatterns: [/rich-renderer/, /stream-session/, /widget-panel/, /picker/, /telegram/],
  },
  {
    match: /^src\/storage\//,
    testPatterns: [/repository/, /durable/, /storage/, /queue/],
  },
  {
    match: /^src\/mcp\//,
    testPatterns: [/mcp/, /codemode/],
  },
  {
    match: /^src\/media\//,
    testPatterns: [/mermaid/],
  },
  {
    match: /^src\/server\/|^src\/webapp\//,
    testPatterns: [/auth/, /workspace/, /integration/, /http/, /server/],
  },
  {
    match: /^src\/scripts\//,
    testPatterns: [/web-build/, /edge-sync/, /publish/, /ci-smart/],
  },
  {
    match: /^webapp\//,
    testPatterns: [WEBAPP_TEST],
  },
];

const FULL_SUITE_TRIGGER_PATTERNS = [
  /^src\/domain\//,
  /^src\/ports\//,
  /^src\/application\//,
  /^src\/bootstrap\//,
  /^src\/adapters\//,
  /^src\/config\//,
  /^src\/shared\//,
  /^src\/index\.ts$/,
  /^package\.json$/,
  /^bun\.lock$/,
];

export function selectTestsForChanges(
  changedFiles: string[],
  allTestFiles: string[],
  mode: CheckMode,
): TestSelectionPlan {
  const cls = classifyChangedPaths(changedFiles);
  if (cls.changedFiles.length === 0 || cls.docsOnly) {
    return { runAllTests: false, testFiles: [], reason: cls.docsOnly ? "docs-only changes" : "no changes" };
  }

  // Gate mode: full backend suite whenever backend/shared changed; webapp-only runs webapp tests only
  if (mode === "gate") {
    if (cls.backend || cls.shared) {
      return { runAllTests: true, testFiles: allTestFiles, reason: "gate mode with backend/shared changes" };
    }
    const webappTests = allTestFiles.filter((f) => WEBAPP_TEST.test(f));
    return {
      runAllTests: false,
      testFiles: [...new Set([...webappTests, ...cls.touchedTestFiles])],
      reason: "gate mode with webapp-only changes",
    };
  }

  // Fast mode: promote to full suite only when core cross-cutting layers changed
  if (cls.changedFiles.some((f) => FULL_SUITE_TRIGGER_PATTERNS.some((re) => re.test(f)))) {
    return { runAllTests: true, testFiles: allTestFiles, reason: "core cross-cutting layer changed" };
  }

  const selected = new Set<string>(cls.touchedTestFiles);
  if (cls.backend) {
    const boundary = allTestFiles.find((f) => f.includes("architecture-boundaries"));
    if (boundary) selected.add(boundary);
  }

  for (const file of cls.changedFiles) {
    for (const rule of MODULE_TEST_HINTS) {
      if (rule.match.test(file)) {
        for (const testFile of allTestFiles) {
          if (rule.testPatterns.some((re) => re.test(testFile))) {
            selected.add(testFile);
          }
        }
      }
    }
  }

  if (selected.size === 0) {
    return { runAllTests: true, testFiles: allTestFiles, reason: "no specific test mapping; falling back to full suite" };
  }

  return {
    runAllTests: false,
    testFiles: [...selected].sort(),
    reason: `fast targeted selection (${selected.size}/${allTestFiles.length} test files)`,
  };
}

export function listAllTestFiles(repoDir: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(join(absDir, entry.name), rel);
      } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        out.push(rel);
      }
    }
  };
  walk(join(repoDir, "tests"), "tests");
  walk(join(repoDir, "webapp/tests"), "webapp/tests");
  return out.sort();
}

export function detectGitChangedFiles(repoDir: string, baseRef?: string): string[] {
  const files = new Set<string>();
  const runGit = (args: string[]): string[] => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) return [];
    return proc.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  };

  if (baseRef) {
    for (const f of runGit(["diff", "--name-only", `${baseRef}...HEAD`])) files.add(f);
  }
  // Always include unstaged, staged, and untracked files in local working tree
  for (const f of runGit(["diff", "--name-only", "HEAD"])) files.add(f);
  for (const f of runGit(["ls-files", "--others", "--exclude-standard"])) files.add(f);
  return [...files].sort();
}

export async function runTasksInParallel(
  tasks: ParallelTaskSpec[],
  defaultCwd: string,
): Promise<ParallelTaskResult[]> {
  return Promise.all(
    tasks.map(async (task) => {
      const t0 = performance.now();
      const proc = Bun.spawn(task.cmd, {
        cwd: task.cwd ?? defaultCwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const durationMs = Math.round(performance.now() - t0);
      return {
        name: task.name,
        exitCode,
        durationMs,
        output: [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n"),
      };
    }),
  );
}

async function main(): Promise<void> {
  const repoDir = resolve(import.meta.dir, "../..");
  const args = process.argv.slice(2);
  const mode: CheckMode = args.includes("--gate") || args.includes("--mode=gate") ? "gate" : "fast";
  const forceAll = args.includes("--all");
  const dryRun = args.includes("--dry-run");
  const withSmoke = args.includes("--with-smoke") || mode === "gate";
  const baseIdx = args.indexOf("--base");
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : undefined;

  const allTests = listAllTestFiles(repoDir);
  const changedFiles = forceAll ? ["package.json"] : detectGitChangedFiles(repoDir, baseRef);
  const cls = classifyChangedPaths(changedFiles);
  const testPlan = selectTestsForChanges(changedFiles, allTests, mode);

  console.log(
    `[check:changed] mode=${mode} files=${changedFiles.length} backend=${cls.backend} webapp=${cls.webapp} shared=${cls.shared} docsOnly=${cls.docsOnly}`,
  );

  if (!forceAll && (changedFiles.length === 0 || cls.docsOnly)) {
    console.log(`[check:changed] Skipped (${testPlan.reason}). Pass --all or --base <ref> to force checks.`);
    return;
  }

  const tasks: ParallelTaskSpec[] = [];
  if (cls.backend || cls.shared) {
    tasks.push({ name: "backend:typecheck", cmd: [process.execPath, "run", "typecheck"] });
  }
  if (cls.webapp || cls.shared) {
    tasks.push({ name: "webapp:typecheck", cmd: [process.execPath, "run", "web:typecheck"] });
  }
  if (testPlan.runAllTests) {
    tasks.push({ name: "tests:all", cmd: [process.execPath, "test"] });
  } else if (testPlan.testFiles.length > 0) {
    tasks.push({
      name: `tests:targeted(${testPlan.testFiles.length})`,
      cmd: [process.execPath, "test", ...testPlan.testFiles],
    });
  }
  if (withSmoke && (cls.backend || cls.shared)) {
    tasks.push({
      name: "smoke:fast",
      cmd: [process.execPath, "src/scripts/smoke-runtimes.ts", "--skip-quota"],
    });
  }

  console.log(`[check:changed] Test plan: ${testPlan.reason}`);
  console.log(`[check:changed] Parallel tasks (${tasks.length}): ${tasks.map((t) => t.name).join(", ")}`);
  if (dryRun) {
    if (!testPlan.runAllTests && testPlan.testFiles.length > 0) {
      console.log(`  Selected tests: ${testPlan.testFiles.join(", ")}`);
    }
    return;
  }

  const wallStart = performance.now();
  const results = await runTasksInParallel(tasks, repoDir);
  const wallMs = Math.round(performance.now() - wallStart);

  let failed = false;
  for (const r of results) {
    const mark = r.exitCode === 0 ? "PASS" : "FAIL";
    console.log(`  [${mark}] ${r.name.padEnd(24)} ${(r.durationMs / 1000).toFixed(2)}s`);
    if (r.exitCode !== 0) {
      failed = true;
      console.error(`\n--- ${r.name} output ---\n${r.output}\n`);
    }
  }
  console.log(`[check:changed] Completed in ${(wallMs / 1000).toFixed(2)}s wall time.`);
  if (failed) process.exit(1);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[check:changed] Fatal:", err);
    process.exit(1);
  });
}
