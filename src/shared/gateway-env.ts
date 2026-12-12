/**
 * Pure helpers for identifying tele_bot gateway/deploy secrets that must not
 * leak into PTY shells or ACP child processes.
 *
 * Intentionally narrow: only keys that belong to this gateway (or its tunnel),
 * never Agent/CLI credentials such as OPENAI_API_KEY or CURSOR_API_KEY.
 */

const EXACT_GATEWAY_SECRET_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TUNNEL_TOKEN",
  "CLOUDFLARE_TUNNEL_TOKEN",
  "CLOUDFLARED_TOKEN",
] as const;

const GATEWAY_SECRET_PREFIXES = ["TELE_BOT_"] as const;

/** Forces Antigravity CLI & ACP to use deterministic file token storage instead of OS keyring. */
export const ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

export function isAntigravityRuntimeId(runtimeId: string): boolean {
  return /^(antigravity-cli|agy)$/i.test(runtimeId.trim());
}

/**
 * Injects runtime-level auth storage normalization env vars (without overwriting explicit user overrides).
 */
export function withUnifiedRuntimeAuthEnv(
  runtimeId: string,
  env?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...(env ?? {}) };
  if (isAntigravityRuntimeId(runtimeId) && out[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY] === undefined) {
    out[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY] = "1";
  }
  return out;
}

/** Runtime/CLI credentials that must never be classified as gateway secrets. */
const PRESERVED_RUNTIME_KEY_PATTERN =
  /^(OPENAI|ANTHROPIC|CURSOR|GOOGLE|GEMINI|DEEPSEEK|XAI|CLAUDE|COPILOT|AZURE_OPENAI)_/i;

export function isGatewaySecretEnvKey(key: string): boolean {
  if (!key) return false;
  if (PRESERVED_RUNTIME_KEY_PATTERN.test(key)) return false;
  if ((EXACT_GATEWAY_SECRET_KEYS as readonly string[]).includes(key)) return true;
  return GATEWAY_SECRET_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function listGatewaySecretKeys(env: Record<string, string | undefined>): string[] {
  const keys = new Set<string>(EXACT_GATEWAY_SECRET_KEYS);
  for (const key of Object.keys(env)) {
    if (isGatewaySecretEnvKey(key)) keys.add(key);
  }
  return [...keys].sort();
}

/** Copy `env` while dropping gateway secrets and undefined values. */
export function omitGatewaySecretEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isGatewaySecretEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Build an `AcpClient` `env` bag that keeps runtime override values but
 * explicitly sets gateway secret keys to `undefined`.
 *
 * `@yitom/acp-client` spawns with `{ ...process.env, ...options.env }` and
 * Node/Bun omit `undefined` entries, so this removes Bot Token / webhook /
 * tunnel secrets from the Agent child process.
 */
export function acpClientEnvWithGatewaySecretsRemoved(
  extraEnv: Record<string, string | undefined> = {},
  inherited: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...extraEnv };
  for (const key of listGatewaySecretKeys({ ...inherited, ...extraEnv })) {
    out[key] = undefined;
  }
  return out;
}
