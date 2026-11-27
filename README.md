# tele_bot — 多运行时 ACP Telegram 智能体控制台

基于 **Bun + TypeScript**、npm [`@yitom/acp-client`](https://www.npmjs.com/package/@yitom/acp-client) (`^0.1.16`) 与 **grammY**（Telegram Bot API 10.1–10.5）构建的全功能、全可配置多运行时 ACP Agent Telegram 客户端。

---

## ✨ 核心特性

- **多运行时统一调度与严格会话隔离**
  - 首期默认启用：`antigravity-cli`（原生 `agy acp`）、`opencode`、`codex-acp`（ChatGPT），同时支持 `@yitom/acp-client` 其余内置运行时（`claude`、`gemini`、`copilot`、`cursor-cli`、`deepseek`、`opencode-v2`、`agy`）及自定义 ACP 运行时。
  - 基于 **Telegram Bot API 10.5 私聊话题侧边栏**（`setMySettings` 开启 `has_topics_enabled` / `has_topic_sidebar`）：**一个 Topic 对应一个严格隔离的会话**，绑定唯一的 `(runtimeId, workspaceRoot, acpSessionId)` 与独立 `AcpClient` 子进程实例，不同运行时与工作区绝不串线。
  - Topic 标题实时同步为 `[Runtime · Model · Workspace]`。
- **Telegram 最新富文本流式渲染 + 思考心跳保活**
  - 使用 `sendRichMessageDraft` 实时推流（支持 `can_stop: true` 原生停止按钮，点击后经 `stopped_message_generation` 立即取消对应 ACP 回合）。
  - 实时渲染 `<tg-thinking>` 思考状态与可折叠 `<details>` 思考/工具执行轨迹；内置 **15 秒心跳定时器**（`draftHeartbeatMs`），在长思考或静默工具执行期间持续刷新 30 秒草稿气泡并发送 `typing` 动作防止超时。
  - 完成时通过 `sendRichMessage` 持久化最终回复：保留 GFM 标题、原生表格、语法高亮代码块、LaTeX 公式与 `<footer>` 元信息（运行时 · 模型 · 思考等级 · 模式 · 审批策略 · 耗时），并自动处理 32,768 字符智能分片、超长输出拆分 `.md` 附件，以及在低版本客户端自动降级为 HTML / 纯文本。
- **Bot API 10.4 交互式 HTML Widget 控制面板**
  - 在会话话题内发送并置顶交互式 HTML Widget，实时展示连接状态、当前模型、思考等级、工作区、审批策略与 5h/周配额进度条。
  - 支持气泡内直接点击：**⚡ 审批**（一键循环切换）、**🧠 模型**、**⚙️ 配置**、**📊 配额**、**⏹ 停止**、**🔄 重连**。
  - 若客户端或环境不支持 Widget，自动降级为 Rich Message + Inline Keyboard 状态卡。
- **按会话一键切换工具审批策略（默认全自动）**
  - 新建会话默认 `auto_all`（⚡ 全自动放行并在工具轨迹留痕），可随时一键切换为 `auto_readonly`（🔍 只读自动放行，写入/执行弹窗审批）或 `ask`（🛡️ 全部人工确认）。
- **跨 Agent 能力探测与兼容层**
  - 自动探测各运行时的 `AgentCapabilities`、实时 `configOptions`（模型、思考/reasoning/effort 等级、模式、boolean 开关）、斜杠命令与配额探针；对未暴露某项能力的运行时优雅隐藏或提示，不报错阻塞。
- **事件推送与本地 HTTP Webhook**
  - 支持断连/异常/配额预警异步推送到对应会话 Topic，并内置可选本地 `Bun.serve` HTTP Webhook（`GET /health`、`POST /notify`）供定时脚本或 CI 主动推送通知。

---

## 📦 环境要求

- [Bun](https://bun.sh) ≥ 1.1（已在 Bun `1.4.4` 验证）
- 至少安装并登录一个本地 ACP 运行时，例如：
  - `agy`（Google Antigravity CLI，支持 `agy acp`）
  - `opencode`（支持 `opencode acp`）
  - `bunx` + `~/.codex/auth.json` 或 `OPENAI_API_KEY`（用于 `@agentclientprotocol/codex-acp`）
- 一个 Telegram Bot Token（通过 `@BotFather` 获取）及你自己的 Telegram 数字 User ID

---

## 🚀 快速开始

### 1. 安装依赖

```bash
bun install
```

### 2. 初始化配置文件与环境变量

```bash
cp config.example.yaml config.yaml
cp .env.example .env
```

编辑 `.env` 填入机器人密钥：

```dotenv
TELEGRAM_BOT_TOKEN=123456789:your-bot-token
# 可选：覆盖 config.yaml 中的 telegram.allowedUserIds
# ALLOWED_USER_IDS=123456789
# 可选：开启本地 webhook 时的校验密钥
# TELE_BOT_WEBHOOK_SECRET=change-me
```

编辑 `config.yaml`，务必将 `telegram.allowedUserIds` 改成你自己的 Telegram 数字 User ID，并按需修改 `workspaces.defaultWorkspace` 与 `workspaces.presets`。

### 3. 本地运行时烟雾检测（无需 Bot Token）

```bash
bun run smoke:runtimes
```

该脚本会检查 `antigravity-cli`、`opencode`、`codex-acp` 的命令与本地凭据探测状态、只读配额探针以及 Widget HTML 压缩体积。

### 4. 启动机器人

```bash
# 生产启动
bun run start

# 开发热重载
bun run dev
```

启动后在 Telegram 私聊向机器人发送 `/start` 或 `/new` 即可创建隔离话题会话并唤起控制面板。

---

## ⚙️ 配置说明（`.env` 与 `config.yaml`）

### `.env` 环境变量

| 变量名 | 必填 | 说明 |
| :--- | :---: | :--- |
| `TELEGRAM_BOT_TOKEN` | 是 | Telegram Bot Token（覆盖 `config.yaml` 中的 `telegram.botToken`） |
| `ALLOWED_USER_IDS` | 否 | 逗号分隔的允许访问用户 ID 列表，设置后覆盖 `config.yaml` |
| `TELE_BOT_WEBHOOK_SECRET` | 否 | 本地 Webhook 请求头 `X-Webhook-Secret` 密钥 |
| `TELE_BOT_CONFIG` | 否 | 自定义 YAML 配置文件路径（默认为当前目录 `config.yaml`） |
| `TELE_BOT_DEFAULT_WORKSPACE` | 否 | 覆盖 `workspaces.defaultWorkspace` |

### `config.yaml` 主要配置段

配置模板见 [config.example.yaml](./config.example.yaml)，支持 `${ENV_VAR}` 与 `${ENV_VAR:-default}` 插值，完整校验规则见 [src/config/schema.ts](./src/config/schema.ts)：

1. **`telegram`**：`botToken`、`allowedUserIds`（强白名单，未授权用户无法触发任何消息/按钮/Widget）、`enableTopicSidebar`、`streamThrottleMs`（默认 `400`）、`draftHeartbeatMs`（默认 `15000`）、`preferRichMessages`、`preferWidgetPanel`、`longTaskNotifyAfterSec`（默认 `45`）、`quietShortReplies`。
2. **`workspaces`**：`defaultWorkspace`、`presets`（别名到绝对路径映射）、`allowCustomPaths`、`allowedRoots`（自定义路径白名单根目录）。
3. **`runtimes`**：`defaultRuntime`（默认 `antigravity-cli`）、`enabled`（默认 `antigravity-cli`、`opencode`、`codex-acp`）、`overrides`（支持按运行时覆盖 `name`、`command`、`args`、`env`、`proxy`、`resources`、`mcpServers`、`codeMode`、`defaultConfigOptions`）。
4. **`session`**：`defaultApprovalMode`（默认 `auto_all`，可选 `auto_readonly` / `ask`）、`idleTimeoutMs`（默认 `1800000` ms = 30 分钟闲置断开子进程，SQLite 保留 `acpSessionId` 供自动恢复）、`healthCheckIntervalMs`（默认 `60000`）、`requestTimeoutMs`（控制面 RPC 超时，默认 `120000`）、`promptIdleTimeoutMs`（原生静默超时，收到事件/FS/终端活动自动重置，等待审批期间暂停，默认 `300000`）、`promptMaxDurationMs`（最大总时长上限，默认 `0` 不限制）、`dataDir`（默认 `./data`）、`perTopicIsolation`、`showThinkingDefault`（默认 `false` 仅状态）、`showToolsDefault`（默认 `false` 仅状态）。
5. **`notifications`**：`notifyOnDisconnect`、`notifyOnError`、`notifyOnQuotaWarning`，以及本地 `webhook`（`enabled`、`host`、`port`、`secret`）。

---

## 💬 Telegram 指令速查

| 指令 | 作用 |
| :--- | :--- |
| `/start`, `/help` | 查看已启用运行时状态、功能总览与快速新建按钮 |
| `/new [runtime] [workspace]` | 交互式或传参创建隔离会话 Topic |
| `/panel`, `/status` | 弹出/刷新交互式控制面板与完整能力状态表（`/status raw` 查看脱敏配置） |
| `/model` | 动态切换当前会话模型 |
| `/config` | 打开配置中心（思考/effort 等级、运行模式、开关、显示偏好与 Code Mode） |
| `/approval`, `/mode` | 一键切换审批模式（`auto_all` / `auto_readonly` / `ask`） |
| `/quota` | 刷新并展示当前运行时配额与速率限制 |
| `/cmds`, `/run <cmd> [args]` | 查看或调用当前 Agent 通告的原生斜杠命令 |
| `/sessions` | 列出活跃会话与绑定的运行时、模型、工作区和 Topic |
| `/workspace` | 查看当前工作区或快速在其他预设工作区新建会话 |
| `/stop` | 中断当前正在进行的生成 |
| `/auth` | 查看当前运行时认证诊断与可用的交互式登录方式 |
| `/archive` | 断开后台进程并归档当前会话 Topic |

---

## 🔔 本地 HTTP Webhook 推送（可选）

在 `config.yaml` 中开启 `notifications.webhook.enabled: true` 后：

- 健康检查：`GET http://127.0.0.1:8787/health`
- 推送通知：`POST http://127.0.0.1:8787/notify`（若配置了 `secret`，需携带请求头 `X-Webhook-Secret`）

```json
{
  "sessionId": "目标会话 UUID（或改传 chatId 与可选 threadId）",
  "title": "构建完成",
  "message": "CI 测试全部通过。"
}
```

---

## 🗂️ 目录结构

```text
tele_bot/
├── config.example.yaml          # 全量配置模板
├── .env.example                 # 环境变量模板
├── src/
│   ├── index.ts                 # 应用入口、Bot 初始化与优雅停机
│   ├── config/                  # Zod 配置契约与 YAML/Env 加载器
│   ├── storage/                 # bun:sqlite 数据库迁移与仓库
│   ├── acp/                     # 运行时目录、跨 Agent 兼容层、事件归一化、隔离会话管理器
│   ├── telegram/                # Bot API 10.5 适配、Rich 渲染器、心跳推流、Widget、权限 UI、路由
│   ├── notifications/           # 异步告警总线与本地 HTTP Webhook
│   └── scripts/smoke-runtimes.ts# 只读运行时与 Widget 体积检查脚本
└── tests/                       # 单元与集成测试（config / storage / compatibility / renderer / widget / stream / session）
```

---

## 🧪 测试与检查

```bash
bun run typecheck       # TypeScript 严格类型检查 (tsc --noEmit)
bun test                # 运行 tests/ 下全部单元测试与集成测试
bun run smoke:runtimes  # 本地运行时可用性、配额探针与 Widget 压缩体积检查
```
