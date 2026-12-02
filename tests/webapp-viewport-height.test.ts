import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  APP_VIEWPORT_HEIGHT_VAR,
  applyAppViewportHeight,
  resolveAppViewportHeight,
} from "../webapp/src/lib/viewport";

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe("resolveAppViewportHeight", () => {
  test("ignores Android Telegram ~70px transient height when window is expanded", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 706,
        tgViewportStableHeight: 70,
        tgViewportHeight: 70,
        tgIsExpanded: true,
        tgIsFullscreen: false,
      }),
    ).toBe(706);
  });

  test("returns null during minimized ~70px capsule so CSS falls back to 100dvh", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 70,
        tgViewportStableHeight: 70,
        tgViewportHeight: 70,
      }),
    ).toBeNull();
  });

  test("ignores stale pre-expand Telegram height when expanded/fullscreen is active", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 706,
        tgViewportStableHeight: 300,
        tgViewportHeight: 300,
        tgIsExpanded: true,
        tgIsFullscreen: false,
      }),
    ).toBe(706);
  });

  test("falls back to usable live viewportHeight when viewportStableHeight is stale ~70px", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 706,
        tgViewportStableHeight: 70,
        tgViewportHeight: 680,
        tgIsExpanded: false,
        tgIsFullscreen: false,
      }),
    ).toBe(680);
  });

  test("clamps Android fullscreen viewportStableHeight exceeding window.innerHeight", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 790,
        tgViewportStableHeight: 840,
        tgViewportHeight: 840,
        tgIsExpanded: true,
        tgIsFullscreen: true,
      }),
    ).toBe(790);
  });

  test("preserves intentional iOS half-sheet height when not expanded or fullscreen", () => {
    expect(
      resolveAppViewportHeight({
        windowInnerHeight: 800,
        tgViewportStableHeight: 420,
        tgViewportHeight: 420,
        tgIsExpanded: false,
        tgIsFullscreen: false,
      }),
    ).toBe(420);
  });
});

describe("applyAppViewportHeight & decoupling invariants", () => {
  test("sets or removes --app-viewport-height cleanly", () => {
    const props = new Map<string, string>();
    const fakeRoot = {
      style: {
        setProperty: (name: string, value: string) => props.set(name, value),
        removeProperty: (name: string) => {
          const prev = props.get(name) ?? "";
          props.delete(name);
          return prev;
        },
      },
    } as unknown as HTMLElement;

    applyAppViewportHeight(706, fakeRoot);
    expect(props.get(APP_VIEWPORT_HEIGHT_VAR)).toBe("706px");

    applyAppViewportHeight(null, fakeRoot);
    expect(props.has(APP_VIEWPORT_HEIGHT_VAR)).toBe(false);
  });

  test("wires --app-viewport-height across consumers and removes --tg-viewport-stable-height references", () => {
    const rootDir = resolve(import.meta.dir, "..");
    const appSrc = readFileSync(resolve(rootDir, "webapp/src/App.tsx"), "utf8");
    const previewSrc = readFileSync(
      resolve(rootDir, "webapp/src/components/workspace/WorkspaceFilePreview.tsx"),
      "utf8",
    );
    const telegramSrc = readFileSync(resolve(rootDir, "webapp/src/lib/telegram.ts"), "utf8");
    const platformSrc = readFileSync(resolve(rootDir, "webapp/src/lib/platform.ts"), "utf8");
    const viewportSrc = readFileSync(resolve(rootDir, "webapp/src/lib/viewport.ts"), "utf8");

    expect(appSrc).toContain("--app-viewport-height");
    expect(previewSrc).toContain("--app-viewport-height");
    expect(viewportSrc).toContain("--app-viewport-height");
    expect(telegramSrc).toContain("resolveAppViewportHeight");
    expect(platformSrc).toContain("resolveAppViewportHeight");

    const allFiles = collectSourceFiles(resolve(rootDir, "webapp/src"));
    const offenders = allFiles.filter((file) =>
      readFileSync(file, "utf8").includes("--tg-viewport-stable-height"),
    );
    expect(offenders).toEqual([]);
  });
});
