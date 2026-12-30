# tele_bot 运维、API 与公网隧道部署指南

> 本文档整理了统一 Hono HTTP/WebSocket 协议参考、配置加载优先级、多种公网隧道接入方案（Cloudflare Tunnel 零 VPS、自建 `frp` + Caddy 动静分离、SSH 反向隧道）、`systemd --user` 后台守护与常用排障命令。架构与模块分层请参见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 1. 统一 HTTP API 与 WebSocket 协议（默认 `127.0.0.1:8788`）

由 [`src/server/app.ts`](../src/server/app.ts) 基于 **Hono** 与 `Bun.serve` 提供统一 HTTP、WebSocket 与静态产物托管服务（`webapp.enabled: true` 时随主进程启动）。

### 1.1 鉴权与安全响应头

- **统一安全响应头**：所有响应自动附加 `x-content-type-options: nosniff` 与 `referrer-policy: no-referrer`。
- **`/api/*` 与 `/ws` 鉴权**：
  - HTTP 请求通过请求头 `X-Telegram-Init-Data`（或查询参数 `?initData=`）提交 Telegram Mini App `initData`；
  - WebSocket 连接通过查询参数 `/ws?initData=...` 鉴权；
  - 网关校验 Telegram 签名和 `auth_date`，再检查 `telegram.allowedUserIds` 或 `webapp.allowedPrincipals`。原始凭证和每次续期默认有效 7 天，`webapp.initDataMaxAgeSec` 可设为 60 至 604800 秒。延长窗口也会延长泄露凭证可被使用的时间。
  - 前台页面在有效期过半后自动续期，恢复可见时再次检查。同一次启动从 `auth_date` 起最多 30 天。原始凭证过期后，业务请求还需携带 `X-Telegram-Session` 或查询参数 `tgSession`。聊天和终端连接到期时网关用关闭码 `4001` 通知客户端使用当前凭证重连。代理日志不得记录鉴权请求头和查询串。
  - 续期凭证仅存在当前页面内存。返回“登录已过期”时先保存草稿，再从 Telegram 机器人菜单重新打开。不要反复刷新旧链接。移除账号的全部白名单授权并重载网关可阻断其后续请求。
  - **代理防降级规则**：一旦请求存在 `cf-connecting-ip`、`cf-ray` 或 `x-forwarded-for` 代理请求头，`devBypass` 会被无条件拒绝（返回 `401`），仅纯本地直连 `127.0.0.1` 且显式配置 `webapp.devBypassUserId` 时才允许本地调试旁路。
- **`/webhook/notify` 鉴权**：该端点与 Mini App 共用 `127.0.0.1:8788`。必须配置非空的 `notifications.webhook.secret`（或 `TELE_BOT_WEBHOOK_SECRET`），请求头 `X-Webhook-Secret` 使用 SHA-256 恒定时间比对校验；未配置或密钥错误一律返回 `401`（不再跳过鉴权）。当开启独立 Webhook 服务（`notifications.webhook.enabled: true`）且未配置密钥时，会在启动阶段直接拒绝启动；仅启用 Mini App（包括 HTTPS Tunnel）时不会阻断启动，`/webhook/notify` 保持 `401` 关闭状态。

### 1.2 REST API 端点速查

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/health` | 公开 | 健康检查，返回 `{ ok: true, service: "tele_bot_webapp", hasDist: boolean, draining: boolean, activeTurns: number }` |
| `POST` | `/webhook/notify` | `X-Webhook-Secret` | 外部主动通知推送（校验 `sessionId` 或 `chatId` + 可选 `threadId`/`title` + `message`） |
| `GET` | `/api/route-probe` | 仅启用直连或 WebRTC 时公开 | 返回本次运行的随机 `instance`，不含会话或用户信息。禁止缓存 |
| `POST` | `/api/auth/renew` | 请求头 `X-Telegram-Init-Data` | 同源请求。原始凭证过期后必须同时带有效的 `X-Telegram-Refresh`。返回 `access`、`refresh`、`expiresInSec`、`canRenew`，禁止缓存。仅凭访问证明无法在原始凭证过期后续期 |
| `POST` | `/api/rtc/turn` | 工作台登录凭据 | 仅启用 TURN 且 Sidecar 就绪时返回本端临时凭据。禁止缓存 |
| `POST` | `/api/rtc/offer` | Telegram `initData` | 提交 SDP Offer。首次连接省略 `pcId`，ICE 重启携带原 `pcId`，仅原账号可重新协商。支持双向增量交换的客户端发送 `trickle: true`，新服务返回本轮 `gatherId` |
| `POST` | `/api/rtc/candidate` | Telegram `initData` | 当 `webapp.webrtc.enabled: true` 时向已建连的 PeerConnection 增量投递 Trickle ICE 候选。应答包含 `gatherId` 时必须原样携带 |
| `POST` | `/api/rtc/candidates` | Telegram `initData` | 使用 `pcId` 和本轮 `gatherId` 读取服务端候选快照。前端去重，`complete` 为真后停止。禁止缓存 |
| `GET` | `/api/bootstrap` | Telegram `initData` | 获取当前用户信息、工作区预设/收藏/最近常用列表（含 `homePath` 与智能默认浏览目录 `defaultBrowsePath`）、运行时列表及会话摘要 |
| `GET` | `/api/workspaces/browse` | Telegram `initData` | 只读逐级浏览工作区根下的子目录（`?path=&hidden=0\|1`，`realpath` 防逃逸 + Git 仓库识别）。`allowedRoots` 非空且至少有一个有效根时只允许浏览这些根；未配置或为空数组时允许浏览 `$HOME`（Mini App 新建会话默认通过 `defaultBrowsePath` 自动定位到 `~/projects` 等项目根目录）；已配置但全部无效时返回 `503`，不会静默回退到家目录 |
| `POST` | `/api/workspaces/pins` | Telegram `initData` | 收藏/取消收藏常用工作区目录（`{ path, pinned }`，持久化于 SQLite `user_prefs.pinned_workspaces_json`） |
| `GET` | `/api/sessions` | Telegram `initData` | 列出当前活跃会话列表 |
| `GET` | `/api/sessions/local` | Telegram `initData` | 按需只读发现本地运行时会话（`?scope=workspace\|all&workspacePath=...&runtimeId=...`，不抢占桌面端写锁） |
| `POST` | `/api/sessions/import` | Telegram `initData` | 轻导入本地会话（绑定 `acpSessionId` 并创建/复用会话，延迟到首次发消息再 `resumeSession`） |
| `POST` | `/api/sessions` | Telegram `initData` | 新建隔离会话（可选 `{ runtimeId, workspacePath, chatId }`） |
| `PATCH` | `/api/sessions/:id` | Telegram `initData` | 更新自定义标题（`customTitle`）或切换默认会话（`setActive`），同步刷新 Topic 标题 |
| `DELETE` | `/api/sessions/:id` | Telegram `initData` | 断开后台 ACP 进程、关闭 Telegram Topic 并归档会话 |
| `GET` | `/api/sessions/:id/metrics` | 会话所有者 | 只读、禁止缓存。返回 Worker 连接状态、网关排空状态、当前会话的运行状态、排队数、执行中的工具数和最近 30 次请求的计量数据，以及最近 5 条请求链路。 |
| `GET` | `/api/operations` | 登录且在运维名单内 | 本机和已配置节点的最近一小时汇总、告警、阈值及本机网关进程统计。禁用缓存，免登录访问返回 403。 |
| `GET` | `/api/operations/diagnosis?minutes=15` | 登录且在运维名单内 | 多机当前状态、问题和排查建议、本机队列与 Agent 用量。不接受免登录或采样密钥授权，不缓存。 |
| `GET` | `/api/operations/sample` | 独立 Bearer 密钥 | 仅本机最新汇总。未配置返回 404，密钥不匹配返回 401，暂无有效读数或样本超过 60 秒返回 503。 |
| `GET` | `/api/sessions/:id/state` | Telegram `initData` | 获取会话状态、能力、配置与配额。上下文占用取 `view.contextUsage.used/size`。可选的 `turnSpend.accounting` 区分整轮累计 `turn_cumulative` 和单步 `snapshot`。传 `?connect=1` 时触发重连或恢复 |
| `GET` | `/api/sessions/:id/project-config` | 会话所有者 | 只读扫描，返回 `resources`、`servers`、`warnings`、`busy`。不返回规则与技能正文、原始命令参数、环境或请求头 |
| `POST` | `/api/sessions/:id/project-config` | 会话所有者 | 使用扫描返回的服务、规则、技能、子智能体或工作流 `id` 与布尔值 `enabled` 授权或撤销，返回更新的报告。资源的 `command` 字段提供命令，按普通消息提交。忙碌、冲突或过期时返回 409。网关和 Worker 需同步升级，详见[项目配置](./PROJECT-CONFIG.md) |
| `POST` | `/api/sessions/:id/config` | Telegram `initData` | 修改 `configId/value`、`approvalMode`、`showThinking`、`showTools`、`codeMode` |
| `POST` | `/api/sessions/:id/quota/refresh` | Telegram `initData` | 刷新当前运行时配额并广播 `quota_updated` 事件 |
| `POST` | `/api/sessions/:id/reconnect` | Telegram `initData` | 强制重连当前会话的 ACP 运行时 |
| `POST` | `/api/sessions/:id/compact` | Telegram `initData` | 主动压缩当前会话上下文（可选 `{ instructions }`）。Codex 原生会话等待完成确认，最长等待 105 秒。WebRTC 连接下该请求走同源 HTTPS，超时不自动重发 |
| `POST` | `/api/sessions/:id/rewind` | Telegram `initData` | 按对话轮次回退，可选 `{ numTurns, dryRun }`。仅支持文件检查点的会话无法使用此操作 |
| `POST` | `/api/sessions/:id/fork` | Telegram `initData` | 从当前会话分叉出严格隔离的新会话/话题（可选 `{ title, upToMessageId, lastTurnId, beforeTurnId }`；能力门控） |
| `GET` | `/api/sessions/:id/goal` | Telegram `initData` | 读取 Codex 原生会话的线程目标（`thread/goal/get`） |
| `POST` | `/api/sessions/:id/goal` | Telegram `initData` | 设置或清除 Codex 原生会话的线程目标（`{ objective }` 或 `{ clear: true }`） |
| `POST` | `/api/sessions/:id/review` | Telegram `initData` | 启动 Codex 原生代码评审（`review/start`，默认审查 `uncommittedChanges`） |
| `POST` | `/api/sessions/:id/stop` | Telegram `initData` | 中断当前正在生成的回合 |
| `POST` | `/api/sessions/:id/prompt` | Telegram `initData` | 向指定会话发送新 Prompt（支持 `{ prompt?, attachmentIds?, requestId?, whenBusy?: "follow_up" \| "steer" \| "reject" }`；空闲时立即执行、忙碌时默认持久化排队 `follow_up` 或插队 `steer`（支持原生 `steer` 的运行时优先原地注入并携带解析后的图片/文件引用），返回 `202 Accepted`；`whenBusy: "reject"` 时忙碌返回 `409`；`attachmentIds` 尚未上传完成或无效时立即返回 `400`） |
| `GET` | `/api/sessions/:id/queue` | Telegram `initData` | 查询当前会话的持久化排队队列（按优先级与入队时间排序） |
| `DELETE` | `/api/sessions/:id/queue` | Telegram `initData` | 清空当前会话全部排队指令并广播 `queue_updated` |
| `DELETE` | `/api/sessions/:id/queue/:queueId` | Telegram `initData` | 撤回单条排队中的指令并广播 `queue_updated` |
| `POST` | `/api/sessions/:id/queue/:queueId/steer` | Telegram `initData` | 将指定排队指令提升为最高优先级并中断当前回合立即插队执行（会话空闲时直接启动） |
| `POST` | `/api/sessions/:id/attachments` | Telegram `initData` | `multipart/form-data` 上传图片或任意文件至工作区 `.tele_bot_uploads/`（单图 ≤15 MiB / 文件 ≤25 MiB） |
| `POST` | `/api/sessions/:id/uploads/:digest/:size/:op` | 同上，逐请求校验会话所有权 | 普通文件上限 2 GiB。路径包含整文件 SHA-256 小写十六进制和字节数。`begin` / `finish` 提交 JSON `{name}`，`part?offset=…&hash=…` 提交 1 MiB 二进制分片（尾片可更短）及分片 SHA-256，`cancel` 放弃未完成上传。回执含下一个字节位置 `offset`，确认保存后才含 `attachment`。 |
| `GET` | `/api/sessions/:id/attachments/:attachmentId` | Telegram `initData` | 按会话归属校验读取用户上传附件或 Agent 生成图片（光栅图安全内联，SVG 等强制附件下载 + `sandbox` CSP） |
| `GET` | `/api/sessions/:id/permissions` | Telegram `initData` | 查询当前会话待处理的工具权限审批列表 |
| `POST` | `/api/sessions/:id/permissions/:token` | Telegram `initData` | 在工作台内批准或拒绝待审批工具调用（`{ optionId }` 或 `{ cancel: true }`），并同步更新 Telegram 卡片 |
| `GET` | `/api/sessions/:id/auth/flow` | Telegram `initData` | 查询当前远端 CLI 登录流程（含 `authUrl`、设备码、状态与指令） |
| `GET` | `/api/sessions/:id/auth/status` | Telegram `initData` | 探测远端 CLI 登录状态与账号标签（如 `agy login --status`） |
| `POST` | `/api/sessions/:id/auth/start` | Telegram `initData` | 启动远端 OAuth/设备码/终端登录流程（可选 `{ methodId, logoutFirst }`） |
| `POST` | `/api/sessions/:id/auth/code` | Telegram `initData` | 提交浏览器获得的授权码或完整回调 URL（`{ code }`，自动提取 `code` 并校验 `state`） |
| `POST` | `/api/sessions/:id/auth/cancel` | Telegram `initData` | 取消进行中的远端登录流程 |
| `POST` | `/api/sessions/:id/logout` | Telegram `initData` | 注销远端 CLI 账号并刷新会话状态 |
| `GET` | `/api/sessions/:id/turns` | Telegram `initData` | 分页查询历史回合（`?limit=30&offset=0`） |
| `GET` | `/api/turns/:turnId` | Telegram `initData` | 获取单个回合完整正文、思考文本、工具轨迹与所属会话快照 |
| `GET` | `/api/sessions/:id/files` | Telegram `initData` | 只读列出工作区子目录（`?path=`，防逃逸校验） |
| `GET` | `/api/sessions/:id/images` | Telegram `initData` | 当前会话已完成回复中的本机图片引用，按首次出现的路径去重。仅返回元数据，不缓存，读图仍需单独鉴权 |
| `GET` | `/api/sessions/:id/file` | Telegram `initData` | 读取工作区或已引用交付文件的文本（`?path=`，拦截二进制与大文件截断） |
| `POST` | `/api/sessions/:id/file/preview` | 工作台登录凭据 | JSON 请求体提供 `path`，返回预览编号 `id` 和文件字节数 `size`，设置限于该路径的 HttpOnly Cookie |
| `GET` / `HEAD` | `/api/preview/:id` | 单文件预览 Cookie | 返回音视频、PDF 或文件元数据。支持单个字节范围，成功返回 206，范围无效返回 416。文件发生替换时需重新打开 |
| `DELETE` | `/api/preview/:id` | 单文件预览 Cookie | 关闭预览并撤销该编号 |
| `GET` | `/api/sessions/:id/file/raw` | Telegram `initData` | 追加 `&thumbnail=1` 时返回适合阅读页的位图，大图等比缩小至 720×1080 以内，超出 2400 万像素或无法解码返回 422。默认读取工作区或已引用的交付文件（`?path=`，上限 10 MB，用于 Mini App 沙箱 HTML/图片完整预览，附带 `CSP: sandbox` 与 `nosniff`） |
| `GET` | `/api/sessions/:id/git-diff` | Telegram `initData` | 读取工作区当前 Git 分支、状态行与 Diff（校验会话归属权） |
| `POST` | `/api/export/mermaid` | Telegram `initData` | 生成签名 PNG/SVG/MMD 临时下载链接，支持 `deliverToChat: true` 直发对话 |
| `POST` | `/api/export/workspace-file` | Telegram `initData` | 校验文件路径、外部交付引用与会话归属权，生成签名文件临时下载链接（<= 25 MB），支持 `deliverToChat: true` 直发 Telegram 文档 |
| `GET` | `/api/downloads/:token?part=0` | Telegram `initData` + 导出用户 | 按导出响应的 `transferPath` 读取 1 MiB 分块，从 0 开始，最后一块可短于 1 MiB。无效参数返回 400，令牌过期或不属于当前用户返回 404，超出文件范围返回 416。 |
| `GET` / `HEAD` | `/dl/:token/:fileName` | 高熵 Token | HTTPS 文件下载（RFC 5987 UTF-8 `Content-Disposition: attachment` + `CSP: sandbox`）。链接可重复使用，最长有效 5 分钟。进程重启或缓存超出 64 项、64 MiB 中任一上限时，链接可能提前失效。收到 404 后重新导出。 |
| `GET` | `/*` | 公开静态资源 | 托管 `webapp/dist/` 构建产物（SPA Fallback 至 `index.html`） |

音视频和 PDF 预览使用页面同源入口。反向代理需转发 Cookie、Set-Cookie、Range 和 Content-Range，保留 206 响应，禁止缓存或压缩预览响应。每个网关最多保留 64 个单文件授权，只保存元数据。每次成功读取后有效期延长至 30 分钟。网关重启、编号被淘汰或凭据失效时，请重新打开文件。旧版 MP4 接口 `/api/sessions/:id/file/video` 和 `/api/video/:id` 仍可用。

浏览器需允许本站 Cookie。服务端不转码，音视频能否播放取决于浏览器支持的编码。分段预览不受普通预览的 10 MiB 限制，下载和发到聊天仍使用各自的限制。部署时保留构建产物中的 PDF Worker、`assets/pdfjs-*/` 子目录，并按 JavaScript 和 WebAssembly 类型分别提供 .mjs 与 .wasm 文件。

阅读器的 `file`、`file/raw`、`file/preview` 和 `export/workspace-file` 接受工作区相对路径，也接受该会话已完成回复中引用的外部交付文件绝对路径。可用格式见 `src/shared/markdown-links.ts` 中的 `OUTPUT_EXTENSION`。本机路径按网关所在主机解释。文件移动、删除或对应回复被清理后，原链接可能失效。遇到拒绝访问，请核对会话归属、引用、目标文件和父目录的真实路径，以及 `workspaces.allowedRoots` 和 `allowCustomPaths`。使用独立 worker 时需同时更新 worker、网关和 Mini App。

> **兼容说明**：若同时开启旧版独立端口通知配置 `notifications.webhook.enabled: true`（默认 `127.0.0.1:8787`），`NotificationBus` 仍会额外监听 `GET /health` 与 `POST /notify`。常规部署推荐直接使用统一端口 `8788` 上的 `POST /webhook/notify`。
> **多白名单用户隔离**：当 `allowedUserIds` 配置多个用户时，所有会话列表、配置操作、回合详情、工作区浏览、导出直发与 WebSocket 广播均按会话 `ownerUserId` 严格隔离，跨用户访问返回 `403`。

### 1.3 WebSocket 实时事件与交互式终端协议（`/ws` & `/ws/terminal`）

1. **实时状态总线（`/ws?initData=...`）**：服务端仅推送当前已鉴权用户的 `hello`（含 `activeStreams`、`pendingPermissions` 与 `queuedPrompts`）及增量事件（[`src/shared/contracts.ts`](../src/shared/contracts.ts)）：
   - `{"type":"hello","ok":true,"activeStreams":[...],"pendingPermissions":[...],"queuedPrompts":[...]}`
   - `{"type":"turn_delta","payload":{...}}`
   - `{"type":"turn_finished","turnId":"...","sessionId":"...","turn":{...}}`
   - 队列条目可带 `status`。首次打开失败后按 2、5、15 秒等待重试（`retry_wait`）。认证暂停（`auth`）在登录重连成功后恢复。其他准备失败或重试耗尽（`failed`）保留原任务，可手动提升重试或撤回。等待重试或登录时可用 `/stop` 暂停自动恢复，任务保留供手动执行。一个 SQLite 库只运行一个调度网关。升级前备份数据库，迁移会为旧任务补上 pending 状态。
   - `{"type":"queue_updated","sessionId":"...","items":[...]}`
   - `{"type":"permission_requested","payload":{...}}`
   - `{"type":"permission_resolved","token":"...","sessionId":"...","statusText":"..."}`
   - `{"type":"session_updated","sessionId":"..."}`
   - `{"type":"quota_updated","sessionId":"..."}`

   Mini App 收到成功的 `hello` 后才显示已连接。重连时同步当前用户的活跃回合、待审批请求和队列，并刷新当前会话及断线期间结束或换轮的后台会话。

   回合计时从服务端受理请求开始。Mini App 本地刷新耗时显示，WebSocket 在回合开始、内容或状态变化、重连恢复以及回合结束时同步。重连的 `hello` 提供当前耗时，最终耗时随回合记录保存。WebSocket 探活及 Telegram 草稿保活使用各自的机制。聊天连接同时只等待一次心跳回复，回到前台可缩短等待时间。握手连续失败时自动重试间隔最长为 30 秒，网络恢复通知可触发立即重连。

2. **会话工作区交互式终端（`/ws/terminal?sessionId=...&initData=...&cols=80&rows=24`）**：
   - 基于 `Bun.Terminal` 原生 POSIX PTY 在绑定会话 `workspaceRoot` 下启动交互式登录 Shell（`SHELL -il`，可通过 `webapp.enableTerminal: false` 关闭；通过 Telegram `initData` 自动鉴权，打开终端**无需再输入密码**）。启动子进程前会剥离网关/部署密钥（`TELEGRAM_BOT_TOKEN`、`TUNNEL_TOKEN`、全部 `TELE_BOT_*` 等），同时保留 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`CURSOR_API_KEY` 等运行时密钥。切换页签保留 64 KB 回放缓冲、15 分钟无连接自动清理、归档会话立即回收。
   - 客户端消息：`input` / `resize` / `restart`；服务端消息：`ready` / `output` / `exit` / `error`。

---

## 2. 配置与环境变量覆盖优先级

配置加载逻辑位于 [`src/config/loader.ts`](../src/config/loader.ts)，严格按以下顺序合并与归一化路径：

1. **YAML 定位**：优先读取 `TELE_BOT_CONFIG` 环境变量指定的路径，未设置时读取当前工作目录下的 `config.yaml`。
2. **模板变量插值**：YAML 字符串值支持 `${VAR}` 与 `${VAR:-default}` 语法自动展开环境变量。
3. **强制环境变量覆盖**：以下变量只要非空即直接覆盖 YAML 同名配置：
   - `TELEGRAM_BOT_TOKEN` -> `telegram.botToken`
   - `ALLOWED_USER_IDS`（逗号分隔数字）-> `telegram.allowedUserIds`
   - `TELE_BOT_DEFAULT_WORKSPACE` -> `workspaces.defaultWorkspace`
   - `TELE_BOT_WEBAPP_URL` -> `webapp.publicUrl`
   - `TELE_BOT_WEBHOOK_SECRET` -> `notifications.webhook.secret`
   - `TELE_BOT_RUNTIME_HOST_MODE` -> `runtimeHost.mode`（`in_process` 默认单进程 / `worker_socket` 独立 ACP Worker 守护模式）
   - `TELE_BOT_WORKER_SOCKET` -> `runtimeHost.socketPath`（默认 `${session.dataDir}/acp-worker.sock`）
4. **路径归一化**：`workspaces.defaultWorkspace`、`workspaces.presets.*`、`workspaces.allowedRoots`、`session.dataDir` 与 `runtimes.overrides.*.resources.directory` 会自动展开 `~` 并解析为绝对路径。
5. **`allowedRoots` 与自定义路径**：`allowCustomPaths: false` 时只能使用预设工作区。`allowedRoots` 非空时，自定义路径必须落在至少一个真实存在且经 `realpath` 解析的根之内（阻止白名单根下的外逃 symlink）；已配置但根全部无效时绑定失败。未配置 `allowedRoots` 时不施加根目录限制。预设路径仍可作为显式配置例外，但会保存为 `realpath` 后的绝对路径。
6. **有意默认的审批策略**：`session.defaultApprovalMode` 默认为 `auto_all`，写文件与执行命令等工具调用会自动放行。这是面向个人本机网关、且依赖 `telegram.allowedUserIds` 白名单的设计；同一会话可通过 `/approval` 或 Mini App 改为 `auto_readonly` / `ask`。遇到提问、交互确认、安全警告或 `nonAutoApprovable` 标记时，所有策略都要求人工处理。若审批处理器缺失或报错，系统取消或拒绝该请求。

---

### 2.1 控制台运行概览

会话所有者可以在「控制 → 运行概览」查看当前会话的统计，展开后可看最近 5 次请求的结果和结束时间。面板打开时自动刷新，执行中每 5 秒一次，其他时间每 15 秒一次。

网关使用现有 SQLite 数据库的 `session_metrics` 表。本机保留最近有请求结束的 128 个会话，每个会话最多 30 次执行。重启后记录仍可用。归档会话会清除对应指标，迟到的结束事件不会重新写入。表中只保存会话关联、结束时间、结果和数值，不记录用户输入、生成正文、路径、工具名称或命令。无需新增环境变量或运维服务，网关不向外部平台发送指标。

- 每次从网关开始执行的请求单独计数，包含打开会话和准备附件的耗时，排队等待不计入。重试会产生新样本。没有最终记录时标为未确认，不推断是否执行成功。跨网关恢复的回合不补记。Worker 连接状态只表示套接字握手状态。
- 首字时间截至网关首次观察到回复正文，不含前端渲染时间。只有提供正文的样本参与首字统计。P95 取排序后的第 `ceil(0.95 × 样本数)` 个值，样本少时接近最大值。工具耗时只统计有开始和结束时间的实际调用，并发执行的耗时可能重叠。

### 2.2 多机运维与告警

默认关闭。在监控端的 `config.yaml` 顶层加入以下配置，将示例 ID 替换为已获 WebApp 访问权限的运维人员。重新加载网关并重新打开 Mini App 后，在「控制 → 运维」查看。没有选中会话时也能打开。普通用户仍可查看自己会话的运行概览。

```yaml
operations:
  name: Main
  principals: ["telegram:123456789"]
  thresholds: { cpu: 90, memory: 90 }
```

**接入远端。** 每台被监控的网关用 `openssl rand -hex 32` 单独生成密钥，通过受保护的环境变量分别提供给两端。在被监控端配置以下内容即可提供只读采样。

```yaml
operations:
  readKey: "${TELE_BOT_OPS_READ_KEY}"
```

在监控端现有的 `operations` 下加入 `peers`，让 `TELE_BOT_OPS_R1_KEY` 与远端密钥一致。两端分别重新加载。密钥不放入 URL、浏览器或版本库。仅填写受信任的 HTTPS 源，允许本机回环 HTTP 用于本地测试或本机隧道。每个节点使用唯一显示名，最多添加 8 个远端。远端请求不跟随跳转，超时为 3.5 秒。

```yaml
  peers:
    - name: R1
      origin: https://r1.example.com
      key: "${TELE_BOT_OPS_R1_KEY}"
```

- 网关每 30 秒采样一次，监控端用自己的时间记录读取结果。CPU 为各核累计时间差换算的占用率，首次采样显示空值。内存优先使用 Linux 的 `MemAvailable`，缺失时按空闲内存估算。RSS 只统计当前网关进程。执行和排队数为网关总数，排队数排除已领取项。
- 数据保存在监控端本地 SQLite。每个节点最多保留最近一小时的 120 条记录。图表遇到采样失败时留空。读取被拒绝时检查两端密钥，采样格式异常时检查代理和网关版本。
- 默认 CPU 或内存连续 3 次达到 90% 触发告警，采样失败或 Worker 未连接连续 2 次触发。有效正常读数标记恢复，缺测不会标记恢复。触发和恢复时间根据当前一小时窗口和当前阈值计算。只在控制台显示，不发送聊天通知。

#### 只读巡检

在配置了 `operations.principals` 的监控机上，使用能读取该实例配置和 SQLite 的系统账号运行。多实例时通过原有 `TELE_BOT_CONFIG` 选择配置。命令只读本地数据，不发起网络请求、调用模型、重启服务或重试任务。

```bash
bun run --silent ops:doctor --issues-only
bun run --silent ops:doctor --minutes 15
```

- 两种调用都输出单行 JSON。第一种健康时仅返回 `{"status":"ok"}`，有异常时附带窗口和 `issues`。退出码 0 表示正常，1 表示发现异常或状态未知，2 表示参数、配置或数据库不可用。错误写到标准错误。
- 第二种与管理员接口共用结果。`nodes` 是各节点最新快照，`local.queue` 是本机当前队列。缺少样本、时间倒退或采样超过 60 秒时标记 `stale`，不沿用过期数值。全部问题均为采样过期时状态为 `unknown`。持续采样失败、Worker 持续未连接，或受监控的本机服务失败、停止、暂停、健康检查未通过、证书无效或过期、磁盘空间严重不足时为 `critical`，其余异常为 `warning`。问题的 `since` 是首次观测时间戳，单位为毫秒。队列按认证、附件、打开会话及其他失败分类，排除主动停止，重试到期超过 60 秒才提示。
- `minutes` 取整数 1 到 60，默认 15，仅限定本机已结束的 Agent 执行统计。节点告警沿用一小时采样窗口。先看 `local.usage.runs`、`tokenReports` 和 `costReports` 判断上报覆盖范围。`reportedUsd` 和 `failedUsd` 分别是已上报的总费用及其中执行失败的部分。缺失金额为 `null`。没有推算单价，也不含远端节点、未上报或升级前的历史费用。归档会清除对应记录。
- 网关和独立 Worker 都需升级后才能完整记录新执行。旧库没有用量表时 CLI 返回 `local.usage: null`，不会自动迁移。只配置采样密钥的远端不会开启用量记录。

#### 通过 MCP 巡检

在监控端配置文件的现有 `operations` 下按需加入 `mcp` 和 `services`。保留原有管理员名单、节点与阈值。二者相互独立，默认都不启用。

```yaml
operations:
  principals: ["telegram:123456789"]
  mcp: true
  services:
    - name: Billing
      url: https://billing.example.com/health
    - { name: Gateway, kind: systemd, unit: tele-bot.service, scope: user }
    - { name: Worker, kind: systemd, unit: tele-bot-worker.service, scope: user }
    - { name: Cache, kind: docker, container: cache }
```

**聊天内使用**。启用 `operations.mcp` 后，重新加载网关。如果使用独立 Worker，等任务结束后同步更新并重启 Worker。重新建立 Agent 连接时会挂载 `tele_bot_ops`，无需在项目 MCP 列表中手动配置。更改管理员名单或关闭工具时也要同步两端。仅运维名单中本人拥有的 Telegram 私聊可用。群聊、已归档会话和对应开发免登录身份不可用。每次读取会重新检查当前进程的运维配置与数据库中的会话归属。运行时需要支持 HTTP MCP。

**跨项目巡检**。在任意工作区的管理员私聊里，可以问“检查一下设备状态”或“看看 R1 的内存占用”。运行时从普通消息和原生插队的首个文本块中识别中英文巡检关键词及节点、服务的显示名，提示 Agent 优先读取监控缓存。只匹配前 1024 个字符，可能漏掉或误判。提示不写入 tele_bot 的用户消息历史，不修改项目文件或斜杠命令。实际工具选择由 Agent 决定。缓存过期或覆盖不足时，按授权补充只读检查，不能绕过访问拒绝。

**排查调用情况**。每次连接在本机 `event_log` 按会话记录以下阶段，每种至多一次。只记录固定状态，不记录提示词、参数、凭据和诊断结果。

| 事件 | 含义 |
| --- | --- |
| `ops_mcp:attached` | 已传入描述符。摘要为 `accepted` 时运行时确认接收，`unconfirmed` 时未提供回执 |
| `ops_mcp:rejected` | 描述符未保留或运行时明确未接收，停用该连接的巡检提示 |
| `ops_mcp:listed` | 客户端请求了工具列表，无法据此确认模型实际使用 |
| `ops_mcp:called` | 首次成功读取监控缓存，重复调用不累计 |

**本机其他客户端**。以下为支持 `mcpServers` 和 `cwd` 的客户端示例。将工作目录换成监控端仓库绝对路径，必要时指定 Bun 绝对路径。多实例可传入 `TELE_BOT_CONFIG` 选择配置。

```json
{
  "mcpServers": {
    "tele_bot_ops": {
      "command": "bun",
      "args": ["run", "--silent", "ops:mcp"],
      "cwd": "/absolute/path/to/tele_bot"
    }
  }
}
```

本机 stdio 和 `ops:doctor` 使用本地系统账号的文件权限，要求实例已配置运维名单，独立于聊天开关。只给受信任的本机运维客户端配置，勿放进多人共享的项目或通用 Agent MCP 列表。标准输出仅传输 MCP 消息。无需新增公网端口。

两个入口都提供只读工具 `tele_ops_check`。使用 `{}` 只看异常，健康时正文为 `{"status":"ok"}`。传 `{"detail":true,"minutes":15}` 查看详细快照，字段与诊断接口一致。时间窗口仅用于本机 Agent 用量。工具不接受 URL、凭据、命令或会话 ID。

重复巡检时从异常简报中取出 `fingerprint`，下次传 `{"previous":"上次返回的16位指纹"}` 或运行 `bun run --silent ops:doctor --previous "$fingerprint"`。相同异常只返回状态、指纹和 `unchanged: true`，CLI 仍以 1 退出。它比较两次查询的异常集合，不记录期间发生过的短暂变化。调用者自行保存指纹，恢复正常后清空。省略指纹或使用详细模式可以随时重新查看。

#### 服务采集

`operations.services` 合计最多配置 8 项。显示名需与节点和其他服务区分，建议使用不含敏感信息的别名。只配置实际存在且预期持续运行的服务。未使用独立 Worker 时省略示例中的 Worker。网关每 30 秒采集一次，MCP、CLI 和诊断接口共用缓存。变更目标后等待下一次成功采样。

以下条目可按需放进已有的 `operations.services`，路径和域名请按实际部署填写。

```yaml
- name: Edge
  kind: tls
  origin: https://agent.example.com
  managedBy: cloudflare
  warnDays: 2
- { name: Storage, kind: disk, path: /var/lib, warnPercent: 90 }
- { name: GatewayDB, kind: sqlite, path: /var/lib/tele_bot/tele_bot.sqlite }
- { name: Redis, kind: redis, port: 6379 }
```

- **Cloudflare 证书**。使用用户实际访问的 HTTPS 域名，不能包含路径、查询参数或凭据。探针在监控机发起带 SNI 的 TLS 握手，验证域名、有效期与信任链，记录到期时间 `expiresAt`（毫秒）。成功后复用 15 分钟，失败在下一轮重试。过期或无效触发严重告警，网络不可达单独提示。无需 API 令牌，也不会更换证书或检查后台续期任务。这里只能观察该监控机连接到的入口。
- **提醒阈值**。参考 [Cloudflare 自动续期说明](https://developers.cloudflare.com/ssl/reference/certificate-validity-periods/)，本项目对 `managedBy: cloudflare` 默认提前 2 天提醒，自管证书默认提前 14 天。`warnDays` 可设 1 到 90 的整数。该选项由运维人员声明，不识别证书颁发机构。建议同时配置 HTTP 健康检查。Cloudflare 返回 [525](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-525/) 时检查回源握手，返回 [526](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-526/) 时核对源站证书。
- **磁盘**。使用本机绝对路径。按文件系统已用块和普通用户可用块计算占用率，默认达到 90% 提醒。达到告警阈值且占用率达 98%，或可用空间不足 1 MiB 时标记严重。
- **SQLite**。以只读方式打开配置的本机普通文件，读取页数和页大小估算主库逻辑大小，不读取业务行。结果不含 WAL，也不能证明数据完整性或写入可用性。
- **Redis**。只向本机 `127.0.0.1` 的配置端口发送匿名 `PING`，默认端口为 6379。要求认证时返回 `redis_auth`，不读取任何键或发送密码。
- **systemd** 使用 `kind: systemd` 和规范的 `.service` 单元名。`scope` 默认为 `user`，系统服务显式填写 `system`。网关用 `/usr/bin/systemctl show` 批量读取状态及 `NRestarts`，每个作用域最多一次。用户级查询使用网关账号的用户总线。运行状态反映 systemd 的激活状态。
- **Docker** 使用 `kind: docker` 和容器全名。网关通过 `/usr/bin/docker container inspect` 一次查询本机 `/var/run/docker.sock`，只取容器名用于匹配、运行状态、健康状态和重启计数。没有配置容器健康检查时，`running` 只说明容器正在运行。采集器使用现有账号权限，不调整套接字授权。
- **判读结果**。本机状态异常在 `service_state` 中返回。目标不存在或名称不匹配时先核对配置。遇到 `service_probe` 时，`denied` 表示权限不足，`timeout` 表示超时，`unavailable` 表示命令或管理器不可用，`invalid` 表示无法识别结果。采集失败时业务状态未知。重启次数是底层返回的计数，可能随服务管理器重置或容器重建而变化。每批命令限时 3.5 秒。不会自动重启服务，也不会通过远端节点采样接口执行命令。
- **HTTP** 省略 `kind` 或填写 `http`。仅使用可信、无副作用的健康接口，支持 HTTPS 或回环 HTTP，禁止凭据、查询串和片段。监控端每 30 秒并发 GET，超时 3.5 秒，不带采样密钥，不跟随重定向。仅 2xx 判定正常，不解析正文。HTTP 异常显示状态码，网络失败、缺测或超过 60 秒未更新分别提示。最新结果供 CLI、诊断 API 和 MCP 复用。没有配置的系统不会被访问。返回 200 但正文报告故障的系统需先提供能反映状态的接口。

### 2.3 请求链路和网关统计

在「控制 → 运行概览 → 展开指标」查看请求链路，用「较早」和「较新」切换。会话所有者通过原有 `GET /api/sessions/:id/metrics` 的 `traces` 字段读取。每个阶段包含随机标识、父阶段标识、固定名称、开始时间、耗时和结果。单条链路中的 Agent 工具、Pi 沙箱和 MCP 代理合计最多记录 32 次，超限标记为 `truncated`。

- 网关总耗时从入队或直接执行开始，覆盖会话打开、准备、运行和投递。重试按执行尝试分开记录，队列等待从原始入队时刻计算。上方会话统计仍从开始执行计时。
- Worker 接收确认记录发出请求到收到启动结果的时间，可能与 Worker 执行重叠。Agent 首字阶段从实际调用 Agent 开始，未观察到正文时显示空值。调用的并发时间不可相加。
- `@earendil-works/pi-telemetry` 用于 Pi Code Mode 沙箱和经项目代理或 Code Mode 代理执行的 MCP 调用，代理耗时包含并发限制器的等待。Agent 自行直连的工具只显示其通过 ACP 上报的活动。没有安装全局 Pi 扩展。
- 由网关和 Worker 通过 OpenTelemetry 跟踪，保存在本机 SQLite 的 `turn_traces` 表中。最多保留最近 128 个会话，每个会话 5 条。归档会清除该会话记录。升级需要两端安装锁定依赖，空闲时更新 Worker。单侧升级或进程中断可能只显示部分阶段。网关恢复时不重算历史执行。
- 「控制 → 运维」本机节点的 `telemetry` 显示网关启动以来已结束的执行次数、失败次数、平均总耗时。停止计入执行次数，未确认的交接不计入统计。进程重启后重新累计。远端采样接口不提供会话链路或此进程统计。
- 没有配置远程 OTLP 发送器，无需额外监控服务。链路不保存提示词、答复、工具名称、参数、代码、路径或错误原文。写入链路失败时仍正常处理会话。

---

## 3. 公网接入 Mini App（三种自配隧道方案）

`tele_bot` 仅监听本机回环地址 `127.0.0.1:8788`，代码仓库本身**不绑定任何特定服务器或域名**。任何人克隆代码后，都可以按自己手里是否有公网 VPS，选择以下任意一种方案为 Mini App 提供 HTTPS 入口：

| 方案 | 是否需要 VPS | 原理与特点 | 适用场景 |
| :--- | :---: | :--- | :--- |
| **方案 1：Cloudflare Tunnel（零 VPS）** | 否 | `cloudflared` 主动出站连 Cloudflare Edge | 零服务器、最省心；免费版受限于 CF 单请求 100 MB 上传及 QUIC 国际线路波动 |
| **方案 2：自建 `frp` + Caddy 动静分离（推荐）** | 是 | `frps` + Caddy 跑在自备 VPS；静态前端由 Caddy 本地预压缩直出，`/api*`、`/ws*` 经 `frp` 回源 | 多节点机器独立直连、大附件上传稳定、静态资源零回源且可随时迁移到任意美国/亚洲 VPS |
| **方案 3：SSH 反向隧道 + Caddy（零新组件）** | 是 | 本机用 `ssh -NT -R` 将 VPS 回环端口反代到本机 `127.0.0.1:8788` | 已有 Linux VPS 与 SSH 密钥，不想额外安装 `frp` 二进制 |

---

### 方案 1：零 VPS — Cloudflare Tunnel

适合没有公网 VPS 的场景，通过 Cloudflare 免费提供的 `cloudflared` 主动发起出站加密隧道（无需路由器/防火墙放行入站端口）：

#### 方式 A（推荐）：Cloudflare 远程托管 Token + `systemd --user`

适合在 Cloudflare Dashboard（Zero Trust -> Networks -> Tunnels）或通过 Cloudflare MCP 管理 Ingress 路由，本机只需保存一个 Token 文件并运行守护进程：

1. 在 Cloudflare 创建 Tunnel，并配置两条公开主机名/Ingress 规则：
   - `agent.yourdomain.com` -> `http://127.0.0.1:8788`
   - Catch-all -> `http_status:404`
   同时添加 DNS `CNAME` 记录（开启 Cloudflare Proxied 橙云）：`agent.yourdomain.com` -> `<TUNNEL_UUID>.cfargotunnel.com`。
2. 将 Tunnel Token 安全保存在本机私密环境文件中（权限务必设为 `600`）：

```bash
mkdir -p ~/.config/tele_bot
cat > ~/.config/tele_bot/cloudflared.env <<'EOF'
TUNNEL_TOKEN=<替换为你的_Cloudflare_Tunnel_Token>
EOF
chmod 600 ~/.config/tele_bot/cloudflared.env
```

3. 创建用户级守护服务 `~/.config/systemd/user/cloudflared-tele-bot.service`：

```ini
[Unit]
Description=Cloudflare Tunnel for tele_bot Mini App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/tele_bot/cloudflared.env
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate run --token ${TUNNEL_TOKEN}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

4. 启动并开启用户态开机常驻：

```bash
systemctl --user daemon-reload
systemctl --user enable --now cloudflared-tele-bot.service
# 如需注销桌面/SSH 后仍保活后台服务：
sudo loginctl enable-linger "$USER"
```

#### 方式 B：本地配置文件模式

若希望完全通过命令行和本地 YAML 管理隧道配置，可使用模板 [`deploy/cloudflared-config.example.yml`](../deploy/cloudflared-config.example.yml)：

```bash
cloudflared tunnel login
cloudflared tunnel create tele-bot-miniapp
cloudflared tunnel route dns tele-bot-miniapp agent.yourdomain.com
cp deploy/cloudflared-config.example.yml ~/.cloudflared/config.yml
# 编辑填入 <TUNNEL_UUID>、用户名与域名后运行：
cloudflared tunnel run tele-bot-miniapp
```

---

### 方案 2（有 VPS 推荐）：自建 `frp` + Caddy 动静分离边缘加速

如果你自己有一台公网 Linux VPS（例如美国/香港/日本/新加坡节点），可以用 `frp`（`frps` + `frpc`）配合 **Caddy v2** 实现**静态前端边缘直出 + 动态 API/WebSocket 回源**，完全摆脱第三方隧道的中转限制；并且配置与机器解耦，后续可随时迁往任意新 VPS：

1. **在 VPS 部署 `frps`**（参考模板 [`deploy/frps.example.toml`](../deploy/frps.example.toml)）：
   - 下载对应架构的 `frp`（如 `v0.72.0`）并将 `frps` 放到 `/usr/local/bin/frps`；
   - 将配置保存为 `/etc/frp/frps.toml`（`chmod 0600`），务必设置：
     - `proxyBindAddr = "127.0.0.1"`：强制所有映射端口只绑定 VPS 本地回环，绝不裸露给公网；
     - `allowPorts = [{ start = 18788, end = 18790 }]`：仅放行所需的回环端口白名单；
     - `transport.tls.force = true` 与强随机 `auth.token`（如 `openssl rand -hex 32`）。
   - 用 systemd 守护 `frps.service` 并放通防火墙隧道控制口（如 `17443/tcp`）与 HTTPS（`80/443`）。

2. **在每台运行 `tele_bot` 的机器部署独立 `frpc`**（参考模板 [`deploy/frpc.example.toml`](../deploy/frpc.example.toml)）：
   - 多台设备各跑一个 `frpc`，各自直连 VPS（互不依赖，某台机器关机不影响其他机器）；
   - 保存为 `~/.config/tele_bot/frpc.toml`（`chmod 0600`），配置 `serverAddr`、`auth.token`、`transport.tls.enable = true` 与 `transport.poolCount = 4`，将本地 `127.0.0.1:8788` 映射到 VPS `127.0.0.1:18788`；
   - 注册用户态服务 `~/.config/systemd/user/frpc-tele-bot.service` 并 `systemctl --user enable --now frpc-tele-bot.service`。

3. **在 VPS 配置 Caddy 动静分离**（参考模板 [`deploy/Caddyfile.edge.example`](../deploy/Caddyfile.edge.example)）：
   - **DNS 解析**：将 `agent.yourdomain.com` 的 `A` 记录指向你的 VPS IP（若直连可用灰云 `DNS Only`，也可按需套 Cloudflare 橙云并开启 `Full (strict)`）。
   - **动静分离与性能细节**：
     - 动态路径 `/api`、`/api/*`、`/ws`、`/ws/*`、`/dl/*`、`/health`、`/webhook`、`/webhook/*` 走 `reverse_proxy 127.0.0.1:18788`（开启 `flush_interval -1` 与长连接池 `keepalive 110s` / `keepalive_idle_conns 16`；Caddy 自动注入 `X-Forwarded-For`，因此 `devBypass` 依然被安全拦截）；
     - 静态前端 `webapp/dist/` 同步至 VPS 目录（如 `/srv/tele-bot-webapp/agent/`），Caddy 通过 `tls { key_type p256 }` 签发轻量 ECDSA P-256 证书，使用 `file_server { precompressed zstd br gzip }` 直接下发预压缩静态资源（支持可选离线 `zstd -19` / `gzip -9` 生成 `.zst` / `.gz` 伴生文件，零 CPU 开销），并对 `/assets/*` 设置一年强缓存、对不存在的资源返回 `404`；
     - 可选内核调优：在发送端（VPS 及运行 `tele_bot` 且内核支持 `tcp_bbr` 的 Linux 主机）开启 `net.core.default_qdisc=fq` 与 `net.ipv4.tcp_congestion_control=bbr`，可进一步减轻跨洋链路丢包抖动。

---

### 方案 3（零新增组件）：SSH 反向隧道 (`ssh -NT -R`) + Caddy

如果已有 Linux VPS 且不想在服务端/客户端额外安装 `frp`，可直接用 OpenSSH 反向端口转发搭配上述 Caddy 配置（仅复用 `22` 端口，无需新增隧道控制端口）：

```ini
# ~/.config/systemd/user/ssh-tunnel-tele-bot.service
[Unit]
Description=SSH Reverse Tunnel for tele_bot Mini App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/ssh -NT -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -R 127.0.0.1:18788:127.0.0.1:8788 your-vps-ssh-alias
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

> **提示**：三种方案任选其一就绪后，在 `.env` 中设置 `TELE_BOT_WEBAPP_URL=https://agent.yourdomain.com`（或在 `config.yaml` 中设置 `webapp.publicUrl`）并重启 `tele_bot`。当 `publicUrl` 以 `https://` 开头且 `webapp.setMenuButton: true` 时，机器人启动会自动刷新聊天左下角的 **🖥️ 工作台** 按钮。

---

<a id="easytier"></a>

### 选装 EasyTier

适用于 Linux x64、ARM64。普通安装、启动、部署和 CI 均不下载 EasyTier。已有网络直接从第 3 步开始。新建网络先参考[官方组网说明](https://easytier.rs/guide/network/decentralized-networking.html)准备一个可访问的可信对等节点。

**1. 按需安装程序**

```bash
bun run easytier:install --dry-run
bun run easytier:install
bun run easytier:status
```

安装工具用 curl 和 unzip 提取[官方 v2.7.2](https://github.com/EasyTier/EasyTier/releases/tag/v2.7.2) 的 `easytier-core` 和 `easytier-cli`，校验压缩包及两个程序的 SHA-256，再原子发布到 `~/.local/share/tele_bot/easytier/v2.7.2`。重复运行会先校验已有版本。离线安装可加 `--archive /path/to/release.zip`。自定义安装目录可加 `--dir /absolute/path`，检查时传相同目录。安装不会启动进程、修改系统路由或读取 VPN 密钥。

**2. 可选的 Linux 独立服务**

每台主机运行一份即可，同一 R1 上的两个工作台可共用一个 EasyTier 节点。以下是首次配置示例。先检查是否有已运行的 EasyTier 服务、已占用的端口或重叠网段。模板需要 `/dev/net/tun` 和创建虚拟网卡所需的 `CAP_NET_ADMIN`，只授予独立服务。把网络密钥保存在专用文件，勿写入项目的 .env、config.yaml 或浏览器。

```bash
bin="$HOME/.local/share/tele_bot/easytier/v2.7.2"
sudo install -d -m 755 /opt/tele-bot/easytier
sudo install -m 755 "$bin/easytier-core" "$bin/easytier-cli" /opt/tele-bot/easytier/
sudo test -d /etc/tele-bot || sudo install -d -m 700 /etc/tele-bot
sudo test -e /etc/tele-bot/easytier.env || sudo install -m 600 deploy/easytier.env.example /etc/tele-bot/easytier.env
sudoedit /etc/tele-bot/easytier.env
sudo install -m 644 deploy/tele-bot-easytier.service.example /etc/systemd/system/tele-bot-easytier.service
sudo systemctl daemon-reload
sudo systemctl enable --now tele-bot-easytier.service
/opt/tele-bot/easytier/easytier-cli peer
```

在编辑器内填写私有网络名、网络密钥、节点独有的虚拟 IPv4 和可信对等节点地址。模板主动连接已知节点，不开放入站组网监听，管理端口仅绑定本机。按需限制虚拟网卡访问范围，不向整个虚拟网开放无关服务。手机也要加入同一网络或已有可达路由。Android 同一用户配置通常只能启用一个 VPN 服务，留意与 Tailscale 的切换。

**3. 开放独立 HTTPS 入口**

复用 [Caddy 模板](../deploy/Caddyfile.lan.example)，把 bind 地址换为本机 EasyTier 虚拟 IP，域名通过内网 DNS 解析到该地址。使用手机信任的证书。反代到对应工作台的回环端口，保留 API、两个 WebSocket 和下载路径。多个实例使用各自的域名或端口。不要把 HTTP、EasyTier 管理端口或组网节点的 TCP 地址填入工作台。

```yaml
webapp:
  publicUrl: "https://agent.example.com"
  directOrigins:
    easytier: "https://workbench-mesh.example.com:18443"
```

将这项合并进原有配置，保留其他线路。也可按配置模板引用 `TELE_BOT_EASYTIER_ORIGIN`。重载网关后重新打开工作台，点网络菜单检查 EasyTier 的延迟，手动选择后检查「当前」标记。未配置时不展示、不探测。探测失败或实例不匹配时不向该线路发送登录凭证。工作台显示所选 HTTPS 线路，底层是否经过中继用 EasyTier CLI 确认。

**停用**。先在工作台选公网入口，删除单独的 `easytier` 配置项，若 `directOrigins` 为空则删除整个映射，然后重载网关。仅对独占的示例服务执行 `sudo systemctl disable --now tele-bot-easytier.service`。已有的共享网络不需要停机。

<a id="direct-routes"></a>

### 可选直连与自动回退

保留当前 Telegram 菜单、FRP 和 `webapp.publicUrl`。页面和 `/api/bootstrap` 仍需公网入口可用。先配置一条直连即可。EasyTier 的安装和服务配置见[选装指南](#easytier)。不要将 Bun 监听地址改为 `0.0.0.0`，不要启用开发旁路。

1. **Tailscale**。检查 `tailscale serve status` 及端口占用，使用 `tailscale serve --bg --https=443 http://127.0.0.1:8788`，仅限 Tailnet。首次可能需要管理员启用 [Serve 和 HTTPS](https://tailscale.com/docs/features/tailscale-serve)。证书透明度日志会公开完整节点域名。不要启用 Funnel。限制 Tailnet 中允许访问此服务的设备。复制 Serve 输出的 HTTPS 源，去掉路径。手机须能经 Tailscale 访问该源，未接入的手机仍可用原入口。
2. **局域网**。可按 [Caddy 模板](../deploy/Caddyfile.lan.example) 替换局域网 IP、域名和可信证书。将域名在内网解析到主机 LAN 地址，限制端口仅供内网访问。确保手机代理对该域名走本地解析和直连。WebView 可能要求本地网络权限，拒绝则保留公网。不要使用裸 HTTP、自签且未受信任的证书，或把凭据发往第三方代理。
3. 在原有 `config.yaml` 的 `webapp` 中加入以下子项，删除未使用的线路。也可按示例文件通过 YAML 占位符引用 `TELE_BOT_TAILSCALE_ORIGIN`、`TELE_BOT_EASYTIER_ORIGIN`、`TELE_BOT_LAN_ORIGIN`，单独设置变量不会生效。

   ```yaml
   webapp:
     publicUrl: "https://agent.example.com"
     directOrigins:
       tailscale: "https://host.tailnet-name.ts.net"
       easytier: "https://workbench-mesh.example.com:18443"
       lan: "https://workbench-lan.example.com:18443"
   ```

4. 按下节流程同步前后端。所有源均须使用互不相同、无路径的规范 HTTPS 地址，直连源必须由你控制，保留原始 Origin、OPTIONS 和 WebSocket 升级，代理日志避免记录含 `initData` 的查询串。只有 `publicUrl` 的 Origin 获准访问跨域 API。浏览器对两个 WebSocket 也执行来源检查。业务请求仍由后端执行原来的身份和所有权校验。
5. 在访问设备确认公网和直连源的 `/api/route-probe` 返回相同 `instance`。打开工作台，点顶部网络按钮测速或指定首选线路。显示值是预热后的一次网关请求往返耗时。用 `tailscale ping <设备名>` 区分点对点和中继。切换 Wi-Fi 或断开 Tailscale，确认回退和实时事件恢复。Telegram 系统下载只能使用 HTTPS。若要使用局域网、Tailscale 或 EasyTier 下载，请同时转发 `/dl/*` 并保留 HEAD 响应中的 `X-Download-Size`。客户端只在已确认同实例的 HTTPS 路线上检查，检查不可用时采用公网入口。下载回执只表示用户接受，并不证明文件已保存。

媒体传输独立统计过去一分钟的最近有效吞吐样本和失败记录。自动模式优先使用健康的局域网。若两条非局域网线路均有样本，速度相差超过 35% 时优先较快线路。中断、网关 502/503/504 或分块不完整时只重试读取。取消、权限错误和其他业务错误不会跨线路重放。若 Tailscale 显示在线但不可达，先核对系统 DNS 返回值与 MagicDNS 节点地址、证书域名、Serve 监听和反向代理目标。

前台每分钟及恢复可见、网络变化时探测，单条线路限时 2.5 秒。自动模式要求延迟至少改善 8 ms 且达到 20% 才换掉健康线路。直连发生传输故障时回到原入口，故障线路暂停自动探测 90 秒，可手动重测。提交消息、终端输入、审批或普通附件上传若中断，请先检查结果，客户端不会跨线路重放。分片上传会先查询已确认的位置。偏好仅本页面有效。

回滚时先选“公网入口”，删除 `directOrigins` 并重载，重新打开工作台。仅在此映射为本次独占创建时执行 `tailscale serve --https=443 off`，避免影响其他服务。

### 3.5 可选 WebRTC P2P 直连 Sidecar（`webapp.webrtc`）

对于未部署 Tailscale 客户端的移动设备（如 iPad / iPhone、常开兼容 IPv6 的代理或普通锥型 NAT Wi-Fi），可启用仓库内置的 Go `pion/webrtc` Sidecar：

1. 构建二进制产物：`bun run webrtc:build`（输出到 `sidecars/webrtc-relay/bin/tele-bot-webrtc-relay`，已忽略入库）。
2. 在 `config.yaml` 的 `webapp:` 下启用：
   ```yaml
   webapp:
     webrtc:
       enabled: true
   ```
3. 重启 `tele-bot.service` 后，网关会自动在 `127.0.0.1:18990` 拉起并托管该 Sidecar（使用独立随机 `RTC_INTERNAL_SECRET` 鉴权信令）；自动模式优先局域网，其余线路按延迟与切换阈值选择。
4. **代理兼容说明**：当宿主机启用 Clash Fake-IP 时，Sidecar 会自动通过公共 DoH 回退解析 STUN 域名以绕过虚拟网卡黑洞；移动端启用支持 IPv6 TUN 的代理（如 FlClash / Clash Mi）后可在 5G 蜂窝网络下直接完成 IPv6 P2P 打洞，若无法打洞则回退到可用线路。
5. WebRTC 断线时先切换线路。自动优选或指定 WebRTC 时，前台按 2、4、8、16、30 秒的间隔重试，最长间隔 30 秒，另计测速和握手时间。恢复网络或回到前台会重新探测。浏览器报告离线时，若聊天 WebSocket 仍然在线，前台到期重试继续执行。局域网可用时自动模式优先局域网。重连不会重发终端输入或写请求。

6. 前台使用 WebRTC 时每 10 秒检查一次心跳。一次超时后立即复核，两次均超时才按心跳故障回退。ICE 处于 `disconnected` 持续 2 秒后尝试在原连接重启 ICE。明确关闭或重启失败时回退。点顶部网络状态可查看最近心跳、最近事件、重连次数和下次重试时间。
7. 保留公网 HTTPS 入口。首次加载、`/api/bootstrap`、`/api/rtc/*` 信令和回退仍需要它。普通小附件上传使用 HTTP。大文件分片优先使用当前线路。WebRTC 上传通道未就绪时使用 HTTPS。上传线路故障后，客户端会将该直连线路暂停用于上传 30 秒，保留健康的聊天连接。网络菜单里的心跳代表最近一次往返时间，上传速度以文件进度栏为准。反向代理须允许至少 1 MiB 的请求体。更新 ICE 协议时先执行 `bun run webrtc:build` 并重载网关，再发布新前端。

#### 可选 TURN 中继

公网 HTTPS 入口仍负责首次加载、信令和故障回退。默认不启用 TURN。如果两端经常无法直接通信，可接入自己的 [coturn 服务](https://github.com/coturn/coturn/blob/master/README.turnserver)。启用后，ICE 会同时收集中继和直连候选，连接可能消耗中继服务器的带宽。

1. 在 coturn 启用 `use-auth-secret`，设置 `static-auth-secret`，保持服务器和网关时钟同步。配置需要的监听端口、证书、中继端口范围、访问限制和带宽配额。
2. 将同一共享密钥放入网关环境变量 `TELE_BOT_TURN_SECRET`。关闭开发免登录。选用实际部署的端点，合并到原有的 `webapp.webrtc` 配置中。

```yaml
webapp:
  webrtc:
    enabled: true
    turn:
      ttlSeconds: 3600
      urls:
        - "turn:relay.example.com:3478?transport=udp"
        - "turn:relay.example.com:3478?transport=tcp"
        - "turns:relay.example.com:443?transport=tcp"
```

3. 先更新 Go Sidecar 和网关，再更新工作台。网关为浏览器和 Go 分别签发临时凭据，默认有效期 1 小时，可配置 300 到 86400 秒。重新建连时获取新凭据。凭据即将过期时，ICE 重启会走回退和重新建连流程。移除 `turn` 配置即可停用。
4. 打开顶部「网络连接」，查看「WebRTC 诊断」。所选候选对中任意一端为 `relay` 就会显示「TURN 中继」。是否正在使用 WebRTC 以线路列表的「当前」标记为准。点「展开详情」查看候选对和流量，每 3 秒刷新一次。收发字节属于当前候选对，切换后可能重新计数。收起详情后停止定时刷新诊断数据，线路心跳照常运行。重新打开网络面板时详情默认收起。

#### 如何判断 WebRTC 路径

顶部显示当前选中的线路。局域网 HTTPS 入口由 `webapp.directOrigins.lan` 配置，WebRTC 的「局域网直连」无需配置该入口。即使当前选了其他线路，也可能存在备用的 WebRTC 连接，诊断徽标只描述该连接。

- 「局域网直连」表示当前选中的对端地址落在网关物理网卡的同一网段内。匹配使用真实 IPv4 或 IPv6 掩码，不按延迟判断。
- 「公网 P2P」表示同网段以外的公网对端地址。地址不能证明完整路由，VPN、代理和路由器的 NAT 回环都可能影响实际路径。
- 「TURN 中继」优先于直连判断。跨网段私有地址、虚拟接口、无法确认物理网卡或旧版中继的连接，仅能确认直连时显示「P2P 直连」，缺少证据时显示「路径待确认」。
- 先更新 Go 中继再发布前端。新旧心跳兼容，分类不参与选路。当前仅 Linux 通过系统设备信息识别物理网卡。

#### 线路质量和超时

**排查 WebRTC 握手超时**。在手机上打开「网络连接 → WebRTC 诊断 → 展开详情」，查看「连接记录」。页面按时间倒序展示近 15 分钟最多 64 条事件。点「复制诊断」可按发生顺序复制带 UTC 时间的记录、版本、当前线路、网关测速与建连和心跳计数。刷新页面或重新配置网关后记录清空。诊断不会自动上传。复制前无需手动删除登录信息，记录不包含地址、SDP、请求头、用户标识和聊天内容。

在相应网关查看同一时段的信令处理记录。主站和 R1-1 使用 `tele-bot.service`，R1-2 使用 `tele-bot-r1-2.service`。

```bash
journalctl --user -u tele-bot.service --since "15 minutes ago" --utc --no-pager | grep -F '[rtc.signal]'
```

网关为已认证的 `offer` 请求和其他 ≥ 1000 毫秒或失败的信令请求记录阶段、HTTP 状态和网关处理毫秒数。网关耗时只覆盖认证之后的处理。手机上对应的请求耗时还包含网络往返和入口代理。网关快速返回 200 只能证明信令已处理，直连是否成功需查看手机的握手与路径记录。没有日志也可能是请求未通过认证或日志已轮换。

工作台按网关在内存中保存近 15 分钟每条线路最多 12 个样本。重新加载、网关实例更换、浏览器报告网络类型切换或重新上线后重新学习。浏览器可能无法区分同类型的两个网络。记录中不含地址、凭据或网络名称。

- 自动模式优先可达的局域网。其余线路在至少 3 次测量后参考近期失败比例和延迟波动，最多增加 100 毫秒的选路代价。显示的延迟仍为实测值。历史记录不会让本轮不可达的线路重新可用，也不会改变手动选择。
- 公网入口、局域网、Tailscale、EasyTier 与 WebRTC 在各自的线路上连续请求两次 `GET /api/route-probe`。两次均需匹配当前网关实例，第一次预热，第二次从发起请求计时到响应解析完成。WebRTC 通过数据通道访问同一接口。测速不携带登录凭证，不借用其他线路重试。顶部和列表显示相同口径的耗时，诊断里的 ICE 往返延迟和应用心跳单独显示。
- 当 WebRTC 和组网线路都优于公网入口时，组网线路需要比 WebRTC 快超过 15 毫秒且超过自身得分的 35% 才会优先入选。若当前线路仍可用，常规切换还要求改善至少 8 毫秒且达到当前得分的 20%。因此「当前」可能并非列表中数字最低的线路。
- 线路双次探测初始 2.5 秒，自动调整到 1.2–5 秒。心跳初始 2.5 秒，调整到 1.5–5 秒，复核至少给 2.5 秒。WebRTC 首次协商初始 12 秒，连续成功后可缩至 6 秒，超时后下一次放宽至 20 秒。启用 TURN、手动测速、恢复前台或重启 ICE 时至少给 12 秒。获取 TURN 凭据和随后的应用心跳另计。
- 直连握手需要经过公网入口交换信令。后续候选地址请求最多尝试三次，单次上限依次为 2.5、5、10 秒，所有尝试共用本次握手的总时限。握手超时的提示会标明正在等待信令应答、对端地址、路径连通或数据通道打开。若已建连后提示「WebRTC 网关测速失败」，再排查数据通道到网关的 HTTP 转发和实例匹配。
- 使用 WebRTC 时，第一次心跳超时会在复核期间尝试预热同源公网入口。预热只发一次不带凭据的测速请求，15 秒内最多一次，已有并行测速时跳过。预热不参与选路计分。ICE 持续中断触发重启后，新请求和实时连接先走备用线路，原通道在后台协商。
- 「稳定性复测中」表示自动模式下已有可用的 HTTPS 线路，恢复的 WebRTC 要再通过一次心跳与同实例网关测速才参与选路。首次中断后观察 1.5 秒，短期内再次中断观察 4 秒，第三次及以后观察 8 秒。观察期间若通道再次关闭，继续使用备用线路。手动指定 WebRTC 或没有可用的 HTTPS 测速结果时，首次验证成功即可使用。局域网优先级保持不变。
- 失败后自动重试间隔依次为 2、4、8、16、30 秒。自动模式下，通道通过验证后维持 30 秒，下次中断才重新从 2 秒开始。连续失败时，同一网络的普通前台恢复事件不会跳过冷却。手动重新测速可提前发起探测，实际网络类型改变或收到上线事件会重新学习。
- WebRTC 网关测速遇到临时网络错误、超时或 HTTP 408、502、503、504 时，在同一通道复核一次。实例不匹配和鉴权错误直接回退。只有测速请求会复核，业务写入不会自动重发。
- 若发送时直连关闭或回执超时，工作台最多等待 8 秒，用会话和请求编号核对实时流、重连快照及队列。若无法确认，请先查看会话和队列，避免重复发送。旧网关、已结束且未收到实时事件的任务、原生插队可能没有匹配的实时回执。
- 菜单显示近期新建 WebRTC 连接的成功次数。成功路径按首次获知的候选对分类，浏览器未提供信息时计为未知。心跳和原连接上的 ICE 重启不重复计数。成功次数包含中继，不能直接当作公网打洞成功率。
- 「近期心跳通过」单独统计建连后的应用心跳。多个请求共用一次检查，首次超时后复核通过仍算一次通过，连续两次超时算一次失败。中断的旧检查、握手内的探测、ICE 重启和 HTTP 请求不计入。心跳与建连各保留近 15 分钟内最多 12 条记录，分母可能不同。
- 如果看到「近期建连成功 1 / 1 次」「近期心跳通过 0 / 1 次」，说明通道曾经建成，但随后的一次检查失败。请结合「最近事件」和标注「当前」的线路判断是否已回退。心跳只反映采样时的连通情况，不能推算全天在线率或上传速度。

#### 验证 WebRTC 变更

- 在 `sidecars/webrtc-relay` 下运行 `go test -race -count=1 ./...`。GitHub Actions 在中继及相关信令代码变化时执行同一检查，失败会阻止汇总检查通过。
- 在仓库根目录运行 `bun run test:mobile`。测试使用两个本机 Chrome 对端，完成握手后丢弃心跳响应，检查手机宽度下的统计和公网回退提示。
- 真机验证时分别记录 Wi-Fi、蜂窝网络、切换网络和仅有 TURN 路径时的当前线路、建连路径、心跳与回退事件。切换网络前先记下结果，重新上线后历史会重置。对比上传表现时单独记录同一个文件的传输耗时。

#### 直连排查

- 网关启动时等待 Sidecar 健康检查 5 秒，超时后每 5 秒重试。Sidecar 进程已退出时停止重试。恢复后重新打开工作台获取新的 `/api/bootstrap`。STUN 地址在后台并发解析，首次解析完成前使用原始 URL。之后按需刷新，成功缓存 5 分钟，失败保留上次可用地址并在 30 秒后允许重试。
- `172.16.0.0/12` 中的物理局域网地址可以参与 ICE。Docker、虚拟桥等仍按接口名过滤。代理、宿主机防火墙及浏览器限制都可能影响最终候选。
- 新客户端先等首个候选或最多 150 毫秒，再提交 Offer。新 Sidecar 立即返回 Answer。前端在本轮自适应握手时限内补齐候选。单个候选请求最多尝试 3 次，只有临时故障会重试。旧客户端未请求增量回传时保留原有等待流程。
- 开发调试可通过 `connection.rtcDiagnostics()` 按需读取当前协商耗时、候选类型、传输协议、RTT、收发字节和候选交换失败次数。未建立连接或浏览器未提供的字段可能为空。诊断摘要不含地址和 SDP。握手时间包含应用层心跳。
- 回归测试可运行 `bun test tests/webapp-ice.test.ts tests/webapp-connection.test.ts tests/webapp-direct.test.ts tests/webrtc-turn.test.ts` 和 `cd sidecars/webrtc-relay && go test ./...`。

## 4. `tele_bot` 后台守护与更新发布流程

Vite 生产构建将带资源哈希的入口 HTML 摘要同时写入 `index.html` 的 `tele-bot-version` 和静态文件 `/version.json`。两者须随同一构建发布，入口不要长期缓存这两个文件。前端直接从当前站点读取版本，不传登录标识。检查失败不强制刷新。首次启用提醒时，已打开的旧页面需要手动重新加载一次。

### 4.1 注册用户级守护服务

参考模板 [`deploy/tele-bot.service.example`](../deploy/tele-bot.service.example)（以及可选的独立 ACP Worker 模板 [`deploy/tele-bot-worker.service.example`](../deploy/tele-bot-worker.service.example)）：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/tele-bot.service.example ~/.config/systemd/user/tele-bot.service
# （推荐：启用跨网关重启零中断的独立 ACP Worker 守护）
cp deploy/tele-bot-worker.service.example ~/.config/systemd/user/tele-bot-worker.service
# 在 tele-bot.service 中添加 Environment=TELE_BOT_RUNTIME_HOST_MODE=worker_socket
# （或在 config.yaml 中设置 runtimeHost.mode: worker_socket）
# 按实际仓库路径与 bun/CLI 安装路径检查 ExecStart 与 Environment=PATH
systemctl --user daemon-reload
systemctl --user enable --now tele-bot-worker.service tele-bot.service
journalctl --user -u tele-bot.service -f
```

> **独立 ACP Worker 模式（`runtimeHost.mode: worker_socket`）**：`tele-bot-worker.service` 独立托管所有 ACP 子进程（`agy`/`codex`/`claude`/`opencode`）并通过本地 `0600` Unix Domain Socket 缓冲活跃回合的 `seq` 事件流与待决权限请求。升级重启网关 `tele-bot.service` 时无需等待长任务结束、也**不会中断正在执行的 ACP 任务**；网关重启 1~2 秒后自动重连并 re-attach 活跃回合，Mini App 前端自动续接实时流式输出。

若网关先于 Worker 启动，日志中可能出现 `Initial ACP worker connection failed`。网关会在后台重试，握手成功前暂缓启动恢复，保留未完成回合和待执行队列。若持续无法恢复，请核对两个服务的运行状态、套接字路径、访问权限和协议版本。Worker 本身重启会丢失内存中的任务和事件。网关收到新快照后会将缺失的未完成回合标记为中断，随后处理排队指令。

### 4.2 代码更新与无痛热更新发布流程

`tele_bot` 支持**前端零停机原子切换**与**后端优雅排空重连（`SIGUSR2`）**：

```bash
bun install
bun run web:install
bun run deploy
# 智能增量并行校验与多机并行发布：
# bun run check:changed             # 按 git diff 仅运行受影响作用域的类型检查与定向测试（并行）
# bun run check:gate                # 发布门禁（并行；仅改前端时自动跳过后端，仅改后端时跳过前端）
# bun run deploy:smart --dry-run    # 预览智能增量发布计划（单次构建 + 并行分发，支持 ~/.config/tele_bot/deploy.conf 或 --ssh host:/path[:service]）
# bun run bench:codex-native        # 本地 codex-native 五项端到端验收与性能基准（可加 --compare-acp 对比 codex-acp）
# bun run web:build                 # 先构建到 webapp/.releases/rel-*，硬链接保留前 3 版的哈希静态分块，再原子切换 webapp/dist 软链
# bun run deploy:reload             # 向运行中的 tele_bot 发送 SIGUSR2：等当前进行中的对话回合完整回复并落库后，自动退出并由 systemd 毫秒级拉起新版
```

每个新版本会记录本次构建生成的资产清单。发布时只保留最近三个旧版本各自生成的静态分块，供仍打开旧页面的客户端按需加载。已有发布目录缺少清单时会暂时完整保留其分块，等这些版本退出保留窗口后自然回收。多台机器部署同一版本时，可以构建一次，逐台校验并原子切换同一份产物。

多机发布时，先将各机的仓库更新到同一版本，再从一份全新构建增量发布。本机和目标机需要 `rsync`，发布目标还需要 `flock`。远程发布使用已配置的 SSH 账号和仓库的绝对路径。

```bash
artifact_dir=$(mktemp -d)
(cd webapp && bun run build -- --outDir "$artifact_dir" --emptyOutDir)
bun run web:publish "$artifact_dir"
bun run web:publish "$artifact_dir" --ssh your-ssh-alias /absolute/path/to/tele_bot
```

发布会复用目标机已有的相同文件，传输差异后逐文件校验 SHA-256，再切换 `webapp/dist`。同一份产物重复执行时会跳过发布，保留窗口也不会推进。

仅发布 Mini App 静态文件时，切换 `webapp/dist` 后检查首页和 `/health` 即可。若采用了**方案 2（Caddy 边缘静态托管）**，只需在 `~/.config/tele_bot/edge.conf`（可通过 `TELE_BOT_EDGE_CONF` 指定路径）配置对应站点的 `SITE_*_SRC` 源路径，或设置 `TELE_BOT_WEB_SYNC_CMD` 自定义钩子，之后每次执行 `bun run web:build`、`bun run web:publish` 或 `bun run deploy` 在切换 `webapp/dist` 后均会**自动触发边缘静态同步**（默认调用 `tele-bot-sync-edge <site>` 或配置文件中的 `EDGE_SYNC_CMD`）；如需临时跳过同步，附加 `--no-edge-sync` 参数或设置 `TELE_BOT_SKIP_EDGE_SYNC=1`。后端代码或运行配置也有更新时，再执行 `bun run deploy:reload`。

> **提示**：首次启用热更新前需执行一次 `systemctl --user restart tele-bot.service` 让旧进程写入 `data/tele_bot.pid` 并加载 `SIGUSR2` 处理器；此后即使直接在 Telegram 对话里让 Agent 改代码并执行 `bun run deploy`，当前回合也能先把最终回复发回 Telegram 再平滑切换进程。

---

### 4.3 移动端浏览器回归

安装根目录和 `webapp/` 的依赖后，运行 `bun run test:mobile`。脚本在临时目录构建前端，退出时清理产物，不切换线上版本。也可用 `bun run test:mobile webapp/dist` 检查已有构建，CI 使用这一方式。测试需要本机回环监听权限和 Chrome 或 Chromium，自动查找 `google-chrome`、`chromium`，也可用 `CHROME_PATH` 指定浏览器可执行文件。脚本加载 90 轮历史并往返首尾，检查回答可见性和挂载的 Markdown 渲染器数量。移动端测试覆盖草稿、刷新、撤回、在线及断线交接、重复网络恢复通知下的心跳超时重连，以及 360 与 1024 像素之间的布局切换。浏览器使用测试凭据和临时工作区，真实 Telegram 客户端的软键盘及安全区行为仍需真机验证。

### 4.4 稳定性与内存检查

`bun run test:stability` 使用内存 SQLite、模拟 ACP 和离线 Telegram，需允许本机回环监听。每批并发运行 8 个会话，每个会话提交 5 轮对话和 1 次重复请求。脚本核对去重、历史顺序、WebSocket 完成事件、队列清空和归档后的客户端释放。默认运行 25 批，添加 `--long` 后运行 250 批。

传入已有前端构建目录可追加 Chrome 测试，例如 `bun run test:stability --long webapp/dist`。浏览器循环切换 12 个会话，每个会话有 30 轮历史。默认切换 60 次，长测切换 180 次。每次确认最新消息可见且挂载的阅读器不超过 3 个。

脚本定期触发垃圾回收并记录 JavaScript 堆大小，浏览器还会记录文档、DOM 节点和事件监听器数量。比较预热后多轮样本的趋势。堆采样不涵盖全部进程内存，模拟请求耗时也无法推算真实模型吞吐量。

### 4.5 Linux 会话内存管理

`session.agentMemoryHighMiB` 与 `session.pressureIdleTimeoutMs` 都默认关闭。启用前确认主机提供 cgroup v2 的 memory 控制器，并在服务账号下运行以下检查。若 systemd 用户总线不可用或命令缺少所需参数，保持第一项为 0。启用后启动失败会返回错误，避免在无隔离的情况下静默重试。

```bash
/usr/bin/systemd-run --user --scope --quiet --collect --expand-environment=no --property=MemoryHigh=3072M -- /usr/bin/true
```

- `agentMemoryHighMiB: 3072` 给新启动的标准 ACP 子进程及其后代设置 3 GiB 的 `MemoryHigh`，不设置 `MemoryMax`。超出软阈值可能触发回收和限速。整机内存耗尽时，系统仍可能终止进程。使用 `systemctl --user list-units 'tele-bot-agent-*.scope'` 查看各组。独立启动的终端、临时探测客户端和自带启动器的运行时不在此范围内。
- `pressureIdleTimeoutMs: 300000` 仅在小于 `idleTimeoutMs` 时生效。可用内存不超过总内存的 15%，或 `/proc/pressure/memory` 中 `full` 的 10 秒和 60 秒平均值分别达到 10% 和 3% 时，优先释放最久闲置且可恢复的连接。单独的交换分区占用不会触发回收。指标缺失时仅依赖可读指标。
- 每次检查最多提前释放一个连接，记录 `memory_pressure_idle`。常规空闲超时仍按 `idleTimeoutMs` 执行。运行、压缩、连接、审批、交互、认证、额度刷新和排队期间均跳过空闲回收。可在内存紧张的机器上将 `healthCheckIntervalMs` 调为 10000。
- 配置在负责 ACP 的进程下次启动时生效。更新前确认任务、审批、队列和工作区终端已空闲。修改这两个值为 0 可在下次启动时关闭策略。

### 4.6 工具并发与构建任务

WebSocket 的 `toolCount` 是本轮已收到的独立工具调用数。以 `tools` 中的 `in_progress` 和 `running` 统计当前并发，排除 `approvalOnly`、计划和子代理。可选字段 `startedAt` 使用 Worker 观察到开始事件的 Unix 毫秒时间，`durationMs` 记录到结束事件的间隔，`concurrencyAtStart` 记录开始后的并发数。取本轮最大值即可得到观测峰值。仅上报完成的工具仍计入总数。旧历史缺少计时字段时不补算。

`mcp.codemode.maxConcurrentTools` 限制每个 `tele_bot_mcp` 代理的上游调用，包含通过该代理透传的写操作。Linux 每秒最多采样一次。若 `/proc/pressure/cpu` 的 some avg10 和 avg60 分别达到 20% 和 10%，上限减半。达到 4.5 节的内存压力条件时优先降到原值的四分之一，向下取整且至少保留 1 个名额。压力缓解后恢复。已开始的调用继续执行，排队调用按先后顺序放行，取消或关闭代理时丢弃未执行的请求。编排关闭、直接连接的 MCP 和 Agent 自带工具不受该限制。

`session.buildJobs` 范围为 0 至 256，默认 0 关闭。正值作为新 Agent 进程的 `CARGO_BUILD_JOBS`、`RUST_TEST_THREADS`、`CMAKE_BUILD_PARALLEL_LEVEL` 和 `CTEST_PARALLEL_LEVEL` 默认值。运行时配置、服务环境中的显式值优先。该设置应用于各自的构建或测试命令，多个命令仍可能同时运行。使用独立 Worker 时，配置在 Worker 下次启动后生效。

## 5. 常用诊断与排障速查

| 现象 | 检查命令 / 排查点 | 处理方式 |
| :--- | :--- | :--- |
| 某运行时不可用或认证失败 | `bun run smoke:runtimes` 默认跳过真实额度。按需加 `--with-quota`。 | 检查对应 CLI 是否在 `PATH`（以及 systemd `Environment=PATH`）中，并先在本机完成对应 CLI 登录 |
| Mini App 登录提示 `Executable not found in $PATH` | `systemctl --user show tele-bot.service -p Environment`；`ls ~/.local/bin/agy` | 确认服务 `PATH` 含 CLI 安装目录（如 `%h/.local/bin`），或在 `config.yaml` 的 `runtimes.overrides.<id>.command` 配置绝对路径；远端登录子进程会继承 `PATH`/`HOME` 并剔除网关密钥 |
| Antigravity TUI/Tailscale 已登录，Mini App 仍显示旧账号 / 状态未知 | 检查服务环境是否强制文件存储 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，并刷新状态 | Tailscale SSH 会话默认把凭证写入文件，而 `systemd --user`（带 `DBUS_SESSION_BUS_ADDRESS`）默认优先读 OS Keyring。`tele_bot` 已统一为所有 `agy` 子进程（ACP/CLI 探测/终端）注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，并在 `auth/status` 检测切换或外部登录后自动失效旧会话并重连；若服务进程是旧版，重启 `tele-bot-worker.service` 与 `tele-bot.service` 即可 |
| 运行 Agent 回合中出现 `ACP worker restarted during turn` | 检查是否在由 `tele-bot-worker.service` 托管的 Agent 回合内执行了重启 Worker 命令 | 禁止在活跃 Agent 回合内部执行 `systemctl --user restart tele-bot-worker.service`：Worker 进程正是当前回合子进程的宿主，自重启会直接杀掉正在执行命令的 Agent 进程并中断回合；如需重启 Worker，请从独立终端执行 |
| Antigravity 授权后浏览器显示 `localhost:<port>` 拒绝连接 | 检查是否手动执行了 `agy login` 而非 `agy login --no-browser` | 远端登录请使用 `agy login --no-browser`（Mini App 卡片已内置），授权页会显示授权码；把授权码或含 `code=…` 的完整回调 URL 粘回卡片提交 |
| `/api/*` 返回 `401` | 检查是否通过公网打开，或 `TELE_BOT_WEBAPP_URL` 是否正确 | Mini App 必须由 Telegram 客户端打开以注入签名 `initData`；经过 Cloudflare/反代时 `devBypass` 会被自动禁用 |
| 左下角未出现 `🖥️ 工作台` 按钮 | `curl http://127.0.0.1:8788/health` | 确认 `webapp.enabled: true`、`setMenuButton: true`、`publicUrl` 以 `https://` 开头并重启 `tele_bot`（Telegram 可能需要重新打开对话窗口刷新缓存） |
| Mermaid 未在 Telegram 群聊转图片 | 查看日志中的 `Mermaid` / `Resvg` 渲染报错 | 已自带 `assets/fonts/NotoSansSC-Regular.otf`（SIL OFL 1.1）与 `pele` + `@resvg/resvg-js`，无需 Chrome 或系统安装中文字体即可直出高清 PNG |
| Widget 发送/更新失败 | `bun test tests/widget-panel.test.ts` | 确保 HTML 源码无 NUL 且 `zlib-9` 压缩体积 `<= 4,096` 字节、`chat_data <= 1,024` 字节 |

---

## 6. 多用户安全边界与跨平台可迁移性说明

- **多用户 OS 级隔离边界**：`tele_bot` 在应用层按 `ownerUserId` 严格隔离会话、历史回合、附件与 WebSocket 事件流，但底层交互式终端（`Bun.Terminal` POSIX PTY）与各 ACP CLI 子进程均以服务宿主机用户权限运行，`workspaceRoot` 仅作为初始工作目录而非 OS 沙箱。若服务面向**互不信任的多人**开放，建议配合系统级用户/容器隔离，或显式配置 `webapp.enableTerminal: false` 与 `session.defaultApprovalMode: "ask"`（启动检测到多白名单用户且开启终端或 `auto_all` 时会在日志输出安全提示）。
- **跨平台可迁移性**：
  - 后端/前端纯业务层采用 Bun + Hono + React 19，Mermaid 渲染由纯原生 `pele` + `@resvg/resvg-js` 完成，且仓库自带 `assets/fonts/NotoSansSC-Regular.otf`（无需安装 Headless Chrome，空白 Linux/Docker/CI 也能开箱渲染清晰中文 PNG）；
  - 可选全局 Skill 推荐：如需生成独立出版级 HTML/SVG 复杂架构图，推荐执行 `npx skills add cathrynlavery/diagram-design -g` 作为按需出图补充；
  - `Bun.Terminal` 原生 PTY 依赖 POSIX 环境（Linux / macOS，Windows 建议通过 WSL2 部署或关闭 `webapp.enableTerminal`）。

### 大文件续传与排障

- 在 Mini App 内选择文件，保持前台直到校验完成。计算指纹时会先从手机顺序读一遍文件。网络中断、请求超时或 HTTP 408、502、503、504 会触发恢复。按 1、2、4、8、15 秒退避，之后每次等 15 秒，浏览器恢复联网可提前唤醒。每次先用 `begin` 确认进度，连续 12 次恢复仍无进展时停止。授权和业务拒绝不会重试。若已关闭页面或重试耗尽，在原会话重选同一文件即可续传。普通 Telegram 消息附件和导出到对话的限制不变。
- 若直连信令和公网上传同时报 502，按同一时间段核对边缘代理、frps、frpc 重连记录和本地网关健康状态。若网关使用系统代理，核对 FRP 实际出口。
- 检查工作区可用磁盘空间和硬链接支持。每个工作区最多同时保留 4 个未完成上传，开始上传时会清理其他超过 24 小时未更新且空闲的分片文件。在线点 × 请求清除未完成数据，离线时可能保留。已完成的附件不会被自动清理。
- 回归用 `bun test tests/large-upload.test.ts`、`bun run test:mobile <构建目录>` 和 `cd sidecars/webrtc-relay && go test ./...`。合成文件验证传输和落盘，教材解析与真机网络需要另行验收。
