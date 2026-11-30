import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { initTelegramWebApp } from "./lib/telegram";
import "./index.css";

initTelegramWebApp();

// Recover once if a days-old open Mini App tab tries to lazy-load a pruned hashed chunk
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (event) => {
    const key = "tele_bot:preload_reloaded";
    try {
      const last = Number(window.sessionStorage.getItem(key) ?? "0");
      if (Date.now() - last > 30_000) {
        window.sessionStorage.setItem(key, String(Date.now()));
        event.preventDefault();
        window.location.reload();
      }
    } catch {
      // ignore sessionStorage restrictions
    }
  });
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
