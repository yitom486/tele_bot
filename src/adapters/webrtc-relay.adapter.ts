import { createHmac, randomBytes } from "node:crypto";
import { omitGatewaySecretEnv } from "../shared/gateway-env";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AppConfig } from "../config/schema";
import type { PrincipalId } from "../domain/models";
import type { WebRtcCandidateSnapshot, WebRtcOfferResult, WebRtcRelayPort } from "../ports/outbound";

export interface WebRtcRelayAdapterOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  healthTimeoutMs?: number;
  healthRetryMs?: number;
  turnSecret?: string;
}

/**
 * Outbound adapter bridging `tele_bot` HTTP/WS gateway to the Go `pion/webrtc` relay sidecar.
 */
export class WebRtcRelayAdapter implements WebRtcRelayPort {
  private readonly sidecarUrl: string;
  private readonly internalSecret: string;
  private readonly turnSecret?: string;
  private readonly fetchImpl: NonNullable<WebRtcRelayAdapterOptions["fetchImpl"]>;
  private readonly healthTimeoutMs: number;
  private readonly healthRetryMs: number;
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private ready = false;
  private healthRetry?: ReturnType<typeof setTimeout>;
  private lifecycle = 0;
  private instanceId = "";

  constructor(
    private readonly config: AppConfig,
    options?: WebRtcRelayAdapterOptions,
  ) {
    this.sidecarUrl = config.webapp.webrtc.sidecarUrl.replace(/\/+$/, "");
    this.internalSecret = randomBytes(16).toString("hex");
    if (config.webapp.webrtc.turn) {
      this.turnSecret = (options?.turnSecret ?? process.env.TELE_BOT_TURN_SECRET)?.trim();
      if (!this.turnSecret) throw new Error("webapp.webrtc.turn requires TELE_BOT_TURN_SECRET");
    }
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.healthTimeoutMs = options?.healthTimeoutMs ?? 5_000;
    this.healthRetryMs = options?.healthRetryMs ?? 5_000;
  }

  isReady(): boolean {
    return this.ready;
  }

  // coturn REST credentials. Use an opaque suffix so no user ID leaves the gateway.
  issueTurnCredentials() {
    const turn = this.config.webapp.webrtc.turn;
    if (!turn || !this.turnSecret) return undefined;
    const expires = Math.floor(Date.now() / 1000) + turn.ttlSeconds;
    const username = expires + ":" + randomBytes(12).toString("hex");
    const credential = createHmac("sha1", this.turnSecret).update(username).digest("base64");
    return { urls: turn.urls, username, credential, ttlSeconds: turn.ttlSeconds };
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

  private retryHealth(lifecycle: number): void {
    this.healthRetry = setTimeout(async () => {
      if (this.child && this.child.exitCode !== null) return;
      const ready = await this.probeHealthOnce();
      if (lifecycle !== this.lifecycle) return;
      if (!ready) return this.retryHealth(lifecycle);
      this.ready = true;
      console.info("[tele_bot] WebRTC relay recovered after slow startup.");
    }, this.healthRetryMs);
    this.healthRetry.unref?.();
  }

  async start(upstreamPort: number, instanceId: string): Promise<void> {
    const lifecycle = ++this.lifecycle;
    clearTimeout(this.healthRetry);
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
        ...omitGatewaySecretEnv(process.env),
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
      const healthy = await this.probeHealthOnce();
      if (lifecycle !== this.lifecycle) return;
      if (healthy) {
        this.ready = true;
        console.info(`[tele_bot] WebRTC relay sidecar ready at ${this.sidecarUrl}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (lifecycle !== this.lifecycle) return;
    console.warn("[tele_bot] Slow WebRTC relay startup. Retrying health checks in background.");
    this.retryHealth(lifecycle);
    this.ready = false;
  }

  async createAnswer(params: {
    trickle?: boolean;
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
        trickle: params.trickle,
        turn: params.pcId ? undefined : this.issueTurnCredentials(),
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

  async readCandidates(params: {
    principalId: PrincipalId;
    pcId: string;
    gatherId: string;
  }): Promise<WebRtcCandidateSnapshot> {
    if (!this.ready) throw new Error("WebRTC relay sidecar is not ready");
    const res = await this.fetchImpl(this.sidecarUrl + "/candidates", {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-secret": this.internalSecret },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) throw new Error("WebRTC relay /candidates HTTP " + res.status);
    return (await res.json()) as WebRtcCandidateSnapshot;
  }

  async addCandidate(params: {
    gatherId?: string;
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
        gatherId: params.gatherId,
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
    this.lifecycle++;
    clearTimeout(this.healthRetry);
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
