import { getComplexMarkdownRanges, paceComplexMarkdown, type MarkdownBlockRange } from "./streaming-markdown";

const SNAPSHOT_SIZE = 800;
const QUIET_MS = 300;
const FINISH_MS = 90;
const WORD = /[A-Za-z0-9_]/;
const MARKER = /^\s*(?:#{1,6}|[-+*>]|\d{1,9}[.)]|`{3,}|~{3,})[ \t]*$/;

export function snapToSafeCodepointEnd(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(idx, text.length));
  const code = text.charCodeAt(idx - 1);
  return code >= 0xd800 && code <= 0xdbff ? idx + 1 : idx;
}

// Keep the cursor moving through a word even when its visible boundary is held.
// Bound the lookaround so long identifiers and URLs never stall.
function readableEnd(text: string, end: number, quiet: number): number {
  if (end > 0 && end < text.length && WORD.test(text[end - 1]) && WORD.test(text[end])) {
    let left = end, right = end;
    while (left && end - left <= 16 && WORD.test(text[left - 1])) left--;
    while (right < text.length && right - left <= 16 && WORD.test(text[right])) right++;
    if (right - left <= 16) end = left;
  }
  if (quiet < 180 && end > 0) {
    const tail = text.slice(Math.max(0, end - 281), end);
    const line = tail.slice(tail.lastIndexOf("\n") + 1);
    if (line.length <= 280) {
      if (MARKER.test(line) ||
          (end === text.length && /^\s*\|/.test(line) && !/\|\s*$/.test(line))) return end - line.length;
    }
  }
  return snapToSafeCodepointEnd(text, end);
}

// Approximate widths in full-width characters. Only inspect the unpainted suffix.
function width(text: string, from: number): number {
  let units = 0;
  for (let i = from; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 0.55 : 1;
  return units;
}

/** A single append-only message part. Times are monotonic milliseconds. */
export class StreamPacer {
  private cursor: number;
  private visible: number;
  private lastFrame: number;
  private lastArrival: number;
  private lastPaint = -Infinity;
  private gap = 100;
  private rate = 0;
  private velocity = 0;
  private unitWidth = 1;
  private ranges: MarkdownBlockRange[] = [];
  private closing?: { time: number; from: number };

  constructor(private text: string, now: number) {
    this.cursor = this.visible = text.length;
    this.lastFrame = this.lastArrival = now;
  }

  get pending() { return this.visible < this.text.length; }

  append(text: string, now: number) {
    if (text === this.text) return;
    if (!text.startsWith(this.text) || text.length - this.visible >= SNAPSHOT_SIZE || this.closing) {
      this.snap(text, now);
      return;
    }
    const elapsed = now - this.lastArrival;
    if (!this.pending) this.lastFrame = now;
    const tinyStart = (!this.rate || elapsed > 500) && text.length - this.visible <= 2;
    const dt = Math.min(400, Math.max(16, elapsed));
    const incoming = width(text, this.text.length) / dt;
    if (!this.rate || elapsed > 500) {
      this.rate = this.velocity = Math.min(0.32, incoming);
      this.gap = 100;
    } else {
      this.rate += (incoming - this.rate) * -Math.expm1(-dt / 430);
      this.gap += (dt - this.gap) * 0.22;
    }
    this.lastArrival = now;
    this.text = text;
    // Seed the first small token without losing the arrival sample for the next packet.
    if (tinyStart && readableEnd(text, text.length, 0) === text.length) {
      this.visible = this.cursor = text.length;
      this.lastPaint = now;
      return;
    }
    this.unitWidth = width(text, this.visible) / (text.length - this.visible);
    this.ranges = getComplexMarkdownRanges(text);
  }

  finish(now: number) {
    if (this.pending) this.closing ??= { time: now, from: this.visible };
  }

  flush(now: number) {
    this.snap(this.text, now);
    return this.visible;
  }

  snap(text: string, now: number) {
    this.text = text;
    this.visible = this.cursor = text.length;
    this.lastArrival = this.lastFrame = now;
    this.lastPaint = -Infinity;
    this.rate = this.velocity = 0;
    this.closing = undefined;
    this.ranges = [];
  }

  advance(now: number): number {
    if (!this.pending) return this.visible;
    const dt = Math.max(0, now - this.lastFrame);
    const quiet = now - this.lastArrival;
    this.lastFrame = now;
    const length = this.text.length;
    if (quiet >= QUIET_MS || dt >= 250 || (this.closing && now - this.closing.time >= FINISH_MS)) {
      this.visible = this.cursor = length;
      return length;
    }

    if (this.closing) {
      const { time, from } = this.closing;
      this.cursor = from + (length - from) * (now - time) / FINISH_MS;
    } else {
      // Follow the measured batch cadence, then gradually catch up as the source goes quiet.
      const buffer = (length - this.cursor) * this.unitWidth;
      const lag = Math.min(120, Math.max(45, this.gap * 0.94));
      const desired = this.rate + (buffer - this.rate * lag) / 195;
      this.velocity += (Math.max(desired, 0.008) - this.velocity) * -Math.expm1(-dt / 80);
      const speed = Math.max(this.velocity, buffer / Math.max(dt, QUIET_MS - quiet));
      this.cursor = Math.min(length, this.cursor + dt * speed / this.unitWidth);
    }

    const paced = paceComplexMarkdown(this.ranges, this.visible, this.cursor, now - this.lastPaint);
    const end = readableEnd(this.text, Math.floor(paced), quiet);
    if (end > this.visible) {
      this.visible = end;
      this.lastPaint = now;
      this.cursor = Math.max(this.cursor, end);
    }
    return this.visible;
  }
}
