import { lazy, Suspense, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ChevronRight,
  Clock,
  CornerLeftUp,
  Download,
  Edit3,
  Eye,
  EyeOff,
  Folder,
  FolderGit2,
  Home,
  Loader2,
  Plus,
  Search,
  Star,
  Terminal,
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
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  prefetchSession,
  useBootstrap,
  useBrowseWorkspaces,
  useSessionMutations,
  useSessions,
  useTogglePinnedWorkspace,
} from "@/hooks/use-queries";
import { haptic } from "@/lib/platform";
import { buildWorkspaceBreadcrumbs, isInsideAnyRoot } from "@/lib/workspace-browser";
import { useWorkbenchStore } from "@/stores/workbench-store";

const LazyImportLocalSessionDialog = lazy(() =>
  import("@/components/ImportLocalSessionDialog").then((m) => ({
    default: m.ImportLocalSessionDialog,
  })),
);

interface QuickWorkspaceChip {
  path: string;
  label: string;
  kind: "pinned" | "recent" | "preset";
}

export function SessionsPanel({ onSessionChosen }: { onSessionChosen?: () => void }) {
  const qc = useQueryClient();
  const bootstrap = useBootstrap();
  const sessionsQuery = useSessions({ enabled: bootstrap.isFetchedAfterMount });
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const sessionSearch = useWorkbenchStore((s) => s.sessionSearch);
  const setSessionSearch = useWorkbenchStore((s) => s.setSessionSearch);
  const liveStreams = useWorkbenchStore((s) => s.liveStreams);
  const unreadBySession = useWorkbenchStore((s) => s.unreadBySession);
  const pendingPermissions = useWorkbenchStore((s) => s.pendingPermissions);

  const { createSession, importLocalSession, renameSession, setActiveSession, archiveSession } =
    useSessionMutations(selectedSessionId);

  const [newOpen, setNewOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [newRuntime, setNewRuntime] = useState("");
  const [newWorkspace, setNewWorkspace] = useState("");
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [showHiddenDirs, setShowHiddenDirs] = useState(false);
  const [dirFilter, setDirFilter] = useState("");
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const togglePin = useTogglePinnedWorkspace();

  const sessions = useMemo(() => {
    const all = sessionsQuery.data ?? bootstrap.data?.sessions ?? [];
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (s) =>
        s.displayTitle.toLowerCase().includes(q) ||
        s.runtimeName.toLowerCase().includes(q) ||
        s.workspaceRoot.toLowerCase().includes(q) ||
        s.modelLabel.toLowerCase().includes(q),
    );
  }, [sessionsQuery.data, bootstrap.data?.sessions, sessionSearch]);

  const runtimes = bootstrap.data?.runtimes ?? [];
  const workspaces = bootstrap.data?.workspaces;
  const pinnedSet = useMemo(
    () => new Set(workspaces?.pinnedWorkspaces ?? []),
    [workspaces?.pinnedWorkspaces],
  );

  const quickChips = useMemo<QuickWorkspaceChip[]>(() => {
    const out: QuickWorkspaceChip[] = [];
    const seen = new Set<string>();
    for (const item of workspaces?.recentWorkspaces ?? []) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      out.push({
        path: item.path,
        label: item.label,
        kind: item.pinned ? "pinned" : "recent",
      });
    }
    for (const [alias, dir] of Object.entries(workspaces?.presets ?? {})) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ path: dir, label: alias, kind: "preset" });
    }
    if (workspaces?.defaultWorkspace && !seen.has(workspaces.defaultWorkspace)) {
      const base =
        workspaces.defaultWorkspace.split("/").filter(Boolean).pop() ??
        workspaces.defaultWorkspace;
      out.push({ path: workspaces.defaultWorkspace, label: base, kind: "preset" });
    }
    return out;
  }, [workspaces]);

  const browseQuery = useBrowseWorkspaces(browsePath, {
    enabled: newOpen && Boolean(workspaces?.allowCustomPaths ?? true),
    showHidden: showHiddenDirs,
  });

  const filteredBrowseEntries = useMemo(() => {
    const entries = browseQuery.data?.entries ?? [];
    const q = dirFilter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [browseQuery.data?.entries, dirFilter]);

  const breadcrumbs = useMemo(() => {
    if (!browseQuery.data) return [];
    return buildWorkspaceBreadcrumbs(
      browseQuery.data.currentPath,
      browseQuery.data.homePath,
      browseQuery.data.rootPaths,
    );
  }, [browseQuery.data]);

  const openNewDialog = () => {
    const initialWs =
      workspaces?.recentWorkspaces?.[0]?.path ?? workspaces?.defaultWorkspace ?? "";
    setNewRuntime(runtimes.find((r) => r.isDefault)?.id ?? runtimes[0]?.id ?? "antigravity-cli");
    setNewWorkspace(initialWs);
    setBrowsePath(workspaces?.defaultBrowsePath || undefined);
    setDirFilter("");
    setNewOpen(true);
  };

  const selectDirectory = (dirPath: string, alsoBrowse = true) => {
    haptic("light");
    setNewWorkspace(dirPath);
    if (alsoBrowse) {
      const roots = browseQuery.data?.rootPaths;
      if (!roots?.length || isInsideAnyRoot(dirPath, roots)) {
        setBrowsePath(dirPath);
        setDirFilter("");
      }
    }
  };

  const handleCreate = async () => {
    if (!newRuntime || !newWorkspace.trim()) return;
    haptic("medium");
    const res = await createSession.mutateAsync({
      runtimeId: newRuntime,
      workspacePath: newWorkspace.trim(),
    });
    setNewOpen(false);
    selectSession(res.session.id);
    onSessionChosen?.();
  };

  const renameSessionMutation = useSessionMutations(renameTargetId);
  const handleRenameSubmit = async () => {
    if (!renameTargetId) return;
    haptic("success");
    await renameSessionMutation.renameSession.mutateAsync(renameValue.trim() || null);
    setRenameOpen(false);
  };

  return (
    <div className="flex flex-col h-full gap-2.5">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            className="pl-8 h-8 text-xs"
            placeholder="搜索会话 / 工作区 / 模型..."
            value={sessionSearch}
            onChange={(e) => setSessionSearch(e.target.value)}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          title="按需轻导入本地 Antigravity / Codex / Claude 会话"
          onClick={() => {
            haptic("light");
            setImportOpen(true);
          }}
        >
          <Download className="h-3.5 w-3.5" /> 导入
        </Button>
        <Button size="sm" onClick={openNewDialog}>
          <Plus className="h-3.5 w-3.5" /> 新建
        </Button>
      </div>

      <ScrollArea className="flex-1 min-h-0 pr-1">
        <div className="space-y-2">
          {sessions.length === 0 && (
            <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
              暂无匹配会话，点击右上角「新建」创建隔离工作区会话。
            </div>
          )}
          {sessions.map((s) => {
            const active = s.id === selectedSessionId;
            const running = Boolean(liveStreams[s.id]) || s.isTurnRunning;
            const unreadCount = unreadBySession[s.id] ?? 0;
            const hasPendingPerm = Object.values(pendingPermissions).some(
              (p) => p.sessionId === s.id,
            );
            const wsShort = s.workspaceRoot.split("/").filter(Boolean).pop() ?? s.workspaceRoot;

            return (
              <div
                key={s.id}
                onPointerDown={() => {
                  if (s.id !== selectedSessionId) {
                    prefetchSession(qc, s.id);
                  }
                }}
                onMouseEnter={() => {
                  if (s.id !== selectedSessionId) {
                    prefetchSession(qc, s.id);
                  }
                }}
                onClick={() => {
                  haptic("light");
                  if (s.id !== selectedSessionId) {
                    selectSession(s.id);
                    setActiveSession.mutate(s.id);
                  }
                  onSessionChosen?.();
                }}
                className={`rounded-lg border p-3 transition-[color,background-color,border-color,box-shadow,transform] duration-150 ease-out active:scale-[0.985] motion-reduce:transition-none cursor-pointer ${
                  active
                    ? "border-primary bg-primary/10 shadow-xs"
                    : "border-border bg-card hover:bg-accent/50"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-block h-2 w-2 rounded-full shrink-0 ${
                          running
                            ? "bg-amber-400 animate-pulse"
                            : s.connectionStatus === "connected"
                              ? "bg-emerald-400"
                              : "bg-slate-400"
                        }`}
                      />
                      <span className="font-medium text-xs truncate">{s.displayTitle}</span>
                      {hasPendingPerm && (
                        <Badge
                          variant="outline"
                          className="h-4 shrink-0 border-amber-500/50 bg-amber-500/15 px-1 text-[9px] text-amber-600 dark:text-amber-300"
                        >
                          待审批
                        </Badge>
                      )}
                      {unreadCount > 0 && !active && (
                        <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold leading-none text-white tabular-nums">
                          {unreadCount > 9 ? "9+" : unreadCount}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                      <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                        {s.runtimeName}
                      </Badge>
                      <span className="truncate max-w-[140px]">{wsShort}</span>
                      {s.threadId > 0 && <span>· #{s.threadId}</span>}
                    </div>
                    <div className="mt-1 text-[11px] text-muted-foreground truncate">
                      {s.modelLabel}
                      {s.thinkingLabel !== "—" ? ` · ${s.thinkingLabel}` : ""}
                    </div>
                  </div>

                  <div
                    className="flex items-center gap-1 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      title="重命名"
                      onClick={() => {
                        setRenameTargetId(s.id);
                        setRenameValue(s.customTitle ?? s.agentTitle ?? "");
                        setRenameOpen(true);
                      }}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 text-destructive"
                      title="归档"
                      onClick={() => {
                        if (window.confirm(`确定归档并关闭会话「${s.displayTitle}」？`)) {
                          haptic("medium");
                          archiveSession.mutate(s.id);
                        }
                      }}
                    >
                      <Archive className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </ScrollArea>

      {/* New Session Dialog */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent className="max-w-lg max-h-[88dvh] flex flex-col overflow-hidden">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-primary" /> 新建隔离 ACP 会话
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 pt-1 overflow-y-auto min-h-0 pr-0.5">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">Agent 运行时</label>
              <Select
                value={newRuntime}
                onValueChange={(val) => {
                  if (val) setNewRuntime(val);
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue>
                    {runtimes.find((r) => r.id === newRuntime)?.name ?? newRuntime}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {runtimes.map((rt) => (
                    <SelectItem key={rt.id} value={rt.id}>
                      {rt.name} ({rt.id})
                      {rt.supportTier === "experimental" ? " [实验]" : ""}
                      {rt.availability === "blocked"
                        ? " 🚫"
                        : rt.availability === "needs_auth"
                          ? " 🔐"
                          : rt.commandFound
                            ? ""
                            : " ⚠️"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {quickChips.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  常用 / 最近工作区
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {quickChips.slice(0, 10).map((chip) => {
                    const selected = newWorkspace.trim() === chip.path;
                    return (
                      <Button
                        key={chip.path}
                        type="button"
                        size="sm"
                        variant={selected ? "default" : "outline"}
                        className="h-7 gap-1 px-2 text-xs max-w-full"
                        title={chip.path}
                        onClick={() => selectDirectory(chip.path, true)}
                      >
                        {chip.kind === "pinned" ? (
                          <Star className="size-3 shrink-0 fill-current text-amber-400" />
                        ) : chip.kind === "recent" ? (
                          <Clock className="size-3 shrink-0 opacity-70" />
                        ) : (
                          <Folder className="size-3 shrink-0 opacity-70" />
                        )}
                        <span className="truncate max-w-[160px]">{chip.label}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}

            {(workspaces?.allowCustomPaths ?? true) && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-muted-foreground">
                    从用户目录浏览选择
                  </label>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px] text-muted-foreground"
                      title="回到允许根目录"
                      onClick={() => {
                        const firstRoot = browseQuery.data?.rootPaths?.[0];
                        if (firstRoot) {
                          selectDirectory(firstRoot, true);
                        } else {
                          setBrowsePath(undefined);
                          setDirFilter("");
                        }
                      }}
                    >
                      <Home className="size-3" />{" "}
                      {browseQuery.data?.rootPaths?.[0] === browseQuery.data?.homePath
                        ? "~"
                        : "根目录"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px] text-muted-foreground"
                      disabled={!browseQuery.data?.parentPath}
                      title="返回上一级目录"
                      onClick={() => {
                        if (browseQuery.data?.parentPath) {
                          selectDirectory(browseQuery.data.parentPath, true);
                        }
                      }}
                    >
                      <CornerLeftUp className="size-3" /> 上一级
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px] text-muted-foreground"
                      title={showHiddenDirs ? "隐藏点目录" : "显示隐藏目录"}
                      onClick={() => setShowHiddenDirs((v) => !v)}
                    >
                      {showHiddenDirs ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                    </Button>
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-muted/20 overflow-hidden">
                  {/* Breadcrumb bar */}
                  {breadcrumbs.length > 0 && (
                    <div className="flex items-center gap-0.5 overflow-x-auto scrollbar-hide border-b border-border/60 bg-muted/30 px-2 py-1 text-[11px]">
                      {breadcrumbs.map((crumb, idx) => (
                        <div key={crumb.path} className="flex items-center shrink-0">
                          {idx > 0 && (
                            <ChevronRight className="size-3 text-muted-foreground/60 mx-0.5" />
                          )}
                          <button
                            type="button"
                            className={`rounded px-1 py-0.5 transition-colors hover:bg-accent ${
                              idx === breadcrumbs.length - 1
                                ? "font-medium text-foreground"
                                : "text-muted-foreground"
                            }`}
                            onClick={() => selectDirectory(crumb.path, true)}
                          >
                            {crumb.label}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Quick filter within current folder */}
                  {(browseQuery.data?.entries.length ?? 0) > 6 && (
                    <div className="border-b border-border/50 px-2 py-1">
                      <Input
                        value={dirFilter}
                        onChange={(e) => setDirFilter(e.target.value)}
                        placeholder="筛选当前目录子文件夹..."
                        className="h-6 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
                      />
                    </div>
                  )}

                  {/* Directory listing */}
                  <div className="max-h-44 overflow-y-auto divide-y divide-border/40">
                    {browseQuery.isLoading && !browseQuery.data && (
                      <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin" /> 正在读取目录...
                      </div>
                    )}
                    {browseQuery.isError && (
                      <div className="space-y-2 px-3 py-4 text-xs text-muted-foreground">
                        <div>
                          目录浏览暂不可用（{browseQuery.error.message}），可直接点击上方常用目录或在下方输入路径。
                        </div>
                        {browsePath !== undefined && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => {
                              setBrowsePath(undefined);
                              setDirFilter("");
                            }}
                          >
                            回到允许根目录
                          </Button>
                        )}
                      </div>
                    )}
                    {browseQuery.data && filteredBrowseEntries.length === 0 && (
                      <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                        {dirFilter ? "没有匹配的子目录" : "当前目录下没有更多子目录，可直接创建会话"}
                      </div>
                    )}
                    {filteredBrowseEntries.map((entry) => {
                      const isSelected = newWorkspace.trim() === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => selectDirectory(entry.path, true)}
                          className={`flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent/60 ${
                            isSelected ? "bg-primary/10 text-primary" : "text-foreground"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {entry.isGitRepo ? (
                              <FolderGit2 className="size-3.5 shrink-0 text-primary" />
                            ) : (
                              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className="truncate">{entry.name}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {entry.isGitRepo && (
                              <Badge
                                variant="secondary"
                                className="h-4 px-1 text-[9px] font-normal"
                              >
                                git
                              </Badge>
                            )}
                            {pinnedSet.has(entry.path) && (
                              <Star className="size-3 fill-amber-400 text-amber-400" />
                            )}
                            <ChevronRight className="size-3.5 text-muted-foreground/70" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground">已选工作区路径</label>
                {newWorkspace.trim() && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={togglePin.isPending}
                    className="h-6 gap-1 px-1.5 text-[11px]"
                    onClick={() => {
                      const target = newWorkspace.trim();
                      const currentlyPinned = pinnedSet.has(target);
                      haptic("light");
                      togglePin.mutate({ path: target, pinned: !currentlyPinned });
                    }}
                  >
                    <Star
                      className={`size-3 ${
                        pinnedSet.has(newWorkspace.trim())
                          ? "fill-amber-400 text-amber-400"
                          : "text-muted-foreground"
                      }`}
                    />
                    {pinnedSet.has(newWorkspace.trim()) ? "已收藏" : "收藏到常用"}
                  </Button>
                )}
              </div>
              <Input
                value={newWorkspace}
                onChange={(e) => setNewWorkspace(e.target.value)}
                placeholder="/home/..."
                className="font-mono text-xs"
              />
            </div>

            {togglePin.error && (
              <div className="text-xs text-destructive">{togglePin.error.message}</div>
            )}
            {createSession.error && (
              <div className="text-xs text-destructive">{createSession.error.message}</div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 shrink-0 border-t border-border/50">
            <Button variant="ghost" onClick={() => setNewOpen(false)}>
              取消
            </Button>
            <Button
              disabled={createSession.isPending || !newWorkspace.trim()}
              onClick={() => void handleCreate()}
            >
              {createSession.isPending ? "创建中..." : "创建并连接"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Import Local Session Dialog (lazy-loaded only when opened) */}
      {importOpen && (
        <Suspense fallback={null}>
          <LazyImportLocalSessionDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            currentWorkspacePath={
              (sessionsQuery.data ?? bootstrap.data?.sessions ?? []).find(
                (s) => s.id === selectedSessionId,
              )?.workspaceRoot ?? workspaces?.defaultWorkspace
            }
            defaultRuntimeId={
              (sessionsQuery.data ?? bootstrap.data?.sessions ?? []).find(
                (s) => s.id === selectedSessionId,
              )?.runtimeId ??
              runtimes.find((r) => r.isDefault)?.id ??
              runtimes[0]?.id
            }
            runtimes={runtimes}
            isImporting={importLocalSession.isPending}
            importError={importLocalSession.error?.message ?? null}
            onImport={async (item) => {
              const res = await importLocalSession.mutateAsync({
                runtimeId: item.runtimeId,
                acpSessionId: item.acpSessionId,
                workspacePath: item.cwd,
                title: item.title,
              });
              setImportOpen(false);
              selectSession(res.session.id);
              onSessionChosen?.();
            }}
            onOpenExisting={(existingId) => {
              setImportOpen(false);
              selectSession(existingId);
              onSessionChosen?.();
            }}
          />
        </Suspense>
      )}

      {/* Rename Session Dialog */}
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>重命名会话</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 pt-2">
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder="留空则恢复 Agent 自动命名"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setRenameOpen(false)}>
                取消
              </Button>
              <Button
                disabled={renameSession.isPending}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
