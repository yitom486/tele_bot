import { Database } from "bun:sqlite";
import { statfs, lstat } from "node:fs/promises";
import { connect } from "node:net";
import { connect as connectTls } from "node:tls";
import type { ServiceTarget } from "../config/schema";
import {
  TLS_REFRESH_MS,
  type DatabaseStatus,
  type ServiceReading,
  type TlsStatus,
} from "../shared/operations";

type Target = Extract<ServiceTarget, { kind: "tls" | "disk" | "sqlite" | "redis" }>;
type Certificate = { state: TlsStatus; expiresAt: number | null };

function certificateError(code: unknown): TlsStatus {
  if (code === "CERT_HAS_EXPIRED") return "expired";
  if (typeof code === "string" && /CERT|ISSUER|SELF_SIGNED|VERIFY_LEAF/.test(code)) return "invalid";
  return "unreachable";
}

// Only the visitor-facing handshake. Do not request HTTP content or retain certificate identities.
export function readCertificate(origin: string, signal: AbortSignal): Promise<Certificate> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve) => {
    const socket = connectTls({
      host: hostname,
      servername: hostname,
      port: Number(port || 443),
      rejectUnauthorized: true,
    });
    const abort = () => finish("unreachable");
    function finish(state: TlsStatus, expiresAt: number | null = null) {
      signal.removeEventListener("abort", abort);
      socket.off("close", abort);
      socket.destroy();
      resolve({ state, expiresAt });
    }
    socket.once("error", (e) => finish(certificateError("code" in e ? e.code : null)));
    socket.once("close", abort);
    socket.once("secureConnect", () => {
      if (!socket.authorized) return finish(certificateError(socket.authorizationError));
      try {
        const expiry = Date.parse(socket.getPeerCertificate().valid_to);
        if (!Number.isFinite(expiry)) return finish("invalid");
        finish(expiry <= Date.now() ? "expired" : "valid", expiry);
      } catch {
        finish("invalid");
      }
    });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

// Only loopback PING. Never send credentials, read keys or pass a server reply to the model.
function redisPing(port: number, signal: AbortSignal): Promise<DatabaseStatus> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const abort = () => finish("unavailable");
    function finish(state: DatabaseStatus) {
      signal.removeEventListener("abort", abort);
      socket.off("close", abort);
      socket.destroy();
      resolve(state);
    }
    socket.once("error", abort);
    socket.once("close", abort);
    socket.once("connect", () => socket.write("*1\r\n$4\r\nPING\r\n"));
    let data = "";
    socket.on("data", (chunk) => {
      if (data.length + chunk.length > 512) return abort();
      data += chunk.toString("utf8");
      if (data.includes("\r\n"))
        finish(
          data === "+PONG\r\n" ? "ready" : data.startsWith("-NOAUTH ") ? "auth_required" : "unavailable",
        );
    });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

async function sqliteSize(path: string) {
  if (!(await lstat(path)).isFile()) return null;
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .query<{ bytes: number }, []>(
        "SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size",
      )
      .get();
    return row && row.bytes > 0 ? Math.ceil((row.bytes / 1048576) * 100) / 100 : null;
  } finally {
    db.close();
  }
}

export class InfrastructureProbe {
  private readonly certificates = new WeakMap<Target, Extract<ServiceReading, { kind: "tls" }>>();
  constructor(private readonly handshake = readCertificate) {}
  async read(target: Target, signal: AbortSignal): Promise<ServiceReading> {
    const { kind, name } = target;
    const at = Date.now();
    const start = performance.now();
    const base = () => ({ name, at, durationMs: Math.round(performance.now() - start) });
    const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    switch (kind) {
      case "tls": {
        const last = this.certificates.get(target);
        if (
          last &&
          last.state === "valid" &&
          last.expiresAt !== null &&
          last.expiresAt > at &&
          at >= last.at &&
          at - last.at < TLS_REFRESH_MS
        )
          return last;
        const result = await this.handshake(target.origin, deadline()).catch((): Certificate => ({
          state: "unreachable",
          expiresAt: null,
        }));
        const sample = { ...base(), kind, ...result } satisfies ServiceReading;
        this.certificates.set(target, sample);
        return sample;
      }
      case "disk": {
        const fs = await statfs(target.path).catch(() => null);
        if (!fs || fs.blocks <= 0 || fs.bsize <= 0)
          return { ...base(), kind, usedPercent: null, freeMiB: null };
        const used = fs.blocks - fs.bfree;
        const available = Math.max(fs.bavail, 0);
        return {
          ...base(),
          kind,
          usedPercent: Math.round((1000 * used) / Math.max(1, used + available)) / 10,
          freeMiB: Math.floor((available * fs.bsize) / 1048576),
        };
      }
      case "redis": {
        const state = await redisPing(target.port, deadline()).catch(() => "unavailable" as const);
        return { ...base(), kind, state };
      }
      case "sqlite": {
        const sizeMiB = await sqliteSize(target.path).catch(() => null);
        return { ...base(), kind, state: sizeMiB === null ? "unavailable" : "ready", sizeMiB };
      }
    }
  }
}
