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
 * Shared Mermaid security & layout configuration passed to `<Streamdown mermaid={...}>`.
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

export const PELE_THEME_CSS_VARS: Record<"dark" | "light", Record<string, string>> = {
  dark: {
    "--pele-bg": "#17212b",
    "--pele-fg": "#e6edf3",
    "--pele-fg-on-light": "#1f2328",
    "--pele-fg-on-dark": "#ffffff",
    "--pele-muted": "#8b949e",
    "--pele-line": "#7d8fa3",
    "--pele-surface": "#22303e",
    "--pele-surface-alt": "#1c2834",
    "--pele-border": "#4a6178",
    "--pele-accent": "#58a6ff",
    "--pele-critical": "#f85149",
    "--pele-radius": "6px",
  },
  light: {
    "--pele-bg": "#ffffff",
    "--pele-fg": "#1f2328",
    "--pele-fg-on-light": "#1f2328",
    "--pele-fg-on-dark": "#ffffff",
    "--pele-muted": "#656d76",
    "--pele-line": "#334155",
    "--pele-surface": "#f6f8fa",
    "--pele-surface-alt": "#eaeef2",
    "--pele-border": "#94a3b8",
    "--pele-accent": "#2563eb",
    "--pele-critical": "#dc2626",
    "--pele-radius": "6px",
  },
};

export function formatPeleCssVars(theme: "dark" | "light"): string {
  return Object.entries(PELE_THEME_CSS_VARS[theme])
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
}

/**
 * Streamdown DiagramPlugin adapter backed by `obsidianmd/pele` (`pele/lazy`) with links/images disabled.
 */
export function createPeleMermaidPlugin(
  renderAsync: (
    source: string,
    options?: {
      links?: boolean;
      images?: boolean;
      responsive?: boolean;
      fontFamily?: string;
      fontFamilyMono?: string;
    },
  ) => Promise<{ svg: string }>,
) {
  let currentConfig: Record<string, unknown> = {};
  return {
    name: "mermaid" as const,
    type: "diagram" as const,
    language: "mermaid",
    getMermaid(config?: Record<string, unknown>) {
      if (config) currentConfig = config;
      return {
        initialize(nextConfig: Record<string, unknown>) {
          currentConfig = nextConfig;
        },
        async render(_id: string, source: string) {
          const cfgFont =
            typeof currentConfig.fontFamily === "string" && currentConfig.fontFamily.trim()
              ? currentConfig.fontFamily.trim()
              : undefined;
          const fontFamily =
            cfgFont ??
            (typeof window !== "undefined" && typeof document !== "undefined"
              ? window.getComputedStyle(document.body).fontFamily || undefined
              : undefined);
          const { svg } = await renderAsync(source, {
            links: false,
            images: false,
            responsive: true,
            ...(fontFamily ? { fontFamily } : {}),
          });
          return { svg };
        },
      };
    },
  };
}
