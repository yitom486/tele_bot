import { fileCitationLabel, formatFileCitations } from "./file-citations";
import {
  extractWorkspaceFileLinks, MAX_WORKSPACE_REFERENCES,
  readerFilePath, type ReferencedWorkspaceFile,
} from "./markdown-links";

export interface SessionImagesDto {
  sessionId: string;
  files: ReferencedWorkspaceFile[];
}

/** Only opaque, in-message anchors enter Streamdown. Filenames never become Markdown links. */
export function prepareReaderCitations(md: string, workspaceRoot?: string, streaming = false) {
  const files = new Map<string, ReferencedWorkspaceFile>();
  const paths = new Set<string>();
  const reserved = md.includes("#tele-file-") ? new Set(md.match(/#tele-file-\d+/g)) : null;
  let nextKey = 0;
  const markdown = formatFileCitations(md, (file) => {
    const label = fileCitationLabel(file);
    if (streaming || !workspaceRoot || (file.purpose && file.purpose !== "output")) return label;
    const path = readerFilePath(file.path, workspaceRoot, true);
    if (!path || /^(?:~|[a-z][a-z0-9+.-]*:)/i.test(path)) return label + "（不支持的文件或路径无效）";
    if (paths.has(path) || files.size >= MAX_WORKSPACE_REFERENCES) return label;
    let key: string;
    do {
      key = "#tele-file-" + nextKey++;
    } while (reserved?.has(key));
    paths.add(path);
    files.set(key, { relPath: path, fileName: file.fileName, lineRange: null });
    return "[附件](" + key + ")";
  }, streaming);
  // Citations and ordinary links share the same action limit. A cited image still
  // participates in the gallery when its Markdown image is present in the same reply.
  const footerFiles: ReferencedWorkspaceFile[] = [];
  const referencedFiles: ReferencedWorkspaceFile[] = [];
  // Resolve the generated anchors alongside Markdown links to retain the author's order.
  const orderedFiles = new Map<string, ReferencedWorkspaceFile>();
  const links = streaming ? [] : extractWorkspaceFileLinks(markdown, workspaceRoot, MAX_WORKSPACE_REFERENCES + files.size, files);
  for (const file of links) {
    if (!paths.has(file.relPath)) {
      if (files.size + footerFiles.length >= MAX_WORKSPACE_REFERENCES) continue;
      footerFiles.push(file);
    }
    orderedFiles.set(file.relPath, file);
    if (!paths.has(file.relPath) || file.imageAlt) referencedFiles.push(file);
  }
  for (const file of files.values()) {
    if (!orderedFiles.has(file.relPath)) orderedFiles.set(file.relPath, file);
  }
  return { markdown, files, referencedFiles, footerFiles, orderedFiles };
}
