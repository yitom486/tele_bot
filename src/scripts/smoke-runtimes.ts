import { ACP_CLIENT_VERSION } from "@yitom/acp-client";
import { probeQuotaCompat } from "../acp/compatibility";
import { checkRuntimeAvailability } from "../acp/runtime-catalog";
import { AppConfigSchema } from "../config/schema";
import { omitGatewaySecretEnv, withUnifiedRuntimeAuthEnv } from "../shared/gateway-env";
import { formatQuotaResetTime, formatQuotaStatusLabel } from "../shared/quota-format";
import { measureControlPanelWidget } from "../telegram/widget-panel";

async function main(): Promise<void> {
  const skipQuota = !process.argv.includes("--with-quota") || process.argv.includes("--skip-quota");
  console.log(`=== @yitom/acp-client npm version: ${ACP_CLIENT_VERSION} ===`);

  const dummyConfig = AppConfigSchema.parse({
    telegram: {
      botToken: "smoke-token-unused",
      allowedUserIds: [1],
    },
  });

  const targets = [...new Set([...dummyConfig.runtimes.enabled, "opencode-v2", "claude-native"])];
  for (const id of targets) {
    const avail = checkRuntimeAvailability(id, dummyConfig);
    console.log(`\n[Runtime: ${id}]`);
    console.log(`  name        : ${avail?.name}`);
    console.log(`  supportTier : ${avail?.supportTier ?? "custom"}${avail?.verifiedVersions?.length ? ` (verified: ${avail.verifiedVersions.join(", ")})` : ""}`);
    console.log(`  availability: ${avail?.availability ?? "custom"} (${avail?.launchKind ?? "custom"})`);
    console.log(`  command     : ${avail?.command} (found=${avail?.commandFound}, path=${avail?.resolvedPath ?? "bunx/none"})`);
    console.log(`  authReady   : ${avail?.authReady} (hasAuthFile=${avail?.auth.hasAuthFile}, looksLoggedIn=${avail?.auth.looksLoggedIn})`);
    console.log(`  authHint    : ${avail?.authHint ?? "none"}`);
  }

  if (skipQuota) {
    console.log("\n=== Quota Probe Check: skipped (opt in with --with-quota) ===");
  } else {
    console.log("\n=== Quota Probe Check (read-only) ===");
    const quotaResults = await Promise.allSettled(
      targets.map((id) => probeQuotaCompat(null, id, undefined, {
        env: withUnifiedRuntimeAuthEnv(id, omitGatewaySecretEnv(process.env)),
      })),
    );
    targets.forEach((id, idx) => {
      const q = quotaResults[idx];
      if (q.status === "rejected") {
        console.log(`  ${id.padEnd(16)}: err: ${q.reason}`);
        return;
      }
      const val = q.value;
      if (!val) {
        console.log(`  ${id.padEnd(16)}: null`);
        return;
      }
      const summary = val.primaryWindow
        ? `${val.primaryWindow.label} ${val.primaryWindow.percentLeft}% left${val.primaryWindow.resetsAt ? ` (${formatQuotaResetTime(val.primaryWindow.resetsAt, { compact: true })})` : ""}`
        : val.message ?? "";
      console.log(
        `  ${id.padEnd(16)}: ${formatQuotaStatusLabel(val.status)}${summary ? ` — ${summary}` : ""}`,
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
