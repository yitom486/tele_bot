export function shouldCopyTerminalSelection(
  event: Pick<KeyboardEvent, "type" | "key" | "ctrlKey" | "metaKey" | "altKey">,
  hasSelection: boolean,
): boolean {
  return hasSelection && event.type === "keydown" && event.key.toLowerCase() === "c"
    && (event.ctrlKey || event.metaKey) && !event.altKey;
}

interface VisibleBuffer {
  viewportY: number;
  getLine(index: number): { isWrapped: boolean; translateToString(trim: boolean): string } | undefined;
}

// xterm soft wraps long URLs across physical rows. Preserve only real line breaks.
export function terminalScreenText(buffer: VisibleBuffer, rows: number): string {
  const lines: string[] = [];
  for (let index = buffer.viewportY; index < buffer.viewportY + rows; index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").trimEnd();
}

// Read parsed xterm rows so ANSI escapes and split WebSocket frames never enter the link.
export function latestTerminalLink(text: string): string | undefined {
  const links = text.match(/https?:\/\/[^\s<>"'\x00-\x1f]+/gi) ?? [];
  for (const link of links.reverse()) {
    try {
      const url = new URL(link);
      if (!url.username && !url.password) return link;
    } catch {
      // Ignore incomplete URLs while output is arriving.
    }
  }
}
