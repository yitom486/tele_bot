import { useCallback, useRef, useState } from "react";
import { ChevronRight, FileText, Folder, GitBranch, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  useWorkspaceFiles,
  useWorkspaceGitDiff,
} from "@/hooks/use-queries";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { WorkspaceCodePreview } from "./workspace/WorkspaceCodePreview";
import { WorkspaceFilePreview } from "./workspace/WorkspaceFilePreview";

export function WorkspaceExplorer({ sessionId }: { sessionId: string | null }) {
  const [subTab, setSubTab] = useState("files");
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const currentDir = useWorkbenchStore((s) => s.currentDir);
  const setCurrentDir = useWorkbenchStore((s) => s.setCurrentDir);
  const openFilePath = useWorkbenchStore((s) => s.openFilePath);
  const setOpenFilePath = useWorkbenchStore((s) => s.setOpenFilePath);
  const setPendingComposerDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);
  const returnFocus = useRef<HTMLElement>(null);
  const [fragment, setFragment] = useState("");
  const [fileHistory, setFileHistory] = useState<Array<{ path: string; fragment: string }>>([]);

  const filesQuery = useWorkspaceFiles(sessionId, currentDir);
  const diffQuery = useWorkspaceGitDiff(subTab === "git" ? sessionId : null);

  const closePreview = useCallback(() => {
    setOpenFilePath(null);
    setFragment("");
    setFileHistory([]);
  }, [setOpenFilePath]);

  const openLinkedFile = useCallback((path: string, hash: string) => {
    if (openFilePath && openFilePath !== path) {
      setFileHistory((previous) => [...previous, { path: openFilePath, fragment }]);
      setOpenFilePath(path);
    }
    setFragment(hash);
  }, [fragment, openFilePath, setOpenFilePath]);

  const backPreview = useCallback(() => {
    const previous = fileHistory.at(-1);
    if (!previous) {
      closePreview();
      return;
    }
    setFileHistory((items) => items.slice(0, -1));
    setOpenFilePath(previous.path);
    setFragment(previous.fragment);
  }, [closePreview, fileHistory, setOpenFilePath]);

  if (!sessionId) {
    return (
      <Card className="p-8 text-center text-sm text-muted-foreground">
        请先选择一个会话以浏览对应工作区源码、Git 改动与会话终端。
      </Card>
    );
  }

  const breadcrumbs = currentDir ? currentDir.split("/").filter(Boolean) : [];
  const openDirectory = (path: string) => {
    setCurrentDir(path);
    closePreview();
  };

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
            onClick={() => openDirectory("")}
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
                  onClick={() => openDirectory(target)}
                >
                  {part}
                </button>
              </span>
            );
          })}
        </div>

        <Card className="flex min-h-0 flex-1 flex-col">
          <ScrollArea className="flex-1 p-2">
            {filesQuery.isLoading ? (
              <div className="text-xs text-muted-foreground p-3">读取目录中...</div>
            ) : filesQuery.isError ? (
              <div className="flex items-center gap-3 p-3 text-xs text-muted-foreground">
                <span role="alert">无法读取目录</span>
                <Button size="sm" variant="outline" onClick={() => void filesQuery.refetch()}>重试</Button>
              </div>
            ) : (
              <div className="space-y-0.5">
                {currentDir && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full justify-start text-xs h-7"
                    onClick={() => openDirectory(breadcrumbs.slice(0, -1).join("/"))}
                  >
                    .. (返回上级)
                  </Button>
                )}
                {(filesQuery.data?.entries ?? []).map((item) => (
                  <button
                    key={item.relPath}
                    onClick={(event) => {
                      if (item.isDirectory) {
                        openDirectory(item.relPath);
                      } else {
                        returnFocus.current = event.currentTarget;
                        setFragment("");
                        setFileHistory([]);
                        setOpenFilePath(item.relPath);
                      }
                    }}
                    className={`w-full min-h-11 sm:min-h-8 flex items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs cursor-pointer transition-[color,background-color,transform] duration-150 ease-out active:scale-[0.985] motion-reduce:transition-none ${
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
                {filesQuery.data?.entries.length === 0 && (
                  <p className="p-3 text-xs text-muted-foreground">此目录为空</p>
                )}
              </div>
            )}
          </ScrollArea>
        </Card>

        <WorkspaceFilePreview
          sessionId={sessionId}
          path={openFilePath}
          fragment={fragment}
          canGoBack={fileHistory.length > 0}
          returnFocus={returnFocus}
          onClose={closePreview}
          onBack={backPreview}
          onOpenFile={openLinkedFile}
          onQuote={(path) => {
            setPendingComposerDraft(`请查看工作区文件 \`${path}\`：`);
            closePreview();
            setActiveTab("reader");
          }}
        />
      </TabsContent>

      <TabsContent value="git" className="flex-1 min-h-0">
        <Card className="h-full flex flex-col">
          <CardContent className="flex-1 min-h-0 p-3 flex flex-col gap-2">
            {diffQuery.isLoading ? (
              <div className="text-xs text-muted-foreground">读取 Git 状态中...</div>
            ) : diffQuery.isError ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span role="alert">无法读取 Git 状态</span>
                <Button size="sm" variant="outline" onClick={() => void diffQuery.refetch()}>重试</Button>
              </div>
            ) : !diffQuery.data?.isGitRepo ? (
              <div className="text-xs text-muted-foreground">当前工作区不是 Git 仓库</div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="secondary">{diffQuery.data.branch || "HEAD"}</Badge>
                    {diffQuery.data.truncated && <Badge variant="outline">已截断预览</Badge>}
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {diffQuery.data.statusLines.length} 项变更
                  </span>
                </div>
                {diffQuery.data.statusLines.length > 0 && (
                  <pre className="rounded-md bg-secondary/50 p-2 text-[11px] font-mono max-h-28 overflow-auto">
                    {diffQuery.data.statusLines.join("\n")}
                  </pre>
                )}
                <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-muted/30" tabIndex={0} aria-label="Git Diff">
                  {diffQuery.data.diff
                    ? <WorkspaceCodePreview content={diffQuery.data.diff} language="diff" />
                    : <p className="p-3 text-xs text-muted-foreground">工作区无未提交的文本 Diff</p>}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}

export default WorkspaceExplorer;
