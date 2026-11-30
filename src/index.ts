import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAppContainer } from "./bootstrap/container";
import { loadConfig } from "./config/loader";

function writePidFile(pidFile: string): void {
  try {
    mkdirSync(join(pidFile, ".."), { recursive: true });
    writeFileSync(pidFile, `${process.pid}\n`, "utf8");
  } catch (err) {
    console.warn("[tele_bot] Failed to write PID file:", err);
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
  const container = createAppContainer({ config });
  const pidFile = join(config.session.dataDir, "tele_bot.pid");
  writePidFile(pidFile);

  let draining = false;
  let forceStopping = false;

  const shutdown = async (signal: string, drainTimeoutMs: number) => {
    if (forceStopping) return;
    if (draining) {
      forceStopping = true;
      console.warn(`[tele_bot] Received ${signal} while draining, forcing immediate shutdown...`);
      await container.stop();
      removeOwnPidFile(pidFile);
      process.exit(0);
    }

    draining = true;
    const active = container.turnService.getActiveTurnCount();
    console.info(
      `[tele_bot] Received ${signal}, draining ${active} active turn(s) (timeout=${drainTimeoutMs}ms)...`,
    );
    const res = await container.gracefulStop({ drainTimeoutMs });
    if (!res.drained) {
      console.warn(`[tele_bot] Drain timed out with ${res.remainingTurns} remaining turn(s).`);
    }
    removeOwnPidFile(pidFile);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT", 10_000));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 10_000));
  process.on("SIGUSR2", () => {
    const drainMs = Number(process.env.TELE_BOT_DRAIN_TIMEOUT_MS || 120_000);
    void shutdown("SIGUSR2", Number.isFinite(drainMs) && drainMs > 0 ? drainMs : 120_000);
  });

  await container.start();
}

main().catch((err) => {
  console.error("[tele_bot] Fatal error:", err);
  process.exit(1);
});
