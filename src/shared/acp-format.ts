/**
 * Pure TypeScript ACP formatting helpers shared across layers (`acp/`, `telegram/`, `webapp/`).
 * Keep zero Node/Bun/framework/other-layer imports in this file.
 */

export function formatConfigOptionCurrentLabel(
  option:
    | {
        currentValue?: string | number | boolean;
        options?: ReadonlyArray<{ value: string; name: string }>;
      }
    | undefined,
): string {
  if (!option || option.currentValue === undefined || option.currentValue === null) {
    return "—";
  }
  const raw = String(option.currentValue);
  const matched = option.options?.find((o) => o.value === raw);
  return matched?.name || raw;
}

const NEXT_ACTION_HINTS: Record<string, string> = {
  authenticate: "请执行 /auth 重新认证后重试",
  check_runtime: "请检查对应运行时 CLI 安装、登录状态或配置",
  check_mcp: "请检查该运行时配置的 MCP 服务状态",
  check_session: "请检查当前会话状态或尝试重连",
  open_new_session: "原会话无法继续，可发送 /new 开启新会话",
  connect: "会话尚未连接，请重连后重试",
  wait: "服务暂时繁忙，请稍后重试",
};

export function isAuthRequiredMessage(error?: string | null): boolean {
  if (!error) return false;
  return /unauthorized|authentication required|not authenticated|please (?:log|sign) in|token.*expired|re-?authenticate|需要认证|尚未认证|登录过期|重新登录/i.test(
    error,
  );
}

/**
 * Append concise actionable guidance from structured `AppError.nextAction`.
 */
export function formatAcpErrorWithGuidance(error: {
  code: string;
  message?: string;
  nextAction?: string;
  stage?: string;
}): string {
  const base = error.message?.trim() || error.code;
  const hint = error.nextAction ? NEXT_ACTION_HINTS[error.nextAction] : undefined;
  if (!hint || base.includes(hint)) return base;
  return `${base}（${hint}）`;
}
