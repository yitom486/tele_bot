import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AppConfig } from "../config/schema";
import type { PrincipalId } from "../domain/models";
import type { WebRtcOfferResult, WebRtcRelayPort } from "../ports/outbound";

export interface WebRtcRelayAdapterOptions {
  fetchImpl?: typeof fetch;
  healthTimeoutMs?: number;
}

/**
 * Outbound adapter bridging `tele_bot` HTTP/WS gateway to the Go `pion/webrtc` relay sidecar.
 */
export class WebRtcRelayAdapter implements WebRtcRelayPort {
  private readonly sidecarUrl: string;
  private readonly internalSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly healthTimeoutMs: number;
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private ready = false;
  private instanceId = "";

  constructor(
    private readonly config: AppConfig,
    options?: WebRtcRelayAdapterOptions,
  ) {
    this.sidecarUrl = config.webapp.webrtc.sidecarUrl.replace(/\/+$/, "");
    this.internalSecret = randomBytes(16).toString("hex");
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.healthTimeoutMs = options?.healthTimeoutMs ?? 5_000;
  }

  isReady(): boolean {
    return this.ready;
  }

  getClientIceServers(): Array<{ urls: string[] }> {
    const servers = this.config.webapp.webrtc.stunServers.filter(Boolean);
    return servers.length > 0 ? [{ urls: servers }] : [];
  }

  private resolveBinaryPath(): string {
    const custom = this.config.webapp.webrtc.binaryPath?.trim();
    if (custom) return custom;
    return resolve(process.cwd(), "sidecars/webrtc-relay/bin/tele-bot-webrtc-relay");
  }

  private resolveListenAddr(): string {
    try {
      const u = new URL(this.sidecarUrl);
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      return `${u.hostname}:${port}`;
    } catch {
      return "127.0.0.1:18990";
    }
  }

  private resolvePublicOrigin(): string {
    const raw = this.config.webapp.publicUrl?.trim();
    if (!raw) return "";
    try {
      return new URL(raw).origin;
    } catch {
      return "";
    }
  }

  private async probeHealthOnce(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.sidecarUrl}/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) return false;
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
      return body.ok === true;
    } catch {
      return false;
    }
  }

  async start(upstreamPort: number, instanceId: string): Promise<void> {
    this.instanceId = instanceId;
    const cfg = this.config.webapp.webrtc;
    if (!cfg.enabled) {
      this.ready = false;
      return;
    }

    if (cfg.autoStart) {
      const binPath = this.resolveBinaryPath();
      if (!existsSync(binPath)) {
        console.warn(
          `[tele_bot] WebRTC relay binary not found at "${binPath}". Run \`bun run webrtc:build\` to enable WebRTC direct routing (continuing without WebRTC).`,
        );
        this.ready = false;
        return;
      }

      const listenAddr = this.resolveListenAddr();
      const publicOrigin = this.resolvePublicOrigin();
      const childEnv: Record<string, string | undefined> = {
        ...process.env,
        RTC_LISTEN_ADDR: listenAddr,
        RTC_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
        RTC_INTERNAL_SECRET: this.internalSecret,
        RTC_INSTANCE_ID: instanceId,
        RTC_STUN_SERVERS: cfg.stunServers.join(","),
        ...(publicOrigin ? { RTC_PUBLIC_ORIGIN: publicOrigin } : {}),
      };

      try {
        this.child = Bun.spawn([binPath], {
          env: childEnv,
          stdout: "inherit",
          stderr: "inherit",
        });
      } catch (err) {
        console.warn(
          `[tele_bot] Failed to spawn WebRTC relay binary: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.ready = false;
        return;
      }
    }

    const deadline = Date.now() + this.healthTimeoutMs;
    while (Date.now() < deadline) {
      if (this.child && this.child.exitCode !== null) {
        console.warn(`[tele_bot] WebRTC relay exited unexpectedly with code ${this.child.exitCode}`);
        this.ready = false;
        return;
      }
      if (await this.probeHealthOnce()) {
        this.ready = true;
        console.info(`[tele_bot] WebRTC relay sidecar ready at ${this.sidecarUrl}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    console.warn(`[tele_bot] WebRTC relay did not become healthy within ${this.healthTimeoutMs}ms (disabled).`);
    this.ready = false;
  }

  async createAnswer(params: {
    pcId?: string;
    principalId: PrincipalId;
    sdp: string;
    type: string;
    instance?: string;
  }): Promise<WebRtcOfferResult> {
    if (!this.ready) {
      throw new Error("WebRTC relay sidecar is not ready");
    }
    const res = await this.fetchImpl(`${this.sidecarUrl}/offer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-relay-secret": this.internalSecret,
      },
      body: JSON.stringify({
        principalId: params.principalId,
        pcId: params.pcId,
        sdp: params.sdp,
        type: params.type,
        instance: params.instance ?? this.instanceId,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(msg || `WebRTC relay /offer HTTP ${res.status}`);
    }
    return (await res.json()) as WebRtcOfferResult;
  }

  async addCandidate(params: {
    principalId: PrincipalId;
    pcId: string;
    candidate: Record<string, unknown>;
  }): Promise<{ ok: boolean }> {
    if (!this.ready) {
      throw new Error("WebRTC relay sidecar is not ready");
    }
    const res = await this.fetchImpl(`${this.sidecarUrl}/candidate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-relay-secret": this.internalSecret,
      },
      body: JSON.stringify({
        principalId: params.principalId,
        pcId: params.pcId,
        candidate: params.candidate,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(msg || `WebRTC relay /candidate HTTP ${res.status}`);
    }
    return (await res.json()) as { ok: boolean };
  }

  async dispose(): Promise<void> {
    this.ready = false;
    const proc = this.child;
    this.child = null;
    if (!proc || proc.exitCode !== null) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
    await Promise.race([
      proc.exited,
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}
