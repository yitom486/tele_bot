import { isReaderImage, type ReferencedWorkspaceFile } from "../shared/markdown-links";
import type { SessionRecord } from "../domain/models";
import type { SessionRepositoryPort } from "../ports/outbound";
import { prepareReaderCitations } from "../shared/reader-citations";

/** A client may request a published output, but cannot grant itself access by choosing a path. */
export function sessionReferencesOutput(repo: SessionRepositoryPort, session: SessionRecord, path: string): boolean {
  for (const answer of repo.completedAnswers(session.id)) {
    const refs = prepareReaderCitations(answer, session.workspaceRoot);
    if (refs.orderedFiles.has(path)) return true;
  }
  return false;
}

/** Answers arrive newest first. Keep only image metadata and show first occurrences in reading order. */
export function sessionImages(repo: SessionRepositoryPort, session: SessionRecord): ReferencedWorkspaceFile[] {
  const groups: ReferencedWorkspaceFile[][] = [];
  for (const answer of repo.completedAnswers(session.id)) {
    const { orderedFiles } = prepareReaderCitations(answer, session.workspaceRoot);
    const images = [...orderedFiles.values()].filter(file => isReaderImage(file.fileName));
    if (images.length) groups.push(images);
  }
  const unique = new Map<string, ReferencedWorkspaceFile>();
  for (const group of groups.reverse()) {
    for (const file of group) {
      if (!unique.has(file.relPath)) unique.set(file.relPath, file);
    }
  }
  return [...unique.values()];
}
