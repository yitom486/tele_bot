import { createContext, type KeyboardEvent, type MutableRefObject } from "react";
import type { VoiceRecorderController } from "@/hooks/use-voice-recorder";
import type { PendingQuestionSpec } from "@/lib/pending-question";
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
  pendingQuestion: PendingQuestionSpec | null;
  voice: VoiceRecorderController | null;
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
  onSubmitPendingQuestion: (answerText: string) => Promise<void>;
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
  pendingQuestion: null,
  voice: null,
  slashKeyHandlerRef: null,
  onRequestConnectCommands: () => undefined,
  onUpdateConfig: () => undefined,
  onBusySubmit: async () => false,
  onSubmitPendingQuestion: async () => undefined,
  resolveServerAttachmentId: (id) => id,
  onSteerQueued: () => undefined,
  onCancelQueued: () => undefined,
  onClearQueue: () => undefined,
});
