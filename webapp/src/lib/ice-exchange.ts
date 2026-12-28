import type { RtcReporter } from "./rtc-journal";

export interface IceAnswer {
  pcId: string;
  sdp: string;
  type: RTCSdpType;
  gatherId?: string;
  complete?: boolean;
}

function candidatesIn(sdp: string) {
  return new Set(sdp.split(/\r?\n/).filter(line => line.startsWith("a=candidate:")).map(line => line.slice(2)));
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

// Each exchange belongs to one offer. A restart invalidates queued candidates,
// in-flight requests and retries, even when the peer ID stays the same.
export class IceExchange {
  private readonly abort = new AbortController();
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly sent = new Set<string>();
  private pending: RTCIceCandidateInit[] = [];
  private answer?: IceAnswer;
  private ufrag?: string;
  failures = 0;
  private receivedAddress = false;

  get pendingStage() {
    if (!this.answer) return "等待信令应答";
    return this.receivedAddress ? "等待直连路径连通" : "等待对端地址";
  }

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly auth: () => Record<string, string>,
    private readonly request: (path: string, init: RequestInit) => Promise<Response> = (path, init) => fetch(path, init),
    timeoutMs = 12_000,
    private readonly report?: RtcReporter,
  ) {
    this.deadline = setTimeout(() => this.close(), timeoutMs);
  }

  close() {
    clearTimeout(this.deadline);
    this.abort.abort();
    this.pending = [];
  }

  local(candidate: RTCIceCandidateInit) {
    if (this.abort.signal.aborted || !candidate.candidate) return;
    if (!this.answer) {
      if (this.pending.length < 64) this.pending.push(candidate);
      return;
    }
    if (this.ufrag && candidate.usernameFragment && this.ufrag !== candidate.usernameFragment) return;
    if (this.sent.has(candidate.candidate)) return;
    this.sent.add(candidate.candidate);
    void this.post("candidate", { candidate });
  }

  start(offer: string, answer: IceAnswer) {
    if (this.abort.signal.aborted) return;
    this.answer = answer;
    this.ufrag = /^a=ice-ufrag:(\S+)/m.exec(offer)?.[1];
    for (const candidate of candidatesIn(offer)) this.sent.add(candidate);
    for (const candidate of this.pending) this.local(candidate);
    this.pending = [];
    const remote = candidatesIn(answer.sdp);
    this.receivedAddress = remote.size > 0;
    if (answer.gatherId && !answer.complete) void this.receive(remote);
  }

  private async post(route: "candidate" | "candidates", extra = {}) {
    const { pcId, gatherId } = this.answer!;
    const { signal } = this.abort;
    let status: number | undefined;
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      if (attempt) await wait(attempt * 200, signal);
      if (signal.aborted) return;
      const started = performance.now();
      const attemptAbort = new AbortController();
      const cancel = () => attemptAbort.abort();
      signal.addEventListener("abort", cancel, { once: true });
      // Retrying with the same cutoff discards every answer on a slow ingress.
      // The exchange deadline still aborts all attempts at the handshake limit.
      const timeout = setTimeout(cancel, 2_500 * 2 ** attempt);
      try {
        const response = await this.request("/api/rtc/" + route, {
          method: "POST",
          headers: { "content-type": "application/json", ...this.auth() },
          redirect: "error",
          body: JSON.stringify({ pcId, gatherId, ...extra }),
          signal: attemptAbort.signal,
        });
        status = response.status;
        const metrics = { attempt: attempt + 1, status, ms: performance.now() - started };
        if (response.ok) {
          const batch: { candidates: string[]; complete: boolean } = await response.json();
          if (!signal.aborted) this.report?.(route, {
            ...metrics, count: Array.isArray(batch.candidates) ? batch.candidates.length : undefined,
          });
          return batch;
        }
        if (!signal.aborted) this.report?.(route, metrics);
        if (status < 500 && status !== 408 && status !== 429) break;
      } catch {
        if (!signal.aborted) this.report?.(route, {
          attempt: attempt + 1, ms: performance.now() - started,
          outcome: attemptAbort.signal.aborted ? "timeout" : "error",
        });
        status = undefined;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
      }
    }
    if (!signal.aborted) {
      this.failures++;
      console.warn("[WebRTC] ICE signaling failed", route, status ?? "network");
    }
  }

  private async receive(seen: Set<string>) {
    const { signal } = this.abort;
    for (let delay = 120; !signal.aborted; delay = Math.min(delay * 2, 1_000)) {
      await wait(delay, signal);
      if (signal.aborted) return;
      const batch = await this.post("candidates");
      if (!batch || !Array.isArray(batch.candidates)) return;
      for (const candidate of batch.candidates) {
        if (signal.aborted) return;
        if (seen.has(candidate)) continue;
        try {
          // tele_bot negotiates a single data-only m-line.
          await this.pc.addIceCandidate({ candidate, sdpMLineIndex: 0 });
          this.receivedAddress = true;
          seen.add(candidate);
        } catch {
          if (!signal.aborted) {
            this.failures++;
            this.report?.("rejected");
          }
        }
      }
      if (batch.complete) return;
    }
  }
}
