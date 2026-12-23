import { expect, test } from "bun:test";
import { IceExchange, type IceAnswer } from "../webapp/src/lib/ice-exchange";

const answer: IceAnswer = { type: "answer", sdp: "a=candidate:remote\r\n", pcId: "p", gatherId: "g" };
const offer = "a=ice-ufrag:fresh\r\na=candidate:known\r\n";

test("ICE only sends new candidates for the active generation and reconciles late remote snapshots", async () => {
  const remote: string[] = [];
  const sent: unknown[] = [];
  const pc = { addIceCandidate: async ({ candidate }: RTCIceCandidateInit) => { remote.push(candidate!); } };
  const exchange = new IceExchange(pc as RTCPeerConnection, () => ({}), async (path, init) => {
    sent.push([path, JSON.parse(String(init.body))]);
    return Response.json({ candidates: ["candidate:remote", "candidate:late", "candidate:late"], complete: true });
  });
  try {
    exchange.local({ candidate: "candidate:known" });
    exchange.local({ candidate: "candidate:stale", usernameFragment: "old" });
    exchange.local({ candidate: "candidate:new" });
    exchange.start(offer, answer);
    exchange.local({ candidate: "candidate:new" });
    for (let i = 0; i < 50 && !remote.length; i++) await Bun.sleep(10);
    expect(remote).toEqual(["candidate:late"]);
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
  const received: unknown[] = [];
  const pc = { addIceCandidate: async (item: unknown) => { received.push(item); } };
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const exchange = new IceExchange(pc as RTCPeerConnection, () => ({}), () => {
    started.resolve();
    return response.promise;
  });
  exchange.start(offer, answer);
  await started.promise;
  exchange.close();
  response.resolve(Response.json({ candidates: ["late"], complete: true }));
  await Bun.sleep(10);
  expect(received).toEqual([]);
});
