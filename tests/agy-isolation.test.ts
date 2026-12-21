import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutableInPath } from "../src/acp/runtime-catalog";

test("default test environment blocks inherited and bare agy commands", () => {
  const guard = join(import.meta.dir, "fixtures", "host-guard");
  expect(process.env.AGY_PATH).toBe(join(guard, "disabled-agy"));
  expect(existsSync(process.env.AGY_PATH!)).toBe(false);
  expect(findExecutableInPath("agy")).toBe(join(guard, "agy"));
});

test("smoke only checks agy on explicit quota opt-in and stops at signed-out status", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tele-bot-smoke-"));
  try {
    const agy = join(tmp, "agy");
    const calls = join(tmp, "calls");
    writeFileSync(agy, `#!/bin/sh
echo "$*" >> "$HOME/calls"
echo "Not signed in." >&2
exit 1
`, { mode: 0o755 });
    const smoke = (...args: string[]) => {
      const result = Bun.spawnSync(
        [process.execPath, "--no-env-file", "src/scripts/smoke-runtimes.ts", ...args],
        { env: { HOME: tmp, PATH: tmp, AGY_PATH: agy }, timeout: 5000 },
      );
      expect(result.exitCode).toBe(0);
    };
    smoke();
    smoke("--with-quota", "--skip-quota");
    expect(existsSync(calls)).toBe(false);
    smoke("--with-quota");
    expect(readFileSync(calls, "utf8")).toBe("login --status\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
