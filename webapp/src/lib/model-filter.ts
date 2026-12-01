export interface ModelPickerOption {
  value: string;
  name: string;
  description?: string;
}

/**
 * Multi-token case-insensitive substring filter for model pickers.
 * Example: query "codex 6.2" matches "6.2 Sol · Codex".
 */
export function filterModelOptions<T extends ModelPickerOption>(
  options: readonly T[],
  rawQuery: string,
): T[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...options];

  return options.filter((opt) => {
    const haystack = `${opt.name} ${opt.value} ${opt.description ?? ""}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
