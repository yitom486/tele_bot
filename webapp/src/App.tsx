import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  FoldHorizontal,
  FolderCode,
  Layers,
  Maximize2,
  Minimize2,
  Moon,
  SlidersHorizontal,
  Sun,
  Terminal,
  UnfoldHorizontal,
} from "lucide-react";
import { ConnectionStatus } from "@/components/ConnectionStatus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { InAppNotificationBanner } from "@/components/InAppNotificationBanner";
import { TurnReaderView } from "@/components/TurnReaderView";
import { prefetchSession, useBootstrap, useSessions } from "@/hooks/use-queries";
import { useAppVersion } from "@/hooks/use-app-version";
import { useRealtimeSocket } from "@/hooks/use-realtime";
import {
  closePlatformApp,
  getDeepLinkParams,
  haptic,
  isPlatformFullscreen,
  subscribePlatformFullscreen,
  supportsPlatformClose,
  supportsPlatformFullscreen,
  togglePlatformFullscreen,
} from "@/lib/platform";
import { ApiResponseError } from "@/lib/api";
import { clearResume, saveView } from "@/lib/workbench-resume";
import { removeCachedSession, saveSessionList } from "@/lib/session-cache";
import { watchTelegramSession } from "@/lib/telegram-session";
import { toggleTheme, useTheme } from "@/lib/theme";
import { pruneLruSessions, readerPosition, touchLruSession } from "@/lib/session-lru";
import { useWorkbenchStore, type WorkbenchTab } from "@/stores/workbench-store";

const SessionsPanel = lazy(() =>
  import("@/components/SessionsPanel").then((module) => ({ default: module.SessionsPanel })),
);
const ControlsPanel = lazy(() => import("@/components/ControlsPanel"));
const WorkspaceExplorer = lazy(() => import("@/components/WorkspaceExplorer"));
const WorkspaceFilePreviewHost = lazy(() => import("@/components/workspace/WorkspaceFilePreviewHost"));
const WorkspaceTerminal = lazy(() => import("@/components/WorkspaceTerminal"));

function isAccessDenied(error: unknown): error is ApiResponseError {
  return error instanceof ApiResponseError && (error.status === 401 || error.status === 403);
}

const TabLoadingFallback = () => (
  <Card className="h-full p-6 space-y-3">
    <Skeleton className="h-6 w-40" />
    <Skeleton className="h-24 w-full" />
    <Skeleton className="h-40 w-full" />
  </Card>
);

export function App() {
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  useEffect(() => watchTelegramSession(setLoginNotice), []);
  const version = useAppVersion();
  const theme = useTheme();
  const qc = useQueryClient();

  const activeTab = useWorkbenchStore((s) => s.activeTab);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const layoutWidth = useWorkbenchStore((s) => s.layoutWidth);
  const setLayoutWidth = useWorkbenchStore((s) => s.setLayoutWidth);
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const openFilePath = useWorkbenchStore((s) => s.openFilePath);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const wsConnected = useWorkbenchStore((s) => s.wsConnected);
  const unreadBySession = useWorkbenchStore((s) => s.unreadBySession);
  const pendingPermissions = useWorkbenchStore((s) => s.pendingPermissions);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [keepAliveSessionIds, setKeepAliveSessionIds] = useState<string[]>(() =>
    selectedSessionId ? [selectedSessionId] : [],
  );
  const [isFullscreen, setIsFullscreen] = useState(() => isPlatformFullscreen());
  const [canFullscreen, setCanFullscreen] = useState(() => supportsPlatformFullscreen());
  const [canClose, setCanClose] = useState(() => supportsPlatformClose());

  useEffect(() => {
    setIsFullscreen(isPlatformFullscreen());
    setCanFullscreen(supportsPlatformFullscreen());
    setCanClose(supportsPlatformClose());
    return subscribePlatformFullscreen((fs) => {
      setIsFullscreen(fs);
      setCanFullscreen(supportsPlatformFullscreen());
      setCanClose(supportsPlatformClose());
    });
  }, []);

  const [desktop, setDesktop] = useState(() => window.matchMedia("(min-width: 48rem)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 48rem)");
    const update = () => setDesktop(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (desktop && activeTab === "sessions") setActiveTab("reader");
  }, [desktop, activeTab, setActiveTab]);

  const bootstrap = useBootstrap();
  const sessionsQuery = useSessions({
    enabled: !isAccessDenied(bootstrap.error) && (!!bootstrap.data || bootstrap.isError),
  });
  const sessions = sessionsQuery.data ?? bootstrap.data?.sessions ?? [];
  const hasHello = useWorkbenchStore(s => s.snapshotRevision > 0);
  const denied = [bootstrap.error, sessionsQuery.error].find(isAccessDenied);
  useRealtimeSocket(!loginNotice && !denied);
  const liveList = !!bootstrap.data || sessionsQuery.dataUpdatedAt > 0;
  const ready = !denied && (liveList || (hasHello && !!sessionsQuery.data && !loginNotice));
  const initialSelection = useRef(selectedSessionId);
  useEffect(() => {
    // Deep links and older bookmarks need more than the compact bootstrap window.
    const sid = initialSelection.current;
    if (sid && (getDeepLinkParams().sessionId || readerPosition(sid))) prefetchSession(qc, sid);
  }, [qc]);
  const currentSession = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const lastKnownSession = useRef(initialSelection.current);
  useEffect(() => {
    if (currentSession) lastKnownSession.current = currentSession.id;
  }, [currentSession]);

  useEffect(() => {
    if (!denied) return;
    clearResume();
    saveSessionList(undefined);
    if (selectedSessionId) void removeCachedSession(selectedSessionId);
  }, [denied, selectedSessionId]);

  useEffect(() => {
    if (!ready) return;
    if (selectedSessionId && !currentSession) {
      // Only a live list can retire a bookmark. Don't undo an in-flight create/import.
      if (!liveList || selectedSessionId !== lastKnownSession.current) return;
      clearResume();
      void removeCachedSession(selectedSessionId);
      setActiveTab("reader");
    } else if (selectedSessionId) {
      return;
    }
    if (!liveList) return;
    const fallback = sessions.find(s => s.id === bootstrap.data?.initialSessionId) ??
      sessions.find(s => s.isActiveDefault) ?? sessions[0];
    if (selectedSessionId !== (fallback?.id ?? null)) selectSession(fallback?.id ?? null);
  }, [ready, liveList, sessions, selectedSessionId, currentSession, bootstrap.data?.initialSessionId, selectSession, setActiveTab]);

  useEffect(() => {
    if (!ready) return;
    const store = useWorkbenchStore;
    if (currentSession) saveView(store.getState());
    return store.subscribe(saveView);
  }, [ready, currentSession?.id]);

  useEffect(() => {
    if (activeTab === "terminal" && currentSession && liveList) setTerminalMounted(true);
  }, [activeTab, currentSession, liveList]);

  useEffect(() => {
    if (selectedSessionId) setKeepAliveSessionIds(prev => touchLruSession(prev, selectedSessionId));
  }, [selectedSessionId]);

  useEffect(() => {
    if (!liveList) return;
    const validIds = new Set(sessions.map((s) => s.id));
    setKeepAliveSessionIds((prev) => pruneLruSessions(prev, validIds));
  }, [liveList, sessions]);

  // Idle background warmup: prefetch the top 2 other recent sessions after initial paint settles
  // so flipping between your main active tasks is instant without blocking cold open.
  const warmedTopSessionsRef = useRef(false);
  useEffect(() => {
    if (warmedTopSessionsRef.current || !bootstrap.data || !ready || sessions.length <= 1) {
      return;
    }
    warmedTopSessionsRef.current = true;
    const candidates = sessions
      .filter((s) => s.id !== selectedSessionId)
      .slice(0, 2)
      .map((s) => s.id);
    if (candidates.length === 0) return;

    const timer = window.setTimeout(() => {
      for (const sid of candidates) {
        prefetchSession(qc, sid);
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [bootstrap.data, ready, sessions, selectedSessionId, qc]);

  const totalUnreadCount = Object.values(unreadBySession).reduce((acc, n) => acc + n, 0);
  const totalPendingPermissions = Object.keys(pendingPermissions).length;

  if (denied || (bootstrap.isError && !ready)) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="max-w-md w-full p-6 space-y-2 text-center">
          <div className="text-base font-semibold text-destructive">暂时无法打开工作台</div>
          <div role="alert" className="text-sm text-muted-foreground">{loginNotice ?? denied?.message ?? bootstrap.error?.message}</div>
          {!loginNotice && <p className="text-xs text-muted-foreground">请检查网络，或从原来的聊天入口重新打开工作台。</p>}
          {loginNotice && canClose && <Button onClick={closePlatformApp}>关闭工作台</Button>}
          {!denied && !loginNotice && <Button onClick={() => void bootstrap.refetch()}>重试同步</Button>}
          {!loginNotice && version.update && <Button onClick={() => window.location.reload()}>刷新到新版本</Button>}
        </Card>
      </div>
    );
  }

  const navItems: Array<{
    id: WorkbenchTab;
    label: string;
    desktopLabel: string;
    icon: typeof BookOpen;
    mobileOnly?: boolean;
  }> = [
    { id: "reader", label: "阅读", desktopLabel: "阅读器", icon: BookOpen },
    { id: "terminal", label: "终端", desktopLabel: "终端", icon: Terminal },
    { id: "controls", label: "控制", desktopLabel: "控制台", icon: SlidersHorizontal },
    { id: "files", label: "工作区", desktopLabel: "工作区", icon: FolderCode },
    { id: "sessions", label: "会话", desktopLabel: "会话", icon: Layers, mobileOnly: true },
  ];

  return (
    <TooltipProvider>
      <div
        className="h-[var(--app-viewport-height,100dvh)] max-h-[100dvh] flex flex-col bg-background text-foreground overflow-hidden"
        style={{
          paddingTop: "var(--tg-effective-top-inset, 0px)",
        }}
      >
        {/* Top Header */}
        <header className="shrink-0 border-b border-border bg-card/80 px-3 sm:px-4 py-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <span className="font-bold text-sm tracking-tight shrink-0">tele_bot</span>
            {ready && currentSession && (
              <Badge variant="secondary" className="min-w-0 shrink justify-start sm:max-w-xs"
                title={currentSession.displayTitle}>
                <span className="truncate">{currentSession.displayTitle}</span>
              </Badge>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <div className="hidden md:flex items-center gap-1 rounded-lg bg-muted p-0.5">
              {navItems
                .filter((n) => !n.mobileOnly)
                .map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => setActiveTab(item.id)}
                      className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-[color,background-color,box-shadow,transform] duration-150 ease-out active:scale-[0.97] motion-reduce:transition-none ${
                        active
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" /> {item.desktopLabel}
                    </button>
                  );
                })}
            </div>
            <Button
              size="icon"
              variant="ghost"
              className="hidden lg:inline-flex h-7 w-7 text-muted-foreground hover:text-foreground"
              title={
                layoutWidth === "comfortable"
                  ? "当前：居中舒适宽度（点击切换为铺满全宽）"
                  : "当前：铺满全宽（点击切换为居中舒适宽度）"
              }
              onClick={() =>
                setLayoutWidth(layoutWidth === "comfortable" ? "full" : "comfortable")
              }
            >
              {layoutWidth === "comfortable" ? (
                <UnfoldHorizontal className="h-3.5 w-3.5" />
              ) : (
                <FoldHorizontal className="h-3.5 w-3.5" />
              )}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              title={
                theme.isDark
                  ? `切换浅色模式（当前：${theme.preference === "auto" ? "跟随系统 · 深色" : "深色"}）`
                  : `切换深色模式（当前：${theme.preference === "auto" ? "跟随系统 · 浅色" : "浅色"}）`
              }
              aria-label={theme.isDark ? "切换浅色模式" : "切换深色模式"}
              onClick={(event) => {
                haptic("light");
                toggleTheme({
                  x: event.clientX,
                  y: event.clientY,
                  element: event.currentTarget,
                });
              }}
            >
              {theme.isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>
            <ConnectionStatus connected={wsConnected} version={version} />
            {canFullscreen && (
              <Button
                size="icon"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                title={isFullscreen ? "还原窗口" : "最大化全屏"}
                aria-label={isFullscreen ? "还原窗口" : "最大化全屏"}
                onClick={() => {
                  haptic("light");
                  togglePlatformFullscreen();
                }}
              >
                {isFullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
              </Button>
            )}
          </div>
        </header>

        {loginNotice && (
          <div role="alert" className="shrink-0 border-b border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {loginNotice} 关闭前请保存未发送的内容。
          </div>
        )}
        {!loginNotice && bootstrap.isError && (
          <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted px-3 py-1 text-xs">
            <span>同步暂时失败，正在显示上次的内容。</span>
            <Button size="xs" variant="outline" onClick={() => void bootstrap.refetch()}>重试同步</Button>
          </div>
        )}
        {!loginNotice && version.showNotice && (
          <div role="status" className="flex shrink-0 items-center gap-2 border-b border-primary/20 bg-primary/10 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <span className="font-medium">工作台有新版本</span>
              <p className="text-muted-foreground">刷新前请保存未发送的内容。</p>
            </div>
            <Button size="sm" variant="ghost" className="shrink-0" onClick={version.defer}>稍后</Button>
            <Button size="sm" className="shrink-0" onClick={() => window.location.reload()}>立即刷新</Button>
          </div>
        )}

        {/* Floating In-App New Message / Permission Notifications */}
        {ready && <InAppNotificationBanner />}

        {/* In-place workspace file preview modal (renders over any active tab without switching) */}
        {ready && currentSession && selectedSessionId && openFilePath && (
          <Suspense fallback={null}>
            <WorkspaceFilePreviewHost sessionId={selectedSessionId} path={openFilePath} />
          </Suspense>
        )}

        {/* Main Responsive Body */}
        <div
          className={
            layoutWidth === "comfortable"
              ? "flex-1 min-h-0 flex w-full lg:mx-auto lg:max-w-6xl lg:border-x lg:border-border/60"
              : "flex-1 min-h-0 flex w-full"
          }
        >
          {/* Never expose cached session data on the strength of a client-supplied ID alone. */}
          {!ready ? (
            <main className="flex-1 min-w-0 p-2.5 sm:p-4"><TabLoadingFallback /></main>
          ) : (
            <>
              {/* Desktop Persistent Sessions Sidebar */}
              <aside className="hidden md:flex w-72 lg:w-80 shrink-0 border-r border-border p-3 flex-col bg-card/40">
                {desktop && (
                  <Suspense fallback={<TabLoadingFallback />}>
                    <SessionsPanel />
                  </Suspense>
                )}
              </aside>

              {/* Main View */}
              <main className="flex-1 min-w-0 min-h-0 p-2.5 sm:p-4">
                {!desktop && activeTab === "sessions" && (
                  <div className="h-full md:hidden animate-in fade-in-0 duration-150 motion-reduce:animate-none">
                    <Suspense fallback={<TabLoadingFallback />}>
                      <SessionsPanel onSessionChosen={() => setActiveTab("reader")} />
                    </Suspense>
                  </div>
                )}
                {keepAliveSessionIds.length === 0 ? (
                  <div
                    className={
                      activeTab === "reader"
                        ? "h-full animate-in fade-in-0 duration-150 motion-reduce:animate-none"
                        : "hidden"
                    }
                  >
                    <TurnReaderView sessionId={null} isActive={activeTab === "reader"} />
                  </div>
                ) : (
                  // LRU order changes on every switch. Moving a keyed reader in the DOM
                  // can reset its native scroll position even though React keeps its state.
                  keepAliveSessionIds.filter(id => sessions.some(session => session.id === id)).sort().map((sid) => {
                    const isVisible = activeTab === "reader" && sid === selectedSessionId;
                    return (
                      <div
                        key={sid}
                        className={
                          isVisible
                            ? "h-full animate-in fade-in-0 duration-150 motion-reduce:animate-none"
                            : "hidden"
                        }
                      >
                        <TurnReaderView sessionId={sid} isActive={isVisible} />
                      </div>
                    );
                  })
                )}
                {terminalMounted && selectedSessionId && !loginNotice && (
                  <div className={activeTab === "terminal" ? "h-full" : "hidden"}>
                    <Suspense fallback={<TabLoadingFallback />}>
                      <WorkspaceTerminal
                        key={selectedSessionId}
                        sessionId={selectedSessionId}
                        isActive={activeTab === "terminal"}
                      />
                    </Suspense>
                  </div>
                )}
                {activeTab === "terminal" && !selectedSessionId && (
                  <Card className="h-full flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
                    请先选择一个会话以开启对应工作区的交互式终端。
                  </Card>
                )}
                {activeTab === "controls" && (
                  <div className="h-full animate-in fade-in-0 duration-150 motion-reduce:animate-none">
                    <Suspense fallback={<TabLoadingFallback />}>
                      <ControlsPanel
                        sessionId={selectedSessionId}
                        canViewOperations={bootstrap.isFetchedAfterMount && bootstrap.data?.canViewOperations === true}
                      />
                    </Suspense>
                  </div>
                )}
                {activeTab === "files" && (
                  <div className="h-full animate-in fade-in-0 duration-150 motion-reduce:animate-none">
                    <Suspense fallback={<TabLoadingFallback />}>
                      <WorkspaceExplorer sessionId={selectedSessionId} />
                    </Suspense>
                  </div>
                )}
              </main>
            </>
          )}
        </div>

        {/* Mobile Bottom Tab Bar */}
        <nav
          className="md:hidden shrink-0 border-t border-border bg-card grid grid-cols-5"
          style={{
            paddingBottom:
              "max(0.5rem, var(--tg-effective-bottom-inset, 0px), env(safe-area-inset-bottom))",
          }}
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const showSessionsBadge =
              item.id === "sessions" && (totalUnreadCount > 0 || totalPendingPermissions > 0);
            const badgeCount = totalUnreadCount + totalPendingPermissions;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`relative flex flex-col items-center justify-center py-2 text-[11px] leading-tight gap-0.5 cursor-pointer transition-[color,transform] duration-150 ease-out active:scale-95 motion-reduce:transition-none ${
                  active ? "text-primary font-semibold" : "text-muted-foreground"
                }`}
              >
                <span className="relative inline-flex">
                  <Icon
                    className={`h-4 w-4 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none ${
                      active ? "scale-110" : "scale-100"
                    }`}
                  />
                  {showSessionsBadge && (
                    <span
                      className={`absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none text-white ${
                        totalPendingPermissions > 0 ? "bg-amber-500" : "bg-rose-500"
                      }`}
                    >
                      {badgeCount > 9 ? "9+" : badgeCount}
                    </span>
                  )}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </TooltipProvider>
  );
}
export default App;
