import { ACP_CLIENT_VERSION, DEFAULT_RUNTIME_REGISTRY } from "@yitom/acp-client";
import { checkRuntimeAvailability } from "../acp/runtime-catalog";
import { AppConfigSchema } from "../config/schema";
import { measureControlPanelWidget } from "../telegram/widget-panel";

async function main(): Promise<void> {
  const skipQuota = process.argv.includes("--skip-quota");
  console.log(`=== @yitom/acp-client npm version: ${ACP_CLIENT_VERSION} ===`);

  const dummyConfig = AppConfigSchema.parse({
    telegram: {
      botToken: "smoke-token-unused",
      allowedUserIds: [1],
    },
  });

  const targets = [
    "antigravity-cli",
    "opencode",
    "codex-acp",
    "codex-native",
    "claude",
    "cursor-cli",
  ];
  for (const id of targets) {
    const avail = checkRuntimeAvailability(id, dummyConfig);
    console.log(`\n[Runtime: ${id}]`);
    console.log(`  name        : ${avail?.name}`);
    console.log(`  supportTier : ${avail?.supportTier ?? "custom"}${avail?.verifiedVersions?.length ? ` (verified: ${avail.verifiedVersions.join(", ")})` : ""}`);
    console.log(`  command     : ${avail?.command} (found=${avail?.commandFound}, path=${avail?.resolvedPath ?? "bunx/none"})`);
    console.log(`  authReady   : ${avail?.authReady} (hasAuthFile=${avail?.auth.hasAuthFile}, looksLoggedIn=${avail?.auth.looksLoggedIn})`);
    console.log(`  authHint    : ${avail?.authHint ?? "none"}`);
  }

  if (skipQuota) {
    console.log("\n=== Quota Probe Check: skipped (--skip-quota) ===");
  } else {
    console.log("\n=== Quota Probe Check (read-only) ===");
    const quotaResults = await Promise.allSettled(
      targets.map((id) => DEFAULT_RUNTIME_REGISTRY.resolve(id).quota?.probeQuota() ?? Promise.resolve(null)),
    );
    targets.forEach((id, idx) => {
      const q = quotaResults[idx];
      console.log(
        `  ${id.padEnd(16)}: ${q.status === "fulfilled" ? (q.value ? "ok" : "null") : `err: ${q.reason}`}`,
      );
    });
  }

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
