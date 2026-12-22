import { renderAsync } from "pele/lazy";
import { Streamdown, type MermaidErrorComponentProps } from "streamdown";
import { createPeleMermaidPlugin, createStreamdownMermaidConfig } from "@/lib/mermaid-config";

const plugins = { mermaid: createPeleMermaidPlugin(renderAsync) };
const controls = { mermaid: { copy: true, download: false, fullscreen: true, panZoom: true } };
const mermaid = {
  config: createStreamdownMermaidConfig(),
  errorComponent: ({ chart }: MermaidErrorComponentProps) => (
    <div className="space-y-2 p-3 text-xs text-muted-foreground">
      无法渲染此 Mermaid 图表，请检查语法。
      <pre className="overflow-auto">{chart}</pre>
    </div>
  ),
};

export default function WorkspaceDiagram({ source }: { source: string }) {
  // Keep the entire parsed code block inside a single fence, including literal backticks.
  const longest = source.match(/`+/g)?.reduce((n, run) => Math.max(n, run.length), 2) ?? 2;
  const fence = "`".repeat(longest + 1);
  return (
    <Streamdown mode="static" plugins={plugins} controls={controls} mermaid={mermaid}>
      {fence + "mermaid\n" + source + "\n" + fence}
    </Streamdown>
  );
}
