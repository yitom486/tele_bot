/** Output references are presentation hints, never authority to read a file. */
export interface FileCitation {
  path: string;
  fileName: string;
  purpose?: string;
}

export function fileCitationLabel({ fileName }: FileCitation): string {
  // Keep the label inside one literal code span, even for Markdown in filenames.
  return "📎 `" + fileName.replaceAll("`", "ʼ") + "`";
}

function localCitation(path: string, purpose?: string): FileCitation | null {
  if (/^file:\/\/\//i.test(path)) {
    try {
      path = decodeURIComponent(path.slice("file://".length));
    } catch {
      return null;
    }
  }
  if (!path || path.length > 4096 || path !== path.trim() ||
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(path) ||
      (/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(path) && !/^[a-z]:[/\\]/i.test(path))) return null;
  path = path.replaceAll("\\", "/");
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  if (!fileName || fileName === "." || fileName === "..") return null;
  return { path, fileName, purpose };
}

/** Parse the quoted attributes, including spaces and literal braces inside a filename. */
function readCitation(text: string, start: number) {
  const attribute = /\s*([\w-]+)\s*=\s*(?:"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)')/y;
  const close = /\s*\}/y;
  const fields = new Map<string, string>();
  let valid = true;
  let pos = start;
  while (pos - start <= 8192) {
    close.lastIndex = pos;
    if (close.test(text)) {
      const file = valid ? localCitation(fields.get("path") ?? "", fields.get("purpose")) : null;
      return { end: close.lastIndex, file };
    }
    attribute.lastIndex = pos;
    const match = attribute.exec(text);
    if (!match) break;
    if (fields.has(match[1])) valid = false;
    fields.set(match[1], (match[2] ?? match[3]).replace(/\\(["'\\])/g, "$1"));
    pos = attribute.lastIndex;
  }

  // Deltas can stop inside a quoted path, even right after a literal '}' in a directory.
  // Skip whitespace before the unfinished field but keep unrelated subsequent lines.
  const whitespace = /\s*/y;
  whitespace.lastIndex = pos;
  whitespace.test(text);
  let end = whitespace.lastIndex;
  if (text.slice(pos, end).includes("\n") && end < text.length && !/^[\w-]+(?:\s*=|$)/.test(text.slice(end))) {
    return { end: pos, file: null };
  }
  let quote = "";
  while (end < text.length && text[end] !== "\n") {
    const char = text[end++];
    if (quote) {
      if (char === "\\" && end < text.length && text[end] !== "\n") end++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "}") break;
  }
  return { end, file: null };
}

/**
 * Process Codex directives before truncation or Markdown parsing. Ordinary code samples
 * (including double-backtick spans) stay literal. A replacement cannot trigger a second pass.
 */
export function formatFileCitations(
  text: string,
  render: (file: FileCitation) => string = fileCitationLabel,
  streaming = false,
): string {
  if (!text.includes(":codex-")) return text;
  const tokens = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[^\n]*|`+|::?codex-file-citation[ \t]*\{/gm;
  let result = "";
  let offset = 0;
  let fence = "";
  let inline = "";
  let previous = 0;
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    if (inline && text.slice(previous, match.index).includes("\n")) inline = "";
    previous = tokens.lastIndex;
    const marker = match[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && match[0].trimEnd().endsWith(marker)) fence = "";
      continue;
    }
    if (fence) continue;
    if (match[0][0] === "`") {
      if (!inline) inline = match[0];
      else if (match[0] === inline) inline = "";
      continue;
    }
    if (inline) continue;
    const { end, file } = readCitation(text, tokens.lastIndex);
    result += text.slice(offset, match.index);
    result += file ? render(file) : streaming && end === text.length ? "📎 正在接收附件…" : "📎 附件引用无效";
    offset = end;
    tokens.lastIndex = end;
  }
  const tail = text.slice(offset);
  return result + (streaming && !fence && !inline
    ? tail.replace(/::?codex-[\w-]*$/, (part) =>
        ":codex-file-citation".startsWith(part.replace(/^::/, ":")) ? "📎 正在接收附件…" : part)
    : tail);
}
