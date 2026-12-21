import { type AcpSessionPage } from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { ListLocalSessionsPortResult, RawLocalRuntimeSessionItem } from "../ports/outbound";
import type { LocalRuntimeDiscoveryStatusDto } from "../shared/contracts";
import { acpClientEnvWithGatewaySecretsRemoved, withUnifiedRuntimeAuthEnv } from "../shared/gateway-env";
import { checkRuntimeAvailability, resolveRuntimeInfo } from "./runtime-catalog";
import type { AcpClientFactory, AcpClientLike, ManagedSession } from "./managed-session";

interface LocalProbeResult {
  items: RawLocalRuntimeSessionItem[];
  status: LocalRuntimeDiscoveryStatusDto;
}

export class SessionDiscovery {
  private disposed = false;

  constructor(
    private readonly config: AppConfig,
    private readonly clientFactory: AcpClientFactory,
    private readonly useHostAvailability: boolean,
    private readonly managed: ReadonlyMap<string, ManagedSession>,
  ) {}

  private readonly localSessionsCache = new Map<string, LocalProbeResult & { expiresAt: number }>();
  private readonly localProbes = new Map<
    string,
    {
      result: Promise<LocalProbeResult>;
      stop: (reason: string) => Promise<void>;
    }
  >();

  async listLocalSessions(
    options: {
      runtimeId?: string;
      cwd?: string;
      cwds?: string[];
      limitPerRuntime?: number;
      forceRefresh?: boolean;
    } = {},
  ): Promise<ListLocalSessionsPortResult> {
    if (this.disposed) return { items: [], runtimes: [] };
    const now = Date.now();
    for (const [key, cached] of this.localSessionsCache) {
      if (cached.expiresAt <= now) this.localSessionsCache.delete(key);
    }
    const queryCwds = options.cwd
      ? [options.cwd]
      : [...new Set((options.cwds ?? []).filter(Boolean))].slice(0, 6);
    const rawTargetRuntimeIds = options.runtimeId
      ? [options.runtimeId]
      : [...new Set(this.config.runtimes.enabled)];
    // Codex ACP and Codex Native read the same local ~/.codex store; avoid slow duplicate bunx probing.
    const targetRuntimeIds =
      !options.runtimeId && rawTargetRuntimeIds.includes("codex-native")
        ? rawTargetRuntimeIds.filter((id) => id !== "codex-acp")
        : rawTargetRuntimeIds;
    const limitPerRuntime = Math.min(Math.max(options.limitPerRuntime ?? 30, 1), 100);
    const isSingleRuntime = targetRuntimeIds.length === 1;
    const probeTimeoutMs = isSingleRuntime ? 10_000 : 6_000;
    const CACHE_TTL_MS = 30_000;

    const probeOneRuntime = async (runtimeId: string): Promise<LocalProbeResult> => {
      const runtimeInfo = resolveRuntimeInfo(runtimeId, this.config.runtimes.overrides[runtimeId]);
      const runtimeName = runtimeInfo?.name ?? runtimeId;
      if (!runtimeInfo) {
        return {
          items: [],
          status: { runtimeId, runtimeName, status: "unavailable", count: 0, error: "未知运行时" },
        };
      }

      const cacheKey = JSON.stringify([runtimeId, options.cwd, queryCwds, limitPerRuntime]);
      const probeKey = JSON.stringify([cacheKey, probeTimeoutMs]);
      const pending = this.localProbes.get(probeKey);
      if (pending) return pending.result;
      if (!options.forceRefresh) {
        const cached = this.localSessionsCache.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
          return { items: cached.items, status: cached.status };
        }
      }

      // Reuse an existing connected client for this runtime when available (zero-spawn fast path),
      // unless no client is connected yet and local binary/auth probe says unavailable.
      let reusableClient: AcpClientLike | null = null;
      for (const managed of this.managed.values()) {
        if (
          managed.record.runtimeId === runtimeId &&
          managed.client?.isConnected &&
          typeof managed.client.listSessions === "function"
        ) {
          reusableClient = managed.client;
          break;
        }
      }

      if (!reusableClient && this.useHostAvailability) {
        const avail = checkRuntimeAvailability(runtimeId, this.config);
        if (!avail?.commandFound) {
          return {
            items: [],
            status: {
              runtimeId,
              runtimeName,
              status: "unavailable",
              count: 0,
              error: "未安装本地 CLI",
            },
          };
        }
      }

      let tempClient: AcpClientLike | null = null;
      let stopped = false;
      let closing: Promise<void> | undefined;
      const closeTemporary = async (reason: string) => {
        if (tempClient) {
          closing ??= tempClient.disconnect(reason).catch(() => undefined);
          await closing;
        }
      };
      const runProbe = async (): Promise<LocalProbeResult> => {
        try {
          let client = reusableClient;
          if (!client) {
            const override = this.config.runtimes.overrides[runtimeId];
            const probeCwd = queryCwds[0] ?? this.config.workspaces.defaultWorkspace;
            const probeRuntimeEnv = withUnifiedRuntimeAuthEnv(runtimeId, override?.env);
            tempClient = this.clientFactory({
              runtime: runtimeInfo,
              workspaceRoot: probeCwd,
              processScopeKey: `tele_bot:list:${runtimeId}:${crypto.randomUUID().slice(0, 8)}`,
              dataDir: this.config.session.dataDir,
              clientInfo: { name: "tele_bot", version: "0.1.0" },
              proxy: override?.proxy,
              env: acpClientEnvWithGatewaySecretsRemoved(probeRuntimeEnv, process.env),
              requestTimeoutMs: probeTimeoutMs,
            });
            const connectRes = await tempClient.connect();
            if (stopped) {
              // A connect can finish after an earlier disconnect found no running process.
              await closing;
              if (tempClient.isConnected) await tempClient.disconnect("closed").catch(() => undefined);
              return cancelled;
            }
            if (!connectRes.ok) {
              return {
                items: [],
                status: {
                  runtimeId,
                  runtimeName,
                  status: "error",
                  count: 0,
                  error: connectRes.error.message,
                },
              };
            }
            client = tempClient;
          }

          if (typeof client.listSessions !== "function") {
            return {
              items: [],
              status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
            };
          }

          const deduped = new Map<string, RawLocalRuntimeSessionItem>();
          const collectPage = (page: AcpSessionPage, fallbackCwd: string) => {
            for (const s of page.sessions ?? []) {
              if (!s?.sessionId) continue;
              if (deduped.has(s.sessionId)) continue;
              deduped.set(s.sessionId, {
                runtimeId,
                runtimeName,
                acpSessionId: s.sessionId,
                cwd: s.cwd || fallbackCwd,
                title: s.title ?? null,
                updatedAt: s.updatedAt ?? null,
              });
            }
          };

          if (options.cwd) {
            const listed = await client.listSessions({ cwd: options.cwd });
            if (!listed.ok) {
              const unsupported = listed.error.code === "ACP_UNSUPPORTED";
              return {
                items: [],
                status: {
                  runtimeId,
                  runtimeName,
                  status: unsupported ? "unsupported" : "error",
                  count: 0,
                  ...(unsupported ? {} : { error: listed.error.message }),
                },
              };
            }
            collectPage(listed.value, options.cwd);
          } else {
            const globalRes = await client.listSessions({});
            if (globalRes.ok) {
              collectPage(globalRes.value, this.config.workspaces.defaultWorkspace);
            } else if (globalRes.error.code === "ACP_UNSUPPORTED") {
              return {
                items: [],
                status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
              };
            }

            if (deduped.size === 0 && queryCwds.length > 0) {
              let lastErr: string | undefined = globalRes.ok ? undefined : globalRes.error.message;
              let anyOk = globalRes.ok;
              for (const dir of queryCwds) {
                if (stopped) break;
                const res = await client.listSessions({ cwd: dir });
                if (res.ok) {
                  anyOk = true;
                  collectPage(res.value, dir);
                } else if (res.error.code === "ACP_UNSUPPORTED") {
                  return {
                    items: [],
                    status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
                  };
                } else {
                  lastErr = res.error.message;
                }
              }
              if (!anyOk && lastErr) {
                return {
                  items: [],
                  status: { runtimeId, runtimeName, status: "error", count: 0, error: lastErr },
                };
              }
            }
          }

          const items = [...deduped.values()].slice(0, limitPerRuntime);
          return {
            items,
            status: { runtimeId, runtimeName, status: "ok", count: items.length },
          };
        } catch (err) {
          return {
            items: [],
            status: {
              runtimeId,
              runtimeName,
              status: "error",
              count: 0,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        } finally {
          await closeTemporary("listSessions complete");
        }
      };

      const cancelled: LocalProbeResult = {
        items: [],
        status: { runtimeId, runtimeName, status: "error", count: 0, error: "探测已取消" },
      };
      const cancellation = Promise.withResolvers<LocalProbeResult>();
      const stop = (reason: string) => {
        stopped = true;
        if (reason === "listSessions timeout") {
          cancelled.status.error = `探测超时 (${Math.round(probeTimeoutMs / 1000)}s)`;
        }
        cancellation.resolve(cancelled);
        return closeTemporary(reason);
      };
      const timer = setTimeout(() => void stop("listSessions timeout"), probeTimeoutMs);
      timer.unref?.();
      const result = Promise.race([runProbe(), cancellation.promise])
        .then((value) => {
          if (stopped || this.disposed) return cancelled;
          if (value.status.status === "ok") {
            this.localSessionsCache.set(cacheKey, { ...value, expiresAt: Date.now() + CACHE_TTL_MS });
          }
          return value;
        })
        .finally(() => {
          clearTimeout(timer);
          this.localProbes.delete(probeKey);
        });
      this.localProbes.set(probeKey, { result, stop });
      return result;
    };

    const settled = await Promise.all(targetRuntimeIds.map((id) => probeOneRuntime(id)));
    return {
      items: settled.flatMap((r) => r.items),
      runtimes: settled.map((r) => r.status),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.localSessionsCache.clear();
    await Promise.allSettled([...this.localProbes.values()].map((probe) => probe.stop("shutdown")));
  }
}
