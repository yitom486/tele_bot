import { describe, expect, test } from "bun:test";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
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

  test("BotRepository persists available_commands_json and provides latest per-runtime fallback", () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);

    const s1 = repo.createSessionRecord({
      chatId: 100,
      threadId: 1,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws1",
      title: "S1",
    });
    expect(repo.getLatestAvailableCommandsByRuntime("antigravity-cli")).toBeNull();

    const serialized = JSON.stringify(SAMPLE_COMMANDS);
    const updated = repo.updateSessionRecord(s1.id, { availableCommandsJson: serialized });
    expect(updated?.availableCommandsJson).toBe(serialized);

    // A brand-new session of the same runtime can immediately reuse the runtime's cached commands
    const s2 = repo.createSessionRecord({
      chatId: 100,
      threadId: 2,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws2",
      title: "S2",
    });
    expect(s2.availableCommandsJson).toBeNull();
    expect(repo.getLatestAvailableCommandsByRuntime("antigravity-cli")).toBe(serialized);
    expect(repo.getLatestAvailableCommandsByRuntime("codex-acp")).toBeNull();

    db.close();
  });
});
