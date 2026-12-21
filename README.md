# tele_bot — 多运行时 ACP Telegram 智能体控制台

基于 **Bun + TypeScript + 六边形架构（Ports & Adapters）**、npm [`@yitom/acp-client`](https://www.npmjs.com/package/@yitom/acp-client) (`^0.4.8`)、**grammY**（Telegram Bot API 10.1–10.5）与 **Hono** 构建的全功能、严格隔离的多运行时 ACP Agent 控制台与全屏 Mini App 工作台。

---

## 📚 文档导航

| 文档 | 内容摘要 |
| :--- | :--- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 六边形架构与依赖边界、多层 UI 设计、双通道流式时序图、会话隔离、SQLite ER 模型、前端技术栈与黑盒集成测试体系 |
| [docs/OPERATIONS.md](./docs/OPERATIONS.md) | 统一 Hono HTTP/WS 协议参考、配置加载优先级、多种公网隧道部署（Cloudflare Tunnel / 自建 `frp` + Caddy / SSH `-R`）、`systemd --user` 常驻与排障速查 |
| [AGENTS.md](./AGENTS.md) | 开发者与 Coding Agent 协作成规、架构边界约束、扩展工作流与前端 Base UI 社区优先规范 |

---

## ✨ 核心特性

- **六边形清晰分层与自动化边界守护**
  - 核心领域层（`src/domain/*`）与纯端口编排用例层（`src/application/*`）完全脱离 `grammy`、`hono`、`bun:sqlite` 与 ACP SDK，通过入站/出站端口对接适配器，并由 `tests/architecture-boundaries.test.ts` 与 Mock 黑盒集成测试（`tests/integration/hexagonal-blackbox.test.ts`）持续验证。
- **多运行时统一调度与严格会话隔离**
  - 默认启用五大主流 ACP 运行时：`antigravity-cli`（原生 `agy acp`）、`opencode`、`codex-native`（Codex CLI）、`claude`（Claude Code ACP）与 `cursor-cli`（Cursor Agent CLI），同时支持 `@yitom/acp-client` 其余内置运行时及自定义 ACP 运行时。
  - **非阻塞长任务调度、持久化排队与原生插队**：Telegram/Mini App 回合采用后台异步派发与 SQLite `pending_prompts` 持久化收件箱（支持 `requestId` 幂等去重、忙碌时自动 `follow_up` 排队接力；`/steer` 在原生运行时支持时优先通过 `handle.steer()` 原地注入纠偏不中断当前轮，否则自动降级为 `session/cancel` + 队头优先插队）；支持 `/compact` 主动压缩上下文、`/rewind` 回退轮次、`/fork` 分叉出独立隔离新会话/话题，消费 Antigravity / Codex 方言事件（`modelVariantFamilies` 模型变体折叠、`provider_notice` 配额重置提醒、`antigravity/session/child_update` 子代理进度、命令输入输出规范化）并对 `nonAutoApprovable` 交互式提问强制人工确认。进行中回合每隔 1.5s 延迟合批落盘防意外崩溃丢失，重启自动恢复排队队列并将中断前已落盘内容标为 `interrupted`。运行期间 `/stop`、Bot API 10.2 原生停止、Widget 按钮与 `ask` 审批弹窗可零阻塞即时响应；在未绑定的已有话题选择运行时与工作区时直接绑定当前话题，不再误建新话题。
- **Telegram 富文本流式渲染 + Mermaid 原位成图 + 心跳保活**
  - 使用 `sendRichMessageDraft` 实时推流（支持 `can_stop: true` 原生停止按钮与 `stopped_message_generation` 立即取消）。
  - 实时渲染 `<tg-thinking>` 思考状态，内置 **15 秒心跳定时器**（`draftHeartbeatMs`）保活，底层 `@yitom/acp-client@^0.4.8` 原生按事件重置静默超时、提供零子进程 `discoverLocalRuntime` 运行时发现与全家族统一配额探针（支持 Antigravity CLI `/usage`、OpenCode 2.x/Go、Claude OAuth、Codex ISO 重置倒计时），长任务不误杀；支持按会话隔离历史回放抑制、宿主工作区 `realpath` 防软链逃逸、终端环境变量隔离与 `onBeforeTerminalCreate` 执行前审批。
  - 终稿通过 `sendRichMessage` 持久化：保留 GFM 标题、原生表格、高亮代码块、LaTeX 公式、长文锚点目录，以及**原生零 Chrome 依赖的 `pele` + `@resvg/resvg-js` 引擎（自带 `NotoSansSC-Regular.otf` 中文字体，空白 Linux/Docker 开箱可用）将 ` ```mermaid ` 架构图极速渲染为 2x 高清 PNG 原位嵌入正文**，支持 `<= 32,768` 字符智能分片与超长 `.md` 附件降级。
- **全屏 Mini App 工作台（Hono + React 19 + Base UI shadcn + assistant-ui + Streamdown + xterm.js）**
  - 同进程同端口由 **Hono + `Bun.serve`** 统一托管静态产物、REST API、Webhook、文件下载（`/dl/:token/:fileName`）、实时推流（`/ws`）与**独立保活的工作区交互式 PTY 终端页签（`/ws/terminal`，内置 `Enter` / 换行 / 方向键与输入辅助栏，适配 `agy` 等 TUI 交互）**，所有接口均校验 Telegram `initData` HMAC-SHA256 与按用户 `ownerUserId` 强隔离。
  - 打开工作台时并行预取 `/api/bootstrap`。空会话按需加载 Markdown 渲染器，窄屏打开会话页时才加载列表。阅读器卸载后，历史缓存最多保留 8 个会话，每个会话最多保留最新 30 轮，更早的记录可重新分页加载。
  - **排队与插队反馈**。运行中按 Enter 排队，按 Ctrl/Cmd + Enter 插队，也可点对应按钮。提交后可立即继续输入。原生插队成功后显示「已送入本轮」，请求失败会恢复原文和已上传附件，保留等待期间的新输入。
  - 支持**按会话 Zustand `persist` 输入草稿持久化（刷新/退出/崩溃重开不丢字）**、**忙碌态直接输入并一键「排队 / 插队」及可视化队列条**、**图片与任意文件上传（点击 `+`、拖拽、`Ctrl+V` 粘贴截图、大图自动压缩、能力感知多模态/工作区路径路由及历史回显）**、聊天框内快捷切换模型/思考等级/审批策略、内联工具权限审批卡片、工作区文件一键引用到对话、历史消息分页加载，以及交互式可缩放 Mermaid 与 PNG/SVG/MMD Telegram 原生导出。
  - **队列恢复**。排队任务打开会话失败后保留原文，分别等待 2、5、15 秒重试，仍失败则暂停。等待重试时发送 `/stop` 可暂停自动重试，重启后仍保持暂停。需要登录时先登录并重连。附件失效时可撤回指令并重新上传。可在队列中点「立即执行」重试。已进入提交阶段的任务不会自动重发，请先核对中断记录和实际执行结果。
  - **工作台更新提醒**。前台每分钟、切回应用和恢复网络时检查版本。点「立即刷新」加载新版，或点「稍后」延后 30 分钟。点顶部网络状态可查看版本并手动检查。刷新前请先保存未发送的内容。
  - **可选直连与 WebRTC P2P**。支持配置 `webapp.directOrigins`（`lan` / `tailscale`）以及可选内置 Go `pion/webrtc` Sidecar（`webapp.webrtc.enabled: true`），优先局域网，其余线路按延迟优选。点顶部网络状态可查看心跳、故障原因与重试倒计时。支持 ICE 重启和自动回退，请保留用于页面加载和信令协商的公网入口。详见[接入与回退步骤](./docs/OPERATIONS.md#direct-routes)。
  - 生成回复时，阅读器按文字到达的节奏分批显示正文。换行时缓慢跟随，一次增加多行时加速追上。轻轻上翻或选中文字即可暂停，滚回底部或点「回到底部」恢复跟随。触屏下拉到历史顶部时有轻微回弹，开启系统「减少动态效果」可直接显示收到的正文并关闭自动跟随的滚动动画。
  - 移动端可按住右侧目录条沿刻度滑动查看问题摘要，松手跳到对应消息。回合进行时，状态徽标在本地刷新计时。
  - 工作区 Markdown 文件用 TanStack Markdown 预览，可切换源码并打开文档中的工作区文件链接。源码与 Git Diff 支持语法高亮；文件预览可用关闭按钮、Esc 或 Telegram 返回键退出。
  - **阅读页附件**。Codex 回复中的 `:codex-file-citation{path="./.tele_bot_uploads/report.pdf" purpose="output"}` 会在原处显示文件名、「下载」和「发到对话」。重新打开历史回复也能使用。图片、Markdown、HTML 和常用文本附件支持点击「预览」在工作区打开。复制回复和新发出的 Telegram 文字只保留文件名。卡片引用当前工作区中的文件，点击时读取当时的内容，文件已移走或删除时需要重新生成。打开消息不会自动发送附件。
  - 阅读页可直接预览回复中的工作区 PNG、JPEG、WebP 和 GIF。建议把要展示的截图放在当前工作区的 `.tele_bot_uploads/`，使用 `![首页](./.tele_bot_uploads/home.png)` 引用。正文靠近视口时加载缩略图，点击打开原图画廊，支持双指缩放、左右滑动和键盘切图。画廊下方显示原图读取的线路和耗时。加载失败时可以重试。遇到网络、解码或服务端异常时，还可以点击「用下载通道预览」，在阅读页查看原图，不会自动发送到聊天。每段回复最多为 12 个不同的文件提供操作，普通文件链接的按钮位于段末，与正文中的附件卡片去重。工作区外的图片需由 Agent 放入工作区后重新引用。要在 Telegram 聊天中实际收到附件，请让 Agent 调用 `tele_send_file` 或点击发送按钮。
  - 图片读取、下载通道预览和网页下载可经局域网、WebRTC、Tailscale 或公网。Telegram 系统下载需要 HTTPS，直连入口可用时先验证文件，再交给系统下载。取消下载不会转发到聊天。
  - 从手机发送大型 PDF 时，在工作台当前会话点击 `+` → 文件，选择原文件，等校验完成后发送。推荐放在手机的 `Download/教材`，隐藏的 `.local` 可能不会出现在选择器里。手机目录与主机目录相互独立。
  - 普通文件超过 25 MiB 自动分片，单个最大 2 GiB。多选文件按顺序上传。分片上传时显示线路、速度和预计剩余时间。保持页面打开，短暂断网后会从服务器确认的位置自动续传。若已重开页面或自动恢复停止，在原会话重选同一文件即可续传。主动点 × 会尝试清除未完成的上传。图片仍以 15 MiB 为限。上传只保存到工作区，发送时向 Agent 提供路径，不会自动导入教材。
  - 工作区支持完整预览 HTML 和图片（上限 10 MB），下载文件或将文件发送到当前对话（上限 25 MB）。支持文档投递的会话还会提供 `tele_send_file` 工具，供 Agent 直接发送工作区内的文件。
  - 文件和图表的临时下载链接最长有效 5 分钟。网关最多缓存 64 个文件、合计 64 MiB，超限时最早生成的链接会提前失效。如遇 404，可重新导出。
- **Bot API 10.4 交互式 HTML Widget 与细粒度审批策略**
  - 在话题内发送并置顶压缩体积 `<= 4KB` 的交互式 HTML Widget（降级兼容 Rich Status Card），支持气泡内一键切换审批模式（有意默认为 `auto_all` 全自动：写文件与执行命令等工具调用会自动放行；也可改为 `auto_readonly` / `ask`）、模型、配置、配额、停止与重连。
  - 即使启用 `auto_all`，Agent 提问、交互确认、带安全警告或标记为 `nonAutoApprovable` 的请求也需要人工处理。若无法发起审批，请求会取消或拒绝。

---

## 🏗️ 架构速览

```mermaid
flowchart LR
    TG["Telegram Bot API 10.5 · grammY"] --> CORE["Application & Domain Core · 纯端口编排"]
    WEB["Mini App + Webhook · Hono HTTP/WS"] --> CORE
    CORE --> SQL["SQLite WAL · sessions / turns / prefs"]
    CORE --> ACP["隔离 ACP 子进程 · @yitom/acp-client"]
    CORE --> RENDER["Telegram 输出 · Draft / Rich / Pele Mermaid PNG / Widget"]
    CORE --> FS["只读工作区与 Git Diff 沙箱"]
```

> 完整的双通道流式时序图、会话隔离流图、SQLite ER 图、Mini App 前端结构及零 VPS 安全拓扑见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## 📦 环境要求

- [Bun](https://bun.sh) （建议使用已验证的 Bun `1.4.4`，缩略图需要 `Bun.Image`）
- 至少安装并登录一个本地 ACP 运行时，例如：
  - `agy`（Google Antigravity CLI，支持 `agy acp`）
  - `opencode`（支持 `opencode acp`）
  - 已登录的 `codex` CLI（`codex-native` 通过 `codex app-server` 连接）
  - `bunx` + `~/.claude.json` 或 `ANTHROPIC_API_KEY`（用于 `@agentclientprotocol/claude-agent-acp`）
  - `agent`（Cursor CLI，支持 `agent acp`，复用本机 Cursor 登录态或 `CURSOR_API_KEY`）
- 一个 Telegram Bot Token（通过 `@BotFather` 获取）及你自己的 Telegram 数字 User ID

### 🌟 推荐可选扩展：出版级图表 Agent Skill（[`cathrynlavery/diagram-design`](https://github.com/cathrynlavery/diagram-design)）

- **日常聊天默认内联图**：继续使用内置的 **Mermaid**（由轻量极速的 `obsidianmd/pele` 渲染），几行文本即可在 Telegram 对话与 Mini App 中实时内联出图，Token 开销极低；
- **正式架构图 / 汇报海报 / 精细排版**：推荐为各 ACP Agent 全局安装 `diagram-design` Skill，需要时直接提示 Agent 使用即可生成独立的出版级自包含 HTML + SVG 图表：

```bash
npx skills add cathrynlavery/diagram-design -g -a antigravity claude-code codex cursor opencode -y
```

---

## 🚀 快速开始

### 1. 安装依赖（含 Mini App 前端）

```bash
bun install
bun run web:install && bun run web:build
```

### 2. 初始化配置文件与环境变量

```bash
cp config.example.yaml config.yaml
cp .env.example .env
```

编辑 `.env` 填入机器人密钥与可选参数：

```dotenv
TELEGRAM_BOT_TOKEN=123456789:your-bot-token
# 可选：覆盖 config.yaml 中的 telegram.allowedUserIds
# ALLOWED_USER_IDS=123456789
# 可选：Webhook 校验密钥
# TELE_BOT_WEBHOOK_SECRET=change-me
# 可选：Mini App 公网 HTTPS 地址（Cloudflare Tunnel、自建 frp/Caddy 等）
# TELE_BOT_WEBAPP_URL=https://agent.yourdomain.com
```

编辑 `config.yaml`，务必将 `telegram.allowedUserIds` 改成你自己的 Telegram 数字 User ID，并按需修改 `workspaces.defaultWorkspace` 与 `workspaces.presets`。

### 3. 本地运行时烟雾检测（无需 Bot Token）

```bash
bun run smoke:runtimes
```

默认检查本机运行时的命令与凭据可用性，并测量 Widget 压缩体积。需要查询真实额度时，单独执行 `bun run smoke:runtimes --with-quota`。`--skip-quota` 始终优先。Antigravity 仅在 `agy login --status` 确认已登录后才执行 `agy usage --json`。

### 4. 启动机器人

```bash
# 生产启动
bun run start

# 开发热重载
bun run dev
```

启动后在 Telegram 私聊向机器人发送 `/start` 或 `/new` 即可创建隔离话题会话并唤起控制面板。

---

### 在 Mini App 登录或切换 Antigravity 账号

在 Antigravity 会话中打开「控制台 → 账号」弹窗（需要认证时自动弹出），选择「使用 Google 登录」或「切换账号」。切换会先注销远端 CLI 账号，可能影响共用该凭证的其他会话。

卡片会在远端执行 `agy login --no-browser` 并显示 Google 登录链接。请在当前手机或电脑浏览器打开链接完成授权；授权页会显示授权码，或停留在含 `code=…` 的回调地址。回到卡片点「读取剪贴板并提交」，或手动粘贴授权码/完整回调 URL，提交后远端会换取凭证并自动重连。远端主机无需桌面环境，浏览器也不会回调到远端 `localhost`。

卡片中的「ACP / CLI 账号」来自 `agy acp` / CLI 实际使用的凭证，而不是 Antigravity 桌面端或 TUI 的独立登录。Antigravity TUI、IDE 与 CLI 可能使用不同的凭证存储，因此 TUI 显示已登录并不代表 ACP 已切换。若你在 TUI 登录了新账号但卡片仍显示旧账号，请点卡片「切换账号」，按上面的浏览器流程重新登录；外部登录完成后可点「重连并检测」让 ACP 重新读取凭证并刷新额度。

手动登录时务必使用 `agy login --no-browser`。直接执行 `agy login` 会让浏览器回调 `http://localhost:<port>`；如果浏览器不在远端主机上，页面会显示 `ERR_CONNECTION_REFUSED`，授权码无法送达远端。终端顶部可直接「复制本屏」，输出网址后可点「复制链接」复制最近的完整网址。选中文字后用 Ctrl+C、⌘C 或「复制选区」。没有选区时 Ctrl+C 仍会中断命令。触屏设备可用「提取本屏文字」长按复制。请勿分享授权链接或授权码。

## ⚙️ 配置说明（`.env` 与 `config.yaml`）

### `.env` 环境变量

| 变量名 | 必填 | 说明 |
| :--- | :---: | :--- |
| `TELEGRAM_BOT_TOKEN` | 是 | Telegram Bot Token（覆盖 `config.yaml` 中的 `telegram.botToken`） |
| `ALLOWED_USER_IDS` | 否 | 逗号分隔的允许访问用户 ID 列表，设置后覆盖 `config.yaml` |
| `TELE_BOT_WEBHOOK_SECRET` | 否 | Webhook 请求头 `X-Webhook-Secret` 密钥（未配置时 `/webhook/notify` 一律返回 `401`；仅在开启独立 Webhook 时启动必填） |
| `TELE_BOT_CONFIG` | 否 | 自定义 YAML 配置文件路径（默认为当前目录 `config.yaml`） |
| `TELE_BOT_DEFAULT_WORKSPACE` | 否 | 覆盖 `workspaces.defaultWorkspace` |
| `TELE_BOT_WEBAPP_URL` | 否 | 覆盖 `webapp.publicUrl`（HTTPS 入口地址） |

### `config.yaml` 主要配置段

配置模板见 [config.example.yaml](./config.example.yaml)，支持 `${ENV_VAR}` 与 `${ENV_VAR:-default}` 插值，完整校验规则见 [src/config/schema.ts](./src/config/schema.ts)：

1. **`telegram`**：`botToken`、`allowedUserIds`（强白名单）、`enableTopicSidebar`、`streamThrottleMs`（默认 `250`，仅控制 Telegram HTTP Draft 频率；Mini App WebSocket 为 0ms 增量直推）、`draftHeartbeatMs`（默认 `15000`）、`preferRichMessages`、`preferWidgetPanel`、`renderMermaidDiagrams`（默认 `true`，使用零 Chrome 的 `pele` + `@resvg/resvg-js`）、`mermaidTheme`（`"dark" | "light"`）、`chromeExecutablePath`（已废弃兼容项，不再需要 Chrome）、`replyKeyboardQuickBar`（默认 `false`）、`longTaskNotifyAfterSec`（默认 `45`）、`quietShortReplies`。
2. **`workspaces`**：`defaultWorkspace`、`presets`（别名到绝对路径映射）、`allowCustomPaths`、`allowedRoots`（自定义路径白名单根目录。未配置时 Mini App 浏览回退到 `$HOME`；若配置了根但全部无效则浏览/绑定均拒绝，不会静默回退到整个家目录。自定义路径绑定会 `realpath`，阻止白名单根下的外逃 symlink）。
3. **`runtimes`**：`defaultRuntime`（默认 `antigravity-cli`）、`enabled`（默认 `antigravity-cli`、`opencode`、`codex-native`、`claude`、`cursor-cli`）、`overrides`（支持按运行时覆盖 `name`、`command`、`args`、`env`、`proxy`、`resources`、`mcpServers`、`codeMode`、`isolatedCodexCodeModeHome`、`defaultConfigOptions`）。
4. **`mcp`**：平台级统一 MCP 扩展与内置 QuickJS-WASM Code Mode 编排入口（`@earendil-works/pi-codemode` + `@modelcontextprotocol/{client,server}`）。包含 `servers`（默认挂载到各会话、同名由运行时覆盖）、`orchestrationMode`（`off` / `read-only` / `full`，默认 `"off"`：仅在非 `off` 且存在有效 MCP 服务时延迟激活，零配置时零开销）及 `codemode` 配额参数（`timeoutMs`、`maxConcurrentTools`、`maxWorkers`、`maxResultChars`、`discoveryTimeoutMs`），底层通过 `CodemodeMcpProvider`（`McpProviderPort`）向所有 ACP 运行时提供带认证的本机聚合代理 `tele_bot_mcp`。
5. **`session`**：`defaultApprovalMode`（有意默认为 `auto_all`：工具调用含写文件、执行命令会自动放行，面向个人本机网关并依赖 `telegram.allowedUserIds` 白名单；同一会话随时可用 `/approval` 或 Mini App 改为 `auto_readonly` / `ask`）、`defaultCodeMode`（默认 `"on"`：对声明支持 `_meta.toolsMode = ["ptc"]` 的 Agent 自动启用原生 Code Mode PTC，未声明则静默跳过；`codex-native` 可配合 `isolatedCodexCodeModeHome: true` 开启隔离 `code_mode`）、`idleTimeoutMs`（默认 `1800000`）、`healthCheckIntervalMs`（默认 `60000`）、`requestTimeoutMs`（默认 `120000`）、`promptIdleTimeoutMs`（默认 `1800000`）、`promptMaxDurationMs`（默认 `0`）、`maxSavedTurnsPerSession`（默认 `100`）、`dataDir`、`perTopicIsolation`、`showThinkingDefault`（默认 `false`）、`showToolsDefault`（默认 `false`）。
6. **`notifications`**：`notifyOnDisconnect`、`notifyOnError`、`notifyOnQuotaWarning`，以及可选独立 `webhook`（`enabled`、`host`、`port`、`secret`）。
7. **`webapp`**：`enabled`（默认 `true`，同进程托管 Hono REST/WS 与 Mini App 静态页）、`host`（默认 `127.0.0.1`，请保持只绑回环）、`port`（默认 `8788`）、`publicUrl`（HTTPS 公网访问地址）、`setMenuButton`（自动在聊天左下角挂出 `🖥️ 工作台` 入口）、`enableTerminal`（默认 `true`，允许在工作区页签内启动绑定工作区的 POSIX PTY 终端；通过 Telegram `initData` 自动鉴权无需密码，会剥离 `TELEGRAM_BOT_TOKEN`、`TUNNEL_TOKEN` 与全部 `TELE_BOT_*` 等网关密钥，保留 `OPENAI_API_KEY` 等运行时密钥，并用 `SHELL -il` 保留本机 `PATH`）。

工作台登录默认有效 7 天，可在 `config.yaml` 中将 `webapp.initDataMaxAgeSec` 设为 60 至 604800 秒。前台使用时会自动续期，切回工作台时也会检查。同一次打开最多维持 30 天。续期凭证仅保存在页面内存中，原始登录信息到期后刷新页面可能需要重新登录。看到“登录已过期”时，先保存未发送的内容，再关闭工作台，从 Telegram 机器人菜单重新打开。后台 Agent 任务会继续运行。

---

### 工具并发与构建负载

阅读器和 Telegram 分开显示本轮累计调用、执行中、待执行和并发峰值。计时从 Agent 报告执行开始，到报告结束为止。缺少开始事件时不推算耗时。计划、子代理状态和单独的审批记录不计入工具数。

原生工具由 Agent 调度。启用 MCP 编排后，每个聚合代理最多同时向上游发出 `mcp.codemode.maxConcurrentTools` 个调用。默认上限为 8，Linux 持续出现 CPU 压力时降到 4，内存紧张时降到 2。调整只影响等待中的调用。

在 `config.yaml` 的 `session` 下设置 `buildJobs: 2`，可为新 Agent 进程中的 Cargo、Rust 测试、CMake 和 CTest 设置默认并行度。已指定的环境变量优先。默认值 0 保留工具自身的行为。

### Linux 上的 Agent 内存管理

在支持 cgroup v2 的 systemd 用户服务中，可在 `config.yaml` 的 `session` 下设置 `agentMemoryHighMiB: 3072`。每个新启动的外部 ACP 进程及其子进程共用独立的 3 GiB 内存软阈值，超过后可能变慢。自带进程启动器的运行时沿用自身管理方式。

设置 `pressureIdleTimeoutMs: 300000` 后，当 Linux 可用内存不足或持续出现内存停顿时，每次健康检查最多提前断开一个闲置满 5 分钟且支持恢复的连接。会话 ID 和历史保留。两项默认均为 0，表示关闭。详细条件见[运维说明](docs/OPERATIONS.md)。

## 💬 Telegram 指令速查

| 指令 | 作用 |
| :--- | :--- |
| `/start`, `/help` | 查看已启用运行时状态、功能总览与快速新建按钮 |
| `/new [runtime] [workspace]` | 交互式或传参创建隔离会话 Topic |
| `/panel`, `/status` | 弹出/刷新交互式控制面板与完整能力状态表（`/status raw` 查看脱敏配置） |
| `/model` | 动态切换当前会话模型 |
| `/config` | 打开配置中心（思考/effort 等级、运行模式、开关、显示偏好与 Code Mode） |
| `/rename [新名字]` | 重命名当前会话标题并同步更新侧边栏 Topic（留空恢复默认命名） |
| `/approval`, `/mode` | 一键切换审批模式（`auto_all` / `auto_readonly` / `ask`） |
| `/quota` | 刷新并展示当前运行时配额与速率限制 |
| `/cmds`, `/run <cmd> [args]` | 查看或调用当前 Agent 通告的原生斜杠命令 |
| `/sessions` | 列出活跃会话与绑定的运行时、模型、工作区和 Topic |
| `/workspace` | 查看当前工作区或快速在其他预设工作区新建会话 |
| `/stop` | 中断当前正在进行的生成 |
| `/auth` | 查看当前运行时认证诊断与可用的交互式登录方式 |
| `/archive` | 断开后台进程并归档当前会话 Topic |

---

## 🔔 HTTP API、WebSocket 与 Webhook 推送

主进程开启 `webapp.enabled: true`（默认监听 `127.0.0.1:8788`）后，自动开放统一 **Hono** 网关：

- 健康检查：`GET http://127.0.0.1:8788/health`
- 统一通知 Webhook：`POST http://127.0.0.1:8788/webhook/notify`（必须配置 `notifications.webhook.secret` / `TELE_BOT_WEBHOOK_SECRET` 并携带请求头 `X-Webhook-Secret`；未配置或密钥错误一律返回 `401`）
- Mini App REST & WS：`/api/bootstrap`、`/api/sessions/*`、`/api/turns/*`、`/ws`

```json
{
  "sessionId": "目标会话 UUID（或改传 chatId 与可选 threadId）",
  "title": "构建完成",
  "message": "CI 测试全部通过。"
}
```

> 如需旧版独立 Webhook 端口（`127.0.0.1:8787/notify`），可在 `config.yaml` 开启 `notifications.webhook.enabled: true`。完整接口列表与实时事件协议见 [docs/OPERATIONS.md](./docs/OPERATIONS.md)。

---

## 🌐 接入 Mini App（多种公网隧道方案）与后台守护

由于运行 Agent 的本地代码库和 CLI 均在你本机，`tele_bot` 默认仅监听 `127.0.0.1:8788` 且**不绑定任何特定服务器或域名**。拷贝本仓库后，你可以根据是否有公网 VPS，自选以下任意一种方式提供 HTTPS 公网入口：

- **方案 1（零 VPS）：Cloudflare Tunnel**
  - 使用 Cloudflare 免费提供的 `cloudflared`（无需公网 IP 与 VPS），支持**远程托管 Token + `systemd --user`** 或 **本地配置文件模式**（模板见 [deploy/cloudflared-config.example.yml](./deploy/cloudflared-config.example.yml)）。
- **方案 2（有 VPS 推荐）：自建 `frp` + Caddy 动静分离**
  - 在自备 VPS 上运行 `frps` + Caddy，本地（及多台设备）各自运行 `frpc`：静态页面与 `/assets/*`（支持预压缩 `.zst`/`.gz`）由 VPS Caddy 直接响应，`/api*`、`/ws*` 与上传走 `frp` 复用长连接回源，模板见 [deploy/frps.example.toml](./deploy/frps.example.toml)、[deploy/frpc.example.toml](./deploy/frpc.example.toml) 与 [deploy/Caddyfile.edge.example](./deploy/Caddyfile.edge.example)。
- **方案 3（零新增组件）：SSH 反向隧道 (`ssh -NT -R`) + Caddy**
  - 复用已有 Linux VPS 的 22 端口运行反向隧道，由 Caddy 终结 TLS 并反代到远端回环端口。

接着在 `.env` 填入 `TELE_BOT_WEBAPP_URL=https://agent.yourdomain.com`（或写入 `config.yaml` 的 `webapp.publicUrl`）并重启 `tele_bot`，机器人聊天左下角就会自动出现 **🖥️ 工作台** 入口，长回复末尾也会附带 **📖 全屏阅读与代码视图** 按钮；三种方案的详细步骤均见 [docs/OPERATIONS.md](./docs/OPERATIONS.md)。

### 后台常驻守护（`systemd --user`）

推荐将 `tele_bot` 配置为 Linux 用户级 `systemd` 常驻进程，实现开机/后台自启、崩溃自动拉起、统一 `journalctl` 日志以及优雅停机清理子进程（模板见 [deploy/tele-bot.service.example](./deploy/tele-bot.service.example)）：

1. 创建 `~/.config/systemd/user/tele-bot.service`（注意 `Environment=PATH` 须包含 `~/.bun/bin`、`~/.local/bin`（`agy`）与 `~/.opencode/bin`（`opencode`），并将 `WorkingDirectory` 改为本仓库实际路径）：

```ini
[Unit]
Description=tele_bot Multi-Runtime ACP Telegram Bot & Mini App Workbench
After=network-online.target
Wants=network-online.target
# Optional: start after your tunnel user unit if configured (cloudflared or frpc):
# After=network-online.target cloudflared-tele-bot.service
# Wants=cloudflared-tele-bot.service
# After=network-online.target frpc-tele-bot.service
# Wants=frpc-tele-bot.service

[Service]
Type=simple
WorkingDirectory=%h/projects/javascript/tele_bot
ExecStart=%h/.bun/bin/bun run start
Restart=always
RestartSec=3
TimeoutStopSec=15
KillSignal=SIGTERM
Environment=PATH=%h/.bun/bin:%h/.local/bin:%h/.opencode/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
```

2. 加载并启动常驻服务（启动前确认无手动前台 `bun run start` 残留）：

```bash
systemctl --user daemon-reload
systemctl --user enable --now tele-bot.service
# 开启用户态开机/注销后仍保活（只需执行一次，同时保障 cloudflared 常驻）
sudo loginctl enable-linger "$USER"
```

3. 日常查看状态、查看日志与平滑更新：

```bash
systemctl --user status tele-bot.service
journalctl --user -u tele-bot.service -f

# 拉取代码 / 无痛热更新（保留旧版前端资源 + 等当前回合回完再平滑重启后端）：
bun install && bun run web:install
bun run deploy
# 若首次启用热更新（旧进程尚未生成 data/tele_bot.pid），先手动重启一次：
# systemctl --user restart tele-bot.service
```

---

## 🗂️ 目录结构

```text
tele_bot/
├── docs/                        # 规范化架构设计文档（含 Mermaid 图）与运维手册
│   ├── ARCHITECTURE.md          # 六边形架构、时序图、隔离策略、ER 图与测试说明
│   └── OPERATIONS.md            # HTTP/WS 协议、多种公网隧道方案（CF Tunnel / frp+Caddy / SSH）与排障
├── config.example.yaml          # 全量配置模板
├── .env.example                 # 环境变量模板
├── assets/fonts/                # 自带开源 NotoSansSC-Regular.otf（SIL OFL 1.1），零系统依赖出中文 PNG
├── deploy/                      # systemd、Cloudflare Tunnel、frp 与 Caddy 边缘部署模板
├── LICENSE                      # MIT 许可证
├── webapp/                      # React 19 + Base UI shadcn + assistant-ui + Streamdown Mini App 前端
├── src/
│   ├── index.ts                 # 精简启动入口
│   ├── bootstrap/               # 六边形组合根（依赖装配与黑盒测试注入点）
│   ├── shared/                  # 前后端共享纯 TypeScript DTO 与 WS 事件契约
│   ├── domain/                  # 零框架依赖的领域模型与业务规则
│   ├── ports/                   # 六边形入站用例端口与出站适配器端口
│   ├── application/             # 纯端口编排用例层（Session/Turn/Workspace/Notification/EventBus）
│   ├── adapters/                # 出站 Driven 适配器（SQLite / ACP / Workspace FS / Telegram）
│   ├── server/                  # Hono HTTP API + Bun WebSocket 实时网关（Driving 适配器）
│   ├── config/                  # Zod 配置契约与 YAML/Env 加载器
│   ├── storage/                 # bun:sqlite WAL 数据库迁移与仓库实现（sessions / turns / user_prefs / event_log）
│   ├── acp/                     # 运行时目录、跨 Agent 兼容层、事件归一化、隔离会话管理器
│   ├── telegram/                # Bot API 10.5、Pele/Resvg Mermaid PNG、心跳推流、Widget、handlers/*
│   ├── webapp/                  # Telegram initData HMAC 鉴权与只读工作区沙箱探测
│   ├── notifications/           # 可选独立 Webhook 告警封装
│   └── scripts/smoke-runtimes.ts# 只读运行时与 Widget 体积检查脚本
└── tests/                       # 单元测试、六边形架构边界守护与 Mock 黑盒集成测试
```

---

## 🧪 测试与检查

```bash
bun run typecheck       # 后端 TypeScript 严格类型检查
bun test                # 全部单元、架构边界守护（architecture-boundaries）与黑盒集成测试
bun run test:mobile     # 用 Chrome 触屏模拟测试草稿、发送、排队、刷新恢复、撤回和宽窄屏切换
bun run test:stability  # 离线压测 1,000 轮对话。追加 --long webapp/dist 可测 1 万轮对话和 180 次浏览器会话切换
bun run web:typecheck   # Mini App 前端 TypeScript 检查
bun run web:build       # Mini App 前端生产构建（输出到 webapp/dist/）
bun run web:publish /path/to/fresh-build # 复用已有文件，增量发布一份现成的 Mini App 构建产物
bun run smoke:runtimes  # 本地运行时可用性与 Widget 压缩体积检查
```

默认测试、移动端回归和发布检查均隔离宿主机的 Antigravity CLI。只有在需要验证真实 CLI 的凭据存储和授权失败流程时，才单独运行 `bun run test:live:agy`。该命令使用临时用户目录，启动真实 CLI 并向 OAuth 服务提交模拟授权码。无需在浏览器中授权。

---

## 📄 License

本项目采用 [MIT License](./LICENSE) 发布。
