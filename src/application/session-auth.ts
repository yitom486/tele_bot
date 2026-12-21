import type { SessionControls } from "./session-controls";
import type { SessionRuntimeSnapshot } from "../domain/models";
import type { RuntimeAuthFlowDto, RuntimeAuthStatusDto } from "../shared/contracts";
import { isAuthRequiredMessage } from "../shared/acp-format";
import type { SessionServiceDeps } from "./session-service";
export class SessionAuth {
  private readonly authStatusSyncInFlight = new Map<string, Promise<RuntimeAuthStatusDto | null>>();

  constructor(
    private readonly deps: SessionServiceDeps,
    private readonly controls: Pick<SessionControls, "reconnectSession" | "refreshQuota">,
  ) {}

  getAuthFlow(sessionId: string): RuntimeAuthFlowDto | null {
    return this.deps.runtimeAuth?.getActiveFlow(sessionId) ?? null;
  }

  async checkRemoteAuthStatus(sessionId: string): Promise<RuntimeAuthStatusDto | null> {
    const existing = this.authStatusSyncInFlight.get(sessionId);
    if (existing) return existing;

    const task = this.checkAndSyncRemoteAuthStatus(sessionId).finally(() => {
      if (this.authStatusSyncInFlight.get(sessionId) === task) {
        this.authStatusSyncInFlight.delete(sessionId);
      }
    });
    this.authStatusSyncInFlight.set(sessionId, task);
    return task;
  }

  private emitUpdatedSessions(primarySessionId: string, affected: string[]): void {
    const ids = new Set<string>([primarySessionId, ...affected]);
    for (const sid of ids) {
      this.deps.eventBus.emit({ type: "session.updated", sessionId: sid });
    }
  }

  private async checkAndSyncRemoteAuthStatus(sessionId: string): Promise<RuntimeAuthStatusDto | null> {
    if (!this.deps.runtimeAuth?.checkStatus) return null;
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) return null;

    const view = this.deps.runtime.getRuntimeView(sessionId);
    const acpAccount = view?.quota?.account?.email?.trim() || view?.quota?.account?.name?.trim() || undefined;
    const runtimeEntry = this.deps.runtime
      .listRuntimeCatalog()
      .find((entry) => entry.id === session.runtimeId);
    const override = this.deps.config.runtimes.overrides[session.runtimeId];
    const cliStatus = await this.deps.runtimeAuth.checkStatus({
      runtimeId: session.runtimeId,
      command: override?.command ?? runtimeEntry?.command,
      workspaceRoot: session.workspaceRoot,
      extraEnv: override?.env,
    });

    const cliAccount = cliStatus?.accountLabel?.trim() || undefined;
    const needsAuthRecovery = Boolean(
      view && (view.connectionStatus === "awaiting_auth" || isAuthRequiredMessage(view.lastError)),
    );
    const accountSwitched = Boolean(
      cliStatus?.loggedIn &&
      cliAccount &&
      acpAccount &&
      cliAccount.toLowerCase() !== acpAccount.toLowerCase(),
    );
    const externallyLoggedOut = Boolean(
      cliStatus &&
      !cliStatus.loggedIn &&
      !cliStatus.error &&
      !cliStatus.stale &&
      (acpAccount || view?.connectionStatus === "connected"),
    );

    if (!view?.isTurnRunning) {
      if ((cliStatus?.loggedIn && needsAuthRecovery) || accountSwitched) {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: accountSwitched ? "external account switch" : "external login recovery",
          })) ?? [];
        const reconn = await this.controls.reconnectSession(sessionId);
        if (reconn.ok && !reconn.view?.quota) {
          void this.controls.refreshQuota(sessionId).catch(() => undefined);
        }
        this.emitUpdatedSessions(sessionId, affected);

        const freshView = this.deps.runtime.getRuntimeView(sessionId);
        const freshAcpAccount =
          freshView?.quota?.account?.email?.trim() || freshView?.quota?.account?.name?.trim() || undefined;
        const effectiveLabel = freshAcpAccount ?? cliAccount;
        return {
          loggedIn: true,
          ...(effectiveLabel ? { accountLabel: effectiveLabel } : {}),
          ...(freshAcpAccount ? { acpAccountLabel: freshAcpAccount } : {}),
          ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
          synced: true,
          detail: effectiveLabel
            ? `ACP 已同步当前账号：${effectiveLabel}`
            : (cliStatus?.detail ?? "已检测到远端登录并重连 ACP"),
          checkedAt: Date.now(),
        };
      }

      if (externallyLoggedOut) {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: "external logout detected",
          })) ?? [];
        this.emitUpdatedSessions(sessionId, affected);
        return {
          ...cliStatus!,
          synced: true,
        };
      }
    } else if (accountSwitched && acpAccount && cliAccount) {
      return {
        loggedIn: true,
        accountLabel: acpAccount,
        acpAccountLabel: acpAccount,
        cliAccountLabel: cliAccount,
        detail: `当前回合运行中（ACP: ${acpAccount}，CLI 已切换为 ${cliAccount}，回合结束后自动生效）`,
        checkedAt: Date.now(),
      };
    }

    if (cliStatus) {
      if (acpAccount && (cliStatus.loggedIn || cliStatus.error || cliStatus.stale)) {
        return {
          ...cliStatus,
          loggedIn: true,
          accountLabel: acpAccount,
          acpAccountLabel: acpAccount,
          ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
          detail:
            cliStatus.detail && !cliStatus.loggedIn
              ? `ACP 使用 ${acpAccount}（CLI 探测异常：${cliStatus.detail}）`
              : `ACP 会话已认证：${acpAccount}`,
        };
      }
      return {
        ...cliStatus,
        ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
      };
    }

    if (acpAccount) {
      return {
        loggedIn: true,
        accountLabel: acpAccount,
        acpAccountLabel: acpAccount,
        detail: `ACP 会话已认证：${acpAccount}`,
        checkedAt: Date.now(),
      };
    }

    return null;
  }

  async startRemoteAuth(
    sessionId: string,
    options?: { methodId?: string; logoutFirst?: boolean },
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    if (!this.deps.runtimeAuth) {
      return { ok: false, error: "当前实例未启用远程认证服务" };
    }
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "会话不存在或已归档" };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const runtimeEntry = this.deps.runtime
      .listRuntimeCatalog()
      .find((entry) => entry.id === session.runtimeId);
    const runtimeInfo = this.deps.runtime.resolveRuntime(session.runtimeId);
    const override = this.deps.config.runtimes.overrides[session.runtimeId];

    const flow = await this.deps.runtimeAuth.startFlow({
      sessionId,
      runtimeId: session.runtimeId,
      runtimeName: view?.runtimeName ?? runtimeInfo?.name ?? session.runtimeId,
      workspaceRoot: session.workspaceRoot,
      command: override?.command ?? runtimeEntry?.command,
      extraEnv: override?.env,
      acpAuthMethods: view?.capabilities.authMethods,
      preferredMethodId: options?.methodId,
      logoutFirst: options?.logoutFirst,
      runAcpAuthenticate: (methodId) => this.deps.runtime.authenticate(sessionId, methodId),
      runAcpLogout: this.deps.runtime.logout ? () => this.deps.runtime.logout!(sessionId) : undefined,
      onUpdate: (updatedFlow) => {
        this.deps.eventBus.emit({ type: "auth.flow_updated", payload: updatedFlow });
      },
      onSucceeded: async () => {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: "remote auth completed",
          })) ?? [];
        const result = await this.controls.reconnectSession(sessionId);
        if (!result.ok || result.view?.connectionStatus !== "connected") {
          throw new Error(result.view?.lastError || "未能建立 ACP 会话");
        }
        this.emitUpdatedSessions(sessionId, affected);
        if (!result.view.quota) {
          void this.controls.refreshQuota(sessionId).catch(() => undefined);
        }
      },
    });
    return { ok: true, flow };
  }

  async submitRemoteAuthCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    if (!this.deps.runtimeAuth) {
      return { ok: false, error: "当前实例未启用远程认证服务" };
    }
    return this.deps.runtimeAuth.submitCode(sessionId, code);
  }

  async cancelRemoteAuth(sessionId: string): Promise<boolean> {
    if (!this.deps.runtimeAuth) return false;
    return this.deps.runtimeAuth.cancelFlow(sessionId);
  }

  async logoutSession(
    sessionId: string,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "会话不存在或已归档" };
    }

    if (this.deps.runtimeAuth?.logoutCli) {
      const runtimeEntry = this.deps.runtime
        .listRuntimeCatalog()
        .find((entry) => entry.id === session.runtimeId);
      const override = this.deps.config.runtimes.overrides[session.runtimeId];
      const res = await this.deps.runtimeAuth.logoutCli({
        runtimeId: session.runtimeId,
        command: override?.command ?? runtimeEntry?.command,
        workspaceRoot: session.workspaceRoot,
        extraEnv: override?.env,
        runAcpLogout: this.deps.runtime.logout ? () => this.deps.runtime.logout!(sessionId) : undefined,
      });
      if (!res.ok) return { ok: false, error: res.error };
    } else if (this.deps.runtime.logout) {
      const res = await this.deps.runtime.logout(sessionId);
      if (!res.ok) return { ok: false, error: res.error.message };
    } else {
      return { ok: false, error: "当前运行时不支持远程注销" };
    }

    const affected =
      (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
        reason: "manual logout",
      })) ?? [];
    await this.deps.runtimeAuth?.cancelFlow(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.emitUpdatedSessions(sessionId, affected);
    return { ok: true, view };
  }
}
