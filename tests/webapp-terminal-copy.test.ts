import { expect, test } from "bun:test";
import { latestTerminalLink, shouldCopyTerminalSelection, terminalScreenText } from "../webapp/src/lib/terminal-copy";

test("Ctrl+C interrupts only without selection and Cmd+C copies selected text", () => {
  const key = { type: "keydown", key: "c", ctrlKey: true, altKey: false, metaKey: false };
  expect(shouldCopyTerminalSelection(key, false)).toBe(false);
  expect(shouldCopyTerminalSelection(key, true)).toBe(true);
  expect(shouldCopyTerminalSelection({ ...key, ctrlKey: false, metaKey: true }, true)).toBe(true);
  expect(shouldCopyTerminalSelection({ ...key, key: "d" }, true)).toBe(false);
});

test("screen extraction joins wrapped URLs but keeps actual newlines and excludes scrollback", () => {
  const lines = ["history", "https://example.test/?", "a=123&", "b=456", "", "Waiting"];
  const buffer = {
    viewportY: 1,
    getLine: (index: number) => ({
      isWrapped: index === 2 || index === 3,
      translateToString: () => lines[index]!,
    }),
  };
  expect(terminalScreenText(buffer, 5)).toBe("https://example.test/?a=123&b=456\n\nWaiting");
});

test("one click copies the latest complete OAuth link including encoded query parameters", () => {
  const url = "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fexample.test&state=" + "abc".repeat(180);
  const rows = url.match(/.{1,34}/g) ?? [];
  const text = terminalScreenText({
    viewportY: 0,
    getLine: (index) => ({ isWrapped: index > 0, translateToString: () => rows[index]! }),
  }, rows.length);
  expect(latestTerminalLink("https://example.test/help\n" + text + "\nWaiting")).toBe(url);
  expect(latestTerminalLink("No link")).toBeUndefined();
});
