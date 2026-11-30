export interface StreamdownMermaidConfig {
  theme?: "dark" | "default";
  securityLevel: "strict";
  suppressErrorRendering: boolean;
  flowchart: {
    htmlLabels: boolean;
    useMaxWidth: boolean;
  };
}

/**
 * Shared Mermaid security & layout configuration for both plugin initialization
 * and per-render `<Streamdown mermaid={...}>` options.
 */
export function createStreamdownMermaidConfig(
  theme?: "dark" | "default",
): StreamdownMermaidConfig {
  return {
    ...(theme ? { theme } : {}),
    securityLevel: "strict",
    suppressErrorRendering: true,
    flowchart: { htmlLabels: true, useMaxWidth: true },
  };
}
