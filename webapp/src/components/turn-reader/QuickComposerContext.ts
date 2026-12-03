import { createContext, type KeyboardEvent, type MutableRefObject } from "react";
import type {
  ApprovalModeDto,
  PromptBusyModeDto,
  QueuedPromptDto,
  SessionRuntimeViewDto,
} from "@shared/contracts";

export interface QuickComposerContextValue {
  sessionId: string | null;
  view: SessionRuntimeViewDto | undefined;
  isUpdating: boolean;
  isTurnRunning: boolean;
  isSubmittingBusy: boolean;
  isMutatingQueue: boolean;
  isConnectingCommands: boolean;
  uploadStatus: { state: "uploading" | "done" | "error"; label?: string } | null;
  queuedItems: QueuedPromptDto[];
  slashKeyHandlerRef: MutableRefObject<
    ((e: KeyboardEvent<HTMLTextAreaElement>) => boolean) | null
  > | null;
  onRequestConnectCommands: () => void;
  onUpdateConfig: (payload: {
    configId?: string;
    value?: string | boolean;
    approvalMode?: ApprovalModeDto;
  }) => void;
  onBusySubmit: (
    mode: PromptBusyModeDto,
    text: string,
    attachmentIds: string[],
  ) => Promise<boolean>;
  resolveServerAttachmentId: (attachmentId: string) => string;
  onSteerQueued: (queueId: string) => void;
  onCancelQueued: (queueId: string) => void;
  onClearQueue: () => void;
}

export const QuickComposerContext = createContext<QuickComposerContextValue>({
  sessionId: null,
  view: undefined,
  isUpdating: false,
  isTurnRunning: false,
  isSubmittingBusy: false,
  isMutatingQueue: false,
  isConnectingCommands: false,
  uploadStatus: null,
  queuedItems: [],
  slashKeyHandlerRef: null,
  onRequestConnectCommands: () => undefined,
  onUpdateConfig: () => undefined,
  onBusySubmit: async () => false,
  resolveServerAttachmentId: (id) => id,
  onSteerQueued: () => undefined,
  onCancelQueued: () => undefined,
  onClearQueue: () => undefined,
});
