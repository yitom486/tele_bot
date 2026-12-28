import type { api } from "./api";
import { connection } from "./connection";
import { WebRtcInterruptedError } from "./webrtc-transport";
import { useWorkbenchStore } from "../stores/workbench-store";

type Receipt = Awaited<ReturnType<typeof api.sendPrompt>>;

// The realtime stream can arrive before the HTTP response or in the new socket's
// hello. Watch only while this submission is pending. Never match by prompt text.
export async function confirmPromptReceipt(
  sessionId: string, requestId: string, send: () => Promise<Receipt>, waitMs = 8_000,
): Promise<Receipt> {
  let accept!: (value: Receipt) => void;
  const confirmed = new Promise<Receipt>(resolve => { accept = resolve; });
  const unsubscribe = useWorkbenchStore.subscribe((state, previous) => {
    const live = state.liveStreams[sessionId];
    if (live !== previous.liveStreams[sessionId] && live?.requestId === requestId) {
      accept({ ok: true, accepted: true, status: "started", queued: false });
    }
    const queue = state.queuedPrompts[sessionId];
    if (queue !== previous.queuedPrompts[sessionId] && queue?.some(item => item.requestId === requestId)) {
      // Queue state already came from the server. Don't insert an outdated item on success.
      accept({ ok: true, accepted: true, status: "queued", queued: true });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof WebRtcInterruptedError)) throw error;
    const result = await Promise.race([
      confirmed,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs); }),
    ]);
    connection.rtcLog.record(result ? "receipt" : "unconfirmed");
    if (!result) throw error;
    return result;
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}
