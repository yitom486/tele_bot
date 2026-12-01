import type { AvailableCommandDto } from "@shared/contracts";

export interface ParsedSlashQuery {
  query: string;
  rawToken: string;
}

/**
 * Extracts an active leading slash command token (e.g. `"/"` or `"/comp"`)
 * while the user is still typing the command name before any whitespace.
 * Returns `null` once the user types a space (arguments) or non-slash text.
 */
export function parseSlashQuery(text: string): ParsedSlashQuery | null {
  const match = text.match(/^\/([^\s]*)$/);
  if (!match) return null;
  return {
    query: match[1] ?? "",
    rawToken: text,
  };
}

/**
 * Filters and ranks ACP-advertised slash commands by exact name, prefix name,
 * substring name, and finally description match.
 */
export function filterSlashCommands(
  commands: readonly AvailableCommandDto[],
  query: string,
): AvailableCommandDto[] {
  if (commands.length === 0) return [];
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...commands];

  const scored: Array<{ cmd: AvailableCommandDto; rank: number; idx: number }> = [];
  commands.forEach((cmd, idx) => {
    const name = cmd.name.replace(/^\/+/, "").toLowerCase();
    const desc = (cmd.description ?? "").toLowerCase();
    if (name === normalizedQuery) {
      scored.push({ cmd, rank: 0, idx });
    } else if (name.startsWith(normalizedQuery)) {
      scored.push({ cmd, rank: 1, idx });
    } else if (name.includes(normalizedQuery)) {
      scored.push({ cmd, rank: 2, idx });
    } else if (desc.includes(normalizedQuery)) {
      scored.push({ cmd, rank: 3, idx });
    }
  });

  scored.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  return scored.map((s) => s.cmd);
}

export function formatSelectedSlashCommand(cmd: AvailableCommandDto): string {
  const cleanName = cmd.name.replace(/^\/+/, "");
  return `/${cleanName} `;
}
