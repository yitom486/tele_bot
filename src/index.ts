import { createAppContainer } from "./bootstrap/container";
import { loadConfig } from "./config/loader";

async function main(): Promise<void> {
  const config = loadConfig();
  const container = createAppContainer({ config });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[tele_bot] Received ${signal}, shutting down cleanly...`);
    await container.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await container.start();
}

main().catch((err) => {
  console.error("[tele_bot] Fatal error:", err);
  process.exit(1);
});
