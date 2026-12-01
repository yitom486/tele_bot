import { createContext } from "react";
import type {
  ApprovalModeDto,
  PromptBusyModeDto,
  QueuedPromptDto,
  SessionRuntimeViewDto,
} from "@shared/contracts";

export interface QuickComposerContextValue {
  view: SessionRuntimeViewDto | undefined;
  isUpdating: boolean;
  isSubmittingBusy: boolean;
  isMutatingQueue: boolean;
  uploadStatus: { state: "uploading" | "done" | "error"; label?: string } | null;
  queuedItems: QueuedPromptDto[];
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
  onSteerQueued: (queueId: string) => void;
  onCancelQueued: (queueId: string) => void;
}

export const QuickComposerContext = createContext<QuickComposerContextValue>({
  view: undefined,
  isUpdating: false,
  isSubmittingBusy: false,
  isMutatingQueue: false,
  uploadStatus: null,
  queuedItems: [],
  onUpdateConfig: () => undefined,
  onBusySubmit: async () => false,
  onSteerQueued: () => undefined,
  onCancelQueued: () => undefined,
});
