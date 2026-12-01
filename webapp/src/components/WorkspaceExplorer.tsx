import { useState } from "react";
import { ChevronRight, FileText, Folder, GitBranch, MessageSquarePlus, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  useWorkspaceFile,
  useWorkspaceFiles,
  useWorkspaceGitDiff,
} from "@/hooks/use-queries";
import { useWorkbenchStore } from "@/stores/workbench-store";

export function WorkspaceExplorer({ sessionId }: { sessionId: string | null }) {
  const [subTab, setSubTab] = useState("files");
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const currentDir = useWorkbenchStore((s) => s.currentDir);
  const setCurrentDir = useWorkbenchStore((s) => s.setCurrentDir);
  const openFilePath = useWorkbenchStore((s) => s.openFilePath);
  const setOpenFilePath = useWorkbenchStore((s) => s.setOpenFilePath);
  const setPendingComposerDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);

  const filesQuery = useWorkspaceFiles(sessionId, currentDir);
  const fileQuery = useWorkspaceFile(sessionId, openFilePath);
  const diffQuery = useWorkspaceGitDiff(sessionId);

  if (!sessionId) {
    return (
      <Card className="p-8 text-center text-sm text-muted-foreground">
        请先选择一个会话以浏览对应工作区源码、Git 改动与会话终端。
      </Card>
    );
  }

  const breadcrumbs = currentDir ? currentDir.split("/").filter(Boolean) : [];

  return (
    <Tabs value={subTab} onValueChange={setSubTab} className="flex flex-col h-full">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList className="w-fit">
          <TabsTrigger value="files" className="gap-1">
            <Folder className="h-3.5 w-3.5" /> 工作区文件
          </TabsTrigger>
          <TabsTrigger value="git" className="gap-1">
            <GitBranch className="h-3.5 w-3.5" /> Git 状态 / Diff
          </TabsTrigger>
        </TabsList>
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs"
          onClick={() => setActiveTab("terminal")}
        >
          <Terminal className="h-3.5 w-3.5" /> 打开终端
        </Button>
      </div>

      <TabsContent value="files" className="flex-1 min-h-0 flex flex-col gap-2">
        {/* Breadcrumb */}
        <div className="flex items-center flex-wrap gap-1 text-xs bg-card border border-border rounded-md px-2.5 py-1.5">
          <button
            className="text-primary hover:underline cursor-pointer"
            onClick={() => {
              setCurrentDir("");
              setOpenFilePath(null);
            }}
          >
            根目录
          </button>
          {breadcrumbs.map((part, idx) => {
            const target = breadcrumbs.slice(0, idx + 1).join("/");
            return (
              <span key={target} className="flex items-center gap-1">
                <ChevronRight className="h-3 w-3 text-muted-foreground" />
                <button
                  className="text-primary hover:underline cursor-pointer"
                  onClick={() => {
                    setCurrentDir(target);
                    setOpenFilePath(null);
                  }}
                >
                  {part}
                </button>
              </span>
            );
          })}
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-5 gap-2.5">
          {/* File list */}
          <Card className="md:col-span-2 flex flex-col min-h-0">
            <ScrollArea className="flex-1 p-2">
              {filesQuery.isLoading ? (
                <div className="text-xs text-muted-foreground p-3">读取目录中...</div>
              ) : (
                <div className="space-y-0.5">
                  {currentDir && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="w-full justify-start text-xs h-7"
                      onClick={() => {
                        const parent = breadcrumbs.slice(0, -1).join("/");
                        setCurrentDir(parent);
                      }}
                    >
                      .. (返回上级)
                    </Button>
                  )}
                  {(filesQuery.data?.entries ?? []).map((item) => (
                    <button
                      key={item.relPath}
                      onClick={() => {
                        if (item.isDirectory) {
                          setCurrentDir(item.relPath);
                          setOpenFilePath(null);
                        } else {
                          setOpenFilePath(item.relPath);
                        }
                      }}
                      className={`w-full flex items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs cursor-pointer transition-[color,background-color,transform] duration-150 ease-out active:scale-[0.985] motion-reduce:transition-none ${
                        openFilePath === item.relPath
                          ? "bg-primary/20 text-primary font-medium"
                          : "hover:bg-accent"
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {item.isDirectory ? (
                          <Folder className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                        ) : (
                          <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                        <span className="truncate">{item.name}</span>
                      </span>
                      {!item.isDirectory && (
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {item.size >= 1024 ? `${(item.size / 1024).toFixed(1)}K` : `${item.size}B`}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </ScrollArea>
          </Card>

          {/* File viewer */}
          <Card className="md:col-span-3 flex flex-col min-h-0">
            <CardContent className="flex-1 min-h-0 p-3 flex flex-col">
              {!openFilePath ? (
                <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground">
                  点击左侧文件只读预览源码
                </div>
              ) : fileQuery.isLoading ? (
                <div className="text-xs text-muted-foreground">加载文件内容中...</div>
              ) : fileQuery.data?.isBinary ? (
                <div className="text-xs text-muted-foreground">二进制文件（暂不预览文本）</div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-border text-xs">
                    <span className="font-mono truncate">{fileQuery.data?.relPath}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {fileQuery.data?.truncated && (
                        <Badge
                          variant="outline"
                          className="border-amber-500/40 bg-amber-500/15 text-amber-300"
                        >
                          已截断预览
                        </Badge>
                      )}
                      {fileQuery.data?.relPath && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() => {
                            setPendingComposerDraft(
                              `请查看工作区文件 \`${fileQuery.data!.relPath}\`：`,
                            );
                            setActiveTab("reader");
                          }}
                        >
                          <MessageSquarePlus className="size-3" /> 引用到对话
                        </Button>
                      )}
                    </div>
                  </div>
                  <ScrollArea className="flex-1 min-h-0">
                    <pre className="text-[11px] leading-relaxed font-mono whitespace-pre overflow-x-auto">
                      {fileQuery.data?.content}
                    </pre>
                  </ScrollArea>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </TabsContent>

      <TabsContent value="git" className="flex-1 min-h-0">
        <Card className="h-full flex flex-col">
          <CardContent className="flex-1 min-h-0 p-3 flex flex-col gap-2">
            {diffQuery.isLoading ? (
              <div className="text-xs text-muted-foreground">读取 Git 状态中...</div>
            ) : !diffQuery.data?.isGitRepo ? (
              <div className="text-xs text-muted-foreground">当前工作区不是 Git 仓库</div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <Badge variant="secondary">{diffQuery.data.branch || "HEAD"}</Badge>
                  <span className="text-xs text-muted-foreground">
                    {diffQuery.data.statusLines.length} 项变更
                  </span>
                </div>
                {diffQuery.data.statusLines.length > 0 && (
                  <pre className="rounded-md bg-secondary/50 p-2 text-[11px] font-mono max-h-28 overflow-auto">
                    {diffQuery.data.statusLines.join("\n")}
                  </pre>
                )}
                <ScrollArea className="flex-1 min-h-0 rounded-md border border-border bg-[#0d1117] p-3">
                  <pre className="text-[11px] font-mono whitespace-pre">
                    {diffQuery.data.diff || "(工作区无未提交的文本 diff)"}
                  </pre>
                </ScrollArea>
              </>
            )}
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}

export default WorkspaceExplorer;
