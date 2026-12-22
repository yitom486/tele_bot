# 项目 MCP 与 Agent 配置

## 当前可以怎么用

创建会话时选中实际项目目录。`tele_bot` 把 `workspaceRoot` 传给 ACP 客户端。原生读取哪些文件、是否信任项目，由对应 Agent 和启动方式决定。仓库中的配置需要存在于 **Worker 运行的主机** 上。手机上传一个配置文件到附件区不会改变项目设置。

| 运行时 | 项目级 MCP 入口 | 规则与技能 |
| --- | --- | --- |
| Antigravity CLI | [`.agents/mcp_config.json`](https://antigravity.google/docs/mcp) | [工作区发现规则](https://antigravity.google/docs/customization-discovery/?tab=cli)覆盖 `AGENTS.md`、`GEMINI.md`、`.agents/rules/` 和 `.agents/skills/` 等 |
| Codex | [受信任项目的 `.codex/config.toml`](https://developers.openai.com/codex/mcp/) 中的 `[mcp_servers]` | [技能发现](https://developers.openai.com/codex/skills/)从当前目录向上检查 `.agents/skills/`，到仓库根为止 |
| Claude Code | [项目根的 `.mcp.json`](https://code.claude.com/docs/en/mcp) | `CLAUDE.md` 与 [`.claude/skills/`](https://code.claude.com/docs/en/skills) 留给运行时处理 |
| OpenCode | [`opencode.json` 或 `opencode.jsonc` 的 `mcp`](https://opencode.ai/docs/mcp-servers/) | [项目技能](https://opencode.ai/docs/skills/)兼容 `.agents/skills/` 和 `.claude/skills/`。[规则](https://opencode.ai/docs/instructions/)优先读取 `AGENTS.md`，可回退到 `CLAUDE.md` |
| Cursor | [编辑器的 `.cursor/mcp.json`](https://cursor.com/docs/context/mcp) | `cursor-cli` 的 ACP 模式需独立验收 |

表中列出上游文档规定的候选入口。当前没有对各个版本的 ACP 模式逐项进行真实账号验收。排障时先检查会话所在目录和 Agent 自己报告的工具列表。避免把同一个服务又写入网关配置，造成重复启动。

### 网关已提供的配置

- `config.yaml` 中的 `mcp.servers` 适用于各工作区，`runtimes.overrides.<id>.mcpServers` 覆盖同名条目。网关不会自动把仓库里的 MCP 文件合并进这份列表。`mcp.orchestrationMode: off` 关闭网关编排，仍可直传描述符。
- `runtimes.overrides.<id>.resources.directory` 为同一运行时指定一个共享目录，可提供 `AGENTS.md` 与 `skills/<name>/SKILL.md`。相对路径按配置文件目录解析。不要把项目 A 的私有目录配置成所有项目共享的资源。
- ACP 的资源报告可记录规则准备、传递与技能暴露情况。它不能证明模型实际使用了某个技能，也不能列出运行时自行加载的所有项目配置。

## 在控制台使用

进入当前会话的 **控制 → 项目配置 → 查看配置**。打开面板和「重新扫描」只查文件与现有连接状态，不启动项目 MCP。使用独立 Worker 时，扫描、授权和进程都在 Worker 一侧。修改配置后重新扫描即可查看变化。

| 状态 | 含义和操作 |
| --- | --- |
| 原生配置 | 文件属于当前运行时的标准入口。网关不会重复导入，是否生效请查看 Agent 自身的工具列表。 |
| 待授权 | 来自其他运行时的声明，可按服务导入。先在项目中核对原文件、启动命令和依赖，再点击「导入」。 |
| 下次连接启用 | 已保存本会话的授权。发送下一条消息或点击上方的连接按钮，再重新扫描。 |
| 上游已连接 | Worker 已取得工具列表。Agent 还未向代理查询工具。 |
| Agent 已查询工具 | 会话代理收到工具列表请求。具体工具是否被调用以实际轨迹为准。 |
| 重名、无法导入、连接失败 | 检查来源、禁用选项、名称、格式与地址。上游失败不会把原始命令交给 Agent 再启动一次。 |
| 授权已过期 | 原文件变化、丢失或有新冲突。原连接可能仍在运行，空闲时撤销旧授权并重新检查新配置。 |

### 跨 Agent 复用规则与技能

例如在 Codex 会话里使用项目的 `.agents/rules/review.md`，或在 Antigravity 会话里读取 `.claude/skills/review/SKILL.md`。先在工作区核对文件内容，再选择「启用规则」或「启用技能」。只授权可信、可发送给模型的内容。文件中的指令可能影响 Agent 的工具操作。

- **规则**会随每条普通消息和显式项目命令以用户上下文发送，不改变网关保存的用户原文。父目录规则排在子目录之前。运行时原生斜杠命令、原生插队与历史回放不追加规则。规则会占用上下文，每会话合计限 16 KiB。
- **技能**在消息中只列出目录名。支持 HTTP MCP 的 Agent 可以调用会话专属的 `tele_bot_skills` 代理中的 `read_project_skill`，按名称读取已授权的 `SKILL.md`。每份限 64 KiB。工具只返回正文，不读取同目录脚本或其他文件。名称仅支持 1 到 96 个英文字母、数字、点、下划线和连字符。忽略大小写后重名的技能不允许导入。
- **停用**会断开当前空闲连接。新连接只加载指纹仍匹配的文件。文件变更时，已有连接保留之前核对过的副本，停用旧授权后可重新核对并启用。已发送的内容可能保留在 Agent 的历史、工具记录或回复中。

| 资源状态 | 依据 |
| --- | --- |
| 已发现、由 Agent 处理 | 扫描发现文件。原生入口由运行时自行判断是否加载，网关不重复注入。 |
| 可启用、下次连接启用 | 当前会话尚未授权，或已授权但尚未准备好。 |
| 已准备 | 当前连接已准备好规则或技能副本。 |
| 已随消息发送 | 携带该规则的普通消息在当前连接成功返回。 |
| 已查询技能列表、工具已读取正文 | 技能代理收到工具列表请求，或按名称成功处理了该技能的读取请求。无法据此确认模型遵从了文件中的指令。 |

### 调用项目子智能体与工作流

先在 **控制 → 项目配置 → 查看配置** 核对文件，按当前会话启用。输入框键入 `/p-` 可补全已启用的命令，选择后仍需手动发送。Telegram 聊天也支持直接输入完整命令。命令只作用于本轮，忙碌时默认排队。发送前 Worker 再次检查文件指纹、重名和授权，变更后需要重新核对。网关保存用户输入的命令，Agent 可能保留展开的指令和任务内容。

#### 工作流

在项目中创建 `.agents/workflows/check.md`，写入以下内容。

```markdown
先列出本次修改涉及的模块，再检查相关测试，最后按影响范围给出回归建议。
```

启用后发送 `/p-flow-check 重点查看附件上传`。Worker 把 Markdown 正文和可选参数交给当前 Agent，按照当前会话的审批设置处理。工作流是一次模型请求，网关不解释脚本、变量或步骤依赖。可选 YAML 文件头仅支持 `name`、`description`。

#### 子智能体

例如创建 `.agents/agents/reviewer.md`。

```markdown
---
name: reviewer
description: 检查改动和遗漏的边界测试
---
评审给定模块的改动，列出发现的问题、对应文件和复现方式。
```

启用后发送 `/p-agent-reviewer 检查上传重试逻辑`。任务说明必填。控制台的「已请求委派」表示携带请求的消息已成功返回。实际是否启动、完成或失败取决于当前 Agent，请查看执行记录中的子智能体事件。未收到事件时不能确认执行结果。

| 当前运行时 | 可按名称请求委派的项目文件 |
| --- | --- |
| [Antigravity](https://antigravity.google/docs/subagents/) | `.agents/agents/<名称>.md` 或 `.agents/agents/<名称>/agent.md` |
| [Claude](https://code.claude.com/docs/en/sub-agents) | `.claude/agents/<名称>.md` |
| [OpenCode](https://opencode.ai/docs/agents/) | `.opencode/agents/<名称>.md` |

网关只扫描表中列出的层级。匹配当前运行时的子智能体按名称委派，角色、权限和依赖由运行时解析。Antigravity 和 Claude 的原生文件需要提供 `name` 和 `description`，OpenCode 取文件名。撤销命令授权只关闭网关快捷入口，不会禁用运行时原生发现。

跨运行时委派会将角色正文发给当前模型，请求它交给独立子智能体处理。仅支持纯 Markdown 或包含 `name`、`description`、`subagent: true`、`mode: subagent` 或 `mode: all` 的文件头。带有工具权限、模型、钩子等其他配置的文件无法跨运行时启用。网关不会自动创建新进程代替不支持委派的运行时。

每个文件最多 16 KiB。命令名取文件头中的名称或文件名，须以英文字母或数字开头，可含英文字母、数字、下划线、连字符和点，最多 64 个字符。命令统一转为小写。同类命令重名、禁用、声明只允许主智能体或文件头无法解析时不可启用。`/p-agent-` 和 `/p-flow-` 为项目保留前缀。

### 跨运行时 MCP 示例

例如在已配置 Claude Code 的项目里使用 Codex 会话。项目根的 `.mcp.json` 可以声明一个已安装的 stdio 服务。

```json
{
  "mcpServers": {
    "project-docs": { "command": "my-docs-server", "args": ["--root", "."] }
  }
}
```

把示例中的命令换成实际可用的程序。当前会话是 Codex 时，可从此文件选择导入。切换到 Claude 会话时，同一个文件标为原生配置。新会话、分叉会话和其他用户均不继承导入授权。

**只授权信任的仓库与程序。** stdio 服务以 Worker 的系统账号运行，可以访问该账号可读写的文件。独立进程和工作目录不提供操作系统级沙箱。HTTP 服务可以接收工具参数。授权与当前用户、会话、运行时、工作区真实路径、配置文件路径及完整内容绑定，外部程序和脚本本身的变化不在该指纹范围内。使用固定版本并检查依赖。原生配置遵循 Agent 自身的信任策略。

- 授权保存在运行时进程内，每会话的 MCP 服务、规则、技能、子智能体、工作流各最多 8 项。Worker 重启后清空。独立 Worker 模式下单独重启网关会保留授权。在进程内模式下重启网关会清空授权。
- 导入或撤销会断开该会话的空闲连接，保留会话绑定。有任务、排队、建连、授权或审批等活动时会拒绝修改。再次连接时按新配置加载，旧的工具列表和进程随原连接释放。
- 支持标准 stdio 命令、字符串参数、字面量环境变量，以及 HTTPS 或回环 HTTP 的 Streamable HTTP 服务和字面量请求头。网关不会展开项目中的环境变量引用。禁用的服务、额外启动参数、独立 `cwd`、不支持的认证选项等会阻止导入。stdio 的启动目录固定为会话工作区。
- 项目工具通过独立的 `tele_bot_project` 回环代理提供给支持 HTTP MCP 的 Agent。关闭编排时各个工具单独暴露，开启时沿用 `mcp.orchestrationMode`。网关不会向 Agent 直传项目命令。上游连接状态与 Agent 查询状态分开展示。
- 查找从真实工作区向上到允许范围内的 Git 或 Jujutsu 仓库根，最多查找 24 层。找不到根时仅检查工作区本身。跳过链接，单个 MCP 配置限 256 KiB，扫描结果分别限制为 128 个服务和 128 项资源。为避免重复启动，跨来源同名服务、与网关配置同名的服务以及保留名称均不允许导入。
- 规则入口包括 `AGENTS.md`、`GEMINI.md`、`CLAUDE.md`、`.agents/AGENTS.md`、`.agents/GEMINI.md`、`.agents/rules/*.md`。技能入口为 `.agents/skills`、`.claude/skills` 和 `.opencode/skills` 下一级目录中的 `SKILL.md`。项目配置接口不返回正文。插件、钩子和清单仅展示发现结果，不执行脚本或跟随清单中的路径。

## 后续范围

优先验证不同 Agent 真实 ACP 模式对原生配置的读取结果。可执行插件管理仍需单独设计。
