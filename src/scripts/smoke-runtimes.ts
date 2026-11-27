import { ACP_CLIENT_VERSION, getRuntimePlugin } from "@yitom/acp-client";
import { checkRuntimeAvailability } from "../acp/runtime-catalog";
import { AppConfigSchema } from "../config/schema";
import { measureControlPanelWidget } from "../telegram/widget-panel";

async function main(): Promise<void> {
  console.log(`=== @yitom/acp-client npm version: ${ACP_CLIENT_VERSION} ===`);

  const dummyConfig = AppConfigSchema.parse({
    telegram: {
      botToken: "smoke-token-unused",
      allowedUserIds: [1],
    },
  });

  const targets = ["antigravity-cli", "opencode", "codex-acp"];
  for (const id of targets) {
    const avail = checkRuntimeAvailability(id, dummyConfig);
    console.log(`\n[Runtime: ${id}]`);
    console.log(`  name        : ${avail?.name}`);
    console.log(`  command     : ${avail?.command} (found=${avail?.commandFound}, path=${avail?.resolvedPath ?? "bunx/none"})`);
    console.log(`  authReady   : ${avail?.authReady} (hasAuthFile=${avail?.auth.hasAuthFile}, looksLoggedIn=${avail?.auth.looksLoggedIn})`);
    console.log(`  authHint    : ${avail?.authHint ?? "none"}`);
  }

  console.log("\n=== Quota Probe Check (read-only) ===");
  const [agyQ, opQ, codexQ] = await Promise.allSettled([
    getRuntimePlugin("antigravity-cli").quota?.probeQuota() ?? Promise.resolve(null),
    getRuntimePlugin("opencode").quota?.probeQuota() ?? Promise.resolve(null),
    getRuntimePlugin("codex-acp").quota?.probeQuota() ?? Promise.resolve(null),
  ]);
  console.log("  antigravity-cli :", agyQ.status === "fulfilled" ? (agyQ.value ? "ok" : "null") : `err: ${agyQ.reason}`);
  console.log("  opencode        :", opQ.status === "fulfilled" ? (opQ.value ? "ok" : "null") : `err: ${opQ.reason}`);
  console.log("  codex-acp       :", codexQ.status === "fulfilled" ? (codexQ.value ? "ok" : "null") : `err: ${codexQ.reason}`);

  const widgetMetrics = measureControlPanelWidget();
  console.log("\n=== Bot API 10.4 Widget Payload Metrics ===");
  console.log(`  uncompressedBytes : ${widgetMetrics.uncompressedBytes} / 32768`);
  console.log(`  compressedBytes   : ${widgetMetrics.compressedBytes} / 4096 (target <= 3800)`);
  console.log(`  withinHardLimit   : ${widgetMetrics.withinHardLimit}`);
  console.log(`  withinSafeTarget  : ${widgetMetrics.withinSafeTarget}`);

  if (!widgetMetrics.withinHardLimit) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("smoke-runtimes failed:", err);
  process.exit(1);
});
