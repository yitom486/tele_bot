import type { PermissionOpsRiskDto, PermissionRequestKindDto, PermissionSecurityWarningDto } from "./contracts";

export interface AnalyzePermissionOpsRiskInput {
  title: string;
  kind?: string;
  requestKind?: PermissionRequestKindDto;
  rawInput?: unknown;
  securityWarning?: PermissionSecurityWarningDto;
}

function extractCommandText(rawInput: unknown): string {
  if (typeof rawInput === "string") return rawInput.trim();
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return "";
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "command_line", "cmd", "script"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const joined = val.filter((v): v is string => typeof v === "string" && v.length > 0).join(" ").trim();
      if (joined) return joined;
    }
  }
  if (Array.isArray(rec.args)) {
    const prog = typeof rec.program === "string" ? rec.program : typeof rec.executable === "string" ? rec.executable : "";
    const argsStr = rec.args.filter((v): v is string => typeof v === "string").join(" ").trim();
    const combined = [prog, argsStr].filter(Boolean).join(" ").trim();
    if (combined) return combined;
  }
  return "";
}

function extractFilePathText(rawInput: unknown): string {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return "";
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["path", "Path", "filePath", "file_path", "TargetFile", "target_file"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function extractExplicitHost(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["host", "targetHost", "hostname", "server", "remote"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 80);
  }
  return undefined;
}

function extractTargetHostFromCommand(cmd: string): string | undefined {
  // Match `ssh [flags] [user@]host`
  const sshMatch = cmd.match(
    /\bssh\b(?:\s+-(?:[46AaCfGgKkMNnqsTtVvXxYy]+|[BbcDEeFIiJLlmOopQRSWw]\s+\S+))*\s+([A-Za-z0-9._@-]+)/,
  );
  if (sshMatch?.[1] && !sshMatch[1].startsWith("-")) {
    return sshMatch[1].slice(0, 80);
  }
  // Match `kubectl --context <ctx>`
  const kubeMatch = cmd.match(/\bkubectl\b[^|;&]*--context(?:=|\s+)([A-Za-z0-9._:/-]+)/);
  if (kubeMatch?.[1]) {
    return `k8s:${kubeMatch[1].slice(0, 64)}`;
  }
  // Match `docker -H <host>`
  const dockerHost = cmd.match(/\bdocker\b[^|;&]*-H(?:=|\s+)([A-Za-z0-9._:/@-]+)/);
  if (dockerHost?.[1]) {
    return `docker:${dockerHost[1].slice(0, 64)}`;
  }
  // Match `rsync ... host:path` or `scp ... host:path`
  const syncMatch = cmd.match(/\b(?:scp|rsync)\b[^|;&]*\s([A-Za-z0-9._@-]+):[^\s]+/);
  if (syncMatch?.[1] && !syncMatch[1].startsWith("-")) {
    return syncMatch[1].slice(0, 80);
  }
  return undefined;
}

function extractSystemdUnits(cmd: string): string[] {
  const m = cmd.match(
    /\bsystemctl\b(?:\s+--user)?\s+(?:restart|stop|reload|start|disable|enable|mask)\s+([^\n|;&]+)/,
  );
  if (!m?.[1]) return [];
  return m[1]
    .trim()
    .split(/\s+/)
    .filter((tok) => tok && !tok.startsWith("-"))
    .slice(0, 4);
}

/**
 * Pure risk analyzer for tool permission requests.
 * Surfaces target host, impact scope, rollback hints, and mobile double-tap guard
 * for high-risk ops mutations without breaking normal coding workflows.
 */
export function analyzePermissionOpsRisk(
  input: AnalyzePermissionOpsRiskInput,
): PermissionOpsRiskDto | undefined {
  if (input.requestKind === "question") return undefined;

  const cmd = extractCommandText(input.rawInput);
  const filePath = extractFilePathText(input.rawInput);
  const combined = [input.title, cmd, filePath].filter(Boolean).join("\n");
  const targetHost = extractExplicitHost(input.rawInput) ?? (cmd ? extractTargetHostFromCommand(cmd) : undefined);

  // 1. Destructive filesystem / database / git history rewrite
  if (
    /\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b/i.test(cmd) ||
    /\b(?:mkfs|dd\s+if=|wipefs|shred)\b/i.test(cmd) ||
    /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(cmd) ||
    /\bgit\s+(?:push\s+(?:--force|-f)\b|reset\s+--hard\b|clean\s+-[a-z]*f[a-z]*d|clean\s+-[a-z]*d[a-z]*f)/i.test(cmd) ||
    /\bchmod\s+-R\s+777\s+\//i.test(cmd)
  ) {
    return {
      level: "high",
      actionLabel: "破坏性删除 / 强制覆盖",
      ...(targetHost ? { targetHost } : {}),
      impactScope: targetHost
        ? `远端主机 ${targetHost} 上的文件/数据可能不可逆丢失`
        : "本地或目标仓库的数据可能不可逆丢失",
      rollbackHint: "操作不可逆，执行前请核对路径/分支并确认已有备份",
      requiresConfirmTap: true,
    };
  }

  // 2. Service lifecycle / container / cluster / firewall / host power mutation
  const units = extractSystemdUnits(cmd);
  if (
    units.length > 0 ||
    /\bsystemctl\b(?:\s+--user)?\s+(?:restart|stop|reload|disable|mask)\b/i.test(cmd) ||
    /\b(?:docker|podman)\b[^|;&]*\b(?:compose\s+(?:down|restart|up\s+-d)|restart|stop|rm|kill)\b/i.test(cmd) ||
    /\bkubectl\b[^|;&]*\b(?:apply|delete|rollout|scale|patch|drain|cordon)\b/i.test(cmd) ||
    /\b(?:caddy|nginx|haproxy|freeswitch|fs_cli)\b[^|;&]*(?:reload|restart|stop|shutdown)/i.test(cmd) ||
    /\b(?:reboot|shutdown|poweroff|iptables|ufw\s+(?:delete|disable|reset|deny|allow)|kill\s+-9|pkill|killall)\b/i.test(cmd)
  ) {
    const scope =
      units.length > 0
        ? `服务单元：${units.join(", ")}`
        : targetHost
          ? `远端主机 ${targetHost} 运行中服务`
          : "当前主机运行中服务/进程";
    return {
      level: "high",
      actionLabel: targetHost ? "远端服务变更 / 重启" : "服务变更 / 重启",
      ...(targetHost ? { targetHost } : {}),
      impactScope: scope,
      rollbackHint:
        units.length > 0
          ? `变更后核对 systemctl status / journalctl；异常时恢复上一版配置并重新加载`
          : "变更后立即检查健康接口与日志，异常时回切上一版本",
      requiresConfirmTap: true,
    };
  }

  // 3. Privileged sudo or sensitive system/production config edits
  if (
    /(?:^|[;&|]\s*)sudo\b/.test(cmd) ||
    /\/etc\/(?:systemd|nginx|caddy|ssh|freeswitch|hosts|fstab|crontab)/i.test(combined) ||
    /(?:^|\/)(?:Caddyfile|nginx\.conf|docker-compose[^/]*\.ya?ml|\.env(?:\.prod|\.production)?)$/i.test(
      filePath,
    )
  ) {
    return {
      level: "high",
      actionLabel: filePath ? "修改系统 / 环境关键配置" : "提权系统操作 (sudo)",
      ...(targetHost ? { targetHost } : {}),
      impactScope: filePath ? `配置文件：${filePath}` : targetHost ? `主机 ${targetHost}` : "系统级权限范围",
      rollbackHint: filePath
        ? "建议先保留原配置备份（git diff / .bak），验证语法后再 reload"
        : "确认命令无副作用，异常时通过历史配置或日志排查回滚",
      requiresConfirmTap: true,
    };
  }

  // 4. Explicit ACP security warning from upstream agent dialect
  if (input.securityWarning) {
    return {
      level: "high",
      actionLabel: input.securityWarning.title?.trim() || "安全敏感操作",
      ...(targetHost ? { targetHost } : {}),
      impactScope: targetHost ? `目标主机：${targetHost}` : input.title.slice(0, 100),
      rollbackHint: "请核对参数预览与安全提醒后再确认执行",
      requiresConfirmTap: true,
    };
  }

  // 5. Remote host access (read-only / inspection) or deployment scripts -> medium visibility
  if (targetHost) {
    const isMutatingSync = /\b(?:scp|rsync)\b/.test(cmd);
    return {
      level: isMutatingSync ? "high" : "medium",
      actionLabel: isMutatingSync ? "远端文件同步 / 发布" : "远端主机操作",
      targetHost,
      impactScope: isMutatingSync ? `同步目标：${targetHost}` : `连接目标：${targetHost}（建议确认命令为只读）`,
      ...(isMutatingSync
        ? {
            rollbackHint: "发布前确认目标目录可回滚（如原子软链或备份）",
            requiresConfirmTap: true,
          }
        : {}),
    };
  }

  if (/\b(?:deploy|release|publish|migrate|prisma\s+migrate|wrangler\s+deploy|cf\s+deploy)\b/i.test(cmd)) {
    return {
      level: "medium",
      actionLabel: "发布 / 迁移脚本",
      impactScope: "可能触发线上构建、静态资源同步或数据迁移",
      rollbackHint: "确认当前分支与测试通过，异常时回切上一个发布版本",
    };
  }

  return undefined;
}
