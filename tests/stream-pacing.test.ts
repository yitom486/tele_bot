import { expect, test } from "bun:test";
import { StreamPacer } from "../webapp/src/lib/stream-pacer";

function replay(hz: number, sizes: number[]) {
  let text = "接着看";
  const pacer = new StreamPacer(text, 0);
  let prev = text.length;
  const deltas: number[] = [];
  let backlog = 0;
  for (let i = 1; i <= hz * 6; i++) {
    const now = i * 1000 / hz;
    const end = pacer.advance(now);
    if (i % (hz / 10) === 0) {
      const size = sizes[(i / (hz / 10) - 1) % sizes.length];
      text += "流".repeat(size);
      pacer.append(text, now);
    }
    if (i > hz) {
      deltas.push(end - prev);
      backlog += text.length - end;
    }
    prev = end;
  }
  return {
    peak: Math.max(...deltas), min: Math.min(...deltas),
    updates: deltas.filter(n => n > 0).length / 5,
    buffered: backlog / deltas.length,
  };
}

test("uneven 100 ms packets spread across frames with bounded delay", () => {
  for (const hz of [60, 120]) {
    const stats = replay(hz, [2, 3, 22, 5]);
    expect(stats.min).toBeGreaterThanOrEqual(0);
    expect(stats.peak).toBeLessThanOrEqual(2);
    expect(stats.updates).toBeGreaterThanOrEqual(hz === 60 ? 48 : 70);
    expect(stats.buffered).toBeLessThan(12);
    expect(replay(hz, [3]).peak).toBe(1);
    expect(replay(hz, [18]).peak).toBeLessThanOrEqual(hz === 60 ? 4 : 2);
  }
});

test("mixed prose keeps short words and emoji intact, then catches up after silence", () => {
  const text = "这是 OpenCode 的测试🎉然后继续。";
  const p = new StreamPacer("这是 ", 0);
  p.append(text, 100);
  for (let t = 108; t < 400; t += 8) {
    const end = p.advance(t);
    expect(end <= 3 || end >= 11).toBe(true);
    expect(text.slice(0, end)).not.toMatch(/[\uD800-\uDBFF]$/);
  }
  expect(p.advance(401)).toBe(text.length);
});

test("don't briefly render empty headings, list markers or unfinished table rows", () => {
  for (const [prefix, tail] of [
    ["开头\n\n", "### "], ["开头\n\n", "1. "], ["开头\n\n", "- "],
    ["| A | B |\n| --- | --- |\n", "| first | inc"],
  ]) {
    const p = new StreamPacer(prefix, 0);
    p.append(prefix + tail, 100);
    expect(p.advance(231)).toBe(prefix.length);
    expect(p.advance(420)).toBe(prefix.length + tail.length);
  }
});

test("history, replacement, snapshots and final flush never replay or lose text", () => {
  const p = new StreamPacer("已显示", 0);
  expect(p.advance(0)).toBe(3);
  const snapshot = "已显示" + "读".repeat(1000);
  p.append(snapshot, 100);
  expect(p.advance(100)).toBe(snapshot.length);
  p.append("新内容", 120);
  expect(p.advance(120)).toBe(3);
  const answer = "新内容" + "好".repeat(48);
  p.append(answer, 150);
  p.finish(155);
  const middle = p.advance(200);
  expect(middle).toBeGreaterThan(3);
  expect(middle).toBeLessThan(answer.length);
  expect(p.advance(250)).toBe(answer.length);
});

test("first tiny token is immediate, a hidden view flushes pending work", () => {
  const p = new StreamPacer("", 0);
  p.append("你好", 100);
  expect(p.pending).toBe(false);
  p.append("你好，继续补充一些内容。", 180);
  expect(p.pending).toBe(true);
  expect(p.flush(181)).toBe("你好，继续补充一些内容。".length);
  expect(p.pending).toBe(false);
});
