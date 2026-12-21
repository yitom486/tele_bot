import { expect, test } from "bun:test";
import { ToolLimiter, type ToolPressure } from "../src/mcp/tool-limiter";
import { underCpuPressure } from "../src/acp/session-memory";

test("CPU stalls must persist across both windows", () => {
  expect(underCpuPressure("some avg10=22.00 avg60=10.01 avg300=2.00")).toBe(true);
  expect(underCpuPressure("some avg10=45.00 avg60=9.50 avg300=2.00")).toBe(false);
  expect(underCpuPressure("")).toBe(false);
});

test("pressure reduces admissions without disturbing active calls and recovers in FIFO order", async () => {
  let pressure: ToolPressure = "cpu";
  const limiter = new ToolLimiter(4, () => pressure);
  const started: number[] = [];
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const start = (n: number, signal?: AbortSignal) => limiter.run(signal, async () => {
    started.push(n);
    await gates[n].promise;
  });
  const first = start(0);
  const second = start(1);
  const abort = new AbortController();
  const third = start(2, abort.signal);
  const fourth = start(3);
  await Bun.sleep(0);
  expect(started).toEqual([0, 1]);
  abort.abort(new Error("skip"));
  await expect(third).rejects.toThrow("skip");
  pressure = "memory";
  gates[0].resolve();
  await first;
  expect(started).toEqual([0, 1]);
  gates[1].resolve();
  await second;
  await Bun.sleep(0);
  expect(started).toEqual([0, 1, 3]);
  const fifth = start(4);
  pressure = "normal";
  const sixth = start(5);
  await Bun.sleep(0);
  expect(started).toEqual([0, 1, 3, 4, 5]);
  gates.forEach(gate => gate.resolve());
  await Promise.all([fourth, fifth, sixth]);
  limiter.close();
});

test("closing a proxy prevents queued writes from running, even with a slot available later", async () => {
  const limiter = new ToolLimiter(1);
  const gate = Promise.withResolvers<void>();
  const first = limiter.run(undefined, () => gate.promise);
  await Bun.sleep(0);
  let wrote = false;
  const second = limiter.run(undefined, async () => { wrote = true; });
  limiter.close();
  gate.resolve();
  await expect(second).rejects.toThrow(/closed/);
  await first;
  expect(wrote).toBe(false);
});

test("a queued call resumes after pressure clears even when no running call finishes", async () => {
  let pressure: ToolPressure = "memory";
  const limiter = new ToolLimiter(2, () => pressure);
  const gate = Promise.withResolvers<void>();
  const first = limiter.run(undefined, () => gate.promise);
  const next = limiter.run(undefined, async () => "resumed");
  pressure = "normal";
  try {
    expect(await next).toBe("resumed");
  } finally {
    gate.resolve();
    await first;
    limiter.close();
  }
});

test("abort during slot handoff skips the write and frees the reservation", async () => {
  const limiter = new ToolLimiter(1);
  const controller = new AbortController();
  let wrote = false;
  const write = limiter.run(controller.signal, async () => { wrote = true; });
  controller.abort(new Error("cancelled"));
  await expect(write).rejects.toThrow("cancelled");
  expect(wrote).toBe(false);
  expect(await limiter.run(undefined, async () => "next")).toBe("next");
  limiter.close();
});
