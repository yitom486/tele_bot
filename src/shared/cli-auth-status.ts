import type { RuntimeAuthStatusDto } from "./contracts";
import { isAntigravityRuntimeId } from "./gateway-env";

/** Strips ANSI CSI / OSC escape sequences for clean UI log tails and URL/code extraction. */
export function stripAnsi(raw: string): string {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

/** Parses CLI auth status output into a concise account badge + login state. */
export function parseAuthStatusOutput(
  runtimeId: string,
  exitCode: number,
  rawOutput: string,
): RuntimeAuthStatusDto {
  const cleaned = stripAnsi(rawOutput).trim();
  const checkedAt = Date.now();
  const agy = isAntigravityRuntimeId(runtimeId);
  const notSignedIn =
    /not (?:currently )?(?:signed|logged) in|no active|unauthenticated|expired/i.test(cleaned) ||
    (agy && /please (?:login|sign in)|run ['"]?agy login/i.test(cleaned));
  const signedInMatch = cleaned.match(/Signed in as\s+([^\s(]+)/i);
  const transientLine = cleaned
    .split("\n")
    .find((line) =>
      /could not verify saved credentials|\beof\b|timed? ?out|connection reset|network is unreachable|context deadline exceeded/i.test(line),
    )?.trim();
  // A refresh failure can coexist with a known account. An empty or unexpected
  // successful agy command is insufficient evidence to issue a usage request.
  const confirmed = !agy || /^\s*(?:signed|logged) in(?:\s|\.|$)/im.test(cleaned);
  const loggedIn = !notSignedIn && confirmed && (exitCode === 0 || Boolean(signedInMatch));

  // Extract email if present (e.g. "Signed in as user@example.com (Google OAuth).")
  const emailMatch = cleaned.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  let accountLabel: string | undefined = emailMatch?.[1] ?? signedInMatch?.[1];

  if (!accountLabel && loggedIn) {
    const signedInAs = cleaned.match(/(?:signed|logged) in(?: as| using)?\s+([^\n(.]+)/i);
    if (signedInAs?.[1]?.trim()) {
      accountLabel = signedInAs[1].trim().slice(0, 60);
    } else if (/codex/i.test(runtimeId) && /logged in/i.test(cleaned)) {
      accountLabel = "ChatGPT";
    }
  }

  const firstMeaningfulLine = cleaned
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^warning:/i.test(l));
  const probeError = transientLine ||
    (!loggedIn && !notSignedIn ? firstMeaningfulLine || `状态检测失败 (exit ${exitCode})` : undefined);

  return {
    loggedIn,
    ...(accountLabel ? { accountLabel } : {}),
    ...(firstMeaningfulLine ? { detail: firstMeaningfulLine.slice(0, 160) } : {}),
    ...(transientLine ? { stale: true } : {}),
    ...(probeError ? { error: probeError.slice(0, 200) } : {}),
    checkedAt,
  };
}
