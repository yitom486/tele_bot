import { expect, test } from "bun:test";
import { parseAppVersion } from "../webapp/src/lib/app-version";

test("only exact build fingerprints can trigger a Mini App update", () => {
  expect(parseAppVersion("1234abcdef567890")).toBe("1234abcdef567890");
  for (const invalid of [null, undefined, 1234, "1234", "<html>", "1234abcdef567890/", "1234abcdef567890\n"]) {
    expect(parseAppVersion(invalid)).toBeNull();
  }
});
