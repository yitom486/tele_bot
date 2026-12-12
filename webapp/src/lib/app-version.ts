export function parseAppVersion(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value) ? value : null;
}

// Check the static deployment that served this page, independent of the selected API route.
export async function fetchAppVersion(): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch("/version.json", {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("Version check failed");
    const data: unknown = await response.json();
    const version = parseAppVersion(data && typeof data === "object" && "version" in data ? data.version : null);
    if (!version) throw new Error("Invalid app version");
    return version;
  } finally {
    clearTimeout(timeout);
  }
}
