import { describe, expect, test } from "bun:test";
import { detectDarkFromBgHex, isThemePreference, resolveThemeIsDark } from "../webapp/src/lib/theme";

describe("theme preference resolution", () => {
  test("explicit dark and light preferences always override host colorScheme and bg_color", () => {
    expect(
      resolveThemeIsDark({
        preference: "dark",
        tgBgHex: "#ffffff",
        tgColorScheme: "light",
        prefersLightMedia: true,
      }),
    ).toBe(true);

    expect(
      resolveThemeIsDark({
        preference: "light",
        tgBgHex: "#17212b",
        tgColorScheme: "dark",
        prefersLightMedia: false,
      }),
    ).toBe(false);
  });

  test("auto mode follows Telegram bg_color luma first, then colorScheme, then OS media", () => {
    expect(resolveThemeIsDark({ preference: "auto", tgBgHex: "#ffffff", tgColorScheme: "dark" })).toBe(false);
    expect(resolveThemeIsDark({ preference: "auto", tgBgHex: "#17212b", tgColorScheme: "light" })).toBe(true);
    expect(resolveThemeIsDark({ preference: "auto", tgColorScheme: "light" })).toBe(false);
    expect(resolveThemeIsDark({ preference: "auto", tgColorScheme: "dark" })).toBe(true);
    expect(resolveThemeIsDark({ preference: "auto", prefersLightMedia: true })).toBe(false);
    expect(resolveThemeIsDark({ preference: "auto", prefersLightMedia: false })).toBe(true);
  });

  test("validates stored preference strings and hex luminance safely", () => {
    expect(isThemePreference("auto")).toBe(true);
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("sepia")).toBe(false);
    expect(detectDarkFromBgHex("#000000")).toBe(true);
    expect(detectDarkFromBgHex("#fafafa")).toBe(false);
    expect(detectDarkFromBgHex("invalid")).toBeNull();
  });
});
