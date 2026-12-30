import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "pdf-preview-assets",
      apply: "build",
      generateBundle() {
        const root = resolve(__dirname, "node_modules/pdfjs-dist");
        const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
        for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
          for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
            if (!entry.isFile() || entry.name.startsWith("quickjs-")) continue;
            this.emitFile({
              type: "asset",
              fileName: `assets/pdfjs-${version}/${dir}/${entry.name}`,
              source: readFileSync(resolve(root, dir, entry.name)),
            });
          }
        }
      },
    },
    {
      name: "tele-bot-release",
      apply: "build",
      enforce: "post",
      generateBundle(_, bundle) {
        // Final HTML includes Vite's content-hashed JS and CSS URLs.
        const page = bundle["index.html"];
        if (page?.type !== "asset" || typeof page.source !== "string" || !page.source.includes("</head>")) {
          this.error("Missing built index.html for Mini App version check");
        }
        const version = createHash("sha256").update(page.source).digest("hex").slice(0, 16);
        page.source = page.source.replace("</head>", `<meta name="tele-bot-version" content="${version}"></head>`);
        this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ version }) });
      },
    },
  ],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
      "@shared": resolve(__dirname, "../src/shared"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8788",
      "/ws": {
        target: "ws://127.0.0.1:8788",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/react-dom/") || id.includes("/node_modules/react/") || id.includes("/node_modules/scheduler/")) {
            return "vendor-react";
          }
          if (id.includes("/node_modules/@assistant-ui/")) {
            return "vendor-assistant-ui";
          }
          if (id.includes("/node_modules/@base-ui/")) {
            return "vendor-base-ui";
          }
          if (id.includes("/node_modules/@tanstack/") || id.includes("/node_modules/zustand")) {
            return "vendor-state";
          }
          if (id.includes("/node_modules/motion/") || id.includes("/node_modules/framer-motion/")) {
            return "vendor-motion";
          }
          return undefined;
        },
      },
    },
  },
});
