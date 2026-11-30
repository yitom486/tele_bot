# tele_bot 系统架构文档（Hexagonal Architecture）

> 本文档描述 `tele_bot` 的六边形架构（Ports & Adapters）、多层 Telegram 交互平台设计、多会话进程隔离、双通道实时流式输出、Mini App 工作台架构、SQLite 数据模型、零 VPS 部署拓扑与自动化边界测试体系。

---

## 1. 系统定位：将 Telegram 打造为多层 AI Agent 交互平台

`tele_bot` 不只是一个文本聊天转发脚本，而是基于 **Bun + TypeScript + `@yitom/acp-client@^0.2.1` + grammY (Bot API 10.1–10.5) + Hono** 构建的多运行时 AI Agent 工作台，按交互场景分层利用 Telegram 的全栈 UI 能力：

| 优先级 | Telegram / Web 能力 | 典型应用场景 | 对应模块 |
| :---: | :--- | :--- | :--- |
| **P0** | **Inline Keyboard** | 工具审批弹窗、运行时/模型/工作区选择器、配置切换 | `src/telegram/permissions-ui.ts`, `src/telegram/commands/pickers.ts` |
| **P0** | **Rich Messages + Mermaid PNG** | 结构化终稿输出（表格、代码块、LaTeX、长文目录、2x Mermaid 原位图与超长 `.md` 附件） | `src/telegram/rich-renderer.ts`, `src/telegram/mermaid-renderer.ts` |
| **P1** | **Streaming Drafts + 心跳保活** | LLM 实时打字流预览（`sendRichMessageDraft`、`can_stop` 原生停止按钮与 15s 心跳续期） | `src/telegram/stream-session.ts`, `src/telegram/bot-api-10.ts` |
| **P1** | **Mini App 工作台 + WebSocket** | 宽屏报告、交互式可缩放/导出 Mermaid、思考/工具折叠、工作区只读文件、Git Diff 与 **会话级 PTY 终端** | `src/server/*`, `webapp/*` |
| **P2** | **Bot API 10.4 HTML Widget** | 置顶动态控制面板（状态、模型、审批策略、配额进度条与快捷操作按钮，zlib-9 `<= 4KB`） | `src/telegram/widget-panel.ts`, `src/telegram/status-card.ts` |
| **P2** | **Bot API 10.5 Private Topics** | 私聊话题侧边栏：**一个 Topic 严格绑定一个隔离 ACP 会话与子进程** | `src/telegram/handlers/*`, `src/acp/session-manager.ts` |

---

## 2. 六边形架构总览（Ports & Adapters）

项目采用**六边形架构（Hexagonal Architecture）**：业务编排与领域规则处于中心，完全不依赖 `grammy`、`hono`、`bun:sqlite`、`@yitom/acp-client` 或 `puppeteer-core`；所有外部协议、存储和 CLI 运行时通过**入站驱动适配器（Driving Adapters）**与**出站端口/适配器（Outbound Ports & Driven Adapters）**接入，最终由组合根 `src/bootstrap/container.ts` 完成依赖装配。

```mermaid
flowchart LR
    subgraph Driving["Driving Adapters - 入站驱动层"]
        TG_IN["Telegram Bot API 10.5 · src/telegram/commands + handlers"]
        HTTP_IN["Hono HTTP + Bun WS /ws · src/server/app.ts + routes/*"]
        WH_IN["Optional Standalone Webhook · src/notifications/event-bus.ts"]
    end

    subgraph InboundPorts["Inbound Ports - src/ports/inbound.ts"]
        P_SESS["SessionUseCases"]
        P_TURN["TurnUseCases"]
        P_WS["WorkspaceUseCases"]
        P_EXP["MediaExportUseCases"]
        P_TERM["TerminalUseCases"]
        P_NOTIF["NotificationUseCases"]
    end

    subgraph Core["Application & Domain Core - 纯业务逻辑与规则"]
        APP["Application Services · Session / Turn / Workspace / Export / Terminal / Notification"]
        DOM["Domain Core · src/domain/models.ts + rules.ts"]
        DTO["Shared Wire Contracts · src/shared/contracts.ts"]
    end

    subgraph OutboundPorts["Outbound Ports - src/ports/outbound.ts"]
        O_REPO["SessionRepositoryPort"]
        O_ACP["AgentRuntimePort"]
        O_CH["ChannelPresenterPort + TurnStreamHandlePort"]
        O_MER["MermaidRenderPort"]
        O_TERM["TerminalPort"]
        O_FS["WorkspaceFsPort"]
        O_BUS["EventBusPort"]
    end

    subgraph Driven["Driven Adapters - 出站基础设施层 src/adapters/*"]
        A_SQL["SqliteRepositoryAdapter · src/storage/db.ts + repository.ts"]
        A_ACP["AcpRuntimeAdapter · src/acp/session-manager.ts + compatibility.ts"]
        A_TG["TelegramChannelAdapter · rich-renderer / widget-panel / sendDocument"]
        A_MER["ChromeMermaidAdapter · src/telegram/mermaid-renderer.ts"]
        A_TERM["BunTerminalAdapter · Bun.Terminal POSIX PTY"]
        A_FS["LocalWorkspaceFsAdapter · src/config/loader.ts + src/webapp/workspace-fs.ts"]
    end

    ROOT["Composition Root · src/bootstrap/container.ts + src/index.ts"]

    TG_IN --> P_SESS
    TG_IN --> P_TURN
    HTTP_IN --> P_SESS
    HTTP_IN --> P_TURN
    HTTP_IN --> P_WS
    HTTP_IN --> P_EXP
    HTTP_IN --> P_TERM
    HTTP_IN --> P_NOTIF
    WH_IN --> TG_OUT_API["Telegram Bot API"]

    P_SESS --> APP
    P_TURN --> APP
    P_WS --> APP
    P_EXP --> APP
    P_TERM --> APP
    P_NOTIF --> APP
    APP --> DOM
    APP --> DTO
    APP --> O_REPO
    APP --> O_ACP
    APP --> O_CH
    APP --> O_MER
    APP --> O_TERM
    APP --> O_FS
    APP --> O_BUS

    A_SQL -.implements.-> O_REPO
    A_ACP -.implements.-> O_ACP
    A_TG -.implements.-> O_CH
    A_MER -.implements.-> O_MER
    A_TERM -.implements.-> O_TERM
    A_FS -.implements.-> O_FS
    O_BUS -.notifies.-> HTTP_IN

    ROOT -.wires.-> Driving
    ROOT -.wires.-> APP
    ROOT -.wires.-> Driven
```

### 各层模块职责索引

| 分层 | 目录 / 文件 | 核心职责 |
| :--- | :--- | :--- |
| **共享契约层** | `src/shared/contracts.ts` | 前后端共享纯 TypeScript DTO 与 WebSocket 实时事件契约，零运行时依赖 |
| **领域核心层** | `src/domain/models.ts`, `src/domain/rules.ts` | 领域实体、`NormalizedAgentEvent` 联合类型、领域错误（如 `SessionNotFoundError`）与纯业务规则（标题解析、路径规则） |
| **端口定义层** | `src/ports/inbound.ts`, `src/ports/outbound.ts` | 六边形入站用例接口与出站端口接口，`AppEvent` 事件总线契约 |
| **应用用例层** | `src/application/*.ts` | `SessionService`、`TurnService`、`WorkspaceService`、`MediaExportService`、`TerminalService`、`NotificationService`、`AppEventBus` |
| **出站适配器** | `src/adapters/*.ts` | 将 `storage`、`acp`、`telegram`、`mermaid-renderer`、`Bun.Terminal` PTY、`workspace-fs` 适配为端口实现 |
| **入站驱动层** | `src/server/*`, `src/telegram/commands/*`, `src/telegram/handlers/*` | Hono REST/Webhook/WS 网关、静态前端托管、Telegram 中间件与指令/按钮/Widget 路由 |
| **组合根与入口** | `src/bootstrap/container.ts`, `src/index.ts` | `createAppContainer()` 装配真实或 Mock 依赖，支撑优雅启停与黑盒集成测试 |

---

## 3. 依赖方向规则与自动化边界守护

所有源码依赖方向**严格单向向内收敛**，并由 [`tests/architecture-boundaries.test.ts`](../tests/architecture-boundaries.test.ts) 在每次 `bun test` 时自动进行静态 AST/Import 扫描拦截：

| 目录层级 | 允许依赖 | 明确禁止导入（由测试强制校验） |
| :--- | :--- | :--- |
| `src/domain/*` | `src/shared/contracts.ts` | `grammy`、`hono`、`bun:sqlite`、`@yitom/acp-client`、`puppeteer-core`、`ports`、`application`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap` |
| `src/ports/*` | `src/domain/*`、`src/shared/contracts.ts`、`src/config/*`（类型） | `grammy`、`hono`、`bun:sqlite`、`puppeteer-core`、`application`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap` |
| `src/application/*` | `src/domain/*`、`src/ports/*`、`src/shared/*`、`src/config/*` | `grammy`、`hono`、`bun:sqlite`、`puppeteer-core`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap` |
| `src/server/*` | `src/ports/inbound.ts`、`src/ports/outbound.ts`、`src/domain/models.ts`、`src/shared/contracts.ts`、`src/webapp/auth.ts`、`hono`、`zod` | `grammy`、`bun:sqlite`、`puppeteer-core`、`telegram`、`storage`、`acp`、`notifications`、`adapters`、`bootstrap` |
| `src/adapters/*` | 对应 outbound port + 下游基础设施（`storage` / `acp` / `telegram` / `webapp`） | `hono`、`src/server`、`src/bootstrap` |
| `src/bootstrap/*` | 所有层（唯一允许交叉装配的组合根） | 禁止在 `bootstrap` 之外再次构建全局单例 |

---

## 4. 核心业务链路：双通道实时流式对话时序

无论是用户在 Telegram Topic 直接发送消息，还是在 Mini App 中调用 `POST /api/sessions/:id/prompt`，最终都由同一条 `TurnService.executeTurn()` 用例驱动，并同时向 **Telegram Draft/Rich Message** 与 **Mini App WebSocket** 实时广播增量状态：

```mermaid
sequenceDiagram
    autonumber
    participant User as User (Telegram Topic / Mini App)
    participant Driver as Driving Adapter (grammY Handler / Hono Route)
    participant TurnSvc as TurnService (Application)
    participant ACP as AcpRuntimeAdapter + SessionManager
    participant TGStream as TelegramStreamTurn
    participant Bus as AppEventBus + AppHttpServer WS
    participant DB as SqliteRepositoryAdapter

    User->>Driver: 发送 Prompt (消息或 POST /api/sessions/:id/prompt)
    Driver->>TurnSvc: executeTurn(ExecuteTurnParams)
    TurnSvc->>TGStream: channel.createTurnStream(...)
    TGStream-->>TurnSvc: start() 启动心跳计时器 (15s) 与状态跟踪
    TurnSvc->>ACP: openOrRestoreSession(sessionId) + sendPrompt(...)

    loop ACP 实时流式事件循环 (WS 0ms 透传 · Telegram Draft 首帧直推+节流合并)
        ACP-->>TurnSvc: NormalizedAgentEvent (thought_delta / tool_call / message_delta)
        TurnSvc->>TGStream: onEvent(event)
        par Telegram 侧预览 (250ms HTTP 节流 + 429 自动退避)
            TGStream->>TGStream: sendRichMessageDraft(tg-thinking + 正文预览)
        and Mini App 侧实时推流 (0ms 无防抖增量 delta)
            TGStream->>Bus: onLiveDelta(thoughtDelta / answerDelta)
            Bus->>Bus: 缓存全量快照供 hello 恢复 · 对在线 WS 发射紧凑增量 turn_delta
            Bus-->>User: WebSocket 推送 -> Streamdown 原生 fadeIn 逐词流式动画
        end
    end

    ACP-->>TurnSvc: Prompt 回合结束 (done / stopped / error)
    TurnSvc->>TGStream: finish(outcome)
    opt 正文含 ```mermaid 代码块且开启 renderMermaidDiagrams
        TGStream->>TGStream: Chrome 无头浏览器渲染 2x PNG (SHA-256 LRU 缓存)
    end
    TGStream->>User: sendRichMessageSafe (<= 32,768 chars 分片 / 超长附 .md / HTML 降级)
    TGStream->>DB: onTurnFinished -> saveTurnRecord(turns 表)
    TGStream->>Bus: 必然发射 turn.finished 并清理 activeStreams
```

### 关键可靠性设计

1. **非阻塞轮询与同会话并发防重入**：grammY `bot.start()` 采用严格串行 `getUpdates` 消费循环，所有长耗时回合均通过 `hctx.dispatchTurn()` 异步后台派发，确保 `/stop`、`stopped_message_generation`、`widget_query` 与 `ask`/`auto_readonly` 审批回调按钮**零阻塞即时响应**；同时 `TurnService` 内置 `runningSessions` 集合，同一会话未结束前重复发消息直接提示（HTTP 返回 `409`）。
2. **未绑定话题原地直接绑定**：当用户在已存在但未绑定/已归档的 Telegram Topic（`threadId > 0`）发送消息并选择运行时/工作区后，`SessionService.createIsolatedSession()` 会自动识别为当前话题未绑定状态，直接绑定当前 `threadId`（必要时调用 `reopenTopic`），避免额外新建幽灵 Topic。
3. **双通道解耦推流与 429 优雅退避**：Telegram HTTP `sendRichMessageDraft` 采用首帧直推 + 节流合并（默认 `streamThrottleMs: 250`），触发 HTTP `429 Retry-After` 时自动退避而不误判不支持；Mini App WebSocket 通道完全绕开 HTTP 节流，ACP 每产出一个增量事件即刻以紧凑增量帧（`incremental: true`、`thoughtDelta` / `answerDelta`）0ms 直推至前端 Zustand 拼接并驱动 `Streamdown` 原生渐入动画（`streamdown/styles.css` + `animated: fadeIn`）。
4. **静默闲置休眠与真断连告警分离**：仅非预期崩溃或异常断连触发 `🔌 连接已断开` Telegram 告警；`idle timeout` 休眠、手动重连与归档均静默记录 `session_idle` 日志并更新面板状态。
5. **心跳保活与按事件重置静默超时**：Telegram Draft 预览约 30 秒过期，因此 `draftHeartbeatMs` 默认 `15000ms` 周期刷新；底层 `@yitom/acp-client@^0.2.1` 支持按任意 ACP 事件/FS/终端活动重置 `promptIdleTimeoutMs`（默认 `300_000ms`），审批弹窗期间自动暂停计时。
6. **重连状态恢复与必然结束**：`AppHttpServer` 缓存正在进行的 `activeStreams`（按 `ownerUserId` 隔离推送），前端断线重连后在 WebSocket `hello` 帧中立即收到属于自己的进行中流状态；无论回合成功、被 `/stop` 中断或异常失败，`finally` 路径必然触发 `turn.finished`。

---

## 5. 多会话严格隔离与工具审批路由

为确保不同项目仓库与不同 Agent CLI 之间绝不串上下文、环境变量或工具权限，`tele_bot` 在数据库、进程管理与 Telegram 话题层强制 1:1:1 绑定：

```mermaid
flowchart TD
    IN["入站请求 · chat_id + thread_id"] --> DB_IDX["SQLite 唯一活跃约束 · (chat_id, thread_id) WHERE archived = 0"]
    DB_IDX --> MS["独立 ManagedSession 实例 · 对应唯一 session.id"]
    MS --> PROC["独立子进程 AcpClient · workspaceRoot + 独立 env / proxy / mcpServers"]
    PROC --> RESTORE["恢复链 · resumeSession -> loadSession -> newSession"]
    RESTORE --> CAPS["能力探测 · RuntimeCapabilities + 动态 configOptions"]

    CAPS --> TOOL["Agent 发起工具调用"]
    TOOL --> MODE{"会话审批策略 · approval_mode"}
    MODE -->|"auto_all 有意默认"| AUTO["pickAutoApproveOptionId 自动放行写文件与执行命令并写入工具轨迹"]
    MODE -->|"auto_readonly"| RO{"isReadOnlyToolCall?"}
    RO -->|"只读工具"| AUTO
    RO -->|"写入 / 执行命令"| ASK["PermissionUiManager 发送 Inline Keyboard 弹窗 (绑定 AbortSignal)"]
    MODE -->|"ask"| ASK
    ASK -->|"用户点击允许 / 拒绝 / 超时中止"| ACP_RES["回传 ACP requestPermission 结果"]
```

- **默认启用运行时**：`antigravity-cli`（原生 `agy acp`）、`opencode`、`codex-acp`（ChatGPT）、`claude`（Claude Code ACP）、`cursor-cli`（Cursor Agent CLI），共 5 个主运行时（支持在 `config.yaml` 中扩展任意内置或自定义 ACP 运行时）。
- **有意默认的审批策略**：`session.defaultApprovalMode` 默认为 `auto_all`，写文件与执行命令等工具调用会自动放行。这是面向个人本机网关、且依赖 `telegram.allowedUserIds` 白名单的设计，不是疏忽；同一会话仍可通过 `/approval`、Widget 或 Mini App 改为 `auto_readonly` / `ask`。
- **入站适配器的务实折中**：Telegram handlers / `PanelManager` 会直接调用 `SessionManager`（打开会话、改配置、鉴权、取运行时视图），而不全部经由入站端口；HTTP 路径则走用例端口。`AcpRuntimeAdapter` 本身仍将 `SessionManager` 适配为 `AgentRuntimePort`。
- **优雅关闭保障**：进程收到 `SIGINT` / `SIGTERM` 时，`container.dispose()` 会依次停止 HTTP/WS 服务、释放无头 Chrome 渲染池、调用 `sessionManager.disposeAll()` 终止所有子进程并关闭 SQLite 连接。

---

## 6. Mini App 全屏工作台前端架构（`webapp/`）

`webapp/` 采用完全社区优先（Community-First）的技术栈：严禁基于 `@radix-ui/*` 手写基础组件，全部底座组件均由官方 `shadcn` CLI 生成为 **Base UI（`base-nova`）** 变体，结合 `@assistant-ui/react`、`Streamdown` 与 `xterm.js` 并按路由/内容实现**按需懒加载与分包**：

- **非首屏 Tab 懒加载**：`ControlsPanel`、`WorkspaceExplorer` 与 `WorkspaceTerminal`（含 `@xterm/xterm`）仅在切换对应页签时按需加载；
- **Streamdown 插件按需加载**：`@streamdown/{mermaid,code,math,cjk}` 与 `katex.min.css` 仅当正文命中对应语法时动态加载；
- **Telegram WebView 导出兼容**：禁用会触发 WebView 静默失败的 `blob:` 下载，改由后端 `MediaExportService` 签发临时 HTTPS `/dl/:token/:fileName` 链接配合 `Telegram.WebApp.downloadFile()` / 回落直发当前对话。

```mermaid
flowchart LR
    CONTRACT["src/shared/contracts.ts · 前后端共享 DTO 与 WS 事件"] --> API["webapp/src/lib/api.ts · X-Telegram-Init-Data 自动注入"]
    API --> QUERY["TanStack Query · use-queries.ts 缓存与局部失效"]
    API --> WS["WebSocket · /ws + /ws/terminal 实时推流与终端桥接"]
    QUERY --> STORE["Zustand · workbench-store.ts 管理选中会话与当前 Tab"]
    WS --> STORE

    STORE --> VIEWS["工作台懒加载视图 · 阅读器 / 控制台 / 工作区(文件+Git+xterm终端) / 会话"]
    VIEWS --> AUI["@assistant-ui/react · useExternalStoreRuntime + Base UI @assistant-ui/thread"]
    AUI --> SD["Streamdown 按需加载 · @streamdown/code + math + cjk + mermaid"]
    SD --> MERMAID["Mermaid 交互与导出 · 缩放 / 全屏 / PNG+SVG+MMD 签名下载与直发对话"]
    VIEWS --> SHADCN["shadcn CLI Base UI · @base-ui/react (零 @radix-ui/*)"]
    SDK["Telegram WebApp SDK · viewportStableHeight + downloadFile"] --> VIEWS
```

---

## 7. SQLite 持久化数据模型

持久化层使用 `bun:sqlite` WAL 模式，位于 `data/tele_bot.sqlite`（架构定义见 [`src/storage/db.ts`](../src/storage/db.ts)）：

```mermaid
erDiagram
    sessions {
        TEXT id PK "会话 UUID"
        INTEGER chat_id "Telegram Chat ID"
        INTEGER owner_user_id "会话归属用户 ID (多白名单隔离校验)"
        INTEGER thread_id "Topic Thread ID (私聊主窗口为 0)"
        TEXT runtime_id "ACP 运行时标识"
        TEXT workspace_root "绑定工作区绝对路径"
        TEXT acp_session_id "底层 ACP 会话 ID"
        TEXT title "合成展示标题"
        TEXT approval_mode "auto_all | auto_readonly | ask"
        TEXT code_mode "on | off"
        INTEGER show_thinking "流式与终稿是否展示思考"
        INTEGER show_tools "流式与终稿是否展示工具轨迹"
        TEXT config_snapshot_json "最近一次配置项快照 JSON"
        TEXT capabilities_json "运行时能力探测结果 JSON"
        INTEGER status_message_id "降级状态卡消息 ID"
        INTEGER widget_message_id "Bot API 10.4 Widget 消息 ID"
        TEXT custom_title "用户 /rename 手动标题"
        TEXT agent_title "Agent 自动归纳标题"
        INTEGER title_locked "是否锁定标题不被自动覆盖"
        INTEGER archived "0=活跃 (chat_id, thread_id 唯一), 1=已归档"
        INTEGER created_at "创建时间毫秒时间戳"
        INTEGER updated_at "更新时间毫秒时间戳"
    }

    turns {
        TEXT id PK "回合 UUID"
        TEXT session_id FK "关联 sessions.id"
        TEXT user_prompt "用户输入提示词"
        TEXT answer_markdown "完整 Markdown 终稿"
        TEXT thought_text "思考过程全量文本"
        TEXT tools_json "ToolTraceItemDto[] JSON"
        TEXT plan_json "Plan 条目 JSON"
        TEXT attachments_json "用户上传附件元数据 JSON"
        TEXT output_images_json "Agent 产出图片元数据 JSON"
        TEXT segments_json "回合分段（思考/正文/工具）JSON"
        TEXT model_label "当时模型显示名"
        TEXT thinking_label "当时思考等级显示名"
        TEXT mode_label "当时运行模式显示名"
        TEXT phase "done | stopped | error"
        INTEGER elapsed_sec "回合耗时秒数"
        TEXT error_message "失败错误信息"
        INTEGER created_at "落库时间戳"
    }

    user_prefs {
        INTEGER user_id PK "Telegram 用户 ID"
        TEXT default_runtime_id "默认运行时"
        TEXT default_workspace "默认工作区"
        TEXT active_session_id FK "Mini App / 快捷上下文默认会话"
        TEXT pinned_workspaces_json "收藏工作区路径 JSON 数组"
        INTEGER show_thinking "全局默认思考开关"
        INTEGER show_tools "全局默认工具开关"
        INTEGER updated_at "更新时间"
    }

    event_log {
        INTEGER id PK "自增事件序号"
        TEXT session_id FK "关联 sessions.id (可空)"
        TEXT kind "事件类型如 alert:external"
        TEXT summary "人类可读摘要"
        TEXT payload_json "附加载荷 JSON"
        INTEGER created_at "记录时间"
    }

    sessions ||--o{ turns : "拥有历史回合 (保留最近 maxSavedTurnsPerSession 条)"
    sessions ||--o{ event_log : "审计与异步告警日志"
    user_prefs }o--o| sessions : "指向用户当前活跃会话"
```

最近常用工作区（Mini App bootstrap 中的 `recentWorkspaces`）不单独建表，而是按 `sessions.workspace_root` 与 `owner_user_id` 聚合得出，再与 `user_prefs.pinned_workspaces_json` 合并展示。

---

## 8. 零 VPS 部署拓扑与纵深安全边界

由于所有 Agent CLI（`agy`、`opencode`、`codex-acp`）和本地代码仓库均运行在用户本机，`tele_bot` 通过 **Cloudflare Tunnel（`cloudflared` 出站长连接）** 暴露 HTTPS 入口，无需公网 IP 或额外购买 VPS，同时构建了 4 层纵深安全防线：

```mermaid
flowchart LR
    USER_TG["用户 Telegram 客户端 · Bot 与 Mini App"] -->|"HTTPS / WSS · agent.yourdomain.com"| CF["Cloudflare Edge · 免费 TLS 与边缘防护"]
    CF -->|"出站加密隧道 · 无需入站防火墙开端口"| CFD["本机 cloudflared 守护进程"]
    CFD -->|"仅回环 HTTP / WS · 127.0.0.1:8788"| HONO["tele_bot Hono + Bun.serve"]

    subgraph Security["纵深安全边界"]
        G1["Telegram 守卫 · allowedUserIds 拦截全部 4 类 update"]
        G2["多用户归属隔离 · HTTP REST 与 WS 按 ownerUserId 强校验与广播过滤"]
        G3["代理降级封堵 · 存在 cf-ray / cf-connecting-ip / x-forwarded-for 时强禁 devBypass"]
        G4["沙箱与子进程隔离 · validateWorkspacePath + 浏览路径 symlink 逃逸拦截 + PTY 剥离指定密钥"]
    end

    HONO --> Security
    Security --> CORE["Application Core + 隔离 ACP 子进程"]
```

补充说明（与当前实现对齐，避免把文档写得比代码更宽）：

- **工作区浏览根目录**：Mini App `GET /api/workspaces/browse` 在 `allowedRoots` 非空且至少有一个真实存在的根时，只允许浏览这些根；`allowedRoots` 为空，或已配置的根全部不存在时，回退到整个 `$HOME`。`validateWorkspacePath()` 仅在 `allowedRoots.length > 0` 时限制绑定路径，且目前按字面路径前缀判断、不做 `realpath`，与浏览接口的 symlink 拦截并不完全对称。
- **PTY 环境清理范围**：`BunTerminalAdapter.buildSanitizedTerminalEnv()` 只从继承环境中移除 `TELEGRAM_BOT_TOKEN`、`TELE_BOT_WEBHOOK_SECRET`、`TUNNEL_TOKEN` 三项；本机其他 API Key 仍可能进入终端进程。终端以 `SHELL -il` 启动，用户 profile 仍可能再次导出密钥。
- **ACP 子进程环境**：`SessionManager` 把运行时 `overrides.env` 交给 `@yitom/acp-client`；客户端启动 Agent 时仍会合并完整的 `process.env`，因此 Bot Token 等网关密钥默认也会出现在 ACP 子进程环境中。
- **公开 Webhook**：`POST /webhook/notify` 挂在与 Mini App 相同的 `127.0.0.1:8788` 上。仅当配置了 `notifications.webhook.secret` 时才校验 `X-Webhook-Secret`；经 Tunnel 暴露 HTTPS 且未设置密钥时，该端点在公网路径上无鉴权。

---

## 9. 黑盒集成测试体系与二次开发指南

### 9.1 自动化测试双保险

1. **架构边界测试（[`tests/architecture-boundaries.test.ts`](../tests/architecture-boundaries.test.ts)）**：静态解析 `src/` 下所有 `.ts`/`.tsx` 的导入语句，从工程机制上防止反向依赖和跨层耦合。
2. **全链路 Mock 黑盒集成测试（[`tests/integration/harness.ts`](../tests/integration/harness.ts) + [`tests/integration/hexagonal-blackbox.test.ts`](../tests/integration/hexagonal-blackbox.test.ts)）**：
   - 使用 `grammy` 离线 API Transformer 拦截并记录全部发往 Telegram Bot API 10.5 的出站载荷；
   - 注入可编程的 `FakeAcpController` 模拟流式思考、工具调用、`requestPermission` 审批阻塞、命名更新与中止取消；
   - 使用真实 SQLite `:memory:` 数据库与真实 `AppHttpServer`（随机端口）；
   - 通过 `createAppContainer()` 完整验证 Telegram 交互、Mini App REST API、WebSocket 断线恢复（`hello.activeStreams`）、多会话隔离、安全越权拒绝与归档清理。

### 9.2 扩展开发标准路径

- **新增业务能力 / 用例**：
  1. 在 [`src/domain/models.ts`](../src/domain/models.ts) / [`src/shared/contracts.ts`](../src/shared/contracts.ts) 增补纯类型与 DTO；
  2. 若需要新的外部能力，先在 [`src/ports/outbound.ts`](../src/ports/outbound.ts) 定义接口，再在 `src/adapters/` 实现；
  3. 在 [`src/ports/inbound.ts`](../src/ports/inbound.ts) 声明用例接口，在 `src/application/*-service.ts` 编写纯编排逻辑；
  4. 在 `src/server/routes/*` 和/或 `src/telegram/handlers/*` 接入调用；
  5. 在 [`tests/integration/hexagonal-blackbox.test.ts`](../tests/integration/hexagonal-blackbox.test.ts) 补全黑盒端到端用例，并确保 `bun test`（含架构边界检查）全绿。
- **新增 Mini App UI 组件**：
  - 在 `webapp/` 目录下执行官方 CLI：`bunx shadcn@latest add <component>`（使用 `webapp/components.json` 中的 `base-nova` + `@assistant-ui` registry，禁止任何 `@radix-ui/*`）。
