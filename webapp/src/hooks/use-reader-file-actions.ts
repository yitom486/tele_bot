import { useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { api, ApiResponseError } from "@/lib/api";
import { saveExport } from "@/lib/media-download";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";

type FileAction = "chat" | "download";
const EXPORT_TIMEOUT_MS = 60_000;

async function requestExport(sessionId: string, path: string, action: FileAction, request: AbortController) {
  const { signal } = request;
  if (signal.aborted) throw signal.reason;
  const deliverToChat = action === "chat";
  const timeout = window.setTimeout(() => {
    request.abort(new Error(deliverToChat
      ? "发送超时，请先检查对话是否已收到文件"
      : "导出超时，请重试"));
  }, EXPORT_TIMEOUT_MS);
  try {
    return await api.exportWorkspaceFile({ sessionId, path, deliverToChat }, signal);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

function fileError(error: Error) {
  if (error instanceof ApiResponseError) {
    if (error.status === 404) return "文件或会话已不存在，请重新生成附件";
    if (error.status === 401) return error.message;
    if (error.status === 403) return "没有权限读取此附件";
    if (error.status === 400) {
      if (/exceeds .*limit/i.test(error.message)) return "文件超过 25 MB，无法导出";
      if (/文件为空/.test(error.message)) return "文件为空，无法导出";
      return "无法导出，请检查文件内容和工作区路径";
    }
    return "附件服务不可用，请检查对话后重试";
  }
  if (error instanceof TypeError) return "网络请求未确认，请检查连接和对话后重试";
  return error.message || "文件操作失败";
}

/** A single explicit gesture owns both the export POST and the subsequent download. */
export function useReaderFileActions(sessionId: string, path: string) {
  const active = useWorkbenchStore((s) => s.selectedSessionId === sessionId);
  const current = useRef<AbortController | null>(null);
  const { mutate, reset, isPending, error, data, variables } = useMutation({
    retry: false,
    networkMode: "always",
    gcTime: 0,
    mutationFn: async ({ action, request }: { action: FileAction; request: AbortController }) => {
      const file = await requestExport(sessionId, path, action, request);
      const { signal } = request;
      if (signal.aborted) throw signal.reason;
      if (action === "chat") {
        if (file.ok !== true || file.sentToChat !== true) throw new Error("未收到对话投递确认");
        return "已发至对话";
      }
      if (file.ok !== true) throw new Error("未收到文件导出确认");
      return saveExport(file, signal);
    },
    onSettled: (_, error, { action, request }) => {
      if (current.current === request) current.current = null;
      if (!request.signal.aborted && (error || action === "chat")) haptic(error ? "error" : "success");
    },
  });

  useEffect(() => {
    if (!active) reset();
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [active, sessionId, path, reset]);

  useEffect(() => {
    if (!data) return;
    const timer = window.setTimeout(reset, 3500);
    return () => window.clearTimeout(timer);
  }, [data, reset]);

  const run = (action: FileAction) => {
    if (current.current || useWorkbenchStore.getState().selectedSessionId !== sessionId) return;
    current.current = new AbortController();
    haptic("light");
    mutate({ action, request: current.current });
  };
  return {
    disabled: !active || isPending,
    busy: isPending ? variables.action : null,
    feedback: error ? fileError(error) : data,
    failed: Boolean(error),
    run,
  };
}
