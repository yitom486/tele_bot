import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../config/loader";

function resolvePidFile(): string {
  try {
    const config = loadConfig();
    return join(config.session.dataDir, "tele_bot.pid");
  } catch {
    return resolve(process.cwd(), "data", "tele_bot.pid");
  }
}

function isUserServiceActive(): boolean {
  try {
    const proc = Bun.spawnSync(["systemctl", "--user", "is-active", "tele-bot.service"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.exitCode === 0 && proc.stdout.toString().trim() === "active";
  } catch {
    return false;
  }
}

const allowUnsupervised = process.argv.includes("--allow-unsupervised");
const serviceActive = isUserServiceActive();

if (!serviceActive && !allowUnsupervised) {
  console.error(
    "[tele_bot] tele-bot.service is not active under systemd --user. " +
      "Refusing to send SIGUSR2 without a supervisor to restart the process " +
      "(pass --allow-unsupervised if running under another auto-restarting supervisor).",
  );
  process.exit(1);
}

const pidFile = resolvePidFile();
if (!existsSync(pidFile)) {
  console.error(
    `[tele_bot] PID file not found at ${pidFile}. ` +
      "The running service may be from an older version prior to SIGUSR2 drain support; " +
      "run `systemctl --user restart tele-bot.service` once to enable painless reloads.",
  );
  process.exit(1);
}

const rawPid = readFileSync(pidFile, "utf8").trim();
const pid = Number(rawPid);
if (!Number.isInteger(pid) || pid <= 0) {
  console.error(`[tele_bot] Invalid PID in ${pidFile}: ${rawPid}`);
  process.exit(1);
}

try {
  process.kill(pid, 0);
} catch {
  console.error(
    `[tele_bot] Process ${pid} from ${pidFile} is not running. ` +
      "Run `systemctl --user restart tele-bot.service` to recover.",
  );
  process.exit(1);
}

process.kill(pid, "SIGUSR2");
console.info(
  `[tele_bot] Sent SIGUSR2 graceful-drain reload to PID ${pid}. ` +
    "Active turns will finish replying before systemd seamlessly restarts the backend.",
);
