import { describe, expect, test } from "bun:test";
import { filterModelOptions } from "../webapp/src/lib/model-filter";

describe("filterModelOptions", () => {
  const models = [
    { value: "codex/6.2-sol", name: "6.2 Sol · Codex" },
    { value: "codex/6.2-astra", name: "6.2 Astra · Codex" },
    { value: "opencode/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 100k · OpenCode" },
    { value: "opencode/claude-haiku-5.5", name: "Claude Haiku 5.5 · OpenCode", description: "Fast tier" },
  ];

  test("returns all options when query is blank", () => {
    expect(filterModelOptions(models, "   ")).toHaveLength(4);
  });

  test("matches multi-token case-insensitive queries across name, value, and description", () => {
    expect(filterModelOptions(models, "codex 6.2").map((m) => m.value)).toEqual([
      "codex/6.2-sol",
      "codex/6.2-astra",
    ]);
    expect(filterModelOptions(models, "sol 6.2").map((m) => m.value)).toEqual(["codex/6.2-sol"]);
    expect(filterModelOptions(models, "deepseek 100k").map((m) => m.value)).toEqual([
      "opencode/deepseek-v4.1-flash",
    ]);
    expect(filterModelOptions(models, "fast haiku").map((m) => m.value)).toEqual([
      "opencode/claude-haiku-5.5",
    ]);
    expect(filterModelOptions(models, "nonexistent")).toEqual([]);
  });
});
