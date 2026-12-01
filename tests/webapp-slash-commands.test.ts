import { describe, expect, test } from "bun:test";
import {
  filterSlashCommands,
  formatSelectedSlashCommand,
  parseSlashQuery,
} from "../webapp/src/lib/slash-commands";
import type { AvailableCommandDto } from "@shared/contracts";

const SAMPLE_COMMANDS: AvailableCommandDto[] = [
  { name: "compact", description: "Compress conversation context" },
  { name: "plan", description: "Create a step-by-step plan", input: { hint: "<goal>" } },
  { name: "grill-me", description: "Interactive plan review" },
  { name: "review-code", description: "Audit code changes and plan follow-ups" },
];

describe("Mini App slash command autocomplete helpers", () => {
  test("parseSlashQuery matches only leading slash tokens without whitespace", () => {
    expect(parseSlashQuery("/")).toEqual({ query: "", rawToken: "/" });
    expect(parseSlashQuery("/pl")).toEqual({ query: "pl", rawToken: "/pl" });
    expect(parseSlashQuery("/plan")).toEqual({ query: "plan", rawToken: "/plan" });

    expect(parseSlashQuery("")).toBeNull();
    expect(parseSlashQuery("hello /plan")).toBeNull();
    expect(parseSlashQuery("/plan ")).toBeNull();
    expect(parseSlashQuery("/plan build feature")).toBeNull();
    expect(parseSlashQuery("/plan\nnext line")).toBeNull();
  });

  test("filterSlashCommands ranks exact, prefix, name substring, then description", () => {
    expect(filterSlashCommands(SAMPLE_COMMANDS, "").map((c) => c.name)).toEqual([
      "compact",
      "plan",
      "grill-me",
      "review-code",
    ]);

    expect(filterSlashCommands(SAMPLE_COMMANDS, "plan").map((c) => c.name)).toEqual([
      "plan",
      "grill-me",
      "review-code",
    ]);

    expect(filterSlashCommands(SAMPLE_COMMANDS, "CODE").map((c) => c.name)).toEqual([
      "review-code",
    ]);

    expect(filterSlashCommands(SAMPLE_COMMANDS, "nonexistent")).toEqual([]);
  });

  test("formatSelectedSlashCommand normalizes leading slashes and appends a space", () => {
    expect(formatSelectedSlashCommand({ name: "compact", description: "" })).toBe("/compact ");
    expect(formatSelectedSlashCommand({ name: "/plan", description: "" })).toBe("/plan ");
  });
});
