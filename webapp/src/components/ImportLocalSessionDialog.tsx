import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Download,
  Folder,
  Globe,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useLocalSessions } from "@/hooks/use-queries";
import type { LocalRuntimeSessionItem, LocalSessionScope, RuntimeEntry } from "@/lib/api";
import { haptic } from "@/lib/platform";

function formatRelativeTime(ms: number | null): string {
  if (!ms) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

function shortWorkspaceName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export interface ImportLocalSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentWorkspacePath?: string;
  defaultRuntimeId?: string;
  runtimes: RuntimeEntry[];
  isImporting: boolean;
  importError?: string | null;
  onImport: (item: LocalRuntimeSessionItem) => Promise<void>;
  onOpenExisting: (sessionId: string) => void;
}

export function ImportLocalSessionDialog({
  open,
  onOpenChange,
  currentWorkspacePath,
  defaultRuntimeId,
  runtimes,
  isImporting,
  importError,
  onImport,
  onOpenExisting,
}: ImportLocalSessionDialogProps) {
  const [scope, setScope] = useState<LocalSessionScope>(
    currentWorkspacePath ? "workspace" : "all",
  );
  const [runtimeFilter, setRuntimeFilter] = useState<string>(defaultRuntimeId || "__all__");
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [searchText, setSearchText] = useState("");
  const [importingKey, setImportingKey] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setRuntimeFilter((prev) => (prev ? prev : defaultRuntimeId || "__all__"));
    }
  }, [open, defaultRuntimeId]);

  const enabledRuntimes = useMemo(
    () => runtimes.filter((r) => r.enabled),
    [runtimes],
  );

  const query = useLocalSessions({
    enabled: open,
    scope,
    workspacePath: currentWorkspacePath,
    runtimeId: runtimeFilter === "__all__" ? undefined : runtimeFilter,
    refreshNonce,
  });

  const filteredItems = useMemo(() => {
    const items = query.data?.items ?? [];
    const q = searchText.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.runtimeName.toLowerCase().includes(q) ||
        item.cwd.toLowerCase().includes(q) ||
        item.acpSessionId.toLowerCase().includes(q),
    );
  }, [query.data?.items, searchText]);

  const handleImportClick = async (item: LocalRuntimeSessionItem) => {
    const key = `${item.runtimeId}:${item.acpSessionId}`;
    setImportingKey(key);
    try {
      await onImport(item);
    } finally {
      setImportingKey(null);
    }
  };

  const wsLabel = currentWorkspacePath ? shortWorkspaceName(currentWorkspacePath) : "默认工作区";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg h-[82dvh] max-h-[88dvh] flex flex-col overflow-hidden">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2 text-base">
            <Download className="size-4 text-primary" />
            <span>轻导入本地会话</span>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-2.5 flex-1 min-h-0 flex flex-col overflow-hidden">
          <p className="shrink-0 text-[11px] text-muted-foreground leading-relaxed">
            仅绑定本地会话 ID，不抢占桌面端写锁；默认只扫当前运行时（极速），可按需切换「全部运行时」。
          </p>

          {/* Scope switcher + runtime filter + refresh */}
          <div className="shrink-0 flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
              <Button
                type="button"
                size="sm"
                variant={scope === "workspace" ? "secondary" : "ghost"}
                className="h-6 px-2 text-[11px] gap-1"
                onClick={() => {
                  haptic("light");
                  setScope("workspace");
                }}
              >
                <Folder className="size-3" />
                <span className="max-w-[110px] truncate">当前 ({wsLabel})</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={scope === "all" ? "secondary" : "ghost"}
                className="h-6 px-2 text-[11px] gap-1"
                onClick={() => {
                  haptic("light");
                  setScope("all");
                }}
              >
                <Globe className="size-3" />
                <span>全部最近活跃</span>
              </Button>
            </div>

            <Select
              value={runtimeFilter}
              onValueChange={(v) => setRuntimeFilter(v || "__all__")}
            >
              <SelectTrigger className="h-7 w-[124px] text-[11px]">
                <SelectValue>
                  {runtimeFilter === "__all__"
                    ? "全部运行时"
                    : enabledRuntimes.find((r) => r.id === runtimeFilter)?.name ?? runtimeFilter}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__" className="text-xs">
                  全部运行时
                </SelectItem>
                {enabledRuntimes.map((r) => (
                  <SelectItem key={r.id} value={r.id} className="text-xs">
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7 ml-auto shrink-0"
              disabled={query.isFetching}
              title="重新扫描本地会话"
              onClick={() => {
                haptic("light");
                setRefreshNonce((n) => n + 1);
              }}
            >
              <RefreshCw className={`size-3.5 ${query.isFetching ? "animate-spin" : ""}`} />
            </Button>
          </div>

          {/* Search input */}
          <div className="shrink-0 relative">
            <Search className="size-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
            <Input
              className="pl-8 h-8 text-xs"
              placeholder="筛选标题、工作区或会话 ID..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>

          {/* Runtime discovery status strip */}
          {query.data && query.data.runtimes.length > 0 && (
            <div className="shrink-0 flex flex-wrap gap-1">
              {query.data.runtimes.map((rt) => (
                <Badge
                  key={rt.runtimeId}
                  variant="outline"
                  title={rt.error || undefined}
                  className={
                    rt.status === "ok"
                      ? "h-5 px-1.5 text-[10px] border-border/80 text-muted-foreground"
                      : "h-5 px-1.5 text-[10px] border-border/50 text-muted-foreground/60"
                  }
                >
                  {rt.runtimeName}
                  {rt.status === "ok"
                    ? ` · ${rt.count}`
                    : rt.status === "unsupported"
                      ? " · 不支持列举"
                      : rt.status === "unavailable"
                        ? " · 未就绪"
                        : " · 探测失败"}
                </Badge>
              ))}
            </div>
          )}

          {importError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
              {importError}
            </div>
          )}

          {/* Session results — native touch-friendly scroll container */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y pr-1">
            {query.isLoading ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin text-primary" />
                <span>正在扫描本地会话列表…</span>
              </div>
            ) : query.isError ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-center text-xs text-destructive">
                扫描失败：{query.error instanceof Error ? query.error.message : "请重试"}
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground space-y-1">
                <p>当前筛选范围内没有找到可导入的本地会话。</p>
                {scope === "workspace" && (
                  <p>
                    试试切换到 <strong>「全部最近活跃」</strong> 查看其他项目的近期任务。
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {filteredItems.map((item) => {
                  const key = `${item.runtimeId}:${item.acpSessionId}`;
                  const busy = isImporting && importingKey === key;
                  const relTime = formatRelativeTime(item.updatedAtMs);

                  return (
                    <div
                      key={key}
                      className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-2.5 py-2 hover:border-border transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium truncate text-foreground">
                            {item.title}
                          </span>
                          {item.recentlyActive && (
                            <Badge
                              variant="outline"
                              title="该会话在近 2 分钟内有活动；导入本身不会抢锁，但请待桌面端本轮结束后再从此处发送新指令"
                              className="h-4 shrink-0 px-1.5 text-[10px] border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-300"
                            >
                              🟡 刚活跃
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                            {item.runtimeName}
                          </Badge>
                          <span className="inline-flex items-center gap-0.5 truncate max-w-[160px]" title={item.cwd}>
                            <Folder className="size-2.5 shrink-0" />
                            {shortWorkspaceName(item.cwd)}
                          </span>
                          {relTime && (
                            <span className="inline-flex items-center gap-0.5 shrink-0">
                              <Clock className="size-2.5" />
                              {relTime}
                            </span>
                          )}
                        </div>
                      </div>

                      {item.importedSessionId ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 shrink-0 gap-1 px-2 text-[11px]"
                          onClick={() => {
                            haptic("light");
                            onOpenExisting(item.importedSessionId!);
                          }}
                        >
                          <CheckCircle2 className="size-3 text-emerald-500" />
                          <span>打开</span>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={isImporting}
                          className="h-7 shrink-0 gap-1 px-2.5 text-[11px]"
                          onClick={() => {
                            haptic("medium");
                            void handleImportClick(item);
                          }}
                        >
                          {busy ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <Download className="size-3" />
                          )}
                          <span>{busy ? "导入中" : "轻导入"}</span>
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
