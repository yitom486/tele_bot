import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
          if (
            id.includes("/node_modules/streamdown/") ||
            id.includes("/node_modules/@streamdown/cjk/")
          ) {
            return "vendor-markdown";
          }
          return undefined;
        },
      },
    },
  },
});
