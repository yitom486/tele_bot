import { basename } from "node:path";
import { z } from "zod";
import { isGatewaySecretEnvKey } from "../shared/gateway-env";
import type { McpServerDescriptor } from "../domain/models";

export const projectSources = [
  { file: ".agents/mcp_config.json", key: "mcpServers", native: /^(antigravity-cli|agy)$/ },
  { file: ".codex/config.toml", key: "mcp_servers", native: /^codex($|-)/ },
  { file: ".mcp.json", key: "mcpServers", native: /^claude($|-)/ },
  { file: ".cursor/mcp.json", key: "mcpServers", native: /^cursor($|-)/ },
  { file: "opencode.json", key: "mcp", native: /^opencode($|-)/ },
  { file: "opencode.jsonc", key: "mcp", native: /^opencode($|-)/ },
] as const;

type Source = typeof projectSources[number];

export function parseServers(source: Source, content: string) {
  const parsed: unknown = source.file.endsWith(".toml") ? Bun.TOML.parse(content)
    : source.file.endsWith(".jsonc") ? Bun.JSONC.parse(content) : JSON.parse(content);
  const doc = z.record(z.unknown()).parse(parsed);
  if (!(source.key in doc) && source.key === "mcpServers") throw new Error("missing server map");
  return z.record(z.unknown()).parse(doc[source.key] ?? {});
}

// Only literal inputs. Never interpolate arbitrary environment variables on behalf of a repository.
const literal = z.string().max(4096).refine(v => !/[\x00\r\n]|\$\{|\$[A-Za-z_]|\{(?:env|file):/.test(v));
const env = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).refine(k => !isGatewaySecretEnvKey(k.toUpperCase())), literal);
const headers = z.record(z.string().regex(/^[a-zA-Z0-9_-]+$/).refine(k => !/^(host|connection|content-length|transfer-encoding|proxy-.*)$/i.test(k)), literal);
const local = z.object({
  type: z.literal("stdio").optional(), command: literal, args: z.array(literal).max(128).optional(),
  env: env.optional(), enabled: z.literal(true).optional(), disabled: z.literal(false).optional(),
}).strict();
const remote = z.object({
  type: z.enum(["http", "streamable-http"]).optional(), url: literal,
  headers: headers.optional(), enabled: z.literal(true).optional(), disabled: z.literal(false).optional(),
}).strict();

export function projectDescriptor(name: string, source: Source, raw: unknown):
  { descriptor: McpServerDescriptor; target: string } | undefined {
  const obj = z.record(z.unknown()).safeParse(raw);
  if (!obj.success) return;
  const data = obj.data;
  if (source.key === "mcp") {
    if (data.type === "local" && Array.isArray(data.command)) {
      if ("args" in data || "env" in data) return;
      const { command, environment } = data;
      Object.assign(data, { type: "stdio", command: command[0], args: command.slice(1), env: environment });
      delete data.environment;
    } else if (data.type === "remote") data.type = "http";
    else return;
  }
  if ("serverUrl" in data && !("url" in data)) {
    data.url = data.serverUrl;
    delete data.serverUrl;
  }
  if (source.key === "mcp_servers" && "http_headers" in data && !("headers" in data)) {
    data.headers = data.http_headers;
    delete data.http_headers;
  }
  const proc = local.safeParse(data);
  if (proc.success && /^[a-zA-Z0-9_.+-]+$/.test(basename(proc.data.command))) {
    const { command, args, env } = proc.data;
    return { target: "stdio · " + basename(command).slice(0, 80),
      descriptor: { type: "stdio", name, command, args: args ?? [], env } };
  }
  const http = remote.safeParse(data);
  if (http.success && URL.canParse(http.data.url)) {
    const url = new URL(http.data.url);
    if (url.username || url.password || url.hash) return;
    if (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return;
    return { target: url.origin, descriptor: { type: "http", name, url: url.href, headers: http.data.headers } };
  }
}
