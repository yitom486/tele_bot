import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config/loader";
import { AcpWorkerServer } from "./acp-worker-server";

function writePidFile(pidFile: string): void {
  try {
    mkdirSync(join(pidFile, ".."), { recursive: true });
    writeFileSync(pidFile, `${process.pid}\n`, "utf8");
  } catch (err) {
    console.warn("[acp-worker] Failed to write PID file:", err);
  }
}

function removeOwnPidFile(pidFile: string): void {
  try {
    if (!existsSync(pidFile)) return;
    const current = readFileSync(pidFile, "utf8").trim();
    if (current === String(process.pid)) {
      unlinkSync(pidFile);
    }
  } catch {
    // ignore cleanup error
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const worker = new AcpWorkerServer({ config });
  const pidFile = join(config.session.dataDir, "acp-worker.pid");
  writePidFile(pidFile);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    const active = worker.getActiveTurnCount();
    console.info(`[acp-worker] Received ${signal} (activeTurns=${active}), shutting down...`);
    await worker.stop();
    removeOwnPidFile(pidFile);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await worker.start();
  console.info(
    `[acp-worker] Listening on ${worker.socketPath} (pid=${process.pid}, defaultRuntime=${config.runtimes.defaultRuntime})`,
  );
}

main().catch((err) => {
  console.error("[acp-worker] Fatal error:", err);
  process.exit(1);
});
