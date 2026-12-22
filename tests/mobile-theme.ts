import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseThemeToggle(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });

    // Emulate a light Telegram host that injects white --tg-theme-bg-color so we prove
    // manual Dark mode cleanly overrides host CSS variables and runs View Transition API.
    await page.addInitScript(() => {
      const state = {
        viewTransitionCalls: 0,
        clipPaths: [] as string[][],
        headerColors: [] as string[],
        bgColors: [] as string[],
        badgeAtSnapshot: null as { bg: string; transitionDuration: string } | null,
      };
      (window as unknown as { __themeTest?: typeof state }).__themeTest = state;

      Object.assign(window, {
        Telegram: {
          WebApp: {
            colorScheme: "light",
            themeParams: {
              bg_color: "#ffffff",
              text_color: "#111827",
              secondary_bg_color: "#f3f4f6",
            },
            ready() {},
            expand() {},
            disableVerticalSwipes() {},
            setHeaderColor(color: string) {
              state.headerColors.push(color);
            },
            setBackgroundColor(color: string) {
              state.bgColors.push(color);
            },
            onEvent() {},
            offEvent() {},
          },
        },
      });

      const origStart = document.startViewTransition?.bind(document);
      if (origStart) {
        document.startViewTransition = ((cb: () => void | Promise<void>) => {
          state.viewTransitionCalls += 1;
          return origStart(async () => {
            await cb();
            const badge = document.querySelector<HTMLElement>('header [data-slot="badge"]');
            if (badge) {
              const cs = getComputedStyle(badge);
              state.badgeAtSnapshot = {
                bg: cs.backgroundColor,
                transitionDuration: cs.transitionDuration,
              };
            }
          });
        }) as typeof document.startViewTransition;
      }

      const origAnimate = HTMLElement.prototype.animate;
      HTMLElement.prototype.animate = function (keyframes, options) {
        if (
          options &&
          typeof options === "object" &&
          "pseudoElement" in options &&
          options.pseudoElement === "::view-transition-new(root)" &&
          keyframes &&
          typeof keyframes === "object" &&
          "clipPath" in keyframes &&
          Array.isArray(keyframes.clipPath)
        ) {
          state.clipPaths.push(keyframes.clipPath.map(String));
        }
        return origAnimate.call(this, keyframes, options);
      };
    });

    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const darkToggle = page.getByRole("button", { name: "切换深色模式", exact: true });
    await darkToggle.waitFor();

    const before = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      mode: document.documentElement.dataset.themeMode,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(before.isDark, false);
    assert.equal(before.mode, "auto");
    assert.equal(before.bg, "rgb(255, 255, 255)");

    // Tap header toggle -> switches to forced Dark mode via View Transition API circular reveal.
    await darkToggle.tap();
    await page.getByRole("button", { name: "切换浅色模式", exact: true }).waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.themeTransition === undefined);

    const afterDark = await page.evaluate(() => {
      const t = (window as unknown as {
        __themeTest: {
          viewTransitionCalls: number;
          clipPaths: string[][];
          headerColors: string[];
          bgColors: string[];
          badgeAtSnapshot: { bg: string; transitionDuration: string } | null;
        };
      }).__themeTest;
      return {
        isDark: document.documentElement.classList.contains("dark"),
        mode: document.documentElement.dataset.themeMode,
        bg: getComputedStyle(document.body).backgroundColor,
        stored: window.localStorage.getItem("tele_bot:pref:theme:v1"),
        calls: t.viewTransitionCalls,
        clipPaths: t.clipPaths,
        lastBgColor: t.bgColors.at(-1),
        badgeAtSnapshot: t.badgeAtSnapshot,
      };
    });
    assert.equal(afterDark.isDark, true);
    assert.equal(afterDark.mode, "dark");
    assert.equal(afterDark.bg, "rgb(23, 33, 43)");
    assert.equal(afterDark.stored, "dark");
    assert.deepEqual(afterDark.badgeAtSnapshot, {
      bg: "rgb(36, 52, 71)",
      transitionDuration: "0s",
    });
    assert(afterDark.calls >= 1, "Expected document.startViewTransition to be invoked");
    assert(
      afterDark.clipPaths.length >= 1 &&
        afterDark.clipPaths[0]![0]!.startsWith("circle(0px at ") &&
        afterDark.clipPaths[0]![1]!.startsWith("circle("),
      `Expected circular clip-path View Transition animation, got ${JSON.stringify(afterDark.clipPaths)}`,
    );
    assert.equal(afterDark.lastBgColor, "#17212b");

    // Reload and confirm dark mode persists immediately from boot script without reverting to light host.
    await page.reload();
    await page.getByRole("button", { name: "切换浅色模式", exact: true }).waitFor();
    const afterReload = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      mode: document.documentElement.dataset.themeMode,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(afterReload.isDark, true);
    assert.equal(afterReload.mode, "dark");
    assert.equal(afterReload.bg, "rgb(23, 33, 43)");

    // Switch back to "跟随系统" in ControlsPanel -> returns to light host via View Transition API.
    await page.getByRole("button", { name: "控制", exact: true }).tap();
    await page.getByRole("radio", { name: "跟随系统" }).tap();
    await page.getByRole("button", { name: "切换深色模式", exact: true }).waitFor();
    const afterAuto = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      mode: document.documentElement.dataset.themeMode,
      bg: getComputedStyle(document.body).backgroundColor,
      stored: window.localStorage.getItem("tele_bot:pref:theme:v1"),
    }));
    assert.equal(afterAuto.isDark, false);
    assert.equal(afterAuto.mode, "auto");
    assert.equal(afterAuto.bg, "rgb(255, 255, 255)");
    assert.equal(afterAuto.stored, null);

    console.log("PASS mobile theme: View Transition circular reveal, Telegram variable override, persistence and auto restore");
  } finally {
    await h.dispose();
  }
}
