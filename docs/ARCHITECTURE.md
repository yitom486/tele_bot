# tele_bot 系统架构文档（Hexagonal Architecture）

> 本文档描述 `tele_bot` 的六边形架构（Ports & Adapters）、多层 Telegram 交互平台设计、多会话进程隔离、双通道实时流式输出、Mini App 工作台架构、SQLite 数据模型、公网接入拓扑与自动化边界测试体系。

---

## 1. 系统定位：将 Telegram 打造为多层 AI Agent 交互平台

`tele_bot` 不只是一个文本聊天转发脚本，而是基于 **Bun + TypeScript + `@yitom/acp-client@^0.4.11` + grammY (Bot API 10.1–10.5) + Hono** 构建的多运行时 AI Agent 工作台，按交互场景分层利用 Telegram 的全栈 UI 能力：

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

项目采用**六边形架构（Hexagonal Architecture）**：业务编排与领域规则处于中心，完全不依赖 `grammy`、`hono`、`bun:sqlite`、`@yitom/acp-client`、`pele` 或 `@resvg/resvg-js`；所有外部协议、存储和 CLI 运行时通过**入站驱动适配器（Driving Adapters）**与**出站端口/适配器（Outbound Ports & Driven Adapters）**接入，最终由组合根 `src/bootstrap/container.ts` 完成依赖装配。

```mermaid
flowchart LR
    subgraph Driving["Driving Adapters - 入站驱动层"]
        TG_IN["Telegram Plugin · src/telegram/plugin.ts + handlers/*"]
        EXT_IN["Future Channel Plugins (e.g. WeCom) · ChannelPluginPort + httpMount"]
        HTTP_IN["Hono HTTP + Bun WS /ws · src/server/app.ts + routes/*"]
        WH_IN["Optional Standalone Webhook · src/notifications/event-bus.ts"]
    end

    subgraph InboundPorts["Inbound Ports - src/ports/inbound.ts"]
        P_SESS["SessionUseCases"]
        P_TURN["TurnUseCases"]
        P_WS["WorkspaceUseCases"]
        P_PERM["PermissionUseCases"]
        P_EXP["MediaExportUseCases"]
        P_TERM["TerminalUseCases"]
        P_NOTIF["NotificationUseCases"]
    end

    subgraph Core["Application & Domain Core - 纯业务逻辑与规则"]
        APP["Services & Coordinators · TurnStreamCoordinator / PermissionCoordinator / ChannelRegistry"]
        DOM["Domain Core · src/domain/models.ts + rules.ts"]
        DTO["Shared Wire Contracts · src/shared/contracts.ts"]
    end

    subgraph OutboundPorts["Outbound Ports - src/ports/outbound.ts"]
        O_REPO["SessionRepositoryPort"]
        O_ACP["AgentRuntimePort"]
        O_CH["ChannelRegistryPort + ChannelPresenterPort + TurnChannelDeliveryPort"]
        O_AUTH["WebAuthServicePort + WebAuthProviderPort"]
        O_MER["MermaidRenderPort"]
        O_TERM["TerminalPort"]
        O_FS["WorkspaceFsPort"]
        O_BUS["EventBusPort"]
        O_RTC["WebRtcRelayPort"]
    end

    subgraph Driven["Driven Adapters - 出站基础设施层 src/adapters/*"]
        A_SQL["SqliteRepositoryAdapter · src/storage/db.ts + repository.ts"]
        A_ACP["AcpRuntimeAdapter · src/acp/session-manager.ts + compatibility.ts"]
        A_TG["TelegramChannelAdapter + TelegramWebAuthProvider"]
        A_NOOP["NoopChannelAdapter + DevBypassWebAuthProvider"]
        A_MER["PeleMermaidAdapter · src/media/mermaid-renderer.ts"]
        A_TERM["BunTerminalAdapter · Bun.Terminal POSIX PTY"]
        A_FS["LocalWorkspaceFsAdapter · src/config/loader.ts + src/webapp/workspace-fs.ts"]
        A_RTC["WebRtcRelayAdapter · sidecars/webrtc-relay (Go pion/webrtc)"]
    end

    ROOT["Composition Root · src/bootstrap/container.ts + src/index.ts"]

    TG_IN --> P_SESS
    TG_IN --> P_TURN
    EXT_IN --> P_SESS
    EXT_IN --> P_TURN
    HTTP_IN --> P_SESS
    HTTP_IN --> P_TURN
    HTTP_IN --> P_WS
    HTTP_IN --> P_PERM
    HTTP_IN --> P_EXP
    HTTP_IN --> P_TERM
    HTTP_IN --> P_NOTIF
    WH_IN --> P_NOTIF

    P_SESS --> APP
    P_TURN --> APP
    P_WS --> APP
    P_PERM --> APP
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
    A_NOOP -.implements.-> O_CH
    A_TG -.implements.-> O_AUTH
    A_NOOP -.implements.-> O_AUTH
    A_MER -.implements.-> O_MER
    A_TERM -.implements.-> O_TERM
    A_FS -.implements.-> O_FS
    A_RTC -.implements.-> O_RTC
    O_BUS -.notifies.-> HTTP_IN
    O_AUTH -.protects.-> HTTP_IN
    O_RTC -.relays.-> HTTP_IN

    ROOT -.wires.-> Driving
    ROOT -.wires.-> APP
    ROOT -.wires.-> Driven
```

### 各层模块职责索引

| 分层 | 目录 / 文件 | 核心职责 |
| :--- | :--- | :--- |
| **共享契约层** | `src/shared/contracts.ts`, `src/shared/markdown-links.ts`, `src/shared/gateway-env.ts` | 前后端共享纯 TypeScript DTO（含 `ChannelId`、`PrincipalId`、`ExternalChatId`、`ExternalThreadId`）、WS 事件契约、统一本地 `file://` 引用清理与网关环境变量过滤，零运行时依赖 |
| **领域核心层** | `src/domain/models.ts`, `src/domain/rules.ts` | 领域实体（`AuthenticatedUser`、`ChannelCapabilities`、`ChannelTarget`、`TurnSnapshot`）、`NormalizedAgentEvent` 与纯身份/所有权规则 |
| **端口定义层** | `src/ports/inbound.ts`, `src/ports/outbound.ts` | 六边形入站用例接口与出站端口接口（`ChannelPluginPort`、`ChannelRegistryPort`、`TurnChannelDeliveryPort`、`WebAuthProviderPort`） |
| **应用用例层** | `src/application/*.ts` | 通道无关编排：`ChannelRegistry`、`TurnStreamCoordinator`、`PermissionCoordinator`、`CompositeWebAuthService` 及各 `*Service` |
| **媒体与通知** | `src/media/*`, `src/notifications/*` | 通道无关的 Pele+Resvg Mermaid 渲染与异步告警 / Webhook 调度（不依赖 `grammy` 或 `src/telegram/*`） |
| **出站适配器** | `src/adapters/*.ts` | 将 `storage`、`acp`、`telegram`、`noop/web`、`auth`、`mermaid-renderer`、`Bun.Terminal`、`workspace-fs` 适配为端口实现 |
| **通道与入站驱动** | `src/server/*`, `src/telegram/plugin.ts`, `src/telegram/handlers/*` | 通道无关的 Hono REST/Webhook/WS 网关（支持 `channelHttpMounts`）、可插拔 Telegram 插件与其它通道扩展点 |
| **组合根与入口** | `src/bootstrap/container.ts`, `src/index.ts` | `createAppContainer()` 按配置装配通道插件（支持 `telegram.enabled: false` 无头运行）与 Web 鉴权链 |

---

## 3. 依赖方向规则与自动化边界守护

所有源码依赖方向**严格单向向内收敛**，并由 [`tests/architecture-boundaries.test.ts`](../tests/architecture-boundaries.test.ts) 在每次 `bun test` 时自动进行静态 AST/Import 扫描拦截：

| 目录层级 | 允许依赖 | 明确禁止导入（由测试强制校验） |
| :--- | :--- | :--- |
| `src/shared/*` | 仅限 `src/shared/*` 纯 TypeScript | 零外部依赖（禁止 Node/Bun 内置、三方库、domain/ports/application/adapters/telegram/server/storage/acp/bootstrap） |
| `src/domain/*` | `src/shared/*` | `grammy`、`hono`、`bun:sqlite`、`@yitom/acp-client`、`puppeteer-core`、`pele`、`@resvg/resvg-js`、`ports`、`application`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap` |
| `src/ports/*` | `src/domain/*`、`src/shared/contracts.ts`、`src/config/*`（类型） | `grammy`、`hono`、`bun:sqlite`、`puppeteer-core`、`pele`、`@resvg/resvg-js`、`application`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap` |
| `src/application/*` | `src/domain/*`、`src/ports/*`、`src/shared/*`、`src/config/*` | `grammy`、`hono`、`bun:sqlite`、`puppeteer-core`、`pele`、`@resvg/resvg-js`、`adapters`、`telegram`、`server`、`storage`、`acp`、`bootstrap`（且禁止出现 `config.telegram` 或 `t.me/`） |
| `src/server/*` | `src/ports/inbound.ts`、`src/ports/outbound.ts`、`src/domain/*`、`src/shared/contracts.ts`、`src/webapp/auth.ts`、`hono`、`zod` | `grammy`、`bun:sqlite`、`puppeteer-core`、`pele`、`@resvg/resvg-js`、`telegram`、`storage`、`acp`、`notifications`、`adapters`、`bootstrap` |
| `src/notifications/*`, `src/media/*` | `src/ports/*`、`src/domain/*`、`src/config/*`、`pele`、`@resvg/resvg-js` | `grammy`、`hono`、`bun:sqlite`、`src/telegram`、`src/adapters`、`src/bootstrap` |
| `src/adapters/*` | 对应 outbound port + 下游基础设施（`storage` / `acp` / `telegram` / `media` / `webapp`） | `hono`、`src/server`、`src/bootstrap` |
| `src/bootstrap/*` | 所有层（唯一允许交叉装配的组合根） | 禁止在 `bootstrap` 之外再次构建全局单例 |

---

## 4. 核心业务链路：双通道实时流式对话时序

无论是用户在 Telegram Topic 直接发送消息，还是在 Mini App 中调用 `POST /api/sessions/:id/prompt`，最终都由同一条 `TurnService.executeTurn()` 用例驱动，并同时向 **Telegram Draft/Rich Message** 与 **Mini App WebSocket** 实时广播增量状态：

```mermaid
sequenceDiagram
    autonumber
    participant User as User (IM Channel / Web Workbench)
    participant Driver as Driving Adapter (Channel Handler / Hono Route)
    participant TurnSvc as TurnService + TurnStreamCoordinator
    participant ACP as AcpRuntimeAdapter + SessionManager
    participant Delivery as ChannelPresenterPort (TelegramTurnDelivery / WeCom / Noop)
    participant Bus as AppEventBus + AppHttpServer WS
    participant DB as SqliteRepositoryAdapter

    User->>Driver: 发送 Prompt (IM 消息或 POST /api/sessions/:id/prompt)
    Driver->>TurnSvc: executeTurn(ExecuteTurnParams)
    TurnSvc->>Delivery: channel.createTurnDelivery(...)
    TurnSvc->>TurnSvc: coordinator.start() 启动状态跟踪与定时 tick
    TurnSvc->>ACP: openOrRestoreSession(sessionId) + sendPrompt(...)

    loop ACP 实时流式事件循环 (WS 0ms 透传 · 通道按能力节流呈现)
        ACP-->>TurnSvc: NormalizedAgentEvent (thought_delta / tool_call / message_delta)
        TurnSvc->>TurnSvc: coordinator.onEvent(event) 聚合 segments
        par 通道侧呈现 (如 Telegram Draft 250ms 节流 / 其它通道可选实现)
            TurnSvc->>Delivery: onUpdate(TurnSnapshot)
        and Web 工作台实时推流 (0ms 无防抖增量 delta)
            TurnSvc->>Bus: onLiveDelta(thoughtDelta / answerDelta / segmentDelta)
            Bus->>Bus: 缓存全量快照供 hello 恢复 · 对在线 WS 发射紧凑增量 turn_delta
            Bus-->>User: WebSocket 推送 -> 按到包节奏显示新增正文，Streamdown 解析 Markdown
        end
    end

    ACP-->>TurnSvc: Prompt 回合结束 (done / stopped / error)
    TurnSvc->>TurnSvc: coordinator.finish(outcome)
    TurnSvc->>DB: saveTurnRecord(turns 表)
    TurnSvc->>Bus: 必然发射 turn.finished 并清理 activeStreams
    TurnSvc->>Delivery: onFinish({ snapshot, savedTurn, outcome })
```

### 关键可靠性设计

- `src/acp/session-memory.ts` 仅包装受管会话的外部启动命令。Linux 上按连接创建独立的 systemd 用户 scope 并设置 `MemoryHigh`，保持原有参数、标准流和 ACP 会话归属。健康检查读取可用内存和 PSI 指标，优先释放可恢复的闲置连接，保留数据库绑定并通知网关更新快照。发现、登录和临时探测不共享这些 scope。
- 已绑定的 Codex 原生线程用 `restore-only` 和 `excludeTurns: true` 恢复，历史消息从 SQLite 分页读取。恢复失败或返回不同的线程时保留原绑定，避免长历史响应超过传输层单行上限后误建新会话。
- 手动压缩期间，同一连接拒绝重复压缩和新提示。Worker 等待该线程的压缩结果，收到启动回执时不记成功。完成后先推送用量快照，再返回请求结果。断开或超时会提示用户检查状态。

ACP 连接锁与资源释放由 `SessionConnection` 统一处理，回调交给 `SessionEvents`。提示词、取消和插队由 `SessionPrompts` 处理，运行时控制由 `AcpSessionControls` 处理。`SessionHealth` 通过同一连接释放路径回收空闲资源，检查队列时包含已领取但尚未交接的任务。

`SessionService` 保留用例入口，查询与启动数据、创建、导入、控制和认证分别由 `session-query`、`session-creation`、`session-import`、`session-controls`、`session-auth` 实现。认证同步复用同一控制服务重连与刷新配额。在 ACP 层，`SessionManager` 持有会话注册表，`SessionDiscovery` 管理临时探测客户端、缓存和并发合并，关闭时取消所有探测。配额刷新由 `SessionQuota` 在原会话对象上合并并发请求。

`TurnService` 通过 `TurnRegistry` 管理同一会话的占用、取消和停机等待。提交策略由 `PromptSubmission` 决定，`TurnExecutor` 打开会话并执行，两者复用 `PromptAttachments`。独立 Worker 的交接、订阅与确认由 `TurnRecovery` 管理。提交回执不确定时保留中断记录，等待 Worker 握手核对。

`DurablePromptQueue` 负责持久化队列的读写、去重查询、恢复和交接。启动、提升优先级和正常完成都由 `TurnService` 检查会话是否空闲及服务是否正在停止，再决定是否取出下一条。先发送下一轮的首个 `turn.delta`，再发送 `queue.updated`。原生插队失败时，只有原回合仍在执行才会触发中断。若已换轮，指令按普通追加处理，空闲时直接启动。

`SessionMetrics` 订阅网关 `AppEventBus`。只有 `TurnExecutor` 发出带内部 `initial` 标志的初始 delta 才建立计时，Worker 补发的快照不会重复开启计时。会话指标通过 `SessionMetricsUseCases` 读取，排队数只查询未被领取的记录数。请求结束后，`SessionRepositoryPort` 在同一 SQLite 事务内记录数值和结果并裁剪历史，按写入顺序为最近 128 个会话各保留 30 条。归档触发器会清除样本，晚到的写入会检查会话状态。指标采集与读取均留在当前部署内。该标志不会出现在 WebSocket 消息中。

`TurnExecutor` 通过 `TelemetryPort` 为每次实际执行分配链路。网关和独立 Worker 各自持有 OpenTelemetry SDK 实例，显式传递父级上下文。`startTurn` 可以带 W3C `traceparent`，旧 Worker 可忽略该字段。只在执行 Agent 的进程采集首字及工具事件，重连时回放旧事件不会创建新链路。每个会话的 MCP 代理通过 Pi 官方 `createTypedSpanStarter` 记录沙箱执行和代理调用。桥接层只转发固定名称与状态，丢弃属性、异常消息、事件和链接。

本地 `SpanExporter` 按会话和 Trace ID 分别合并网关、Worker 结束时的阶段记录。独立 Worker 与网关使用同一 SQLite 文件。两侧可以按任意顺序写入，缺失部分不会由回放补造。`turn_traces` 对 `(session_id, trace_id)` 设置唯一约束，归档时清除并阻止迟到写入。每会话最近 5 条，最多 128 个会话。管理员读取本机运维面板时，使用 OpenTelemetry `MetricReader` 汇总网关进程的计数器和耗时直方图。

网关启动时按配置创建 `OperationsMonitor`，通过 `OperationsProbePort` 采集本机数据，并行读取静态配置中的远端汇总。采样互斥，退出时中止未完成的请求。只有配置了运维人员的网关会通过 `OperationsStorePort` 将同一轮样本写入 SQLite，按节点保留一小时内最新 120 条，并在写入时清除已移除节点。告警由窗口内的样本计算。仅提供采样的节点在内存中保留最新本机读数。

运维名单非空时，执行端在 `acp.run` 结束并提交链路时，将本轮最后一份有效的 `turn_cumulative` 单独写入 `agent_usage`。未收到累计报告也记录执行次数，缺失的数值保持空值。缓存读写分开统计，输出已包含推理时不重复相加。按会话和链路去重，写入时清理一小时以前的记录并限制为最近 10,000 个写入序号，归档时清除。不从上下文占用、单步快照或回放计算费用。

`OperationsStorePort.diagnosticStats` 在 SQLite 聚合当前队列和本机执行数据。`OperationsUseCases.diagnose` 与只读命令 `ops:doctor` 共用 `diagnoseOperations`，复用本地缓存的跨机样本和现有告警规则。诊断不抓取日志，不向模型发送数据。接口沿用面板权限。

会话内的 `OperationsMcpProvider` 由网关或独立 Worker 绑定到受信任的私聊。它复用文件投递的回环 HTTP 传输，每个连接有独立的随机令牌、端口和生命周期。操作员本地 stdio 进程通过 `readLocalDiagnosis` 只读打开数据库。两种传输共享 `createOperationsServer` 和 `tele_ops_check`，只返回诊断 JSON，不加载远端工具或调用模型。

`SessionResources` 在会话打开后核对合并后的 MCP 描述符和运行时回执。只有保留的附件能在发送消息或原生插队前提供指引。`OperationsMcpProvider` 在提示、列出工具和读取缓存时分别复核权限。挂载、列举、首次成功读取由运行时宿主独立记录，网关重放不计入。详见[巡检记录](./OPERATIONS.md#通过-mcp-巡检)。

`OperationsProbePort.services` 并行处理静态配置的 HTTP、systemd、Docker、TLS、磁盘、SQLite 和 Redis 目标。`operations-local-services.ts` 按用户级、系统级和 Docker 分组，固定参数调用本机命令，每组只执行一次，超时或权限失败时仍保留其他组的有效读数。采样器在同一事务中更新节点历史并替换 `operations_services` 最新快照。仅保存显示名、类型、采样时间、耗时、归一化状态以及状态码、重启计数、到期时间和空间用量等数值。不保存命令输出、容器名、单元名、证书内容、数据库行、地址和路径。旧版 HTTP 行迁移时默认标记为 `http`。诊断层按当前名称与类型过滤，CLI、MCP 和 HTTP 查询不会触发探测。只配置采样密钥的节点无法读取服务快照。

基础设施采集器 `operations-infrastructure.ts` 在网关内复用通过校验的 TLS 结果，快照保留实际握手时间。应用层 `diagnoseServices` 按当前时间计算剩余有效期，区分证书校验失败和网络不可达。`operations-summary.ts` 对排序后的异常类别、严重度、计数、诊断窗口和分档指标生成短指纹。CLI 与 MCP 只根据调用方显式传回的指纹省略相同信息，不跨会话保存确认状态。

`OperationsUseCases` 将读取本机汇总和读取完整面板分开。前者使用独立的只读密钥，后者检查 WebApp 身份、运维名单和免登录标记。页面只接收节点显示名、汇总值、阈值和告警，禁止将运维权限写入启动缓存。

排队指令由单个网关调度。SQLite 的 `pending_prompts` 以 `state` 区分 pending、claimed、retry_wait 和 failed。同一会话最多领取一条。领取时生成 `turn_id`，队列列表隐藏领取中的记录。打开会话和处理附件后，`commitPendingClaim` 在同一事务内按会话及领取 ID 删除任务并写入初始 thinking 回合，然后才能向 Agent 提交。运行及中断状态沿用 `turns.phase`。进程内启动或外部 Worker 首次有效握手时释放遗留领取，后续重连不能重置当前领取。停止时取消重试定时器并将待重试任务持久化为手动恢复状态。已交接的回合只按 ID 接管或标记中断，避免重放可能已生效的操作。

WebRTC 中继保持单个 Go 包。`main.go` 组装配置、注册表与信令服务，`peer.go` 和 `registry.go` 维护连接生命周期，`ice.go` 与 `signaling.go` 处理网络策略和协商。`datachannel.go` 根据协议交给 HTTP、WebSocket 或上传帧处理器，上传分片复用现有 HTTP 请求缓存与大小限制。

阅读页由 `TurnReaderView` 组装，历史与实时消息合并交给 `useTurnHistory`，断线补读由 `useReaderSync` 处理。`useTurnSubmission` 和 `useTurnQueueActions` 共享同一组提交回执。附件适配器、录音及快捷键分别由 `useComposerAttachments`、`useComposerVoice`、`useComposerShortcuts` 管理，计时更新局限在状态徽标和提示组件内。

Mini App 用 TanStack Query 的提交参数显示待确认的排队、插队和提权操作。临时预览只在当前界面显示，持久化队列以服务端确认为准。HTTP 回执写入时检查提交前记录的会话队列版本和连接快照版本，避免覆盖更新的推送。请求失败时保留后续输入并恢复原草稿和已上传附件。

独立 Worker 模式下，`RemoteAcpRuntimeAdapter` 在首次握手及每次重连成功后把 `hello.activeTurns` 交给 `TurnService.recoverFromSnapshot`。网关依据同一份快照接回任务、标记已中断的回合，并为已空闲的会话恢复排队指令。连接失败或协议不兼容时，网关保留数据库中的未完成状态和队列，等待下次握手。进程内模式启动时直接按空快照恢复。

1. **非阻塞轮询与持久化排队/插队**：grammY `bot.start()` 采用严格串行 `getUpdates` 消费循环，所有长耗时回合均通过 `hctx.dispatchTurn()` 异步后台派发，确保 `/stop`、`stopped_message_generation`、`widget_query` 与 `ask`/`auto_readonly` 审批回调按钮**零阻塞即时响应**；会话忙碌时的新消息支持 `follow_up`（写入 SQLite `pending_prompts` 按序执行）与 `steer`（提权至队头并触发 ACP `cancel` 立即插队），带 `requestId` 幂等去重与重启自动续跑。
2. **未绑定话题原地直接绑定**：当用户在已存在但未绑定/已归档的 Telegram Topic（`threadId > 0`）发送消息并选择运行时/工作区后，`SessionService.createIsolatedSession()` 会自动识别为当前话题未绑定状态，直接绑定当前 `threadId`（必要时调用 `reopenTopic`），避免额外新建幽灵 Topic。
3. **双通道解耦推流与 429 优雅退避**：Telegram HTTP `sendRichMessageDraft` 采用首帧直推 + 节流合并（默认 `streamThrottleMs: 250`），触发 HTTP `429 Retry-After` 时自动退避而不误判不支持；Mini App WebSocket 通道完全绕开 HTTP 节流，ACP 每产出一个增量事件即刻以紧凑增量帧（`incremental: true`、`thoughtDelta` / `answerDelta`）0ms 直推至前端 Zustand 拼接。阅读器只对最新正文片段的显示进度做平滑处理，`Streamdown` 关闭额外逐词动画（`animated={false}`）。
4. **静默闲置休眠与真断连告警分离**：仅非预期崩溃或异常断连触发 `🔌 连接已断开` Telegram 告警；`idle timeout` 休眠、手动重连与归档均静默记录 `session_idle` 日志并更新面板状态。
5. **心跳保活与按事件重置静默超时**：Telegram Draft 预览约 30 秒过期，因此 `draftHeartbeatMs` 默认 `15000ms` 周期刷新；底层 `@yitom/acp-client@^0.4.11` 支持按任意 ACP 事件/FS/终端活动重置 `promptIdleTimeoutMs`（默认 `1_800_000ms`），审批弹窗期间自动暂停计时，并在恢复会话时按会话启用 `suppressReplayUpdates` 防止历史回放污染实时流；会话初始化时的配额探针采用短宽限窗口非阻塞后台回填，并经由 `src/shared/quota-format.ts` 统一格式化多池窗口与重置倒计时。
6. **重连状态恢复、半开 Socket 免疫与必然结束**：`AppHttpServer` 缓存正在进行的 `activeStreams`（按 `ownerPrincipalId` 隔离推送），前端收到成功的 `hello` 后一次更新连接状态、活跃回合、待审批请求和排队指令。重连时对照前后回合 ID，旧帧缺少 ID 时用开始时间辅助判断。已结束或切换回合的后台会话会刷新历史与运行状态。队列读取同时检查快照版本和会话队列版本，丢弃过期响应。Mini App 的状态徽标本地刷新计时，思考或工具调用静默时无需重复推送完整快照。连接探活使用 `ping`/`pong`，并发探测共用最早的等待截止时间。连续握手失败时重试间隔逐步增加并加入随机偏移，成功收到 `hello` 后重置。会话列表、初始化数据和状态查询采用 `TurnService` 的运行记录，避免读到 Worker 启动任务前的空闲快照。静默时 `useTurnStalenessWatchdog` 会探活并查询状态。只有会话空闲、刷新后的历史确认同一轮已结束且实时流未变化，才清除实时状态。无论回合成功、被 `/stop` 中断或异常失败，结束路径均触发 `turn.finished`。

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
    TOOL --> GUARD{"提问、交互确认、安全警告或禁止自动批准？"}
    GUARD -->|"是"| ASK
    GUARD -->|"否"| MODE{"会话审批策略 · approval_mode"}
    MODE -->|"auto_all 有意默认"| AUTO["选择允许选项并写入工具轨迹"]
    MODE -->|"auto_readonly"| RO{"isReadOnlyToolCall?"}
    RO -->|"只读工具"| AUTO
    RO -->|"写入 / 执行命令"| ASK["通过 Telegram 或 Mini App 请求人工审批"]
    MODE -->|"ask"| ASK
    ASK -->|"无审批处理器或请求已取消"| CANCEL["取消或拒绝"]
    ASK -->|"用户点击允许 / 拒绝 / 超时中止"| ACP_RES["回传 ACP requestPermission 结果"]
```

- **默认启用运行时**：`antigravity-cli`（原生 `agy acp`）、`opencode`、`codex-native`（原生 `codex app-server`，零 bunx 桥接）、`claude`（Claude Code ACP）、`cursor-cli`（Cursor Agent CLI），共 5 个主运行时（支持在 `config.yaml` 中扩展任意内置或自定义 ACP 运行时）。
- **能力感知默认 Code Mode（PTC）与可插拔 `pi-codemode` MCP 编排**：新会话通过 `session.defaultCodeMode: "on"` 默认请求 ACP 原生 PTC，仅当目标 Agent 在 `initialize` 中声明 `_meta.toolsMode.values` 含 `'ptc'` 时实际下发，未声明则零副作用忽略；`codex-native` 可按需开启 `isolatedCodexCodeModeHome` 自动制备隔离的 `dataDir/codex-home` 启用 `code_mode = true`。同时 `SessionManager` 默认注入基于 `@earendil-works/pi-codemode` 与 `@modelcontextprotocol/{client,server}` 实现的 `CodemodeMcpProvider`（`src/adapters/codemode-mcp.adapter.ts` + `src/mcp/*`）：`orchestrationMode: "off"` 或无 MCP 时零开销直通；开启 `"read-only"` / `"full"` 后自动复用 `UpstreamMcpPool` 聚合多业务 MCP、按只读/写入注解拆分或全量收拢至独立 QuickJS-WASM 沙箱（支持 `searchTools` / `describeTool`、`store`/`load` 会话隔离与并发/超时保护），并通过回环 Bearer 鉴权 HTTP 代理 `tele_bot_mcp` 赋能包括 `antigravity-cli`、`claude`、`cursor-cli` 在内的全系运行时。
- Worker 在写入回放事件前标记工具事件时间。`TurnStreamCoordinator` 按工具 ID 合并状态、记录首次执行时间、当时并发与结束耗时。重复或迟到的事件可补充输出，不能重启已结束的计时。统计口径由 `src/shared/tool-activity.ts` 统一，历史沿用 `toolsJson`。
- 原生工具调度归 Agent。`CodemodeMcpProvider` 将主机压力采样函数注入每会话的 `ToolLimiter`，沙箱调用与代理透传写操作共享队列。进程级沙箱数量仍由 `maxWorkers` 限制。`session.buildJobs` 只在创建 ACP 客户端时补充构建和测试环境变量。
- 每个正在执行的提示词都占用当前连接的回合，即使调用方未传入事件回调。重连后旧回合返回时不能清除新回合状态或取消新审批。本地会话探测按运行时、工作区范围、数量上限和超时合并并发请求。探测结束只释放临时客户端，关闭管理器时取消未完成的探测，过期结果不会写回缓存。
- 项目配置请求经 `SessionService → AgentRuntimePort.projectConfig → SessionManager` 到达当前运行时宿主，独立 Worker 模式使用同名 RPC。`ProjectMcp` 只保存会话授权及脱敏状态。授权后下次连接重新检查工作区、配置指纹和名称冲突，按连接创建独立的 `UpstreamMcpPool` 和带随机令牌的回环代理。配置发现与外部程序启动分离。原生来源只报告发现状态。
- `SessionResources` 持有本次连接的 `ProjectDocuments` 快照。`SessionPrompts` 在普通消息送往运行时前追加已授权规则与技能名称。技能代理 `tele_bot_skills` 只按名称返回快照中的正文，查询列表与读取正文分别计入状态。连接关闭即释放代理，配置报告只包含元数据。
- `projectInvocation` 识别显式的 `/p-agent-` 和 `/p-flow-` 命令。`PromptSubmission` 将忙碌时的命令放入后续队列。只有运行时宿主在发送前复核授权与文件指纹，随后按名称请求原生委派或发送已核对的正文。命令补全使用当前会话的项目报告，不写入运行时共享缓存。委派请求状态与实际 `subagent_update` 事件分开。
- 每次 ACP 连接尝试使用独立的 `SessionResources`。连接失败、归档或断开时关闭客户端并逐一释放 MCP 附件。关闭后才返回的附件会立即释放，迟到的会话句柄不会写回 SQLite。
- 连接建立和读取会话时，按 `handle.controls` 更新插队、压缩、分叉和回退能力。只有 `rewind === "conversation"` 才能按轮数回退。文件检查点需要消息 ID。
- `SessionEvents` 独立保存上下文窗口占用和 `contextUsage.turnSpend`。仅携带用量的后续事件可更新已有快照。控制台依据 `accounting` 标记单步或累计用量，依据 `reasoningIncludedInOutput` 避免重复计算推理。项目级资源的边界见[项目配置说明](./PROJECT-CONFIG.md)。
- `SessionManager` 为每个会话管理待审批请求及取消信号。`src/acp/session-permissions.ts` 在每次请求时读取当前审批策略，处理工具、终端和表单或 URL 确认。已取消的请求不进入自动审批，缺少允许选项的请求转人工处理。
- **有意默认的审批策略**：`session.defaultApprovalMode` 默认为 `auto_all`，写文件与执行命令等工具调用会自动放行。这是面向个人本机网关、且依赖 `telegram.allowedUserIds` 白名单的设计；同一会话仍可通过 `/approval`、Widget 或 Mini App 改为 `auto_readonly` / `ask`。
- **入站适配器的务实折中**：Telegram handlers / `PanelManager` 会直接调用 `SessionManager`（打开会话、改配置、鉴权、取运行时视图），而不全部经由入站端口；HTTP 路径则走用例端口。`AcpRuntimeAdapter` 本身仍将 `SessionManager` 适配为 `AgentRuntimePort`。
- **优雅关闭保障**：进程收到 `SIGINT` / `SIGTERM` 时，`container.dispose()` 会依次停止 HTTP/WS 服务、清理 Mermaid 缓存资源、调用 `sessionManager.disposeAll()` 终止所有子进程并关闭 SQLite 连接。

---

## 6. Mini App 全屏工作台前端架构（`webapp/`）

`webapp/` 采用完全社区优先（Community-First）的技术栈：严禁基于 `@radix-ui/*` 手写基础组件，全部底座组件均由官方 `shadcn` CLI 生成为 **Base UI（`base-nova`）** 变体，结合 `@assistant-ui/react`、`Streamdown`、`@tanstack/markdown` 与 `xterm.js`，并针对关键启动路径做了**并行预取与按需懒加载**：

- **HTML 阶段并行预取 `/api/bootstrap`**：`webapp/index.html` 内联无依赖早期预取脚本（配合 `webapp/src/lib/early-bootstrap.ts` 与 `api.ts` 一次性消费），在浏览器下载解析前端 JS 的同时提前发出 `/api/bootstrap`，重叠跨洋网络往返耗时；
- **按需加载视图与 Markdown**。窄屏在打开会话页时加载 `SessionsPanel`，桌面布局直接挂载侧栏。`ControlsPanel`、`WorkspaceExplorer`、`WorkspaceTerminal` 仍按需加载。空会话不预热 `StreamdownRenderer`，首次渲染正文时加载渲染器，代码、数学公式与 Mermaid 插件按语法加载。
- **长对话定位**。消息列表按纵向顺序排列。`MessageScroller` 用二分查找定位视口锚点和当前问题，单次遍历匹配问题与回答。导航预览按消息节点缓存短文本，正文变化时清除对应缓存。
- **流式阅读**。每个正文片段独立使用 `StreamPacer` 估计分包间隔和文字速度。只推进未显示的部分，按短词、Markdown 标记和表格行调整切分，复杂块沿用 Streamdown 分块。收到终稿时在约 90 ms 内显示余文。首次挂载、非追加替换、积压至少 800 个 UTF-16 单元、后台和减少动效模式均直接显示已有正文。复制与持久化使用未截取的内容。阅读器忙碌时按视口和剩余滚动距离调整弹簧速度，保留手动暂停与历史锚点。
- **历史 Markdown 渲染**。支持 `contentvisibilityautostatechange` 的浏览器会保留消息节点和已测量高度，将远离视口的旧回答切换为文本，返回视口附近时重新挂载 Streamdown。正在生成的回答和最近 16 条消息保持渲染，已挂载的 Mermaid 控件与文件操作栏也会保留。不支持该事件的 WebView 沿用完整渲染。
- **回复完整性**。合并同一回合的 HTTP 历史和实时消息时，已结束的记录优先于生成中的草稿。当前阅读器在 WebSocket 握手后发现最新历史仍在生成、却没有匹配的实时流时，会重新读取一次历史，补回首次连接前错过的完成通知。
- **历史缓存**。最近三个会话的阅读器保持挂载，保留已加载的分页。每个阅读器按回合对象复用消息转换结果，切换会话或附件来源后重新生成。`webapp/src/lib/history-cache.ts` 将无人订阅的 TanStack Query 历史缓存限制为最近八个会话，每个最多保留最新 30 轮。迟到的分页响应不能重建已淘汰的缓存或跳过缺失页。此策略不修改 SQLite 记录。
- **返回工作台**。页面仍在内存时，Telegram 激活和浏览器前台事件共用一次恢复检查。离开超过 10 秒时只刷新离开后没有更新的会话数据。页面重建时，按 Telegram 账号保存的书签可在 7 天内恢复选中的会话、标签页、目录、预览路径和消息位置。明确指定会话或回合的链接优先。历史超过一页时按需加载，书签记录的历史窗口上限为 300 轮。
- **本地预览**。收到已鉴权的 WebSocket `hello` 或实时会话列表后才显示缓存。会话摘要保存在 localStorage，IndexedDB 为每个账号保留最近 8 个会话的历史预览，每个最多 10 轮、512 KiB，超过 24 小时不再采用。预览仅供阅读，联网后用实时数据替换。启动缓存不保存文件正文、登录凭据、运维权限或选路配置。旧草稿只按服务端确认的会话归属迁移。
- **HTML 预览**。工作区与回复卡片共用 `WorkspaceHtmlPreview`。保留原文用于查看源码和复制，预览副本在仅带 `allow-scripts` 的独立沙箱中运行。背景使用浏览器的 `Canvas` 颜色。父页面仅接受当前 iframe 发出的缩放与诊断信号，忽略非预期来源和异常值。空白提示基于可见文字与媒体元素，无法判断所有自绘或异步页面。Vite 等源码入口仍默认打开源码。
- **HTML 本地资源**。用户主动切换静态预览后，用 parse5 解析原文，按所属会话通过 `readFileRawBlob` 读取工作区内的相对路径图片和 CSS。CSS 背景图相对于样式表解析。最多读取 24 个不同文件，累计至多采用 12 MiB 源资源，并限制重复嵌入量。静态预览禁用文档脚本与外部资源加载，不自动加载本地 JavaScript。工作区外的绝对路径交付文件不启用此功能。
- **音视频与 PDF 预览**。工作区和回复文件卡片共用 `WorkspaceFilePreview`。前后端共享 `src/shared/preview-formats.ts` 的格式列表。同源 POST 校验文件头并创建单文件授权，返回随机编号与文件大小。凭据放在限定到该编号路径的 HttpOnly Cookie 中。每次读取由 `WorkspaceService` 检查会话与外部引用，文件适配器检查目录策略、文件类型和文件身份，网关从已检查的描述符按需读取，每块最多 256 KiB。关闭时停止读取并请求撤销授权。预览不创建下载快照，也不触发消息投递。
- **客户端渲染**。音视频复用 `AudioPlayer`、`VideoPlayer` 和浏览器原生 Range 请求。PDF.js 及其 Worker 仅在打开 PDF 时加载，字体、字符映射和解码资源随应用发布。流式响应可能没有 Content-Length，PDF 阅读器使用授权时返回的大小按需请求字节范围，核对 206 和 Content-Range。只绘制当前页，搜索时逐页提取文字。实际读取量取决于文件结构，搜索整份文档可能读完整个文件。
- **工作区文件预览与多级导航**。工作区使用 `@tanstack/markdown` 解析文档，禁用原始 HTML。相对文件链接和图片路径基于当前文档解析，越界路径会被拒绝。工作区图片通过当前会话的鉴权接口按需读取，SVG 仅作为图片显示。外部图片仅支持 HTTPS。文件间可通过返回按钮、`Esc` 或 Telegram `BackButton` 多级退回。
- **工作区图表与公式**。标记为 `mermaid` 的围栏代码块用 Streamdown 和 `pele/lazy` 按需渲染，禁用图内链接及图片。缩放交给 Streamdown 处理。KaTeX 支持 `$…$`、`$$…$$`、`\(…\)`、`\[…\]` 及 `math` 代码块，禁用受信任命令。解析失败保留源码，原文件和复制内容不变。
- **回复附件**。`src/shared/file-citations.ts` 在显示时解析代码示例以外的 Codex 文件引用。Telegram 在截短草稿和拆分长文前替换为文件名。Mini App 保留原始会话记录，复制和纯文本占位显示文件名。流式输出结束后，`prepareReaderCitations` 把工作区内的文件及外部交付文件映射为当前消息专用的锚点，`ReaderFiles` 用映射中的文件名和操作替换锚点。卡片与普通链接共用每段 12 个文件的上限。
- `ReaderWorkspaceContext` 从所属的阅读页获取会话 ID 和工作区。用户点击后，`useReaderFileActions` 调用现有文件导出接口，服务端校验会话归属和真实路径。切换会话时终止客户端尚未完成的请求和等待，已交给系统或 Telegram 的操作无法撤回。仅在服务端确认 `sentToChat` 后显示投递成功。
- **Telegram WebView 导出兼容**：禁用会触发 WebView 静默失败的 `blob:` 下载，改由后端 `MediaExportService` 签发临时 HTTPS `/dl/:token/:fileName` 链接配合 `Telegram.WebApp.downloadFile()`。不支持系统下载时，用户可以另行选择「发到对话」。
- **工作区外的交付文件**。`src/shared/reader-citations.ts` 供阅读器和服务端共用。外部文件通过显式绝对路径识别，保留完整路径区分同名文件。读取和导出先检查会话归属，`sessionReferencesOutput` 再逐条检查该会话已完成的助手回复。临时输入、工具日志和代码示例不能授予访问权。只有经认证的会话 MCP 可在回复落库前主动投递。两种入口都检查交付格式、管理员目录策略、文件类型、链接和字节上限。目录浏览和上传仍沿用各自的范围。
- **阅读页的本机图片**。回复结束后，`StreamdownRenderer` 将 Markdown 图片与文件链接一起去重。只有在引用列表中的位图才由 `ReaderImage` 通过带认证的 `/api/sessions/:id/file/raw` 加载。服务端继续校验会话归属、真实路径与 10 MB 上限，客户端检查 MIME，除最后一路外，每条可重试线路上限 12 秒，最后一路最长 30 秒，WebRTC 自身的超时仍生效。缩略图使用 Bun.Image，按会话和路径短时缓存。原图由 Yet Another React Lightbox 按当前页和相邻页加载。浏览器无法显示对象 URL 时，仅在本机将同一份位图转成 data URL。用户也可主动使用下载通道预览，经过会话鉴权后以 `deliverToChat: false` 获取短时下载地址，再用同一用户的凭据分块读取，校验路径、分块类型和长度。拒绝访问时不提供备用入口。组件卸载时取消读取并释放图片资源。预览不触发 Telegram 投递，用户点发送后按 `sentToChat` 回执反馈。
- **会话图库**。阅读器内的图片和图片文件预览共用 ReaderGalleryScope。打开时按会话请求一次图片清单。服务端根据已完成回复的共享引用解析结果按路径去重，保留首次出现顺序，不枚举文件系统。清单不可用时保留选中图并允许重试。切换会话或退出阅读器会关闭图库，翻页后工具栏绑定当前图。
- **媒体选路**。`ConnectionManager.readMedia` 只读取同实例探针确认的入口和已建立的 WebRTC 通道，`MediaTransport` 在收到完整响应体后才记录成功，按实例保留最近的性能样本。导出文件采用不可变缓存快照，`GET /api/downloads/:token?part=N` 再次检查导出者。Telegram 原生下载只接受 HTTPS 地址，单独使用短时令牌和 HEAD 校验。预览和下载不重放发送操作。
- **临时文件生命周期**。HTTP 文件和图表导出共用进程内的 `DownloadArtifactCache`。缓存上限为 64 个条目和 64 MiB 文件内容，超限按写入顺序淘汰。单个定时器在空闲时也会清理到期条目，读取不会延长 5 分钟有效期。容器关闭时清空缓存并拒绝迟到的写入。MCP 的 `tele_send_file` 复用文件读取、归属校验和投递逻辑，直接发往对话，不生成下载链接。

```mermaid
flowchart LR
    BOOT["index.html 内联并行预取 · early-bootstrap.ts"] --> API["webapp/src/lib/api.ts · X-Telegram-Init-Data 自动注入"]
    CONTRACT["src/shared/contracts.ts · 前后端共享 DTO 与 WS 事件"] --> API
    API --> QUERY["TanStack Query · use-queries.ts 缓存与局部失效"]
    API --> WS["WebSocket · /ws + /ws/terminal 实时推流与终端桥接"]
    QUERY --> STORE["Zustand · workbench-store.ts"]
    WS --> STORE

    STORE --> VIEWS["工作台懒加载视图 · 阅读器 / 控制台 / 工作区 / 会话"]
    VIEWS --> AUI["@assistant-ui/react · Thread + Base UI"]
    AUI --> SD["StreamdownRenderer 懒加载 · @streamdown + pele/lazy"]
    SD --> MERMAID["Mermaid 交互与导出 · 缩放 / 全屏 / 下载与直发"]
    VIEWS --> WSPREVIEW["工作区预览 · TanStack Markdown + Pele + KaTeX"]
    VIEWS --> SHADCN["shadcn CLI Base UI · @base-ui/react"]
    SDK["Telegram WebApp SDK · viewportStableHeight + downloadFile"] --> VIEWS
```

---

## 7. SQLite 持久化数据模型

历史分页与保留上限共用 `idx_turns_session_time(session_id, created_at)`。在同一会话内反向扫描时，时间戳与隐含的 `rowid` 均按降序排列。同一毫秒写入的回合按插入顺序倒序展示。保存进度时，清理语句跳过保留范围，只按超限记录的 `rowid` 删除。首次迁移会以此索引替换旧的 `idx_turns_session_created`。

持久化层使用 `bun:sqlite` WAL 模式，位于 `data/tele_bot.sqlite`（架构定义见 [`src/storage/db.ts`](../src/storage/db.ts)）：

```mermaid
erDiagram
    sessions {
        TEXT id PK "会话 UUID"
        TEXT channel "通道标识 (telegram | wecom | web)"
        TEXT external_chat_id "通道会话/群聊 ID (字符串)"
        TEXT external_thread_id "通道子话题/会话槽位 ID (字符串)"
        TEXT owner_principal_id "归属主体标识 (<channel>:<externalUserId>)"
        TEXT channel_meta_json "通道扩展元数据 JSON"
        INTEGER chat_id "兼容旧版数字 Chat ID 投影"
        INTEGER owner_user_id "兼容旧版数字用户 ID 投影"
        INTEGER thread_id "兼容旧版数字 Topic ID 投影"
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
        INTEGER archived "0=活跃 (channel, external_chat_id, external_thread_id 唯一), 1=已归档"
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
        TEXT phase "running | done | stopped | error | interrupted"
        INTEGER elapsed_sec "回合耗时秒数"
        TEXT error_message "失败错误信息"
        INTEGER created_at "落库时间戳"
    }

    turn_traces {
        INTEGER id PK
        TEXT session_id FK
        TEXT trace_id "随机链路 ID"
        TEXT gateway "网关阶段的计时和状态"
        TEXT worker "独立 Worker 阶段的计时和状态"
    }

    agent_usage {
        INTEGER id PK
        TEXT session_id FK
        TEXT trace_id
        INTEGER finished_at
        INTEGER failed
        INTEGER uncached_input
        INTEGER cached_read
        INTEGER cached_write
        INTEGER generated
        REAL cost_usd
    }

    operations_services {
        TEXT name PK
        TEXT kind
        TEXT state
        INTEGER restarts
        INTEGER expires_at
        REAL used_percent
        INTEGER free_mib
        REAL size_mib
        INTEGER sampled_at
        INTEGER http_status
        INTEGER duration_ms
    }

    operations_samples {
        INTEGER id PK
        TEXT node "配置的节点显示名"
        INTEGER sampled_at "监控端时间戳"
        TEXT payload "汇总数值和状态或失败类别"
    }

    session_metrics {
        INTEGER id PK
        TEXT session_id FK
        INTEGER finished_at
        TEXT outcome
        INTEGER duration_ms
        INTEGER first_text_ms
        INTEGER tools
        INTEGER peak
        INTEGER failed_tools
        INTEGER timed_tools
        INTEGER tool_ms
    }

    pending_prompts {
        TEXT state
        TEXT turn_id
        INTEGER attempt_count
        INTEGER next_attempt_at
        TEXT last_error
        INTEGER claimed_at
        INTEGER updated_at
        TEXT id PK "排队指令 UUID"
        TEXT session_id FK "关联 sessions.id"
        TEXT request_id "幂等去重请求 ID (session_id + request_id 唯一)"
        TEXT mode "follow_up | steer"
        INTEGER priority "优先级 (steer 提权至队头)"
        TEXT prompt_text "完整指令文本"
        TEXT display_prompt "队列摘要展示文本"
        TEXT attachments_json "附件元数据 JSON"
        TEXT attachment_ids_json "附件 ID 列表 JSON"
        TEXT images_json "内联图片载荷 JSON"
        TEXT channel "来源通道标识"
        TEXT external_chat_id "来源外部会话 ID"
        TEXT inbound_external_thread_id "来源外部话题 ID"
        INTEGER chat_id "兼容旧版数字 Chat ID"
        INTEGER inbound_thread_id "兼容旧版数字 Topic ID"
        TEXT reply_to_message_id "引用回复消息 ID"
        INTEGER created_at "入队毫秒时间戳"
    }

    user_prefs {
        TEXT principal_id PK "用户主体标识 (<channel>:<externalUserId>)"
        INTEGER user_id "兼容旧版数字用户 ID"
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
    sessions ||--o{ agent_usage : "本机执行用量"
    sessions ||--o{ turn_traces : "会话链路"
    sessions ||--o{ session_metrics : "本地运行指标"
    sessions ||--o{ pending_prompts : "持久化排队/插队指令队列"
    sessions ||--o{ event_log : "审计与异步告警日志"
    user_prefs }o--o| sessions : "指向用户当前活跃会话"
```

最近常用工作区（Mini App bootstrap 中的 `recentWorkspaces`）不单独建表，而是按 `sessions.workspace_root` 与 `owner_principal_id` 聚合得出，再与 `user_prefs.pinned_workspaces_json` 合并展示。

---

## 8. 多种公网接入拓扑与纵深安全边界

### Mini App 登录与续期

`TelegramWebAuthProvider` 和兼容入口共用 `authorizeTelegramRequest`。每次请求都验证原始 Telegram 签名与白名单。`WebAuthResult` 可携带连接到期时间，只有通过请求头提交凭证的 `POST /api/auth/renew` 会附带续期结果。网关使用带用途标识的 HMAC 将访问证明和续期证明分别绑定到原始启动数据、签发时间和截止时间。证明无状态，网关重启后仍可校验。原始数据过期后，只有有效的续期证明能继续续期，绝对上限从 Telegram 签发时算起为 30 天。

`telegram-session.ts` 在页面内存维护证明，合并并发续期，页面隐藏时暂停。只有同源续期请求携带续期证明，访问证明用于 HTTP、WebSocket 与 WebRTC 重连。凭证不写入引导缓存。聊天和终端连接到期后以新凭证握手，登录到期不取消后台任务。

### 可选的直连选路

Go 中继在每次 ICE 协商时记录物理网卡的地址和前缀，响应心跳时读取实际选中的候选对。DataChannel 的 `pong.scope` 只携带 `lan`、`public`、`relay` 或 `unknown`。浏览器检查候选类型并优先识别 TURN，仅将有效心跳的分类用于当前线路展示。诊断字段不包含地址、网卡名和子网掩码。

ICE 重启时先将 WebRTC 从可用线路中移除，保留原通道协商。自动选路有备用线路时，恢复的通道先通过一次心跳和网关测速，再经过观察期复测。观察期间聊天、终端、上传和媒体读取均使用其他可用线路。观察计时和失败次数只保留在当前页面，变更网关或重新上线时清空。

所有线路通过各自的传输通道访问同一个 `GET /api/route-probe`，预热后再测一次，分别校验两次响应的实例标识。WebRTC 使用主数据通道上的 HTTP 代理，测速失败不会经公网重试。已有通道与 HTTPS 并行探测，ICE 恢复后重新测速。

`RouteHistory` 分开保存建连、应用心跳和线路延迟。心跳只用于健康检查和诊断，成功的心跳不会改写网关测速值或改变网关探测的超时预算。一次共享心跳的首次尝试与超时复核只产生一个最终结果。关闭连接、网络切换和 ICE 重启会让旧心跳失效，避免迟到的结果覆盖恢复后的延迟或触发错误回退。诊断统计只保存在页面内存中。

浏览器始终从公网入口获取页面和带鉴权的 `/api/bootstrap`。启用 `webapp.directOrigins` 或 `webapp.webrtc` 后，HTTP 层在响应中加入 `routing`（含进程实例标识 `instanceId`、运维配置的 HTTPS 源以及可选的 `webrtc` ICE 配置）。前端只信任新鲜的同源响应，启动缓存不参与选路。每个端点必须反代同一进程。实例标识只用来发现错误回源，身份验证依赖 HTTPS / DTLS、Telegram 签名和既有的会话归属检查。

开启 `webapp.webrtc.enabled: true` 后，`WebRtcRelayAdapter` 会在本机回环拉起 `sidecars/webrtc-relay`（Go `pion/webrtc`），前端通过已鉴权的 `POST /api/rtc/offer` 与 `POST /api/rtc/candidate` 完成 SDP/ICE 交换（网关侧使用每进程随机 `RTC_INTERNAL_SECRET` 与 `principalId` 归属隔离保护回环控制面），并在建立加密 DataChannel 后多路复用 HTTP API 与 `/ws` / `/ws/terminal` WebSocket 隧道。Sidecar 严格限制转发路径白名单为 `/api/*`、`/health`、`/ws` 与 `/ws/terminal`（拒绝 `/webhook` 及路径穿越），并注入 `Origin` 与保留全部鉴权头回源至本机 `127.0.0.1:8788`。

EasyTier 是独立的可选主机服务。选装命令只安装经校验的程序，网关和 Worker 不启动该进程，不读取组网密钥。工作台从已认证的实时引导响应读取 `origins.easytier`，使用与 Tailscale 相同的 HTTPS 同实例探测。两条线路分别统计延迟、失败与吞吐，自动模式先选两者中得分较好的线路，再与 WebRTC 和公网入口比较。启用 EasyTier 不改变局域网优先规则。

[`webapp/src/lib/connection.ts`](../webapp/src/lib/connection.ts)（配合 [`webapp/src/lib/webrtc-transport.ts`](../webapp/src/lib/webrtc-transport.ts)）统一管理探测、线路偏好、切换阈值和故障冷却，局域网优先，其余线路按延迟和切换阈值选择。当 `lan` 可达时在自动模式下直接命中并跳过 WebRTC 建连。常规 API 和两个 WebSocket 可以使用 WebRTC。附件上传和直接下载使用 HTTP。网关通过 `WebRtcRelayPort.createAnswer` 将可选的 `pcId` 传给 Go 服务，校验账号归属后串行重启原连接的 ICE。首次加载、引导和信令保留同源入口。连接切换时事件流重新接收 `hello` 快照，终端重新附着原会话的 PTY。只读 `GET` 请求可经公网入口重试一次，写操作、触发连接的请求、上传和终端输入均不重放。Tailscale 的 UDP 直连与中继由 Tailscale 管理，架构图中的公网入口始终保留作为最终兜底。

由于所有 Agent CLI（`agy`、`opencode`、`codex-acp`）和本地代码仓库均运行在用户本机，`tele_bot` 仅监听本机回环地址 `127.0.0.1:8788` 且不绑定特定隧道服务。你可以根据环境自选 **零 VPS 的 Cloudflare Tunnel（`cloudflared`）**，或 **自建 VPS 上的 `frp` / SSH `-R` + Caddy 动静分离**（静态前端直接由边缘 Caddy 提供预压缩直出，动态 API 与 WebSocket 经回环端口穿透回本机/各节点），同时共用 4 层纵深安全防线：

```mermaid
flowchart LR
    USER_TG["用户 Telegram 客户端 · Bot 与 Mini App"] -->|"HTTPS / WSS · agent.yourdomain.com"| EDGE["公网入口 · Cloudflare Tunnel 或自建 Caddy + frp/SSH"]
    EDGE -.->|"动静分离可选 · 预压缩静态前端直出"| STATIC["VPS 静态目录 · webapp/dist"]
    EDGE -->|"出站加密隧道 · 无需本机开入站端口"| TUN["本机隧道客户端 · cloudflared / frpc / ssh -R"]
    TUN -->|"仅回环 HTTP / WS · 127.0.0.1:8788"| HONO["tele_bot Hono + Bun.serve"]

    subgraph Security["纵深安全边界"]
        G1["Telegram 守卫 · allowedUserIds 拦截全部 4 类 update"]
        G2["多用户归属隔离 · HTTP REST 与 WS 按 ownerUserId 强校验与广播过滤"]
        G3["代理降级封堵 · 存在 cf-ray / cf-connecting-ip / x-forwarded-for 时强禁 devBypass"]
        G4["沙箱与子进程隔离 · realpath 白名单 + 无效 allowedRoots 报错 + 网关密钥从 PTY/ACP 环境剥离"]
    end

    HONO --> Security
    Security --> CORE["Application Core + 隔离 ACP 子进程"]
```

---

## 9. 黑盒集成测试体系与二次开发指南

### 9.1 自动化测试

`bun test` 启动时通过 `bunfig.toml` 覆盖继承的 `AGY_PATH`，并在 PATH 前放置拒绝调用的替身。网关和 Worker 可为 `SessionManager` 注入额度查询函数，集成测试只从测试客户端读取额度。移动端及稳定性测试直接运行脚本，使用同一套隔离配置。真实 OAuth 验收位于 `tests/live/agy-auth.ts`，由独立命令启动。

登录面板和额度探针共用 `src/shared/cli-auth-status.ts`。Antigravity 仅在状态命令明确确认已登录后查询额度。临时网络错误或无法识别的结果保留已有额度。未登录或凭证过期时提示用户手动登录。两条 SDK 额度查询路径均可能发起交互式授权，Antigravity 不使用它们。

1. **架构边界测试（[`tests/architecture-boundaries.test.ts`](../tests/architecture-boundaries.test.ts)）**：静态解析 `src/` 下所有 `.ts`/`.tsx` 的导入语句，从工程机制上防止反向依赖和跨层耦合。
2. **全链路 Mock 黑盒集成测试（[`tests/integration/harness.ts`](../tests/integration/harness.ts) + [`tests/integration/hexagonal-blackbox.test.ts`](../tests/integration/hexagonal-blackbox.test.ts)）**：
   - 使用 `grammy` 离线 API Transformer 拦截并记录全部发往 Telegram Bot API 10.5 的出站载荷；
   - 注入可编程的 `FakeAcpController` 模拟流式思考、工具调用、`requestPermission` 审批阻塞、命名更新与中止取消；
   - 使用真实 SQLite `:memory:` 数据库与真实 `AppHttpServer`（随机端口）；
   - 通过 `createAppContainer()` 完整验证 Telegram 交互、Mini App REST API、WebSocket 断线恢复（`hello.activeStreams`）、多会话隔离、安全越权拒绝与归档清理。

3. **移动浏览器测试**（[`tests/mobile-workbench.e2e.ts`](../tests/mobile-workbench.e2e.ts)）使用 Playwright Core 在 Chrome 触屏模拟环境中加载实际 Mini App，连接同一套离线测试服务。覆盖窄屏按钮布局、草稿恢复、任务执行中排队、刷新后撤回及自动接力。

### 9.2 扩展开发标准路径

- **接入新 IM 通道（如企业微信 / Slack / 飞书）**：
  1. 实现 [`ChannelPluginPort`](../src/ports/outbound.ts)：提供 `presenter: ChannelPresenterPort`（含 `TurnChannelDeliveryPort`、可选 `presentPermissionPrompt`、`sendDocument`）、可选 `webAuthProvider: WebAuthProviderPort` 与可选 `httpMount: ChannelHttpMount`（如 `/channels/wecom` 回调路由）；
  2. 在 `createAppContainer({ channels: [...], webAuthProviders: [...] })` 中注入插件（支持 `telegram.enabled: false` 独立无头运行）；
  3. 前端 `webapp/src/lib/platform.ts` 按宿主环境扩展请求头/认证参数，复用全部工作台 UI。
- **新增业务能力 / 用例**：
  1. 在 [`src/domain/models.ts`](../src/domain/models.ts) / [`src/shared/contracts.ts`](../src/shared/contracts.ts) 增补纯类型与 DTO；
  2. 若需要新的外部能力，先在 [`src/ports/outbound.ts`](../src/ports/outbound.ts) 定义接口，再在 `src/adapters/` 实现；
  3. 在 [`src/ports/inbound.ts`](../src/ports/inbound.ts) 声明用例接口，在 `src/application/*-service.ts` 编写纯编排逻辑；
  4. 在 `src/server/routes/*` 和/或通道插件中接入调用；
  5. 在 [`tests/integration/hexagonal-blackbox.test.ts`](../tests/integration/hexagonal-blackbox.test.ts) 与 [`tests/multi-channel-decoupling.test.ts`](../tests/multi-channel-decoupling.test.ts) 补全黑盒端到端用例，并确保 `bun test`（含架构边界检查）全绿。
- **新增 Mini App UI 组件**：
  - 在 `webapp/` 目录下执行官方 CLI：`bunx shadcn@latest add <component>`（使用 `webapp/components.json` 中的 `base-nova` + `@assistant-ui` registry，禁止任何 `@radix-ui/*`）。

### 大文件上传与附件交付

`attachment-adapter` 调用 `api.ts`，超过 25 MiB 的普通文件进入 `webapp/src/lib/large-upload.ts`。同一页面的编辑器共用串行上传队列。浏览器分块计算 SHA-256，随后从服务端确认的位置逐片读取并经 `connection.fetchApi` 发送。分片与整文件使用独立校验，通信协议和限额统一在 `src/shared/large-upload.ts`。此路径不经过 Telegram Bot 文件下载接口。回执丢失后先用同一文件的 `begin` 重新获取已保存位置或成品回执。上传线路单独记录故障，避免影响聊天。

同一 WebRTC PeerConnection 上有两个有序的 `tele-bot` 数据通道。聊天、心跳和一般 API 走主通道。分片上传使用协议名为 `tele-bot-upload-v1` 的通道。中继通过 `upload_ready` 确认支持二进制，未收到确认时保留 JSON 和 Base64。二进制帧由一字节请求 ID 长度、ASCII 请求 ID 和最多 24 KiB 数据组成。中继按请求 ID 组装，仅收到结束帧后转发，`http_req_cancel` 丢弃尚未转发的缓冲。发送缓冲超过 128 KiB 时暂停读取下一块，降至 64 KiB 后继续。两个通道仍共享同一网络带宽。首次协商和 ICE 重启都在发出 SDP 后暂存迟到的候选地址，待服务端返回对应的连接编号后补发。

每个请求经会话所有权校验，通过 `WorkspaceService` 与 `WorkspaceFsPort` 交给本地适配器。`src/webapp/large-upload.ts` 将工作区真实路径、会话、大小和摘要绑定到 `.tele_bot_uploads/.partial-*`。服务器按文件串行写入，重复的最后一片须逐字节摘要匹配。完整校验并同步后以硬链接发布最终文件，避免覆盖同名文件。重复完成请求会重新验证成品。下载走文件流，大文件发送到 Agent 时只提供工作区路径，不内联文件字节。
