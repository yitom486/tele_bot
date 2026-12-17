import { createContext, type KeyboardEvent, type MutableRefObject } from "react";
import type { VoiceRecorderController } from "@/hooks/use-voice-recorder";
import type { PendingQuestionSpec } from "@/lib/pending-question";
import type {
  ApprovalModeDto,
  QueuedPromptDto,
  SessionRuntimeViewDto,
} from "@shared/contracts";

export interface QuickComposerContextValue {
  sessionId: string | null;
  view: SessionRuntimeViewDto | undefined;
  isUpdating: boolean;
  isTurnRunning: boolean;
  busyFeedback: { label: "正在插队" | "正在排队" | "已送入本轮"; text: string } | null;
  promotingId?: string;
  submitBusyDraft: (mode: "follow_up" | "steer") => void;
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
    mode: "follow_up" | "steer",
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
  busyFeedback: null,
  submitBusyDraft: () => undefined,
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
