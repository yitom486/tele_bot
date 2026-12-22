import {
  normalizeAcpTurnSpend,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpSessionEvent,
} from "@yitom/acp-client";
import type { SessionRepositoryPort } from "../ports/outbound";
import {
  applyModelVariantFamilies,
  extractSessionMeta,
  getRuntimeModelVariantFamilies,
  mergeSessionModesIntoConfigOptions,
} from "./compatibility";
import {
  normalizeAcpSessionEvent,
  normalizeSessionUpdate,
  type NormalizedAgentEvent,
} from "./event-normalizer";
import { isCodexNativeRuntime } from "./runtime-catalog";

import type { ManagedSession, SessionLifecycleListener } from "./managed-session";

export class SessionEvents {
  constructor(
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener,
    private readonly runtimeCommandsCache: Map<string, AcpAvailableCommand[]>,
  ) {}

  setEntryConfigOptions(entry: ManagedSession, rawOptions: AcpConfigOption[]): void {
    const merged = mergeSessionModesIntoConfigOptions(rawOptions, entry.sessionModes);
    entry.rawConfigOptions = merged;
    entry.configOptions = applyModelVariantFamilies(
      merged,
      getRuntimeModelVariantFamilies(entry.record.runtimeId),
    );
  }

  handleSessionEvent(entry: ManagedSession, sdkEvent: AcpSessionEvent): void {
    if ("isReplay" in sdkEvent && sdkEvent.isReplay === true) return;
    const normalized = normalizeAcpSessionEvent(sdkEvent);
    if (!normalized) return;

    // Mark raw update payload as handled when `onSessionUpdate` would normalize the exact same update
    const rawObj =
      "raw" in sdkEvent && sdkEvent.raw && typeof sdkEvent.raw === "object"
        ? (sdkEvent.raw as Record<string, unknown>)
        : undefined;
    const rawUpdate =
      rawObj?.update && typeof rawObj.update === "object"
        ? (rawObj.update as Record<string, unknown>)
        : undefined;
    const rawSessionUpdate =
      typeof rawUpdate?.sessionUpdate === "string" ? rawUpdate.sessionUpdate : undefined;
    if (
      rawObj &&
      (rawSessionUpdate === sdkEvent.type ||
        (sdkEvent.type === "context_usage" && rawSessionUpdate === "usage_update") ||
        (sdkEvent.type === "message_item" && rawSessionUpdate === "agent_message_item"))
    ) {
      entry.handledUpdateRaws.add(rawObj);
    }

    entry.lastActivityAt = Date.now();
    this.applyNormalizedEvent(entry, normalized);
  }

  handleSessionUpdate(entry: ManagedSession, params: Record<string, unknown>): void {
    if (entry.handledUpdateRaws.has(params)) return;
    entry.lastActivityAt = Date.now();
    const event = normalizeSessionUpdate(params);
    if (!event) return;
    this.applyNormalizedEvent(entry, event);
  }

  private applyNormalizedEvent(entry: ManagedSession, event: NormalizedAgentEvent): void {
    if (event.type === "config_updated") {
      this.setEntryConfigOptions(entry, event.configOptions);
      if (entry.capabilities) {
        const meta = extractSessionMeta(entry.configOptions);
        entry.capabilities = {
          ...entry.capabilities,
          supportsConfigOptions: entry.configOptions.length > 0,
          supportsModelSwitch: Boolean(meta.modelOption && (meta.modelOption.options?.length ?? 0) > 0),
          supportsThinkingSwitch: Boolean(meta.thinkingOption),
          supportsModeSwitch: Boolean(meta.modeOption),
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "mode_updated") {
      if (entry.sessionModes) {
        entry.sessionModes = {
          ...entry.sessionModes,
          currentModeId: event.currentModeId,
        };
      }
      const hasModeOpt = entry.rawConfigOptions.some(
        (opt) => opt.category === "mode" || opt.configId === "mode",
      );
      const updatedRaw = hasModeOpt
        ? entry.rawConfigOptions.map((opt) =>
            opt.category === "mode" || opt.configId === "mode"
              ? { ...opt, currentValue: event.currentModeId }
              : opt,
          )
        : entry.rawConfigOptions;
      this.setEntryConfigOptions(entry, updatedRaw);
      if (entry.capabilities) {
        const meta = extractSessionMeta(entry.configOptions);
        entry.capabilities = {
          ...entry.capabilities,
          supportsModeSwitch: Boolean(meta.modeOption),
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "commands_updated") {
      entry.availableCommands = event.commands;
      if (event.commands.length > 0) {
        this.runtimeCommandsCache.set(entry.record.runtimeId, event.commands);
      }
      if (entry.capabilities) {
        entry.capabilities = {
          ...entry.capabilities,
          supportsSlashCommands: event.commands.length > 0,
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        availableCommandsJson: JSON.stringify(event.commands),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "session_info_updated") {
      const incomingTitle = event.title?.trim();
      if (incomingTitle) {
        const updated = this.repo.setSessionAgentTitle(entry.record.id, incomingTitle);
        if (updated) entry.record = updated;
        if (!entry.record.titleLocked) {
          void this.listener.onConfigOrMetaChanged?.(entry.record.id);
        }
      }
    } else if (event.type === "usage_updated") {
      const u = event.usage;
      const promptTokens = typeof u.promptTokens === "number" ? u.promptTokens : undefined;
      const used =
        typeof u.used === "number"
          ? u.used
          : typeof u.usedTokens === "number"
            ? u.usedTokens
            : promptTokens !== undefined
              ? promptTokens
              : typeof u.inputTokens === "number"
                ? u.inputTokens + (typeof u.outputTokens === "number" ? u.outputTokens : 0)
                : undefined;
      const size =
        typeof u.size === "number" ? u.size : typeof u.maxTokens === "number" ? u.maxTokens : undefined;
      const turnSpend = normalizeAcpTurnSpend(u.turnSpend);
      if (used === undefined && turnSpend && entry.contextUsage) {
        // The final accounting update can arrive without a new context measurement.
        entry.contextUsage = { ...entry.contextUsage, turnSpend };
      }
      if (used !== undefined) {
        entry.contextUsage = {
          used,
          ...(turnSpend ? { turnSpend } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(typeof u.inputTokens === "number" ? { inputTokens: u.inputTokens } : {}),
          ...(typeof u.outputTokens === "number" ? { outputTokens: u.outputTokens } : {}),
          ...(typeof u.cachedReadTokens === "number" ? { cachedReadTokens: u.cachedReadTokens } : {}),
          ...(typeof u.cachedWriteTokens === "number" ? { cachedWriteTokens: u.cachedWriteTokens } : {}),
          ...(typeof u.costUsd === "number" ? { costUsd: u.costUsd } : {}),
        };
        // Native token usage can arrive after the resume RPC and its snapshot.
        if (
          entry.handle &&
          !entry.activeTurnSink &&
          !entry.compaction &&
          isCodexNativeRuntime(entry.record.runtimeId)
        ) {
          void this.listener.onConfigOrMetaChanged?.(entry.record.id);
        }
      }
    } else if (event.type === "thread_goal_updated") {
      entry.threadGoal = event.state === "cleared" ? null : event.goal;
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "notice" && event.level === "quota") {
      void this.listener.onAsyncAlert?.({
        sessionId: entry.record.id,
        kind: "quota_warning",
        message: event.text,
      });
    }

    // Stamp before the Worker journals the event. Replaying a turn must not shorten its tool calls.
    if (event.type === "tool_call" || event.type === "tool_call_update") {
      event.observedAt ??= Date.now();
    }
    entry.activeTurnSink?.onEvent(event);
  }
}
