import { randomBytes } from "node:crypto";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  Server,
} from "@modelcontextprotocol/server";
import { timingSafeEqualText } from "../config/secret-compare";

export interface LoopbackMcpHandle {
  readonly url: string;
  readonly authToken: string;
  readonly serverName: string;
  close(): Promise<void>;
}

function extractBearerToken(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

export function startLoopbackMcp(serverName: string, createServer: () => Server): LoopbackMcpHandle {
  const authToken = randomBytes(24).toString("base64url");
  const handler = createMcpHandler(createServer);
  const allowedHostnames = localhostAllowedHostnames();
  const allowedOrigins = localhostAllowedOrigins();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }

      const hostRejected = hostHeaderValidationResponse(req, allowedHostnames);
      if (hostRejected) {
        return hostRejected;
      }

      const originRejected = originValidationResponse(req, allowedOrigins);
      if (originRejected) {
        return originRejected;
      }

      const provided = extractBearerToken(req.headers.get("authorization"));
      if (!provided || !timingSafeEqualText(provided, authToken)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer realm="${serverName}"`,
          },
        });
      }

      return handler.fetch(req);
    },
  });

  let closed = false;
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    authToken,
    serverName,
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([handler.close(), Promise.resolve(server.stop(true))]);
    },
  };
}
