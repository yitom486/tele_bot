# tele_bot 运维、API 与零 VPS 部署指南

> 本文档整理了统一 Hono HTTP/WebSocket 协议参考、配置加载优先级、Cloudflare Tunnel 零 VPS 部署方案、`systemd --user` 后台守护与常用排障命令。架构与模块分层请参见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 1. 统一 HTTP API 与 WebSocket 协议（默认 `127.0.0.1:8788`）

由 [`src/server/app.ts`](../src/server/app.ts) 基于 **Hono** 与 `Bun.serve` 提供统一 HTTP、WebSocket 与静态产物托管服务（`webapp.enabled: true` 时随主进程启动）。

### 1.1 鉴权与安全响应头

- **统一安全响应头**：所有响应自动附加 `x-content-type-options: nosniff` 与 `referrer-policy: no-referrer`。
- **`/api/*` 与 `/ws` 鉴权**：
  - HTTP 请求通过请求头 `X-Telegram-Init-Data`（或查询参数 `?initData=`）提交 Telegram Mini App `initData`；
  - WebSocket 连接通过查询参数 `/ws?initData=...` 鉴权；
  - 服务端使用 `telegram.botToken` 校验 HMAC-SHA256 签名及 `auth_date` 有效期（默认 24 小时），并校验解析出的 `user.id` 必须在 `telegram.allowedUserIds` 白名单内。
  - **代理防降级规则**：一旦请求存在 `cf-connecting-ip`、`cf-ray` 或 `x-forwarded-for` 代理请求头，`devBypass` 会被无条件拒绝（返回 `401`），仅纯本地直连 `127.0.0.1` 且显式配置 `webapp.devBypassUserId` 时才允许本地调试旁路。
- **`/webhook/notify` 鉴权**：该端点与 Mini App 共用 `127.0.0.1:8788`，因此经 Cloudflare Tunnel 暴露 HTTPS 时也会出现在公网路径上。若配置了 `notifications.webhook.secret`（或 `TELE_BOT_WEBHOOK_SECRET`），请求头必须携带一致的 `X-Webhook-Secret`，否则返回 `401`。未配置密钥时不做鉴权；通过隧道接入时务必设置密钥。

### 1.2 REST API 端点速查

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/health` | 公开 | 健康检查，返回 `{ ok: true, service: "tele_bot_webapp", hasDist: boolean }` |
| `POST` | `/webhook/notify` | `X-Webhook-Secret` | 外部主动通知推送（校验 `sessionId` 或 `chatId` + 可选 `threadId`/`title` + `message`） |
| `GET` | `/api/bootstrap` | Telegram `initData` | 获取当前用户信息、工作区预设/收藏/最近常用列表、运行时列表及会话摘要 |
| `GET` | `/api/workspaces/browse` | Telegram `initData` | 只读逐级浏览工作区根下的子目录（`?path=&hidden=0\|1`，防逃逸校验 + Git 仓库识别）。`allowedRoots` 非空且至少有一个真实存在的根时，只允许浏览这些根；为空或已配置根全部不存在时，回退到整个 `$HOME` |
| `POST` | `/api/workspaces/pins` | Telegram `initData` | 收藏/取消收藏常用工作区目录（`{ path, pinned }`，持久化于 SQLite `user_prefs.pinned_workspaces_json`） |
| `GET` | `/api/sessions` | Telegram `initData` | 列出当前活跃会话列表 |
| `POST` | `/api/sessions` | Telegram `initData` | 新建隔离会话（可选 `{ runtimeId, workspacePath, chatId }`） |
| `PATCH` | `/api/sessions/:id` | Telegram `initData` | 更新自定义标题（`customTitle`）或切换默认会话（`setActive`），同步刷新 Topic 标题 |
| `DELETE` | `/api/sessions/:id` | Telegram `initData` | 断开后台 ACP 进程、关闭 Telegram Topic 并归档会话 |
| `GET` | `/api/sessions/:id/state` | Telegram `initData` | 获取会话实时状态、能力集、配置项与配额；传 `?connect=1` 时触发重连/恢复 |
| `POST` | `/api/sessions/:id/config` | Telegram `initData` | 修改 `configId/value`、`approvalMode`、`showThinking`、`showTools`、`codeMode` |
| `POST` | `/api/sessions/:id/quota/refresh` | Telegram `initData` | 刷新当前运行时配额并广播 `quota_updated` 事件 |
| `POST` | `/api/sessions/:id/reconnect` | Telegram `initData` | 强制重连当前会话的 ACP 运行时 |
| `POST` | `/api/sessions/:id/stop` | Telegram `initData` | 中断当前正在生成的回合 |
| `POST` | `/api/sessions/:id/prompt` | Telegram `initData` | 向指定会话发送新 Prompt（支持 `{ prompt?, attachmentIds? }`，异步执行立即返回 `202 Accepted`） |
| `POST` | `/api/sessions/:id/attachments` | Telegram `initData` | `multipart/form-data` 上传图片或任意文件至工作区 `.tele_bot_uploads/`（单图 ≤15MB / 文件 ≤25MB） |
| `GET` | `/api/sessions/:id/attachments/:attachmentId` | Telegram `initData` | 按会话归属校验读取用户上传附件或 Agent 生成图片（光栅图安全内联，SVG 等强制附件下载 + `sandbox` CSP） |
| `GET` | `/api/sessions/:id/permissions` | Telegram `initData` | 查询当前会话待处理的工具权限审批列表 |
| `POST` | `/api/sessions/:id/permissions/:token` | Telegram `initData` | 在工作台内批准或拒绝待审批工具调用（`{ optionId }` 或 `{ cancel: true }`），并同步更新 Telegram 卡片 |
| `GET` | `/api/sessions/:id/turns` | Telegram `initData` | 分页查询历史回合（`?limit=30&offset=0`） |
| `GET` | `/api/turns/:turnId` | Telegram `initData` | 获取单个回合完整正文、思考文本、工具轨迹与所属会话快照 |
| `GET` | `/api/sessions/:id/files` | Telegram `initData` | 只读列出工作区子目录（`?path=`，防逃逸校验） |
| `GET` | `/api/sessions/:id/file` | Telegram `initData` | 只读读取工作区文件内容（`?path=`，拦截二进制与大文件截断） |
| `GET` | `/api/sessions/:id/git-diff` | Telegram `initData` | 读取工作区当前 Git 分支、状态行与 Diff（校验会话归属权） |
| `POST` | `/api/export/mermaid` | Telegram `initData` | 生成签名 PNG/SVG/MMD 临时下载链接，支持 `deliverToChat: true` 直发对话 |
| `GET` | `/dl/:token/:fileName` | 一次性高熵 Token | 原生 HTTPS 文件下载（`Content-Disposition: attachment`，5 分钟 TTL） |
| `GET` | `/*` | 公开静态资源 | 托管 `webapp/dist/` 构建产物（SPA Fallback 至 `index.html`） |

> **兼容说明**：若同时开启旧版独立端口通知配置 `notifications.webhook.enabled: true`（默认 `127.0.0.1:8787`），`NotificationBus` 仍会额外监听 `GET /health` 与 `POST /notify`。常规部署推荐直接使用统一端口 `8788` 上的 `POST /webhook/notify`。
> **多白名单用户隔离**：当 `allowedUserIds` 配置多个用户时，所有会话列表、配置操作、回合详情、工作区浏览、导出直发与 WebSocket 广播均按会话 `ownerUserId` 严格隔离，跨用户访问返回 `403`。

### 1.3 WebSocket 实时事件与交互式终端协议（`/ws` & `/ws/terminal`）

1. **实时状态总线（`/ws?initData=...`）**：服务端仅推送当前已鉴权用户的 `hello`（含 `activeStreams` 与 `pendingPermissions`）及增量事件（[`src/shared/contracts.ts`](../src/shared/contracts.ts)）：
   - `{"type":"hello","ok":true,"activeStreams":[...],"pendingPermissions":[...]}`
   - `{"type":"turn_delta","payload":{...}}`
   - `{"type":"turn_finished","turnId":"...","sessionId":"...","turn":{...}}`
   - `{"type":"permission_requested","payload":{...}}`
   - `{"type":"permission_resolved","token":"...","sessionId":"...","statusText":"..."}`
   - `{"type":"session_updated","sessionId":"..."}`
   - `{"type":"quota_updated","sessionId":"..."}`
2. **会话工作区交互式终端（`/ws/terminal?sessionId=...&initData=...&cols=80&rows=24`）**：
   - 基于 `Bun.Terminal` 原生 POSIX PTY 在绑定会话 `workspaceRoot` 下启动登录 Shell（`SHELL -il`，可通过 `webapp.enableTerminal: false` 关闭）。启动子进程前只会从继承环境中移除 `TELEGRAM_BOT_TOKEN`、`TELE_BOT_WEBHOOK_SECRET` 与 `TUNNEL_TOKEN` 三项，本机其他 API Key 仍可能进入终端环境；登录 Shell 仍会加载用户 profile，也可能再次导出密钥。切换页签保留 64 KB 回放缓冲、15 分钟无连接自动清理、归档会话立即回收。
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
4. **路径归一化**：`workspaces.defaultWorkspace`、`workspaces.presets.*`、`workspaces.allowedRoots`、`session.dataDir` 与 `runtimes.overrides.*.resources.directory` 会自动展开 `~` 并解析为绝对路径。
5. **`allowedRoots` 与自定义路径**：`allowCustomPaths: false` 时只能使用预设工作区。`allowedRoots` 非空时，`validateWorkspacePath()` 会拒绝白名单根以外的自定义路径（按规范化字面路径前缀判断，不做 `realpath`）。`allowedRoots` 为空时不施加根目录限制。Mini App 浏览根的回退规则见上文 `/api/workspaces/browse`。
6. **有意默认的审批策略**：`session.defaultApprovalMode` 默认为 `auto_all`，写文件与执行命令等工具调用会自动放行。这是面向个人本机网关、且依赖 `telegram.allowedUserIds` 白名单的设计；同一会话可通过 `/approval` 或 Mini App 改为 `auto_readonly` / `ask`。

---

## 3. 零 VPS 接入 Mini App：Cloudflare Tunnel 部署

`tele_bot` 仅监听本机回环地址 `127.0.0.1:8788`，通过 `cloudflared` 主动向 Cloudflare Edge 发起出站加密隧道即可获得可信 HTTPS 域名（无需公网 IP、无需 VPS、无需在路由器/防火墙放行入站端口）。

### 方式 A（推荐）：Cloudflare 远程托管 Token + `systemd --user`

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

### 方式 B：本地配置文件模式

若希望完全通过命令行和本地 YAML 管理隧道配置，可使用模板 [`deploy/cloudflared-config.example.yml`](../deploy/cloudflared-config.example.yml)：

```bash
cloudflared tunnel login
cloudflared tunnel create tele-bot-miniapp
cloudflared tunnel route dns tele-bot-miniapp agent.yourdomain.com
cp deploy/cloudflared-config.example.yml ~/.cloudflared/config.yml
# 编辑填入 <TUNNEL_UUID>、用户名与域名后运行：
cloudflared tunnel run tele-bot-miniapp
```

隧道就绪后，在 `.env` 中设置 `TELE_BOT_WEBAPP_URL=https://agent.yourdomain.com`（或在 `config.yaml` 中设置 `webapp.publicUrl`）并重启 `tele_bot`。当 `publicUrl` 以 `https://` 开头且 `webapp.setMenuButton: true` 时，机器人启动会自动刷新聊天左下角的 **🖥️ 工作台** 按钮。

---

## 4. `tele_bot` 后台守护与更新发布流程

### 4.1 注册用户级守护服务

参考模板 [`deploy/tele-bot.service.example`](../deploy/tele-bot.service.example)：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/tele-bot.service.example ~/.config/systemd/user/tele-bot.service
# 按实际仓库路径与 bun/CLI 安装路径检查 ExecStart 与 Environment=PATH
systemctl --user daemon-reload
systemctl --user enable --now tele-bot.service
journalctl --user -u tele-bot.service -f
```

### 4.2 代码更新与前端重建

```bash
bun install
bun run web:install && bun run web:build
bun run typecheck && bun test && bun run smoke:runtimes
systemctl --user restart tele-bot.service
```

---

## 5. 常用诊断与排障速查

| 现象 | 检查命令 / 排查点 | 处理方式 |
| :--- | :--- | :--- |
| 某运行时不可用或认证失败 | `bun run smoke:runtimes` | 检查对应 CLI 是否在 `PATH`（以及 systemd `Environment=PATH`）中，并先在本机完成对应 CLI 登录 |
| `/api/*` 返回 `401` | 检查是否通过公网打开，或 `TELE_BOT_WEBAPP_URL` 是否正确 | Mini App 必须由 Telegram 客户端打开以注入签名 `initData`；经过 Cloudflare/反代时 `devBypass` 会被自动禁用 |
| 左下角未出现 `🖥️ 工作台` 按钮 | `curl http://127.0.0.1:8788/health` | 确认 `webapp.enabled: true`、`setMenuButton: true`、`publicUrl` 以 `https://` 开头并重启 `tele_bot`（Telegram 可能需要重新打开对话窗口刷新缓存） |
| Mermaid 未在 Telegram 群聊转图片 | 查看控制台 Chrome 检测日志 | 确认本机已安装 Chrome/Chromium，或在 `config.yaml` 显式指定 `telegram.chromeExecutablePath` |
| Widget 发送/更新失败 | `bun test tests/widget-panel.test.ts` | 确保 HTML 源码无 NUL 且 `zlib-9` 压缩体积 `<= 4,096` 字节、`chat_data <= 1,024` 字节 |
