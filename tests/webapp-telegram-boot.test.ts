import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  detectDarkFromBgHex,
  isInsideTelegramWebApp,
} from "../webapp/src/lib/telegram";

describe("Mini App non-blocking boot & Telegram theme detection", () => {
  test("detectDarkFromBgHex evaluates luminance cleanly", () => {
    expect(detectDarkFromBgHex("#17212b")).toBe(true);
    expect(detectDarkFromBgHex("18222d")).toBe(true);
    expect(detectDarkFromBgHex("#ffffff")).toBe(false);
    expect(detectDarkFromBgHex("#f4f4f5")).toBe(false);
    expect(detectDarkFromBgHex("")).toBeNull();
    expect(detectDarkFromBgHex("#xyz")).toBeNull();
  });

  test("isInsideTelegramWebApp detects Telegram hash params before async SDK loads", () => {
    expect(
      isInsideTelegramWebApp({
        location: { hash: "#tgWebAppData=user%3D123&tgWebAppVersion=8.0" },
      }),
    ).toBe(true);

    expect(
      isInsideTelegramWebApp({
        location: { hash: "#tgWebAppPlatform=android" },
      }),
    ).toBe(true);

    expect(
      isInsideTelegramWebApp({
        Telegram: { WebApp: { platform: "tdesktop" } },
        location: { hash: "" },
      }),
    ).toBe(true);

    expect(
      isInsideTelegramWebApp({
        Telegram: { WebApp: { platform: "unknown", initData: "" } },
        location: { hash: "" },
      }),
    ).toBe(false);

    expect(
      isInsideTelegramWebApp({
        location: { hash: "" },
      }),
    ).toBe(false);
  });

  test("webapp/index.html loads Telegram SDK async, retains early bootstrap, and renders boot skeleton", () => {
    const html = readFileSync(resolve(process.cwd(), "webapp/index.html"), "utf8");
    expect(html).toContain(
      '<script id="tele-bot-tg-sdk" async src="https://telegram.org/js/telegram-web-app.js"></script>',
    );
    expect(html).not.toContain('defer src="https://telegram.org/js/telegram-web-app.js"');
    expect(html).toContain("window.__teleBotEarlyBootstrap");
    expect(html).toContain("tgWebAppThemeParams");
    expect(html).toContain("正在加载工作台…");
  });
});
