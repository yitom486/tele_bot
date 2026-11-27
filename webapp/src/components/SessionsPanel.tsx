import { useMemo, useState } from "react";
import { Archive, Edit3, Plus, Search, Terminal } from "lucide-react";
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
import { useBootstrap, useSessionMutations, useSessions } from "@/hooks/use-queries";
import { haptic } from "@/lib/telegram";
import { useWorkbenchStore } from "@/stores/workbench-store";

export function SessionsPanel({ onSessionChosen }: { onSessionChosen?: () => void }) {
  const bootstrap = useBootstrap();
  const sessionsQuery = useSessions({ enabled: bootstrap.isFetchedAfterMount });
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const sessionSearch = useWorkbenchStore((s) => s.sessionSearch);
  const setSessionSearch = useWorkbenchStore((s) => s.setSessionSearch);
  const liveStreams = useWorkbenchStore((s) => s.liveStreams);

  const { createSession, renameSession, setActiveSession, archiveSession } =
    useSessionMutations(selectedSessionId);

  const [newOpen, setNewOpen] = useState(false);
  const [newRuntime, setNewRuntime] = useState("");
  const [newWorkspace, setNewWorkspace] = useState("");
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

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

  const openNewDialog = () => {
    setNewRuntime(runtimes.find((r) => r.isDefault)?.id ?? runtimes[0]?.id ?? "antigravity-cli");
    setNewWorkspace(workspaces?.defaultWorkspace ?? "");
    setNewOpen(true);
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
            const wsShort = s.workspaceRoot.split("/").filter(Boolean).pop() ?? s.workspaceRoot;

            return (
              <div
                key={s.id}
                onClick={() => {
                  haptic("light");
                  selectSession(s.id);
                  setActiveSession.mutate(s.id);
                  onSessionChosen?.();
                }}
                className={`rounded-lg border p-3 transition-colors cursor-pointer ${
                  active
                    ? "border-primary bg-primary/10"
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
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-primary" /> 新建隔离 ACP 会话
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 pt-2">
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
                      {rt.name} ({rt.id}) {rt.commandFound ? "" : "⚠️"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {workspaces && Object.keys(workspaces.presets).length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">快速选择预设工作区</label>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(workspaces.presets).map(([alias, dir]) => (
                    <Button
                      key={alias}
                      type="button"
                      size="sm"
                      variant={newWorkspace === dir ? "default" : "outline"}
                      onClick={() => setNewWorkspace(dir)}
                    >
                      {alias}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">工作区绝对路径</label>
              <Input
                value={newWorkspace}
                onChange={(e) => setNewWorkspace(e.target.value)}
                placeholder="/home/..."
              />
            </div>

            {createSession.error && (
              <div className="text-xs text-destructive">{createSession.error.message}</div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setNewOpen(false)}>
                取消
              </Button>
              <Button disabled={createSession.isPending} onClick={() => void handleCreate()}>
                {createSession.isPending ? "创建中..." : "创建并连接"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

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
