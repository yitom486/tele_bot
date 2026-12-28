import type { TurnCredentials } from "@shared/contracts";
import type { RtcReporter } from "./rtc-journal";
import { ROUTE_PROBE_PATH } from "./routes";
import { IceExchange, type IceAnswer } from "./ice-exchange";

export type IceScope = "lan" | "public" | "relay" | "direct" | "unknown";
export interface IcePong { ms: number; scope: IceScope }

// A browser-side TURN allocation may appear peer-reflexive to the other end.
// A candidate type alone cannot establish whether a direct path is on the LAN.
export function resolveIceScope(hint: unknown, local?: string | null, remote?: string | null): IceScope {
  if (local === "relay" || remote === "relay" || hint === "relay") return "relay";
  if (hint === "lan" || hint === "public") return hint;
  return hint === "direct" || (local && remote) ? "direct" : "unknown";
}

export interface IceDiagnostics {
  state: RTCIceConnectionState;
  handshakeMs?: number;
  signalingFailures: number;
  localType?: string;
  remoteType?: string;
  protocol?: string;
  relayProtocol?: string;
  turnUnavailable?: boolean;
  rttMs?: number;
  bytesSent?: number;
  bytesReceived?: number;
}

export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: any) => any) | null;
  onmessage: ((ev: any) => any) | null;
  onerror: ((ev: any) => any) | null;
  onclose: ((ev: any) => any) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** The peer may already have executed this request. Never automatically replay it. */
export class WebRtcInterruptedError extends Error {
  constructor() {
    super("直连中断，请先核对操作结果，避免重复提交");
  }
}

export interface WebRtcTransportLike {
  isOpen(): boolean;
  canUpload?(): boolean;
  connect(
    iceServers: Array<{ urls: string[] }>,
    instance: string,
    authHeaders: () => Record<string, string>,
    onDrop: (reason?: string) => void,
    onDisconnected?: () => void,
    turnEnabled?: boolean,
    connectTimeoutMs?: number,
    report?: RtcReporter,
  ): Promise<void>;
  diagnostics?(): Promise<IceDiagnostics>;
  restartIce?(): Promise<IcePong>;
  ping(instance: string, timeoutMs?: number): Promise<IcePong>;
  fetchApi(path: string, init?: RequestInit): Promise<Response>;
  openSocket(path: "/ws" | "/ws/terminal", params: URLSearchParams): SocketLike;
  close(): void;
}

const CHUNK_RAW_SIZE = 24 * 1024;
const UPLOAD_HIGH_WATER = 128 * 1024;

function waitForDrain(channel: RTCDataChannel, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const wake = () => {
      channel.removeEventListener("bufferedamountlow", wake);
      channel.removeEventListener("close", wake);
      signal.removeEventListener("abort", wake);
      if (signal.aborted || channel.readyState !== "open") reject(new Error("上传通道已关闭"));
      else resolve();
    };
    channel.addEventListener("bufferedamountlow", wake);
    channel.addEventListener("close", wake);
    signal.addEventListener("abort", wake);
    if (channel.readyState !== "open" || channel.bufferedAmount <= channel.bufferedAmountLowThreshold) wake();
  });
}

// A new relay acknowledges the binary protocol. Older relays accept the
// same ordered channel using the existing JSON/base64 framing.
async function sendBody(channel: RTCDataChannel, id: string, bytes: Uint8Array, binary: boolean, signal: AbortSignal) {
  const key = new TextEncoder().encode(id);
  for (let start = 0; start < bytes.length; start += CHUNK_RAW_SIZE) {
    if (channel.bufferedAmount > UPLOAD_HIGH_WATER) await waitForDrain(channel, signal);
    signal.throwIfAborted();
    const chunk = bytes.subarray(start, start + CHUNK_RAW_SIZE);
    if (binary) {
      const frame = new Uint8Array(1 + key.length + chunk.length);
      frame[0] = key.length;
      frame.set(key, 1);
      frame.set(chunk, 1 + key.length);
      channel.send(frame);
    } else {
      channel.send(JSON.stringify({t: "http_req_chunk", id, b64: bytesToBase64(chunk), done: start + chunk.length === bytes.length}));
    }
  }
  if (binary) channel.send(JSON.stringify({t: "http_req_chunk", id, done: true}));
}

class HandshakeTimeout extends Error {
  constructor(readonly stage: IceExchange["pendingStage"] | "等待数据通道打开") {
    super("WebRTC connect timeout");
  }
}

export function handshakeFailureKind(error: unknown) {
  if (error instanceof HandshakeTimeout) {
    switch (error.stage) {
      case "等待信令应答": return "waitAnswer";
      case "等待对端地址": return "waitAddress";
      case "等待直连路径连通": return "waitPath";
      case "等待数据通道打开": return "waitChannel";
    }
  }
  return error instanceof Error && error.message === "WebRTC connect timeout" ? "timeout" : "failed";
}

export function handshakeIssue(error: unknown) {
  if (error instanceof HandshakeTimeout) return "直连握手超时（" + error.stage + "）";
  const message = error instanceof Error ? error.message : "";
  const status = /^WebRTC \/api\/rtc\/offer HTTP (\d{3})$/.exec(message)?.[1];
  if (status) return "直连信令失败（HTTP " + status + "）";
  if (message === "WebRTC connect timeout") return "直连握手超时";
  if (message === "WebRTC ping timeout") return "直连心跳超时";
  if (message === "RTCPeerConnection unavailable") return "当前浏览器不支持直连";
  if (message.startsWith("ICE ")) return "ICE 未能建立直连";
  if (message.startsWith("DataChannel ")) return "直连数据通道异常";
  return "直连握手失败";
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

interface RelayEnvelope {
  t: string;
  id?: string;
  ts?: number;
  instance?: string;
  scope?: unknown;
  status?: number;
  headers?: Record<string, string>;
  b64?: string;
  done?: boolean;
  error?: string;
  data?: string;
  code?: number;
  reason?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let binary = "";
  const stride = 0x8000;
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + stride)));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

async function serializeRequestBody(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (body == null) return new Uint8Array(0);
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString());
  }
  throw new Error("Unsupported body type for WebRTC tunnel");
}

function makeReqId(prefix: string, seq: number): string {
  return `${prefix}-${seq}-${Math.random().toString(36).slice(2, 7)}`;
}

class RtcTunneledSocket implements SocketLike {
  readyState = WS_CONNECTING;
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  private rxChunks: string[] = [];

  constructor(
    private readonly id: string,
    private readonly sendEnvelope: (env: Record<string, unknown>) => void,
    private readonly onLocalClose: (id: string) => void,
  ) {}

  handleOpened(): void {
    if (this.readyState !== WS_CONNECTING) return;
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  handleMessage(data: string): void {
    if (this.readyState !== WS_OPEN) return;
    this.onmessage?.({ data });
  }

  handleMessageChunk(data: string, done: boolean): void {
    if (this.readyState !== WS_OPEN) return;
    this.rxChunks.push(data);
    if (!done) return;
    const full = this.rxChunks.join("");
    this.rxChunks = [];
    this.onmessage?.({ data: full });
  }

  handleRemoteClose(code = 1000, reason = ""): void {
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.rxChunks = [];
    this.onclose?.({ code, reason });
  }

  send(data: string): void {
    if (this.readyState !== WS_OPEN) {
      throw new Error("WebRTC tunneled socket is not open");
    }
    if (data.length <= CHUNK_RAW_SIZE) {
      this.sendEnvelope({ t: "ws_msg", id: this.id, data });
      return;
    }
    for (let offset = 0; offset < data.length; offset += CHUNK_RAW_SIZE) {
      const end = Math.min(data.length, offset + CHUNK_RAW_SIZE);
      this.sendEnvelope({
        t: "ws_msg_chunk",
        id: this.id,
        data: data.slice(offset, end),
        done: end === data.length,
      });
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.rxChunks = [];
    this.onLocalClose(this.id);
    try {
      this.sendEnvelope({ t: "ws_close", id: this.id, code, reason });
    } catch {
      // DataChannel already closed
    }
    queueMicrotask(() => {
      this.onclose?.({ code, reason });
    });
  }
}

export class BrowserWebRtcTransport implements WebRtcTransportLike {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private uploadDc: RTCDataChannel | null = null;
  private binaryUploads = false;
  private authHeaders: () => Record<string, string> = () => ({});
  private turnRequest?: AbortController;
  private turnExpiresAt?: number;
  private turnUnavailable = false;
  private handshakeMs?: number;
  private exchange?: IceExchange;
  private dropped = false;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private onDropCb: ((reason?: string) => void) | null = null;
  private renegotiate?: () => Promise<IcePong>;

  // Read on demand. Never expose raw RTC reports, IPs, credentials or SDP.
  async diagnostics(): Promise<IceDiagnostics> {
    const pc = this.pc;
    const summary: IceDiagnostics = {
      state: pc?.iceConnectionState ?? "closed",
      handshakeMs: this.handshakeMs,
      turnUnavailable: this.turnUnavailable,
      signalingFailures: this.exchange?.failures ?? 0,
    };
    if (!pc) return summary;
    const stats = await pc.getStats().catch(() => undefined);
    if (!stats) return summary;
    let selected: string | undefined;
    let nominated: string | undefined;
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) selected = report.selectedCandidatePairId;
      if (report.type === "candidate-pair" && report.nominated && report.state === "succeeded") nominated = report.id;
    });
    const pair = stats.get(selected ?? nominated ?? "");
    if (!pair) return summary;
    const local = stats.get(pair.localCandidateId);
    return {
      ...summary,
      localType: local?.candidateType,
      remoteType: stats.get(pair.remoteCandidateId)?.candidateType,
      protocol: local?.protocol,
      relayProtocol: local?.relayProtocol,
      rttMs: typeof pair.currentRoundTripTime === "number" ? Math.round(pair.currentRoundTripTime * 1000) : undefined,
      bytesSent: pair.bytesSent,
      bytesReceived: pair.bytesReceived,
    };
  }

  async restartIce() {
    if (!this.isOpen() || !this.renegotiate) throw new Error("ICE restart unavailable");
    // The Go peer holds its own short-lived allocation credentials. Rebuild
    // both endpoints via the normal reconnect path when a restart needs fresh ones.
    if (this.turnExpiresAt && Date.now() + 30_000 >= this.turnExpiresAt) throw new Error("ICE credentials expired");
    return this.renegotiate();
  }
  private seq = 0;

  private readonly pendingPings = new Map<
    string,
    { resolve: (msg: RelayEnvelope) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly pendingHttp = new Map<
    string,
    {
      channel: RTCDataChannel;
      status?: number;
      headers?: Record<string, string>;
      chunks: Uint8Array[];
      resolve: (res: Response) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanupAbort?: () => void;
    }
  >();
  private readonly sockets = new Map<string, RtcTunneledSocket>();

  isOpen(): boolean {
    return Boolean(this.pc && this.dc && this.dc.readyState === "open" && !this.dropped);
  }

  canUpload(): boolean {
    return this.uploadDc?.readyState === "open";
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.dc || this.dc.readyState !== "open") {
      throw new Error("WebRTC DataChannel is not open");
    }
    this.dc.send(JSON.stringify(payload));
  }

  private handleTransportDrop(reason: string): void {
    if (this.dropped) return;
    this.dropped = true;
    const cb = this.onDropCb;
    this.onDropCb = null;
    cb?.(reason);
    this.cleanupInternal(reason);
  }

  private cleanupInternal(reason: string): void {
    this.turnRequest?.abort();
    this.turnRequest = undefined;
    this.exchange?.close();
    this.exchange = undefined;
    clearTimeout(this.disconnectTimer);
    this.renegotiate = undefined;
    this.binaryUploads = false;
    this.authHeaders = () => ({});
    const upload = this.uploadDc;
    this.uploadDc = null;
    upload?.close();
    for (const [, p] of this.pendingPings) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pendingPings.clear();

    for (const [, h] of this.pendingHttp) {
      clearTimeout(h.timer);
      h.cleanupAbort?.();
      h.reject(new WebRtcInterruptedError());
    }
    this.pendingHttp.clear();

    for (const [, sock] of this.sockets) {
      sock.handleRemoteClose(1006, reason);
    }
    this.sockets.clear();

    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    this.pc = null;
  }

  private onChannelMessage(rawData: unknown, channel: RTCDataChannel): void {
    let env: RelayEnvelope;
    try {
      env = JSON.parse(String(rawData)) as RelayEnvelope;
    } catch {
      return;
    }
    const id = env.id ?? "";
    if (channel === this.uploadDc && env.t === "upload_ready") {
      this.binaryUploads = true;
      return;
    }
    if (env.t?.startsWith("http_")) {
      if (this.pendingHttp.get(id)?.channel !== channel) return;
    } else if (channel !== this.dc) return;
    switch (env.t) {
      case "pong": {
        const pending = this.pendingPings.get(id);
        if (!pending) return;
        this.pendingPings.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(env);
        return;
      }
      case "http_res_head": {
        const pending = this.pendingHttp.get(id);
        if (!pending) return;
        pending.status = env.status ?? 200;
        pending.headers = env.headers ?? {};
        return;
      }
      case "http_res_chunk": {
        const pending = this.pendingHttp.get(id);
        if (!pending) return;
        if (env.b64) {
          pending.chunks.push(base64ToBytes(env.b64));
        }
        if (!env.done) return;
        this.pendingHttp.delete(id);
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();

        let total = 0;
        for (const c of pending.chunks) total += c.length;
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of pending.chunks) {
          merged.set(c, offset);
          offset += c.length;
        }
        const status = pending.status ?? 200;
        const headers = new Headers(pending.headers ?? {});
        const body = status === 204 || status === 304 ? null : merged;
        pending.resolve(new Response(body, { status, headers }));
        return;
      }
      case "http_res_err": {
        const pending = this.pendingHttp.get(id);
        if (!pending) return;
        this.pendingHttp.delete(id);
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        pending.reject(new Error(env.error || "WebRTC HTTP error"));
        return;
      }
      case "ws_opened": {
        this.sockets.get(id)?.handleOpened();
        return;
      }
      case "ws_msg": {
        this.sockets.get(id)?.handleMessage(env.data ?? "");
        return;
      }
      case "ws_msg_chunk": {
        this.sockets.get(id)?.handleMessageChunk(env.data ?? "", Boolean(env.done));
        return;
      }
      case "ws_close": {
        const sock = this.sockets.get(id);
        if (!sock) return;
        this.sockets.delete(id);
        sock.handleRemoteClose(env.code ?? 1000, env.reason ?? "");
      }
    }
  }

  async connect(
    iceServers: Array<{ urls: string[] }>,
    instance: string,
    authHeaders: () => Record<string, string>,
    onDrop: (reason?: string) => void,
    onDisconnected?: () => void,
    turnEnabled = false,
    connectTimeoutMs = 12_000,
    report?: RtcReporter,
  ): Promise<void> {
    this.close();
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("RTCPeerConnection unavailable");
    }

    this.dropped = false;
    this.onDropCb = onDrop;
    const servers: RTCIceServer[] = [...iceServers];
    this.turnExpiresAt = undefined;
    this.turnUnavailable = false;
    if (turnEnabled) {
      const request = new AbortController();
      this.turnRequest = request;
      const timer = setTimeout(() => request.abort(), 2_500);
      try {
        const response = await fetch("/api/rtc/turn", {
          method: "POST", headers: authHeaders(), redirect: "error", cache: "no-store", signal: request.signal,
        });
        if (!response.ok) throw new Error("TURN unavailable");
        const turn = await response.json() as TurnCredentials;
        if (this.turnRequest !== request) throw new Error("Negotiation cancelled");
        servers.push({ urls: turn.urls, username: turn.username, credential: turn.credential });
        this.turnExpiresAt = Date.now() + turn.ttlSeconds * 1_000;
      } catch {
        if (this.turnRequest !== request) throw new Error("Negotiation cancelled");
        this.turnUnavailable = true;
      } finally {
        clearTimeout(timer);
        if (this.turnRequest === request) this.turnRequest = undefined;
      }
    }
    const pc = new RTCPeerConnection({ iceServers: servers });
    const dc = pc.createDataChannel("tele-bot", { ordered: true });
    this.pc = pc;
    this.dc = dc;

    this.authHeaders = authHeaders;
    const upload = pc.createDataChannel("tele-bot", { ordered: true, protocol: "tele-bot-upload-v1" });
    this.uploadDc = upload;
    upload.bufferedAmountLowThreshold = UPLOAD_HIGH_WATER / 2;
    upload.onmessage = (ev) => {
      if (this.uploadDc === upload) this.onChannelMessage(ev.data, upload);
    };
    upload.onclose = upload.onerror = () => {
      if (this.uploadDc !== upload) return;
      this.uploadDc = null;
      this.binaryUploads = false;
      for (const [id, request] of this.pendingHttp) {
        if (request.channel !== upload) continue;
        this.pendingHttp.delete(id);
        clearTimeout(request.timer);
        request.cleanupAbort?.();
        request.reject(new Error("上传通道已关闭"));
      }
    };

    let serverPcId: string | null = null;
    let resolveGather = () => {};
    pc.onicecandidate = (ev) => {
      if (this.pc !== pc) return;
      if (ev.candidate) this.exchange?.local(ev.candidate.toJSON());
      resolveGather();
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") resolveGather();
    };

    const openPromise = new Promise<void>((resolve, reject) => {
      const fail = (reason: string) => {
        reject(new Error(reason));
        if (this.pc === pc) this.handleTransportDrop(reason);
      };
      dc.onopen = () => resolve();
      dc.onclose = () => fail("DataChannel closed");
      dc.onerror = () => fail("DataChannel error");
      pc.oniceconnectionstatechange = () => {
        if (this.pc !== pc) return;
        clearTimeout(this.disconnectTimer);
        const state = pc.iceConnectionState;
        if (state === "failed" || state === "closed") {
          fail(`ICE ${state}`);
        } else if (state === "disconnected") {
          // Allow a short radio handoff without abandoning an otherwise healthy peer.
          this.disconnectTimer = setTimeout(() => {
            if (pc.iceConnectionState !== "disconnected") return;
            if (this.renegotiate && onDisconnected) onDisconnected();
            else fail("ICE disconnected");
          }, 2_000);
        }
      };
    });

    dc.onmessage = (ev) => {
      if (this.dc === dc) this.onChannelMessage(ev.data, dc);
    };

    // A restart reuses the channel during a possible radio handoff. Keep the
    // original grace period even after a series of quick initial connections.
    const budget = (restart: boolean) => restart ? Math.max(12_000, connectTimeoutMs) : connectTimeoutMs;
    const negotiate = async (signal: AbortSignal, restart: boolean) => {
      const previousId = serverPcId;
      this.exchange?.close();
      const exchange = new IceExchange(pc, authHeaders, undefined, budget(restart), report);
      this.exchange = exchange;
      const gatherPromise = new Promise<void>((resolve) => { resolveGather = resolve; });
      const offer = await pc.createOffer({ iceRestart: restart });
      await pc.setLocalDescription(offer);
      const timeout = setTimeout(resolveGather, 150);
      await gatherPromise;
      clearTimeout(timeout);

      if (signal.aborted || this.pc !== pc) throw new Error("Negotiation cancelled");
      // Earlier candidates are in the SDP. Retain the rest while the offer
      // is in flight, including during an ICE restart on the same peer.
      const localDesc = pc.localDescription ?? offer;
      const offerStart = performance.now();
      const offerRes = await fetch("/api/rtc/offer", {
        signal,
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        redirect: "error",
        body: JSON.stringify({ trickle: true, sdp: localDesc.sdp, type: localDesc.type, pcId: previousId ?? undefined }),
      });
      if (!signal.aborted && this.pc === pc) report?.("offer", {
        status: offerRes.status, ms: performance.now() - offerStart,
      });
      if (!offerRes.ok) {
        throw new Error(`WebRTC /api/rtc/offer HTTP ${offerRes.status}`);
      }
      const ans = (await offerRes.json()) as IceAnswer;
      if (restart && ans.pcId !== previousId) throw new Error("ICE restart peer mismatch");
      if (signal.aborted || this.pc !== pc) throw new Error("Negotiation cancelled");
      serverPcId = ans.pcId;
      await pc.setRemoteDescription({ type: ans.type, sdp: ans.sdp });
      exchange.start(localDesc.sdp ?? "", ans);
    };
    const handshake = async (restart: boolean) => {
      const started = performance.now();
      this.handshakeMs = undefined;
      const abort = new AbortController();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([openPromise, negotiate(abort.signal, restart)]),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => {
              const connected = pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
              reject(new HandshakeTimeout(connected ? "等待数据通道打开" : this.exchange?.pendingStage ?? "等待信令应答"));
            }, budget(restart));
          }),
        ]);
        const rtt = await this.ping(instance, restart ? 5_000 : 2_500);
        this.handshakeMs = Math.round(performance.now() - started);
        return rtt;
      } finally {
        abort.abort();
        clearTimeout(deadline);
      }
    };
    try {
      await handshake(false);
      this.renegotiate = () => handshake(true);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async ping(instance: string, timeoutMs = 2_500): Promise<IcePong> {
    if (!this.isOpen()) throw new Error("WebRTC DataChannel closed");
    const id = makeReqId("ping", ++this.seq);
    const start = performance.now();
    const pong = await new Promise<RelayEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        reject(new Error("WebRTC ping timeout"));
      }, timeoutMs);
      this.pendingPings.set(id, { resolve, reject, timer });
      try {
        this.sendJson({ t: "ping", id, ts: Date.now() });
      } catch (err) {
        clearTimeout(timer);
        this.pendingPings.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    if (pong.instance && pong.instance !== instance) {
      throw new Error("WebRTC instance mismatch");
    }
    const ms = Math.round(performance.now() - start);
    let pair: RTCIceCandidatePair | null | undefined;
    try {
      pair = this.pc?.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
    } catch {
      // Missing diagnostics must never make a successful heartbeat fail.
    }
    return { ms, scope: resolveIceScope(pong.scope, pair?.local?.type, pair?.remote?.type) };
  }

  async fetchApi(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.isOpen()) throw new Error("直连已断开，请求未发出");
    if (init.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const id = makeReqId("http", ++this.seq);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = method === "GET" && path === ROUTE_PROBE_PATH
      ? {}
      : { ...this.authHeaders(), ...normalizeHeaders(init.headers) };
    const upload = method === "POST" && /^\/api\/sessions\/[^/?]+\/uploads\//.test(path);
    const channel = upload ? this.uploadDc : this.dc;
    if (!channel || channel.readyState !== "open") throw new Error("直连已断开，请求未发出");
    const bodyBytes = await serializeRequestBody(init.body);
    init.signal?.throwIfAborted();

    return new Promise<Response>((resolve, reject) => {
      const producer = new AbortController();
      const cleanup = () => {
        producer.abort();
        init.signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown) => {
        if (!this.pendingHttp.delete(id)) return;
        clearTimeout(timer);
        cleanup();
        if (bodyBytes.length > CHUNK_RAW_SIZE && channel.readyState === "open") {
          try { channel.send(JSON.stringify({ t: "http_req_cancel", id })); } catch { /* closing */ }
        }
        reject(error);
      };
      const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
      const timeoutMs = upload ? 55_000 : method === "GET" ? 15_000 : 30_000;
      const timer = setTimeout(() => fail(new WebRtcInterruptedError()), timeoutMs);
      init.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingHttp.set(id, { channel, chunks: [], resolve, reject, timer, cleanupAbort: cleanup });

      try {
        const head = { t: "http_req", id, method, path, headers, hasBody: bodyBytes.length > 0 };
        if (!bodyBytes.length) {
          channel.send(JSON.stringify(head));
        } else if (bodyBytes.length <= CHUNK_RAW_SIZE) {
          channel.send(JSON.stringify({ ...head, b64: bytesToBase64(bodyBytes), done: true }));
        } else {
          channel.send(JSON.stringify(head));
          void sendBody(channel, id, bodyBytes, upload && this.binaryUploads, producer.signal).catch(fail);
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  openSocket(path: "/ws" | "/ws/terminal", params: URLSearchParams): SocketLike {
    if (!this.isOpen()) throw new Error("WebRTC DataChannel closed");
    const id = makeReqId("ws", ++this.seq);
    const qs = params.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    const sock = new RtcTunneledSocket(
      id,
      (env) => this.sendJson(env),
      (closedId) => {
        this.sockets.delete(closedId);
      },
    );
    this.sockets.set(id, sock);
    try {
      this.sendJson({ t: "ws_open", id, path: fullPath });
    } catch (err) {
      this.sockets.delete(id);
      queueMicrotask(() => {
        sock.onerror?.(err);
        sock.handleRemoteClose(1006, err instanceof Error ? err.message : String(err));
      });
    }
    return sock;
  }

  close(): void {
    this.dropped = true;
    this.onDropCb = null;
    this.cleanupInternal("WebRTC transport closed");
  }
}
