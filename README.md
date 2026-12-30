# tele_bot

**用 Telegram 远程操作自己电脑上的编程 Agent。** 离开电脑后，你可以在手机上发一张报错截图，让 Agent 在指定项目里排查、跑测试，再打开工作台查看改动，决定是否继续。

支持 **Codex、Antigravity、OpenCode、Claude Code 和 Cursor**。Agent 在部署 tele_bot 的电脑或服务器上运行，使用那台机器上的项目文件、命令行工具和登录凭据。主机需要保持开机、联网。

| 想怎么用 | 从哪里开始 | 需要准备 |
| --- | --- | --- |
| 在 Telegram 聊天里派任务、跟进进度、处理授权 | [启动机器人](#启动机器人) | 一个 Bot 和至少一个能在主机上运行的 Agent，无需公网域名 |
| 在手机或电脑上切换会话、上传文件、审阅代码 | [接入工作台](#接入工作台) | 在机器人基础上构建 Mini App，配置 HTTPS 入口 |
| 退出终端后继续运行，更新网关时保留后台任务 | [Linux 后台运行](#linux-后台运行) | systemd 用户服务和独立 Worker，前两种用法都可启用 |

## 可以做什么

- **同时跟进多个项目。** 在不同 Telegram 话题里选择项目和 Agent，或在工作台里新建、导入、切换会话。每个会话有独立上下文。两个会话如果指向同一个目录，修改的仍是同一份文件。
- **边看边调整。** 实时阅读回复，展开工具调用查看进度和耗时，处理权限请求。任务执行时可以把下一条指令排队，也可以插队补充要求。工具是否并行由 Agent 决定。
- **在手机上审阅结果。** 工作台支持 Markdown、代码、公式和 Mermaid 图表。生成期间也能复制之前的回复，或复制最新回复的纯文本和 Markdown。
- **阅读项目文档。** 在工作区打开 Markdown，点 Mermaid 右上角全屏查看并缩放，点「查看源码」核对原文。支持 KaTeX 公式、工作区图片、HTTPS 图片和相对文档链接。跳到其他文件后可用左上角返回。
- **传文件、看改动。** 一次选择多个附件、粘贴截图，在工作台浏览目录、预览文件、查看 Git 差异。大文件支持分片上传，中断后在同一会话重新选择原文件即可续传。
- **预览 HTML 报告。** 用双指或加减按钮缩放，点百分比复位，切换自适应、横屏或桌面视口，或全屏阅读。点「文件操作」可重新加载、下载、发送和引用。工作区报告使用相对路径图片或 CSS 时，点「加载图片和样式」切换到静态预览。此模式停用报告脚本。点「返回原页」恢复原有交互。
- **在线播放音视频。** 在工作区点开文件，或在回复文件卡片中点「预览」。支持 MP4、WebM、MOV 视频和 MP3、M4A、WAV、OGG 音频，可拖动进度并选择 0.75 到 2 倍速。播放取决于浏览器的解码能力。如无法播放，可在下载限额内保存到本机。
- **直接阅读 PDF。** 可以翻页、缩放、搜索文字。再次搜索会跳到下一个匹配页。扫描件需要已有文字层才能搜索，需要密码的文件请下载后打开。
- **直接查看工作区外的交付文件。** 在回复中用本机绝对路径或 `file:///` 链接引用截图、HTML、PDF 或压缩包。阅读器能预览支持的图片和文档，也可以下载或主动发送到对话。文件须保留在原位置。管理员可用 `workspaces.allowedRoots` 和 `allowCustomPaths` 控制范围。
- **连续看当前会话的截图。** 点回复中的图片或图片文件的「预览」。左滑看下一张，右滑看上一张，电脑可用鼠标拖动或方向键。左上角显示位置，下载、发送和引用跟随当前图片。图库按已完成回复里的首次引用顺序排列，同一路径只出现一次。关闭再打开可更新列表。
- **按需开放更多能力。** 可以启用远程终端、语音转写和外部事件通知。模型切换、配额查询、上下文压缩和会话分支取决于所选 Agent 的支持情况。
- **查看运行情况。** 在「控制 → 运行概览」查看 Worker 连接、排队、工具并发和首字延迟。展开可查看当前会话最近 30 次请求的统计及最近 5 次的明细。数据保存在本机 SQLite，网关重启后保留，会话归档时清除。
- **定位慢请求。** 在「运行概览 → 展开指标」查看最近 5 条请求链路，按开始时间和耗时定位排队、会话打开、Agent、工具和回复投递延迟。使用 OpenTelemetry 和 Pi 官方遥测接口，链路保存在本地。详见[采集范围和数据保留](./docs/OPERATIONS.md#23-请求链路和网关统计)。
- **用 MCP 巡检多个系统。** 在已有的 `operations` 中设置 `mcp: true`，管理员私聊的 Agent 可调用 `tele_ops_check`。其他受信任的本机客户端可启动 `bun run --silent ops:mcp`。通过 `operations.services` 添加 HTTP、Cloudflare 边缘证书、systemd、Docker、磁盘、SQLite 和本机 Redis 检查。网关定时采集，Agent 可传回上次告警的 `fingerprint` 以省略重复详情。[接入示例和权限范围](./docs/OPERATIONS.md#通过-mcp-巡检) 启用后，在跨项目私聊中询问设备状态或节点负载时，系统会提示 Agent 优先使用监控缓存，无需逐个修改项目指令。
- **让 Agent 先做简短巡检。** 配置运维名单后，在监控机上运行 `bun run --silent ops:doctor --issues-only`。健康时只输出 `{"status":"ok"}`，异常时给出节点、原因和检查建议。用 `bun run --silent ops:doctor --minutes 15` 查看节点快照、本机队列和已上报的用量。命令只读本机数据库，不调用模型。[诊断说明](./docs/OPERATIONS.md#只读巡检)
- **查看多机状态。** 在 [运维配置](./docs/OPERATIONS.md#22-多机运维与告警) 中指定管理员后，可从「控制 → 运维」查看本机和最多 8 个远端网关的 CPU、内存趋势、执行数、排队数及近期告警。无需外部监控服务。
- **查看用量。** 在控制台查看当前上下文占用。Agent 提供整轮统计时，控制台会单独显示累计输入和输出，多次工具调用的累计用量不计入窗口占用率。

## 启动机器人

以下以 Codex 为例，先用 Telegram 长轮询完成第一轮对话。只用聊天功能时，可以跳过工作台的构建和公网配置。

### 1. 准备主机和账号

1. 安装 Git 和 [Bun](https://bun.sh/)（已验证版本为 `1.4.4`）。用将来运行服务的系统用户安装并登录 Codex CLI，在目标项目目录确认 `codex` 可以正常对话。
2. 在 Telegram 找到 [@BotFather](https://t.me/BotFather)，用 `/newbot` 创建机器人并保存 Token。准备好你自己的 Telegram 数字用户 ID。
3. 下载项目并安装依赖。下面的安装位置与仓库提供的 Linux 服务模板一致。

```bash
mkdir -p ~/projects/javascript
cd ~/projects/javascript
git clone https://github.com/yitom486/tele_bot.git
cd tele_bot
bun install
```

<details>
<summary>使用 Antigravity、OpenCode、Claude Code 或 Cursor</summary>

将下方配置的 `defaultRuntime`、`enabled` 和 `/new` 命令中的 `codex-native` 换成对应标识。也可以在 `enabled` 中列出多个标识，在创建会话时选择。

| Agent | 配置标识 | 主机上的准备工作 |
| --- | --- | --- |
| Codex | `codex-native` | 安装并登录 Codex CLI |
| Antigravity | `antigravity-cli` | 安装 `agy`，确认服务用户的 CLI 已登录 |
| OpenCode | `opencode` | 安装 `opencode` 并配置模型供应商 |
| Claude Code | `claude` | 配置 Claude Code 登录或 `ANTHROPIC_API_KEY` |
| Cursor | `cursor-cli` | 配置 Cursor CLI 登录或 `CURSOR_API_KEY` |

可运行 `bun run smoke:runtimes` 检查本机能发现哪些工具。此检查默认不发起真实模型请求，实际登录和调用结果以首次对话为准。

</details>

### 2. 配置访问权限和项目目录

在仓库根目录新建 `.env`，将两项示例值换成自己的信息。`ALLOWED_USER_IDS` 填允许操作机器人的用户数字 ID，多个 ID 用英文逗号分隔。不要填机器人的 ID 或 `@用户名`。

```dotenv
TELEGRAM_BOT_TOKEN=123456789:replace-with-your-bot-token
ALLOWED_USER_IDS=123456789
```

在同一目录新建 `config.yaml`。把两处 `~/projects/my-app` 换成主机上已存在的项目目录。`demo` 是这个目录在聊天命令里的别名。

```yaml
workspaces:
  defaultWorkspace: ~/projects/my-app
  presets:
    demo: ~/projects/my-app
  allowCustomPaths: false

runtimes:
  defaultRuntime: codex-native
  enabled: [codex-native]

session:
  defaultApprovalMode: ask

webapp:
  enabled: false
  enableTerminal: false
```

> **先确认权限再开放给其他人。** 上面的配置限制工作区选择，关闭远程终端，并在 Agent 发起权限请求时询问你。所有获准用户共享服务账号的系统权限，`ask` 无法隔离文件访问。建议使用只具备必要权限的系统账号。
>
> [完整配置示例](./config.example.yaml) 默认启用 `auto_all`、自定义工作区路径和远程终端，普通工具请求会自动获批。直接采用完整示例前请检查这些选项。`.env`、`config.yaml` 和 `data/` 中可能包含凭据、对话和文件，请勿提交到 Git。

在工作台打开 **控制 → 项目配置**，可以为当前会话单独导入其他 Agent 的 MCP 服务、启用项目规则或按需读取技能。面板会显示工具连接、规则发送和技能读取状态。规则会随普通消息发给模型，服务可执行主机命令，请先核对文件内容和程序来源。详见[配置入口、授权与撤销](./docs/PROJECT-CONFIG.md)。

按会话启用子智能体和工作流后，在输入框键入 `/p-` 选择命令，或在 Telegram 里直接发送。例如用 `/p-flow-check 检查附件上传` 运行项目工作流，用 `/p-agent-reviewer 评审本次修改` 请求当前 Agent 委派任务。实际委派能力取决于运行时。[查看文件示例和支持范围](./docs/PROJECT-CONFIG.md#调用项目子智能体与工作流)。

### 3. 验证第一轮对话

```bash
bun run start
```

保持进程运行，在 Telegram 私聊机器人，逐条发送以下消息。如果第二条命令创建了新话题，请进入该话题再发送后两条。

```text
/start
/new codex-native demo
/status
请只读查看当前目录，告诉我项目名称和测试命令，不修改文件。
```

确认 `/status` 显示预期的项目目录和 Agent，最后一条消息收到基于项目内容的回答，就跑通了从 Telegram 到主机的完整流程。

### 常用操作

| 场景 | Telegram 命令 |
| --- | --- |
| 打开控制面板、查看可用命令 | `/panel`、`/help` |
| 查看会话、工作区和当前状态 | `/sessions`、`/workspace`、`/status` |
| 选择模型、调整审批方式、查询额度 | `/model`、`/approval`、`/quota` |
| 查看登录指引、重新连接 Agent | `/auth`，然后在 `/panel` 中选择「重连」 |
| 查看或清空待执行的指令 | `/queue`、`/queue clear` |
| 给当前任务补充要求、停止执行 | `/steer 先只跑单元测试`、`/stop` |
| 压缩上下文、从当前会话开分支 | `/compact 保留测试结论`、`/fork 尝试另一种方案` |

想等当前任务做完就用**排队**。想马上调整方向就用**插队**。如果 Agent 不支持在执行中接收新指令，插队可能会中断当前回合。

## 接入工作台

**Mini App 和机器人使用同一个服务。** 先等前台任务结束，再按 `Ctrl+C` 停止刚才的测试进程，避免两个进程同时使用同一个 Bot Token 收消息。

### 1. 构建工作台

在仓库根目录执行以下命令。

```bash
bun run web:install
bun run web:build
```

用下面的内容**替换** `config.yaml` 中原来的 `webapp` 段。先保持终端关闭，确认确实需要远程命令行后再启用 `enableTerminal`。

```yaml
webapp:
  enabled: true
  host: 127.0.0.1
  port: 8788
  setMenuButton: true
  enableTerminal: false
```

### 2. 配置公网入口

将自己的 HTTPS 域名转发到 `http://127.0.0.1:8788`，让代理同时支持普通 HTTP 请求和 WebSocket 连接（`/ws`、`/ws/terminal`）。保持服务只监听本机回环地址。

| 现有条件 | 接入方式 |
| --- | --- |
| 主机在家里或内网，没有公网 IP | [Cloudflare Tunnel 配置模板](./deploy/cloudflared-config.example.yml) |
| 有公网服务器，想长期转发 | [frp 客户端](./deploy/frpc.example.toml) + [frp 服务端](./deploy/frps.example.toml) + [Caddy](./deploy/Caddyfile.edge.example) |
| 有公网服务器，想先验证线路 | SSH 反向隧道（`ssh -R`）+ Caddy |

[部署手册第 3 节](./docs/OPERATIONS.md) 给出了三种方案的完整步骤。使用仓库的 Caddy 模板时，公网服务器会直接提供前端文件。首次部署和每次前端更新都要将 `webapp/dist/` 的内容同步到对应站点目录（如 `/srv/tele-bot-webapp/agent/`）。

将下行追加到 `.env`，把示例域名换成实际地址。

```dotenv
TELE_BOT_WEBAPP_URL=https://agent.example.com
```

### 3. 验证连接

重新运行 `bun run start`，在另一个终端里检查本机服务和公网入口。第二条命令也要替换域名。

```bash
curl -fsS http://127.0.0.1:8788/health
curl -fsS https://agent.example.com/version.json
```

- 本机返回 `ok: true`、`hasDist: true`、`draining: false`，表示服务和前端文件已就绪。
- 公网返回的版本应与 `webapp/dist/version.json` 一致。
- 从 Telegram 私聊菜单打开 **工作台**，进入刚才的会话并发一条消息，确认能看到实时回复。直接在普通浏览器打开网址可能因缺少 Telegram 登录信息而返回 `401`。

如果远程访问延迟较高，可以再配置局域网、Tailscale 或 WebRTC 直连。保留公网 HTTPS 入口，首次加载、连接协商和断线回退仍会用到它。

**选装 EasyTier**。Linux x64 和 ARM64 可运行 `bun run easytier:install` 安装核心程序和 CLI，`bun run easytier:status` 检查安装。默认不下载、不启动。已有 EasyTier 网络可跳过安装，按[组网与接入指南](./docs/OPERATIONS.md#easytier)配置 `webapp.directOrigins.easytier`。手机须能访问该网络的 HTTPS 入口。

在地铁或高铁上建议保留「自动优选」。WebRTC 中断后，工作台会先使用备用线路。看到「稳定性复测中」时仍可继续聊天，直连通过复测后再参与选路。

顶部显示当前线路和预热后的网关往返耗时。各线路用同一个接口测速，WebRTC 心跳单独显示在诊断详情里。使用 WebRTC 时，可以看到局域网、公网 P2P 或 TURN 等标记。仅显示 P2P 时，直连的网络范围尚未确认。点网络图标查看当前线路和最近事件。需要排查连接时，点「WebRTC 诊断」旁的「展开详情」查看握手耗时、建连和心跳统计。遇到断连，可在刷新页面前点「复制诊断」保留近 15 分钟的连接记录。面板右上角的 × 只关闭网络面板。工作台右上角保留全屏和还原切换，收起或关闭工作台可用 Telegram 顶栏。[了解心跳复核和回退](./docs/OPERATIONS.md#线路质量和超时)

## Linux 后台运行

建议将网关和 Worker 分开运行。网关负责 Telegram 和工作台连接，Worker 负责执行 Agent 任务。这样单独更新网关时，Worker 可以继续执行当前任务。

首次切换前，先等前台任务结束并退出 `bun run start`。在 `.env` 追加一行。

```dotenv
TELE_BOT_RUNTIME_HOST_MODE=worker_socket
```

将[网关模板](./deploy/tele-bot.service.example)和 [Worker 模板](./deploy/tele-bot-worker.service.example)安装为当前用户的服务。

```bash
mkdir -p ~/.config/systemd/user
cp deploy/tele-bot.service.example ~/.config/systemd/user/tele-bot.service
cp deploy/tele-bot-worker.service.example ~/.config/systemd/user/tele-bot-worker.service
```

两份模板都假定仓库位于 `~/projects/javascript/tele_bot`，Bun 位于 `~/.bun/bin/bun`。用 `pwd`、`command -v bun` 和 `command -v codex` 核对实际路径。如有差异，先修改两份服务文件中的 `WorkingDirectory`、`ExecStart` 和 `Environment=PATH`。

```bash
systemctl --user daemon-reload
systemctl --user enable --now tele-bot-worker.service tele-bot.service
systemctl --user is-active tele-bot-worker.service tele-bot.service
```

两项都应返回 `active`。需要在用户退出登录后继续运行时，可按主机权限执行 `loginctl enable-linger "$USER"`。

## 更新与排障

以下命令适用于已按上文安装的 systemd 用户服务。更新前先保存本地修改，备份 `.env`、`config.yaml` 和会话数据（默认在 `data/`）。在仓库根目录运行 `git pull --ff-only` 和 `bun install`。启用了工作台时，再运行 `bun run web:install`。

| 更新范围 | 如何操作 | 对运行中任务的影响 |
| --- | --- | --- |
| 只有工作台前端 | `bun run web:build`，完成后重新打开工作台 | 原子切换静态文件，网关和 Worker 都保持运行 |
| 只有机器人或网关 | 检查通过后执行 `bun run deploy:reload` | 通知网关平滑重载，独立 Worker 保持运行 |
| 工作台和网关 | `bun run deploy` | 执行完整检查、构建工作台并平滑重载网关，独立 Worker 保持运行 |
| Worker 代码或它读取的配置 | 等待所有任务结束，从独立终端执行 `systemctl --user restart tele-bot-worker.service` | **会中断仍在执行的 Agent 任务** |

> 切勿让正在执行任务的 Worker 重启自己。操作前检查会话、队列、待审批请求和压缩进度。启用工作台时，还可查看 `/health` 的 `activeTurns`。默认单进程模式下，更新网关也请等任务结束。

遇到问题时，先查看两个服务的最近日志。

```bash
journalctl --user -u tele-bot.service -u tele-bot-worker.service -n 60 --no-pager
```

| 现象 | 优先检查 |
| --- | --- |
| 机器人不回复 | 检查 Token、`ALLOWED_USER_IDS` 和主机网络，确认没有其他进程在轮询同一个 Bot |
| 命令行能用，后台提示找不到 Agent 或要求登录 | 核对服务运行用户、`PATH` 和该用户的 CLI 登录状态。独立模式下重点检查 Worker |
| 工作台打不开或显示旧版本 | 检查 `TELE_BOT_WEBAPP_URL`、`/health` 和公网 `/version.json`，确认代理指向本次构建 |
| 能看历史记录，收不到实时回复 | 检查反向代理的 WebSocket 转发和工作台顶部的网络状态 |

## 更多资料

- [环境变量示例](./.env.example) · [完整配置示例](./config.example.yaml) · [部署模板](./deploy/)
- [运维手册](./docs/OPERATIONS.md)涵盖网络接入、资源限制、发布流程、接口和常见故障。
- [架构说明](./docs/ARCHITECTURE.md)和[贡献指南](./AGENTS.md)介绍 Bun、TypeScript、React 与 ACP 的集成方式、开发规范和测试命令。

[MIT 许可证](./LICENSE)
