import { permitsOutputDirectory } from "../config/loader";
import type { AppConfig } from "../config/schema";
import type { McpServerDescriptor, SessionRecord } from "../domain/models";
import {
  type FileDeliveryHandler,
  type FileDeliveryMcpHandle,
  startFileDeliveryMcpServer,
} from "../mcp/file-delivery-server";
import type { McpProviderPort, SessionMcpAttachment, SessionMcpContext } from "../ports/outbound";

export interface FileDeliveryMcpProviderOptions {
  supportsSession: (session: SessionRecord) => boolean;
  deliverFile: FileDeliveryHandler;
  maxBytes?: number;
  config?: AppConfig;
}

/**
 * Built-in MCP provider exposing `tele_send_file` on a per-session loopback HTTP MCP server
 * (`tele_bot_files`) whenever the target session's channel supports outbound document delivery.
 */
export class FileDeliveryMcpProvider implements McpProviderPort {
  readonly id = "tele-bot-files";
  private readonly activeServers = new Set<FileDeliveryMcpHandle>();

  constructor(private readonly options: FileDeliveryMcpProviderOptions) {}

  async resolveForSession(context: SessionMcpContext): Promise<SessionMcpAttachment> {
    if (!this.options.supportsSession(context.session)) {
      return { mcpServers: [] };
    }

    const handle = await startFileDeliveryMcpServer({
      sessionId: context.session.id,
      workspaceRoot: context.workspaceRoot,
      onDeliverFile: this.options.deliverFile,
      maxBytes: this.options.maxBytes,
      allowsOutput: path => !!this.options.config && permitsOutputDirectory(path, this.options.config),
    });
    this.activeServers.add(handle);

    const descriptor: McpServerDescriptor = {
      type: "http",
      name: handle.serverName,
      url: handle.url,
      headers: [{ name: "Authorization", value: `Bearer ${handle.authToken}` }],
    };

    return {
      mcpServers: [descriptor],
      dispose: async () => {
        this.activeServers.delete(handle);
        await handle.close();
      },
    };
  }

  async disposeAll(): Promise<void> {
    const servers = [...this.activeServers];
    this.activeServers.clear();
    await Promise.allSettled(servers.map((server) => server.close()));
  }
}
