import { type AcpAgentQuota } from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { SessionRepositoryPort } from "../ports/outbound";
import {
  isAntigravityRuntimeId,
  omitGatewaySecretEnv,
  withUnifiedRuntimeAuthEnv,
} from "../shared/gateway-env";
import type { ManagedSession, QuotaProbe, SessionLifecycleListener } from "./managed-session";

export class SessionQuota {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener,
    private readonly quotaProbe: QuotaProbe,
  ) {}

  environment(
    runtimeId: string,
    extraEnv: NodeJS.ProcessEnv | undefined = this.config.runtimes.overrides[runtimeId]?.env,
  ): NodeJS.ProcessEnv {
    const env = omitGatewaySecretEnv({
      ...process.env,
      ...withUnifiedRuntimeAuthEnv(runtimeId, extraEnv),
    });
    // Honor per-runtime isolation before falling back to the host CLI.
    const command = this.config.runtimes.overrides[runtimeId]?.command;
    if (isAntigravityRuntimeId(runtimeId) && command) {
      env.AGY_PATH = extraEnv?.AGY_PATH?.trim() || command;
    }
    return env;
  }

  async refresh(entry: ManagedSession): Promise<AcpAgentQuota | null> {
    const dbRecord = entry.record;
    const sessionId = dbRecord.id;

    if (entry.quotaRefreshInFlight) {
      return entry.quotaRefreshInFlight;
    }

    const task = (async () => {
      const q = await this.quotaProbe(entry.client, dbRecord.runtimeId, entry.handle?.sessionId, {
        force: true,
        env: this.environment(dbRecord.runtimeId),
      });
      if (!q) {
        console.warn(
          `[acp] quota probe returned null runtime=${dbRecord.runtimeId} connected=${Boolean(entry.client?.isConnected)}`,
        );
      } else if (q.status === "unavailable" || q.status === "unauthorized") {
        console.warn(`[acp] quota ${q.status} runtime=${dbRecord.runtimeId}: ${q.message ?? "no message"}`);
      }
      if (q) {
        entry.quota = q;
        if (entry.capabilities && !entry.capabilities.supportsQuota) {
          entry.capabilities = { ...entry.capabilities, supportsQuota: true };
          this.repo.updateSessionRecord(sessionId, {
            capabilitiesJson: JSON.stringify(entry.capabilities),
          });
        }
        if (q.status === "warning" || q.status === "exhausted") {
          void this.listener.onAsyncAlert?.({
            sessionId,
            kind: "quota_warning",
            message: q.message ?? `额度预警 (${q.primaryWindow?.percentLeft ?? 0}% remaining)`,
          });
        }
        return q;
      }
      return entry.quota;
    })().finally(() => {
      if (entry.quotaRefreshInFlight === task) {
        entry.quotaRefreshInFlight = null;
      }
    });

    entry.quotaRefreshInFlight = task;
    return task;
  }
}
