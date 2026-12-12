import { normalizeStreamdownMarkdown } from "./markdown-preprocess";

/**
 * Converts Markdown into clean, readable plain text suitable for pasting into
 * WeChat, Telegram, email, or plain-text notes without raw Markdown syntax noise.
 */
export function markdownToPlainText(markdown: string, workspaceRoot?: string): string {
  if (!markdown) return "";

  // First normalize local file:// / POSIX links and LaTeX delimiters
  const preprocessed = normalizeStreamdownMarkdown(markdown, workspaceRoot);
  const lines = preprocessed.split(/\r?\n/);
  const out: string[] = [];

  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      // Drop fence delimiter line, keep the code body inside
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Drop horizontal rules & markdown table separator rows (`| :--- | :---: |`)
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      continue;
    }
    if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line)) {
      continue;
    }

    let text = line;

    // Convert markdown table rows into cleanly spaced columns
    if (/^\s*\|.*\|\s*$/.test(text)) {
      const cells = text
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => stripInlineMarkdown(c.trim()));
      out.push(cells.join(" | "));
      continue;
    }

    // Strip blockquote prefixes (`> > text` -> `text`)
    text = text.replace(/^\s*(?:>\s?)+/, "");

    // Strip ATX heading markers (`### Heading` -> `Heading`)
    text = text.replace(/^\s*#{1,6}\s+/, "");

    // Normalize unordered list bullets (`- item` / `* item` -> `• item`)
    text = text.replace(/^(\s*)[-*+]\s+\[([ xX])\]\s+/, (_m, indent: string, check: string) =>
      `${indent}${check.toLowerCase() === "x" ? "☑" : "☐"} `,
    );
    text = text.replace(/^(\s*)[-*+]\s+/, "$1• ");

    out.push(stripInlineMarkdown(text));
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripInlineMarkdown(line: string): string {
  let s = line;
  // Images: ![alt](url) -> alt
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1");
  // Links: [label](url) -> label (url) if label differs from url, else label
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel) return url;
    if (cleanLabel === url) return cleanLabel;
    return `${cleanLabel} (${url})`;
  });
  // Inline code spans: `code` -> code
  s = s.replace(/`([^`\n]+)`/g, "$1");
  // Bold / italic / strikethrough
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1");
  s = s.replace(/___([^_\n]+)___/g, "$1");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  s = s.replace(/__([^_\n]+)__/g, "$1");
  s = s.replace(/~~([^~\n]+)~~/g, "$1");
  s = s.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1");
  s = s.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  // Strip simple HTML tags left in text
  s = s.replace(/<\/?(?:br|p|div|span|strong|em|b|i|u|code|pre|details|summary)[^>]*>/gi, "");
  // Unescape common markdown backslash escapes
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
  return s;
}

/**
 * Copies text to clipboard with an automatic textarea fallback for mobile WebViews
 * where `navigator.clipboard.writeText` may reject outside strict HTTPS user gestures.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  const focused = document.activeElement;
  try {
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    const parent = focused?.closest('[role="dialog"]') ?? document.body;
    parent.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

/**
 * Reads clipboard text for one-tap OAuth authorization-code relay.
 * Returns null when the WebView/browser denies clipboard access, so callers
 * can fall back to a manual long-press paste.
 */
export async function readTextFromClipboard(): Promise<string | null> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return null;
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}
