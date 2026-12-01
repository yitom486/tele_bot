import { fileURLToPath } from "node:url";
import {
  CodemodeSandbox,
  type CodemodeJsonSchema,
  type CodemodeOutputItem,
  type CodemodeResult,
  type CodemodeTool,
  type CodemodeWasmModule,
  loadQuickJSWasm,
} from "@earendil-works/pi-codemode";
import {
  renderToolSample,
  toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/declarations";
import { CodemodeSourceError, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import type { CallToolResult, ContentBlock, Tool } from "@modelcontextprotocol/server";
import type { McpCodemodeConfig } from "../config/schema";
import type { McpOrchestrationMode } from "../domain/models";
import type { UpstreamMcpPool, UpstreamToolDefinition } from "./upstream-client";

export const TELE_BOT_CODEMODE_SERVER_NAME = "tele_bot_mcp";
export const TELE_BOT_CODEMODE_TOOL_NAME = "codemode";

export interface PartitionedTools {
  orchestrated: UpstreamToolDefinition[];
  passthrough: UpstreamToolDefinition[];
}

export interface OrchestratedToolEntry {
  jsName: string;
  upstream: UpstreamToolDefinition;
  sample: string;
}

export interface PassthroughToolEntry {
  exposedName: string;
  upstream: UpstreamToolDefinition;
}

export interface CodemodeExecutionExecutor {
  readonly orchestratedTools: readonly OrchestratedToolEntry[];
  readonly passthroughTools: readonly PassthroughToolEntry[];
  readonly toolDefinition: Tool;
  executeCode(input: { code?: unknown }, signal?: AbortSignal): Promise<CallToolResult>;
  callPassthroughTool(
    exposedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
  close(): Promise<void>;
}

let cachedWasmPromise: Promise<CodemodeWasmModule> | undefined;

function getSharedQuickJSWasm(): Promise<CodemodeWasmModule> {
  if (!cachedWasmPromise) {
    const wasmPath = fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm"));
    cachedWasmPromise = loadQuickJSWasm(wasmPath);
  }
  return cachedWasmPromise;
}

function getWorkerEntryUrl(): URL {
  return new URL(import.meta.resolve("@earendil-works/pi-codemode/worker"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Partition upstream tools into QuickJS-orchestrated tools and direct passthrough tools
 * according to `mcp.orchestrationMode`.
 */
export function partitionOrchestratedTools(
  allTools: readonly UpstreamToolDefinition[],
  mode: McpOrchestrationMode,
): PartitionedTools {
  if (mode === "off") {
    return { orchestrated: [], passthrough: [...allTools] };
  }
  if (mode === "full") {
    return { orchestrated: [...allTools], passthrough: [] };
  }
  const orchestrated: UpstreamToolDefinition[] = [];
  const passthrough: UpstreamToolDefinition[] = [];
  for (const entry of allTools) {
    if (entry.readOnly) {
      orchestrated.push(entry);
    } else {
      passthrough.push(entry);
    }
  }
  return { orchestrated, passthrough };
}

function assignOrchestratedEntries(
  tools: readonly UpstreamToolDefinition[],
): OrchestratedToolEntry[] {
  const counts = new Map<string, number>();
  for (const item of tools) {
    const base = toCodemodeIdentifier(item.tool.name);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }

  const used = new Set<string>();
  return tools.map((upstream) => {
    const rawBase = toCodemodeIdentifier(upstream.tool.name);
    const needsServerPrefix = (counts.get(rawBase) ?? 0) > 1;
    let candidate = needsServerPrefix
      ? toCodemodeIdentifier(`${upstream.serverName}_${upstream.tool.name}`)
      : rawBase;

    if (used.has(candidate)) {
      let idx = 2;
      while (used.has(`${candidate}_${idx}`)) {
        idx += 1;
      }
      candidate = `${candidate}_${idx}`;
    }
    used.add(candidate);

    const sample = renderToolSample({
      name: candidate,
      description: upstream.tool.description,
      inputSchema: upstream.tool.inputSchema as CodemodeJsonSchema | undefined,
      outputSchema: upstream.tool.outputSchema as CodemodeJsonSchema | undefined,
    });

    return { jsName: candidate, upstream, sample };
  });
}

function assignPassthroughEntries(
  tools: readonly UpstreamToolDefinition[],
): PassthroughToolEntry[] {
  const counts = new Map<string, number>();
  for (const item of tools) {
    counts.set(item.tool.name, (counts.get(item.tool.name) ?? 0) + 1);
  }

  const used = new Set<string>([TELE_BOT_CODEMODE_TOOL_NAME]);
  return tools.map((upstream) => {
    const duplicated = (counts.get(upstream.tool.name) ?? 0) > 1;
    let candidate = duplicated
      ? `${upstream.serverName}__${upstream.tool.name}`
      : upstream.tool.name;
    if (used.has(candidate)) {
      let idx = 2;
      while (used.has(`${candidate}_${idx}`)) {
        idx += 1;
      }
      candidate = `${candidate}_${idx}`;
    }
    used.add(candidate);
    return { exposedName: candidate, upstream };
  });
}

/**
 * Shared counting semaphore used both for worker admission and concurrent upstream tool calls.
 */
class CountingSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted");
    }
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal?.reason ?? new Error("Aborted"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(wake);
      });
    }

    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }
}

/**
 * Process-wide worker admission limiter shared across active sessions.
 */
class WorkerLimiter {
  private active = 0;

  tryAcquire(maxWorkers: number): () => void {
    if (this.active >= maxWorkers) {
      throw new Error(`Codemode worker capacity exhausted (maxWorkers=${maxWorkers}). Try again shortly.`);
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

const sharedWorkerLimiter = new WorkerLimiter();

function extractUpstreamValue(result: CallToolResult): unknown {
  if (result.isError) {
    const textParts = result.content
      .filter((item): item is Extract<ContentBlock, { type: "text" }> => item.type === "text")
      .map((item) => item.text);
    throw new Error(textParts.join("\n") || "Upstream MCP tool returned an error");
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }

  const textParts = result.content
    .filter((item): item is Extract<ContentBlock, { type: "text" }> => item.type === "text")
    .map((item) => item.text);

  if (textParts.length === 1) {
    const single = textParts[0]!;
    try {
      return JSON.parse(single) as unknown;
    } catch {
      return single;
    }
  }
  if (textParts.length > 1) {
    return textParts.join("\n");
  }
  return result.content;
}

function truncateTextBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n... [truncated ${text.length - maxChars} chars]`;
  const sliceLen = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, sliceLen)}${suffix}`;
}

function formatOutputItems(
  output: readonly CodemodeOutputItem[],
  value: unknown,
  calls: readonly { name: string; status: string; durationMs: number }[],
  maxResultChars: number,
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const textChunks: string[] = [];

  for (const item of output) {
    if (item.type === "text") {
      textChunks.push(item.text);
    } else if (item.type === "image") {
      blocks.push({
        type: "image",
        data: item.data,
        mimeType: item.mimeType,
      });
    }
  }

  if (value !== undefined) {
    try {
      textChunks.push(typeof value === "string" ? value : JSON.stringify(value, null, 2));
    } catch {
      textChunks.push(String(value));
    }
  }

  if (textChunks.length === 0 && blocks.length === 0) {
    textChunks.push(`OK (${calls.length} tool call${calls.length === 1 ? "" : "s"})`);
  }

  const combined = textChunks.join("\n").trim();
  if (combined.length > 0) {
    blocks.unshift({
      type: "text",
      text: truncateTextBudget(combined, maxResultChars),
    });
  }
  return blocks;
}

function formatCodemodeError(result: Extract<CodemodeResult, { ok: false }>, maxResultChars: number): CallToolResult {
  const parts: string[] = [];
  const prefix = result.error.name ? `${result.error.name}: ` : "";
  parts.push(`Codemode ${result.error.kind} error: ${prefix}${result.error.message}`);
  if (result.error.stack) {
    parts.push(result.error.stack);
  }
  const outputText = result.output
    .filter((item): item is Extract<CodemodeOutputItem, { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (outputText) {
    parts.push(`--- Output before failure ---\n${outputText}`);
  }
  return {
    isError: true,
    content: [{ type: "text", text: truncateTextBudget(parts.join("\n\n"), maxResultChars) }],
  };
}

/**
 * Build a readable MCP Tool definition advertising available orchestrated MCP tools
 * and QuickJS runtime helpers (`tools.*`, `searchTools`, `describeTool`, `store`/`load`).
 */
export function createCodemodeToolDefinition(
  orchestrated: readonly OrchestratedToolEntry[],
  mode: McpOrchestrationMode,
): Tool {
  const preview = orchestrated.slice(0, 12).map((entry) => `- \`tools.${entry.jsName}\` (${entry.upstream.serverName})`);
  if (orchestrated.length > 12) {
    preview.push(`- ... and ${orchestrated.length - 12} more (call \`searchTools({})\` inside script)`);
  }

  const modeNote =
    mode === "read-only"
      ? "Read-only orchestration mode: only read-only MCP tools run inside `tools.*`; mutating tools remain separate direct tools."
      : "Full orchestration mode: all configured MCP tools run inside `tools.*`.";

  const description = [
    `Execute a JavaScript snippet inside an isolated QuickJS-WASM sandbox to batch and compose calls across ${orchestrated.length} upstream MCP tool(s) in a single turn.`,
    modeNote,
    "Script API: top-level `await`, `tools.<name>(args)`, `ALL_TOOLS`, `searchTools({ query?, server?, limit? })`, `describeTool({ name })`, `store(key, val)` / `load(key)` (persists across calls in this session), `console.log(...)` / `text(...)` / `image(base64, mimeType)`, or `return value`.",
    "Available `tools.*` preview:",
    ...preview,
  ].join("\n");

  return {
    name: TELE_BOT_CODEMODE_TOOL_NAME,
    description,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            'Async JavaScript function body to run in QuickJS. Optionally start first line with `// @options: {"timeout_ms": 15000, "max_output_tokens": 2000}`.',
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  };
}

/**
 * Create a per-session Code Mode executor backed by a persistent session `store`,
 * bounded concurrent upstream calls, shared worker caps, and `@earendil-works/pi-codemode`.
 */
export function createCodemodeExecutor(options: {
  mode: McpOrchestrationMode;
  allTools: readonly UpstreamToolDefinition[];
  upstreamPool: UpstreamMcpPool;
  codemodeConfig: McpCodemodeConfig;
}): CodemodeExecutionExecutor {
  const { orchestrated, passthrough } = partitionOrchestratedTools(options.allTools, options.mode);
  const orchestratedTools = assignOrchestratedEntries(orchestrated);
  const passthroughTools = assignPassthroughEntries(passthrough);
  const toolDefinition = createCodemodeToolDefinition(orchestratedTools, options.mode);

  const passthroughMap = new Map<string, PassthroughToolEntry>(
    passthroughTools.map((item) => [item.exposedName, item]),
  );

  const toolSemaphore = new CountingSemaphore(options.codemodeConfig.maxConcurrentTools);
  let sessionStore: Record<string, unknown> = {};
  let storeWriteTail: Promise<void> = Promise.resolve();

  const codemodeTools: CodemodeTool[] = orchestratedTools.map((entry) => ({
    name: entry.jsName,
    description: entry.upstream.tool.description,
    inputSchema: entry.upstream.tool.inputSchema as CodemodeJsonSchema | undefined,
    outputSchema: entry.upstream.tool.outputSchema as CodemodeJsonSchema | undefined,
    execute: async (args, ctx) => {
      if (options.mode === "read-only" && !entry.upstream.readOnly) {
        throw new Error(
          `Tool "${entry.upstream.tool.name}" is not read-only and cannot be executed inside read-only codemode.`,
        );
      }
      const normalizedArgs = isRecord(args) ? args : {};
      return toolSemaphore.run(ctx.signal, async () => {
        const result = await options.upstreamPool.callTool(
          entry.upstream.descriptor,
          entry.upstream.tool.name,
          normalizedArgs,
          {
            signal: ctx.signal,
            timeoutMs: options.codemodeConfig.timeoutMs,
          },
        );
        return extractUpstreamValue(result);
      });
    },
  }));

  const searchToolsGlobal: CodemodeTool = {
    name: "searchTools",
    description: "Search available orchestrated MCP tools by query or upstream server name.",
    signature:
      "(filter?: { query?: string; server?: string; limit?: number }): Promise<Array<{ name: string; server: string; description?: string; readOnly: boolean; sample: string }>>",
    execute: (args) => {
      const filter = isRecord(args) ? args : {};
      const query = typeof filter.query === "string" ? filter.query.trim().toLowerCase() : "";
      const server = typeof filter.server === "string" ? filter.server.trim().toLowerCase() : "";
      const limit =
        typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0
          ? Math.min(100, Math.floor(filter.limit))
          : 25;

      const matches = orchestratedTools.filter((entry) => {
        if (server && entry.upstream.serverName.toLowerCase() !== server) {
          return false;
        }
        if (!query) return true;
        const haystack = `${entry.jsName} ${entry.upstream.tool.name} ${entry.upstream.serverName} ${entry.upstream.tool.description ?? ""}`.toLowerCase();
        return haystack.includes(query);
      });

      return matches.slice(0, limit).map((entry) => ({
        name: entry.jsName,
        server: entry.upstream.serverName,
        description: entry.upstream.tool.description,
        readOnly: entry.upstream.readOnly,
        sample: entry.sample,
      }));
    },
  };

  const describeToolGlobal: CodemodeTool = {
    name: "describeTool",
    description: "Return full schema and usage sample for an orchestrated MCP tool.",
    signature:
      "(input: { name: string }): Promise<{ name: string; server: string; upstreamToolName: string; description?: string; readOnly: boolean; inputSchema: unknown; outputSchema?: unknown; sample: string }>",
    execute: (args) => {
      const name =
        typeof args === "string"
          ? args.trim()
          : isRecord(args) && typeof args.name === "string"
            ? args.name.trim()
            : "";
      if (!name) {
        throw new Error('describeTool requires { name: string }');
      }
      const match = orchestratedTools.find(
        (entry) => entry.jsName === name || entry.upstream.tool.name === name,
      );
      if (!match) {
        throw new Error(`Unknown orchestrated tool: "${name}"`);
      }
      return {
        name: match.jsName,
        server: match.upstream.serverName,
        upstreamToolName: match.upstream.tool.name,
        description: match.upstream.tool.description,
        readOnly: match.upstream.readOnly,
        inputSchema: match.upstream.tool.inputSchema,
        outputSchema: match.upstream.tool.outputSchema,
        sample: match.sample,
      };
    },
  };

  const sandbox = new CodemodeSandbox({
    tools: codemodeTools,
    globals: [searchToolsGlobal, describeToolGlobal],
    timeoutMs: options.codemodeConfig.timeoutMs,
    wasm: getSharedQuickJSWasm(),
    workerUrl: getWorkerEntryUrl(),
    acquireWorker: () => sharedWorkerLimiter.tryAcquire(options.codemodeConfig.maxWorkers),
  });

  const commitStoreWrites = async (writes: {
    set: Record<string, unknown>;
    delete: string[];
  }): Promise<void> => {
    const task = storeWriteTail.then(() => {
      const next = { ...sessionStore };
      for (const key of writes.delete) {
        delete next[key];
      }
      for (const [k, v] of Object.entries(writes.set)) {
        next[k] = v;
      }
      sessionStore = next;
    });
    storeWriteTail = task.catch(() => undefined);
    await task;
  };

  return {
    orchestratedTools,
    passthroughTools,
    toolDefinition,

    async executeCode(input, signal) {
      const rawCode = typeof input.code === "string" ? input.code : "";
      let parsed: ReturnType<typeof parseCodemodeSource>;
      try {
        parsed = parseCodemodeSource(rawCode);
      } catch (err) {
        const msg =
          err instanceof CodemodeSourceError ? err.message : err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid codemode script: ${msg}` }],
        };
      }

      const effectiveTimeoutMs =
        parsed.options.timeoutMs !== undefined
          ? Math.min(options.codemodeConfig.timeoutMs, Math.max(250, parsed.options.timeoutMs))
          : options.codemodeConfig.timeoutMs;

      const maxCharsFromTokens =
        parsed.options.maxOutputTokens !== undefined
          ? Math.max(256, Math.min(options.codemodeConfig.maxResultChars, parsed.options.maxOutputTokens * 4))
          : options.codemodeConfig.maxResultChars;

      // Ensure any prior store write is visible before snapshotting.
      await storeWriteTail.catch(() => undefined);
      const result = await sandbox.execute(parsed.code, {
        signal,
        timeoutMs: effectiveTimeoutMs,
        store: { ...sessionStore },
      });

      if (!result.ok) {
        return formatCodemodeError(result, maxCharsFromTokens);
      }

      if (Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0) {
        await commitStoreWrites(result.storeWrites);
      }

      return {
        content: formatOutputItems(result.output, result.value, result.calls, maxCharsFromTokens),
      };
    },

    async callPassthroughTool(exposedName, args, signal) {
      const entry = passthroughMap.get(exposedName);
      if (!entry) {
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown MCP tool "${exposedName}".` }],
        };
      }
      return options.upstreamPool.callTool(
        entry.upstream.descriptor,
        entry.upstream.tool.name,
        args,
        {
          signal,
          timeoutMs: options.codemodeConfig.timeoutMs,
        },
      );
    },

    async close() {
      await sandbox.close();
    },
  };
}
