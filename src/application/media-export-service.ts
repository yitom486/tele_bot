import { sessionReferencesOutput } from "./session-output";
import { isSessionOwnedByUser, sessionToChannelTarget } from "../domain/rules";
import type {
  ExportMermaidInput,
  ExportWorkspaceFileInput,
  MediaExportUseCases,
} from "../ports/inbound";
import type {
  ChannelRegistryPort,
  MermaidRenderPort,
  SessionRepositoryPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type { MermaidExportFormat } from "../shared/contracts";
import { DownloadArtifactCache } from "./download-artifact-cache";

const MAX_MERMAID_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_WORKSPACE_FILE_BYTES = 25 * 1024 * 1024;

export interface MediaExportServiceDeps {
  repo: SessionRepositoryPort;
  mermaid?: MermaidRenderPort;
  channels?: ChannelRegistryPort;
  workspace?: WorkspaceFsPort;
}

function sanitizeExportFileName(raw: string | undefined, format: MermaidExportFormat): string {
  const base = (raw ?? "mermaid-diagram")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "mermaid-diagram"}.${format}`;
}

/**
 * Exports Mermaid diagrams as PNG/SVG/MMD and manages short-lived signed download artifacts
 * plus optional channel chat delivery.
 */
export class MediaExportService implements MediaExportUseCases {
  private readonly downloads = new DownloadArtifactCache();

  constructor(private readonly deps: MediaExportServiceDeps) {}

  dispose(): void {
    this.downloads.dispose();
  }

  async exportMermaid(input: ExportMermaidInput): Promise<
    | {
        ok: true;
        token: string;
        fileName: string;
        mimeType: string;
        size: number;
        sentToChat: boolean;
      }
    | { ok: false; status: 400 | 403 | 404 | 503; error: string }
  > {
    const source = input.source.trim();
    if (!source) {
      return { ok: false, status: 400, error: "Mermaid 源码不能为空" };
    }

    let data: Buffer;
    let mimeType: string;

    if (input.format === "mmd") {
      data = Buffer.from(source, "utf8");
      mimeType = "text/plain; charset=utf-8";
    } else if (input.format === "svg") {
      const svg = input.svg?.trim() ?? "";
      if (!svg || !svg.includes("<svg")) {
        return { ok: false, status: 400, error: "请先等待 Mermaid 图表渲染完成再导出 SVG" };
      }
      data = Buffer.from(svg, "utf8");
      mimeType = "image/svg+xml; charset=utf-8";
    } else {
      if (!this.deps.mermaid) {
        return { ok: false, status: 503, error: "服务端 Mermaid PNG 渲染器未启用" };
      }
      const renderedSvg = input.svg?.trim();
      let pngBuffer: Buffer | null = null;
      if (renderedSvg && renderedSvg.includes("<svg") && this.deps.mermaid.renderSvgToPng) {
        const svgRes = await this.deps.mermaid.renderSvgToPng(renderedSvg, {
          theme: input.theme,
          backgroundColor: input.backgroundColor,
        });
        if (svgRes.ok) {
          pngBuffer = svgRes.png;
        }
      }
      if (!pngBuffer) {
        const res = await this.deps.mermaid.renderToPng(source);
        if (!res.ok) {
          return { ok: false, status: 503, error: res.error };
        }
        pngBuffer = res.png;
      }
      data = pngBuffer;
      mimeType = "image/png";
    }

    if (data.byteLength > MAX_MERMAID_ARTIFACT_BYTES) {
      return { ok: false, status: 400, error: "导出文件超过 10 MB 上限" };
    }

    const fileName = sanitizeExportFileName(input.fileName, input.format);
    let sentToChat = false;

    if (input.deliverToChat) {
      if (!input.sessionId) {
        return { ok: false, status: 400, error: "发送到对话需要提供 sessionId" };
      }
      const session = this.deps.repo.getSessionById(input.sessionId);
      if (!session || session.archived) {
        return { ok: false, status: 404, error: "目标会话不存在或已归档" };
      }
      if (!isSessionOwnedByUser(session, input.userId)) {
        return { ok: false, status: 403, error: "Forbidden: session belongs to another user" };
      }
      const channel = this.deps.channels?.get(session.channel);
      if (!channel?.sendDocument) {
        return { ok: false, status: 503, error: "当前会话通道不支持文档投递" };
      }
      const sent = await channel.sendDocument({
        target: sessionToChannelTarget(session),
        fileName,
        mimeType,
        data,
        caption: `📊 Mermaid 导出：${fileName}`,
      });
      if (!sent.ok) {
        return { ok: false, status: 503, error: `发送至会话通道失败：${sent.error}` };
      }
      sentToChat = true;
    }

    const token = this.downloads.put({ owner: String(input.userId), data, fileName, mimeType });
    if (!token) return { ok: false, status: 503, error: "下载缓存不可用" };

    return {
      ok: true,
      token,
      fileName,
      mimeType,
      size: data.byteLength,
      sentToChat,
    };
  }

  async exportWorkspaceFile(input: ExportWorkspaceFileInput): ReturnType<MediaExportUseCases["exportWorkspaceFile"]> {
    const result = await this.prepareWorkspaceFile(input);
    if (!result.ok) return result;
    const { data, ...metadata } = result;
    const token = this.downloads.put({ owner: String(input.userId), data, fileName: metadata.fileName, mimeType: metadata.mimeType });
    if (!token) return { ok: false, status: 503, error: "下载缓存不可用" };
    return { ...metadata, token };
  }

  async deliverWorkspaceFileToChat(input: Omit<ExportWorkspaceFileInput, "deliverToChat">) {
    const result = await this.prepareWorkspaceFile({ ...input, deliverToChat: true }, true);
    return result.ok ? { ok: true as const } : { ok: false as const, error: result.error };
  }

  private async prepareWorkspaceFile(input: ExportWorkspaceFileInput, fromSessionMcp = false): Promise<
    | {
        ok: true;
        data: Buffer;
        fileName: string;
        mimeType: string;
        size: number;
        sentToChat: boolean;
      }
    | { ok: false; status: 400 | 403 | 404 | 503; error: string }
  > {
    if (!this.deps.workspace?.readFileRaw) {
      return { ok: false, status: 503, error: "工作区文件导出服务未启用" };
    }
    const relPath = input.relPath.trim();
    if (!relPath) {
      return { ok: false, status: 400, error: "文件路径不能为空" };
    }
    const session = this.deps.repo.getSessionById(input.sessionId);
    if (!session || session.archived) {
      return { ok: false, status: 404, error: "目标会话不存在或已归档" };
    }
    if (!isSessionOwnedByUser(session, input.userId)) {
      return { ok: false, status: 403, error: "Forbidden: session belongs to another user" };
    }

    let file: {
      absPath: string;
      relPath: string;
      fileName: string;
      mimeType: string;
      size: number;
      data: Buffer;
    };
    try {
      file = await this.deps.workspace.readFileRaw(
        session.workspaceRoot,
        relPath,
        MAX_WORKSPACE_FILE_BYTES,
        // Only the authenticated session MCP can deliver before an answer has been saved.
        path => fromSessionMcp || sessionReferencesOutput(this.deps.repo, session, path),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) {
        return { ok: false, status: 404, error: "目标文件不存在" };
      }
      return { ok: false, status: 400, error: msg };
    }

    if (file.size === 0) {
      return { ok: false, status: 400, error: "文件为空，无法导出或发送" };
    }

    let sentToChat = false;
    if (input.deliverToChat) {
      const channel = this.deps.channels?.get(session.channel);
      if (!channel?.sendDocument) {
        return { ok: false, status: 503, error: "当前会话通道不支持文档投递" };
      }
      const caption =
        input.caption?.trim().slice(0, 900) || `📎 ${file.fileName}`;
      const sent = await channel.sendDocument({
        target: sessionToChannelTarget(session),
        fileName: file.fileName,
        mimeType: file.mimeType,
        data: file.data,
        caption,
      });
      if (!sent.ok) {
        return { ok: false, status: 503, error: `发送至会话通道失败：${sent.error}` };
      }
      sentToChat = true;
    }

    return {
      ok: true,
      data: file.data,
      fileName: file.fileName,
      mimeType: file.mimeType,
      size: file.size,
      sentToChat,
    };
  }

  getDownloadArtifact(token: string, userId?: string): { data: Buffer; fileName: string; mimeType: string } | null {
    const file = this.downloads.get(token);
    if (!file || (userId !== undefined && file.owner !== userId)) return null;
    return { data: file.data, fileName: file.fileName, mimeType: file.mimeType };
  }
}
