import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderCog, RefreshCw } from "lucide-react";
import type { ProjectResourceDto, ProjectResourceKind, ProjectServerDto } from "@shared/project-config";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const labels: Record<ProjectResourceKind, string> = {
  rule: "规则", skill: "技能", agent: "子智能体", hook: "钩子", plugin: "插件", manifest: "清单", workflow: "工作流",
};
const statusText: Record<ProjectServerDto["status"], string> = {
  native: "原生配置", conflict: "重名", blocked: "无法导入", available: "待授权",
  approved: "下次连接启用", connected: "上游已连接", failed: "连接失败", stale: "授权已过期",
};
const resourceStatus: Record<ProjectResourceDto["status"], string> = {
  discovered: "已发现", native: "由 Agent 处理", conflict: "重名", blocked: "不可启用",
  available: "可启用", approved: "下次连接启用", stale: "授权已过期",
  ready: "已准备", sent: "已随消息发送", listed: "已查询技能列表", read: "工具已读取正文",
  requested: "已请求委派",
};
type Selection = ProjectServerDto | (ProjectResourceDto & { id: string });

export function ProjectConfigCard({ sessionId, running }: { sessionId: string; running: boolean }) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const queryKey = ["project-config", sessionId];
  const query = useQuery({
    queryKey, queryFn: () => api.projectConfig(sessionId), retry: false, gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const mutation = useMutation({
    mutationFn: (row: Selection) => api.projectConfig(sessionId, {
      id: row.id, enabled: row.status === "available",
    }),
    retry: false,
    onSuccess: async report => {
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, report);
      setSelection(null);
      void qc.invalidateQueries({ queryKey: ["session-state", sessionId] });
    },
  });
  const data = query.data;
  const busy = running || data?.busy;
  const disabled = busy || query.isFetching || query.isError || mutation.isPending;
  const importing = selection?.status === "available";
  const resource = selection && "kind" in selection ? selection.kind : undefined;
  const count = data?.servers.length ?? 0;
  const { refetch } = query;
  useEffect(() => {
    if (expanded && !running) void refetch({ cancelRefetch: false });
  }, [expanded, running, refetch]);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="flex items-center gap-1.5">
          <FolderCog className="size-4 text-primary" /> 项目配置
        </CardTitle>
        <Button size="sm" variant="ghost" disabled={query.isFetching || mutation.isPending}
          onClick={() => void query.refetch()}>
          <RefreshCw className={query.isFetching ? "animate-spin" : ""} /> 重新扫描
        </Button>
      </CardHeader>
      <CardContent className="space-y-2 text-xs">
        {query.isLoading && <p className="text-muted-foreground">正在扫描工作区…</p>}
        {query.isError && <p className="text-destructive">无法读取项目配置，请重新扫描。</p>}
        {data && <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">MCP {count}</Badge>
            {Object.entries(labels).map(([kind, label]) => {
              const n = data.resources.filter(item => item.kind === kind).length;
              return n > 0 && <Badge key={kind} variant="secondary">{label} {n}</Badge>;
            })}
            {count + data.resources.length > 0 && (
              <Button size="sm" variant="outline" className="ml-auto" aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "查看配置"}</Button>
            )}
          </div>
          {data.warnings.map(w => <p key={w} className="break-all text-destructive">{w}</p>)}
          {count + data.resources.length === 0 && <p className="text-muted-foreground">未发现可识别的项目配置。</p>}
          {expanded && <>
            <p className="leading-relaxed text-muted-foreground">
              原生配置由 Agent 自行处理，扫描仅确认文件存在。授权仅对本会话有效，Worker 重启后需重新授权。
              读取状态仅记录当前连接的工具请求，无法确认模型是否采纳。
            </p>
            {busy && <p>有任务或审批待处理，空闲后请重新扫描。</p>}
            <div className="max-h-80 divide-y overflow-y-auto overscroll-contain">
              {data.servers.map(row => (
                <div key={row.id} className="space-y-1 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 break-all font-medium">{row.name}</span>
                    <Badge variant={row.listed ? "default" : "secondary"}>
                      {row.listed ? "Agent 已查询工具" : statusText[row.status]}
                    </Badge>
                    {row.status !== "native" && row.status !== "conflict" && row.status !== "blocked" && (
                      <Button size="sm" variant="outline" disabled={disabled}
                        onClick={() => { mutation.reset(); setSelection(row); }}>
                        {row.status === "available" ? "导入" : "撤销"}
                      </Button>
                    )}
                  </div>
                  <p className="break-all text-muted-foreground">{row.source}</p>
                  {row.reason && <p className="text-muted-foreground">{row.reason}</p>}
                  {row.tools && <p className="break-all">工具 · {row.tools.join("、")}</p>}
                </div>
              ))}
              {data.resources.map(row => (
                <div key={row.id ?? row.source} className="space-y-1 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{labels[row.kind]}</Badge>
                    <Badge variant={row.status === "read" || row.status === "sent" ? "default" : "secondary"}>
                      {resourceStatus[row.status] ?? "已发现"}
                    </Badge>
                    {row.id && row.status !== "conflict" && row.status !== "blocked" && row.status !== "native" && (
                      <Button size="sm" variant="outline" className="ml-auto" disabled={disabled}
                        onClick={() => { if (row.id) { mutation.reset(); setSelection({ ...row, id: row.id }); } }}>
                        {row.status === "available" ? "启用" : "停用"}{labels[row.kind]}
                      </Button>
                    )}
                  </div>
                  {row.command && <p className="break-all font-mono text-primary">{row.command}</p>}
                  <p className="break-all text-muted-foreground">{row.source}</p>
                  {row.reason && <p className="text-muted-foreground">{row.reason}</p>}
                </div>
              ))}
            </div>
            {[...data.servers, ...data.resources].some(row => row.status === "approved") &&
              <p>下一次发送消息或点击上方连接按钮时加载，连接后可重新扫描查看状态。</p>}
            {data.resources.some(row => row.command) &&
              <p>启用后在输入框键入 /p- 选择项目命令。子智能体是否启动请查看执行记录。</p>}
          </>}
        </>}
      </CardContent>
      <Dialog open={!!selection} onOpenChange={open => { if (!open && !mutation.isPending) setSelection(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{importing ? (resource ? "在本会话启用" + labels[resource] : "授权本会话导入 MCP") : "撤销本会话授权"}</DialogTitle>
            <DialogDescription className="break-all">
              {selection?.name} · {selection?.source} {selection && "target" in selection && selection.target}
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm leading-relaxed">
            {importing && !resource && "服务可能以主机账号执行命令、读取文件或向外发送数据。参数与凭据已隐藏，请先在工作区核对原文件，仅授权可信项目。"}
            {importing && resource === "rule" && "规则正文会随每条普通消息发送给模型，占用上下文。请核对文件内容，只启用可信且不含敏感信息的规则。"}
            {importing && resource === "skill" && "Agent 可通过工具按需读取 SKILL.md 正文。请先核对内容，技能指令可能影响模型操作。"}
            {importing && resource === "workflow" && "仅调用命令时将工作流正文和本次任务发给模型。请核对工作流中的操作和敏感信息。"}
            {importing && resource === "agent" && selection && "kind" in selection &&
              (selection.nativeAgent ? "调用命令时将按名称请求委派，由当前运行时加载子智能体配置和权限。"
                : "调用命令时会把角色正文发给模型，请求委派给独立子智能体。实际支持取决于运行时。")}
            {!importing && resource && "已发送的内容可能保留在模型会话历史中。"}
            此操作会断开当前空闲连接，下一次连接时按新配置加载。
          </p>
          {mutation.isError && <p className="text-sm text-destructive">{mutation.error.message}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={mutation.isPending} onClick={() => setSelection(null)}>取消</Button>
            <Button disabled={busy || mutation.isPending || mutation.isError}
              onClick={() => selection && mutation.mutate(selection)}>
              {importing ? "已核对并授权" : "确认撤销"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
