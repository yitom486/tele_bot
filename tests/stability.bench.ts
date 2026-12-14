import { resolve } from "node:path";
import assert from "node:assert/strict";
import { heapStats } from "bun:jsc";
import { createIntegrationHarness, type IntegrationHarness } from "./integration/harness";

const width = 8;
const depth = 5;
const args = process.argv.slice(2);
const longRun = args.includes("--long");
const batches = longRun ? 250 : 25;
const [distDir] = args.filter((arg) => arg !== "--long");

function createSessions(h: IntegrationHarness, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const title = `bench-${index}`;
    const session = h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId: 100 + index,
      runtimeId: "antigravity-cli", workspaceRoot: index % 2 ? h.wsA : h.wsB, title,
    });
    h.container.repo.setSessionCustomTitle(session.id, title);
    return { id: session.id, title };
  });
}

async function runBatch(h: IntegrationHarness, batch: number) {
  const { turnService, sessionService, sessionManager, repo } = h.container;
  const sessions = createSessions(h, width);
  const ws = await h.connectWs();
  try {
    const expected = sessions.map(({ id }) =>
      Array.from({ length: depth }, (_, n) => `${batch}-${id}-${n}`),
    );
    const jobs = sessions.flatMap(({ id }, index) => {
      const messages = expected[index].map((promptText) => ({
        sessionId: id, promptText, requestId: promptText, whenBusy: "follow_up" as const,
      }));
      return [...messages, messages[1]].map((params) => turnService.submitPrompt(params));
    });
    const results = await Promise.all(jobs);
    assert.equal(results.filter((r) => r.status === "queued" && r.deduplicated).length, width);
    assert(await turnService.waitForDrain(10_000), "turn drain timed out");
    assert.equal(turnService.getActiveTurnCount(), 0);
    const frames = () => ws.events.filter((ev) => ev.type === "turn_finished");
    const deadline = performance.now() + 3000;
    while (frames().length < width * depth && performance.now() < deadline) await Bun.sleep(5);
    assert.equal(frames().length, width * depth);
    assert.equal(new Set(frames().map((entry) => entry.turnId)).size, width * depth);
    assert.equal(h.acp.spawned.length, width);
    assert.equal(repo.listAllPendingPrompts().length, 0);
    await Promise.all(sessions.map(async ({ id }, index) => {
      const response = await h.apiFetch(`/api/sessions/${id}/turns`);
      assert.equal(response.status, 200);
      const { turns } = await response.json() as { turns: Array<{ userPrompt: string; phase: string }> };
      assert.deepEqual(turns.map((turn) => turn.userPrompt).reverse(), expected[index]);
      assert(turns.every((turn) => turn.phase === "done"));
      await sessionService.archiveSession(id);
    }));
    assert.equal(sessionManager?.listManagedSnapshots().length, 0);
    for (const client of h.acp.spawned) assert.equal(client.disconnectedReasons.length, 1);
    assert.deepEqual(h.acp.spawned.flatMap((client) => client.prompts).sort(), expected.flat().sort());
  } finally {
    ws.close();
    // The fake endpoints record every call for assertions. Do not retain test traffic.
    h.acp.spawned.length = 0;
    h.apiCalls.length = 0;
  }
}

async function exerciseGateway() {
  const h = await createIntegrationHarness();
  h.acp.nextScript = { thoughtText: "working", answerChunks: ["a", "b", "c"] };
  const started = performance.now();
  try {
    for (let batch = 1; batch <= batches; batch++) {
      await runBatch(h, batch);
      if (batch % (batches / 5) === 0) {
        await Bun.sleep(50);
        Bun.gc(true);
        const heap = heapStats();
        console.log(JSON.stringify({ batch, heapMiB: +(heap.heapSize / 2 ** 20).toFixed(2), objects: heap.objectCount }));
      }
    }
    console.log(`PASS gateway: ${width * depth * batches} turns, ${width * batches} archived sessions, ${batches} WS connections in ${Math.round(performance.now() - started)} ms`);
  } finally {
    await h.dispose();
  }
}

async function exerciseBrowser(distDir: string) {
  const { chromium } = await import("playwright-core");
  const rounds = longRun ? 15 : 5;
  const h = await createIntegrationHarness({ distDir });
  try {
    const sessions = createSessions(h, 12);
    for (const { id, title } of sessions) {
      for (let i = 1; i <= 30; i++) {
        h.container.repo.saveTurnRecord({
          sessionId: id, userPrompt: `question-${title}-${i}`, answerMarkdown: `**answer-${i}**\n\n${"sample text ".repeat(50)}`,
          thoughtText: "", tools: [], plan: [], modelLabel: "test", modeLabel: "", thinkingLabel: "",
          phase: "done", elapsedSec: 1,
        });
      }
    }
    const executablePath = process.env.CHROME_PATH || Bun.which("google-chrome") || Bun.which("chromium");
    const browser = await chromium.launch({ executablePath: executablePath ?? undefined });
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.setDefaultTimeout(8000);
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
      );
      await page.goto(`${h.baseUrl}/?session=${sessions.at(-1)!.id}&initData=${encodeURIComponent(h.signInitData())}`);
      const cdp = await page.context().newCDPSession(page);
      const readers = page.locator('[data-slot="message-scroller"]');
      for (let round = 1; round <= rounds; round++) {
        for (const { title } of sessions) {
          await page.getByText(title, { exact: true }).first().click();
          await readers.getByText(`question-${title}-30`, { exact: true }).waitFor();
          const count = await readers.count();
          assert(count >= 1 && count <= 3, `unexpected reader count: ${count}`);
        }
        await page.waitForLoadState("networkidle");
        await cdp.send("HeapProfiler.collectGarbage");
        const { usedSize } = await cdp.send("Runtime.getHeapUsage");
        const dom = await cdp.send("Memory.getDOMCounters");
        console.log(JSON.stringify({ round, heapMiB: +(usedSize / 2 ** 20).toFixed(2), ...dom }));
      }
      assert.deepEqual(errors, []);
      console.log(`PASS Chrome: ${rounds * sessions.length} session switches, maximum 3 mounted readers`);
    } finally {
      await browser.close();
    }
  } finally {
    await h.dispose();
  }
}

await exerciseGateway();
if (distDir) await exerciseBrowser(resolve(distDir));
