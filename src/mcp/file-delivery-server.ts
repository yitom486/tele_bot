import { Server, type Tool } from "@modelcontextprotocol/server";
import { startLoopbackMcp, type LoopbackMcpHandle } from "./loopback-server";
import {
  MAX_FILE_UPLOAD_BYTES,
  readWorkspaceFileRaw,
} from "../webapp/workspace-fs";

export const TELE_BOT_FILES_SERVER_NAME = "tele_bot_files";
export const TELE_SEND_FILE_TOOL_NAME = "tele_send_file";

export interface FileDeliveryCallInput {
  sessionId: string;
  relPath: string;
  fileName: string;
  mimeType: string;
  size: number;
  caption?: string;
  signal?: AbortSignal;
}

export type FileDeliveryResult =
  | { ok: true }
  | { ok: false; error: string };

export type FileDeliveryHandler = (
  input: FileDeliveryCallInput,
) => Promise<FileDeliveryResult>;

export type FileDeliveryMcpHandle = LoopbackMcpHandle;

const SEND_FILE_TOOL: Tool = {
  name: TELE_SEND_FILE_TOOL_NAME,
  description:
    "Send a file from the current session workspace (including `.tele_bot_uploads/`) directly to the user's chat as a downloadable document. Use this whenever you generate or edit a deliverable file (including screenshots, reports and archives) that the user wants to receive in chat. Save requested screenshots under .tele_bot_uploads/ in this workspace. For Mini App previews also use Markdown image paths starting with ./.tele_bot_uploads/. Local links alone do not send files to Telegram. Only report delivery after a successful tool result.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path to the file relative to the workspace root (or an absolute path / file:// URI inside the workspace root).",
      },
      caption: {
        type: "string",
        description: "Optional short caption shown with the file in chat (up to 900 chars).",
      },
    },
    required: ["path"],
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Starts a lightweight loopback-only HTTP MCP server (`127.0.0.1:0`) secured with per-session
 * Bearer auth, host/origin validation, and symlink-safe workspace path checks, exposing
 * `tele_send_file` for direct outbound file delivery to the active chat.
 */
export async function startFileDeliveryMcpServer(options: {
  sessionId: string;
  workspaceRoot: string;
  onDeliverFile: FileDeliveryHandler;
  maxBytes?: number;
}): Promise<FileDeliveryMcpHandle> {
  const maxBytes = options.maxBytes ?? MAX_FILE_UPLOAD_BYTES;

  return startLoopbackMcp(TELE_BOT_FILES_SERVER_NAME, () => {
    const server = new Server(
      {
        name: TELE_BOT_FILES_SERVER_NAME,
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    server.setRequestHandler("tools/list", async () => ({
      tools: [SEND_FILE_TOOL],
    }));

    server.setRequestHandler("tools/call", async (request, ctx) => {
      if (request.params.name !== TELE_SEND_FILE_TOOL_NAME) {
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
        };
      }

      const args = isRecord(request.params.arguments) ? request.params.arguments : {};
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      const caption =
        typeof args.caption === "string" && args.caption.trim()
          ? args.caption.trim().slice(0, 900)
          : undefined;

      if (!rawPath) {
        return {
          isError: true,
          content: [{ type: "text", text: "Missing required argument: path" }],
        };
      }

      let fileMeta: {
        relPath: string;
        fileName: string;
        mimeType: string;
        size: number;
      };
      try {
        const read = await readWorkspaceFileRaw(options.workspaceRoot, rawPath, maxBytes);
        if (read.size === 0) {
          return {
            isError: true,
            content: [{ type: "text", text: `Cannot send empty file: ${read.relPath}` }],
          };
        }
        fileMeta = {
          relPath: read.relPath,
          fileName: read.fileName,
          mimeType: read.mimeType,
          size: read.size,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot read file "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }

      const delivered = await options.onDeliverFile({
        sessionId: options.sessionId,
        relPath: fileMeta.relPath,
        fileName: fileMeta.fileName,
        mimeType: fileMeta.mimeType,
        size: fileMeta.size,
        ...(caption ? { caption } : {}),
        signal: ctx.mcpReq.signal,
      });

      if (!delivered.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to deliver file: ${delivered.error}` }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Sent file "${fileMeta.fileName}" (${formatByteSize(fileMeta.size)}, ${fileMeta.relPath}) to the user's chat.`,
          },
        ],
      };
    });

    return server;
  });
}
