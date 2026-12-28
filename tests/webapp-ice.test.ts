import { expect, test } from "bun:test";
import { RtcJournal } from "../webapp/src/lib/rtc-journal";
import { IceExchange, type IceAnswer } from "../webapp/src/lib/ice-exchange";

const answer: IceAnswer = { type: "answer", sdp: "a=candidate:remote\r\n", pcId: "p", gatherId: "g" };
const offer = "a=ice-ufrag:fresh\r\na=candidate:known\r\n";

test("ICE only sends new candidates for the active generation and reconciles late remote snapshots", async () => {
  const journal = new RtcJournal();
  const remote: string[] = [];
  const sent: unknown[] = [];
  const pc = { addIceCandidate: async ({ candidate }: RTCIceCandidateInit) => { remote.push(candidate!); } };
  const exchange = new IceExchange(pc as RTCPeerConnection, () => ({}), async (path, init) => {
    sent.push([path, JSON.parse(String(init.body))]);
    return Response.json({ candidates: ["candidate:remote", "candidate:late", "candidate:late"], complete: true });
  }, 12_000, journal.record);
  try {
    exchange.local({ candidate: "candidate:known" });
    exchange.local({ candidate: "candidate:stale", usernameFragment: "old" });
    exchange.local({ candidate: "candidate:new" });
    exchange.start(offer, answer);
    exchange.local({ candidate: "candidate:new" });
    for (let i = 0; i < 50 && !remote.length; i++) await Bun.sleep(10);
    expect(remote).toEqual(["candidate:late"]);
    expect(journal.entries()).toEqual([
      { kind: "candidate", at: expect.any(Number), ms: expect.any(Number), status: 200, count: 3, attempt: 1 },
      { kind: "candidates", at: expect.any(Number), ms: expect.any(Number), status: 200, count: 3, attempt: 1 },
    ]);
    expect(sent).toEqual([
      ["/api/rtc/candidate", { pcId: "p", gatherId: "g", candidate: { candidate: "candidate:new" } }],
      ["/api/rtc/candidates", { pcId: "p", gatherId: "g" }],
    ]);
  } finally {
    exchange.close();
  }
});

test("legacy answer supports retries for temporary failures only and cancels old ICE requests", async () => {
  const tries: string[] = [];
  const exchange = new IceExchange({} as RTCPeerConnection, () => ({}), async (path, init) => {
    const body = JSON.parse(String(init.body));
    expect(body.gatherId).toBeUndefined();
    if (path.endsWith("candidates")) throw new Error("legacy answer has no return channel");
    const name = body.candidate.candidate;
    tries.push(name);
    const status = name === "denied" ? 403 : tries.length === 1 ? 503 : 200;
    return Response.json({}, { status });
  });
  try {
    exchange.start(offer, { ...answer, gatherId: undefined });
    exchange.local({ candidate: "retry" });
    exchange.local({ candidate: "denied" });
    await Bun.sleep(300);
    expect(tries).toEqual(["retry", "denied", "retry"]);
    expect(exchange.failures).toBe(1);
  } finally {
    exchange.close();
  }
  exchange.local({ candidate: "closed" });
  expect(tries.length).toBe(3);
});

test("closing a generation prevents an outstanding snapshot from reaching the next ICE session", async () => {
  const journal = new RtcJournal();
  const received: unknown[] = [];
  const pc = { addIceCandidate: async (item: unknown) => { received.push(item); } };
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const exchange = new IceExchange(pc as RTCPeerConnection, () => ({}), () => {
    started.resolve();
    return response.promise;
  }, 12_000, journal.record);
  exchange.start(offer, answer);
  await started.promise;
  exchange.close();
  response.resolve(Response.json({ candidates: ["late"], complete: true }));
  await Bun.sleep(10);
  expect(received).toEqual([]);
  expect(journal.entries()).toEqual([]);
});

test("slow ICE snapshots get a longer retry within the same handshake", async () => {
  const received = Promise.withResolvers<string | undefined>();
  const pc = { addIceCandidate: async (item: RTCIceCandidateInit) => { received.resolve(item.candidate); } };
  let calls = 0;
  const exchange = new IceExchange(pc as RTCPeerConnection, () => ({}), async (_, init) => {
    if (++calls === 1) throw new DOMException("Aborted", "AbortError");
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ candidates: ["candidate:late"], complete: true })), 2850);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  });
  try {
    exchange.start(offer, answer);
    expect(await Promise.race([received.promise, Bun.sleep(4000)])).toBe("candidate:late");
    expect(calls).toBe(2);
  } finally {
    exchange.close();
  }
});
