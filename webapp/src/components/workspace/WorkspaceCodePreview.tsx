import { memo, useEffect, useMemo, useState, type CSSProperties } from "react";
import type { HighlightOptions, HighlightResult } from "@streamdown/code";
import { cn } from "@/lib/utils";

const MAX_HIGHLIGHT_CHARS = 64_000;
const MAX_NUMBERED_LINES = 3_000;

export const WorkspaceCodePreview = memo(function WorkspaceCodePreview({
  content,
  language,
  wrap = false,
}: {
  content: string;
  language: string;
  wrap?: boolean;
}) {
  const lines = useMemo(() => content.split(/\r\n|\n|\r/), [content]);
  const [highlighted, setHighlighted] = useState<{
    content: string;
    language: string;
    result: HighlightResult;
  } | null>(null);

  useEffect(() => {
    if (!content || language === "plaintext" || content.length > MAX_HIGHLIGHT_CHARS || lines.length > MAX_NUMBERED_LINES) {
      return;
    }
    let active = true;
    void import("@streamdown/code").then(({ code }) => {
      const lang = language as HighlightOptions["language"];
      if (!active || !code.supportsLanguage(lang)) return;
      const save = (result: HighlightResult) => {
        if (active) setHighlighted({ content, language, result });
      };
      const result = code.highlight({ code: content, language: lang, themes: code.getThemes() }, save);
      if (result) save(result);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [content, language, lines.length]);

  const tokens = highlighted?.content === content && highlighted.language === language
    ? highlighted.result.tokens
    : undefined;
  const textLayout = wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre";

  return (
    <pre className={cn("m-0 min-w-0 px-3 py-2 font-mono text-xs leading-5 [tab-size:4]", !wrap && "w-max min-w-full")}>
      <code className={textLayout}>
        {lines.length > MAX_NUMBERED_LINES ? content : lines.map((line, index) => (
          <span key={index} className="grid grid-cols-[3ch_1fr] gap-2">
            <span aria-hidden="true" className="select-none text-right text-muted-foreground tabular-nums">
              {index + 1}
            </span>
            <span className="min-w-0">
              {tokens?.[index]?.map((token, tokenIndex) => {
                const style = token.htmlStyle;
                const light = typeof style === "object" ? style.color ?? token.color : token.color;
                const dark = typeof style === "object" ? style["--shiki-dark"] : undefined;
                return (
                  <span key={tokenIndex}
                    className="text-[color:var(--token-light)] dark:text-[color:var(--token-dark,var(--token-light))]"
                    style={{ "--token-light": light, "--token-dark": dark } as CSSProperties}
                  >
                    {token.content}
                  </span>
                );
              }) ?? line}
            </span>
          </span>
        ))}
      </code>
    </pre>
  );
});
