import { randomBytes } from "node:crypto";

interface DownloadArtifact {
  owner?: string;
  data: Buffer;
  fileName: string;
  mimeType: string;
}

const MAX_ARTIFACTS = 64;
const MAX_BYTES = 64 * 1024 * 1024;

export class DownloadArtifactCache {
  private readonly entries = new Map<string, { artifact: DownloadArtifact; expiresAt: number }>();
  private bytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly ttlMs = 5 * 60_000) {}

  get size(): number {
    return this.entries.size;
  }

  put(artifact: DownloadArtifact): string | null {
    // A render or file read may finish after the HTTP server has stopped.
    if (this.disposed || artifact.data.byteLength > MAX_BYTES) return null;
    const token = randomBytes(24).toString("hex");
    this.entries.set(token, { artifact, expiresAt: performance.now() + this.ttlMs });
    this.bytes += artifact.data.byteLength;
    this.prune();
    return token;
  }

  get(token: string): DownloadArtifact | null {
    const entry = this.entries.get(token);
    if (!entry || entry.expiresAt <= performance.now()) return null;
    return entry.artifact;
  }

  private prune(): void {
    // All entries have the same TTL. Insertion order is also expiry order.
    const now = performance.now();
    for (const [token, { artifact, expiresAt }] of this.entries) {
      if (expiresAt > now && this.size <= MAX_ARTIFACTS && this.bytes <= MAX_BYTES) {
        // Eviction can leave an earlier wakeup scheduled. It will recheck the new head.
        if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = undefined;
            this.prune();
          }, Math.ceil(expiresAt - now));
          this.timer.unref();
        }
        break;
      }
      this.entries.delete(token);
      this.bytes -= artifact.data.byteLength;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.entries.clear();
    this.bytes = 0;
  }
}
