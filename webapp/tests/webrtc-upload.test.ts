import { expect, test } from "bun:test";
import { BrowserWebRtcTransport, handshakeIssue, resolveIceScope } from "../src/lib/webrtc-transport";

class Channel extends EventTarget {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (ev: {data: string}) => void;
  frames: (string | Uint8Array)[] = [];
  receive(message: object) {
    this.onmessage?.({data: JSON.stringify(message)});
  }
  send(data: string | Uint8Array) {
    this.frames.push(data);
    if (typeof data !== "string") return;
    const env = JSON.parse(data);
    if (env.t === "ping") this.receive({t: "pong", id: env.id});
    if (env.done) this.receive({t: "http_res_chunk", id: env.id, done: true});
  }
  close() { this.readyState = "closed"; this.onclose?.(); }
}

test("signal late ICE candidates and let the chat ping while an upload waits for drain", async () => {
  const channels: Channel[] = [];
  const candidates: string[] = [];
  let late = () => {};
  class Peer {
    onicecandidate?: (e: object) => void;
    createDataChannel() {
      const channel = new Channel();
      channels.push(channel);
      return channel;
    }
    createOffer() { return { sdp: "test", type: "offer" }; }
    setLocalDescription() {
      this.onicecandidate?.({candidate: null});
      late = () => this.onicecandidate?.({candidate: {toJSON: () => ({candidate: "late"})}});
    }
    setRemoteDescription() { for (const dc of channels) dc.onopen?.(); }
    close() {}
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  const fetch = globalThis.fetch;
  const rtc = new BrowserWebRtcTransport();
  try {
    Object.defineProperty(globalThis, "RTCPeerConnection", {configurable:true,value:Peer});
    Object.assign(globalThis, { fetch: async (path: string, init: RequestInit) => {
      if (path.endsWith("/offer")) late();
      else candidates.push(JSON.parse(String(init.body)).candidate.candidate);
      return Response.json({pcId: "server", type: "answer", sdp:"test"});
    }});
    await rtc.connect([], "instance", () => ({}), () => {});
    expect(candidates).toEqual(["late"]);
    await rtc.restartIce();
    expect(candidates).toEqual(["late", "late"]);
    const [chat, upload] = channels;
    upload.bufferedAmount = 512 * 1024;
    upload.receive({t:"upload_ready"});
    const path = "/api/sessions/s/uploads/digest/1048576/part?offset=0";
    const init = {method: "POST", body: new Uint8Array(1048576)};
    const pending = rtc.fetchApi(path, init);
    await rtc.ping("instance");
    expect(upload.frames.some(f => typeof f !== "string")).toBe(false);
    expect(chat.frames.every(f => typeof f === "string" && JSON.parse(f).t === "ping")).toBe(true);
    upload.bufferedAmount = 0;
    upload.dispatchEvent(new Event("bufferedamountlow"));
    expect((await pending).status).toBe(200);
    const raw = upload.frames.filter(f => typeof f !== "string");
    expect(raw.reduce((total, f) => total + f.byteLength - 1 - f[0], 0)).toBe(init.body.length);
    upload.bufferedAmount = 512 * 1024;
    const abort = new AbortController();
    const cancelled = rtc.fetchApi(path, {...init, signal: abort.signal});
    await rtc.ping("instance");
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    upload.close();
    expect(rtc.isOpen()).toBe(true);
  } finally {
    rtc.close();
    globalThis.fetch = fetch;
    if (original) Object.defineProperty(globalThis, "RTCPeerConnection", original);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
});


test("handshake diagnostics disclose status codes without raw signaling messages", () => {
  expect(handshakeIssue(new Error("WebRTC /api/rtc/offer HTTP 502"))).toBe("直连信令失败（HTTP 502）");
  expect(handshakeIssue(new Error("ICE failed"))).toContain("ICE");
  expect(handshakeIssue(new Error("sensitive details"))).toBe("直连握手失败");
});

test("ICE scopes require positive evidence and TURN overrides apparent LAN or public paths", () => {
  expect(resolveIceScope("lan", "prflx", "host")).toBe("lan");
  expect(resolveIceScope("public", "srflx", "host")).toBe("public");
  expect(resolveIceScope("lan", "relay", "host")).toBe("relay");
  expect(resolveIceScope("public", "host", "relay")).toBe("relay");
  expect(resolveIceScope("relay")).toBe("relay");
  expect(resolveIceScope(undefined, "prflx", "host")).toBe("direct");
  expect(resolveIceScope("untrusted address")).toBe("unknown");
  expect(resolveIceScope(undefined)).toBe("unknown");
});
