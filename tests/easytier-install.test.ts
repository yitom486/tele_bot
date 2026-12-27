import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { easyTierRelease, installEasyTier } from "../src/scripts/easytier";

test("only the supported Linux EasyTier packages are selectable", () => {
  expect(easyTierRelease("linux", "arm64").url).toContain("linux-aarch64-");
  expect(easyTierRelease("linux", "x64").url).toContain("linux-x86_64-");
  expect(() => easyTierRelease("linux", "ia32")).toThrow();
  expect(() => easyTierRelease("darwin", "arm64")).toThrow();
});

test("offline install rejects bad archives and leaves existing files alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tele-easytier-test-"));
  try {
    const release = easyTierRelease("linux", "x64");
    const archive = join(dir, "broken.zip");
    const target = join(dir, "optional");
    writeFileSync(archive, "not a release");
    await expect(installEasyTier(release, target, archive)).rejects.toThrow("校验");
    expect(existsSync(target)).toBe(false);
    mkdirSync(target);
    const existing = join(target, "easytier-core");
    writeFileSync(existing, "user data");
    await expect(installEasyTier(release, target, archive)).rejects.toThrow("已有");
    expect(readFileSync(existing, "utf8")).toBe("user data");
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
