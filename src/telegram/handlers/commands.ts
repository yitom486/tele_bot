import { InlineKeyboard } from "grammy";
import { formatCommandPrompt } from "@yitom/acp-client";
import { formatRedactedConfigSummary } from "../../config/loader";
import { isAntigravityRuntimeId } from "../../shared/gateway-env";
import { buildQuickWorkspaceEntries } from "../../domain/rules";
import { directoryExistsSync } from "../../webapp/workspace-fs";
import { buildQuickReplyKeyboard, sendRichMessageSafe } from "../bot-api-10";
import {
  buildQueuePanel,
  buildRuntimePickerKeyboard,
  buildSessionsListKeyboard,
  buildSlashCommandsKeyboard,
  buildWorkspacePickerKeyboard,
  formatWorkspaceListMarkdown,
} from "../commands/pickers";
import {
  buildQuotaRichMessage,
  buildStatusRichMessage,
  formatApprovalModeBadge,
} from "../rich-renderer";
import { buildApprovalModeKeyboard } from "../status-card";
import type { TelegramHandlerContext } from "./context";

export function registerCommandHandlers(hctx: TelegramHandlerContext): void {
  const {
    deps: { bot, config, repo, sessionManager, sessionService, turnService, panelManager },
    tokens,
    getThreadId,
    getUserId,
    getBotUsername,
    resolveCurrentSession,
    requireCurrentSession,
    sendModelPicker,
    sendConfigCenter,
    promptForRename,
  } = hctx;

  bot.command(["start", "help"], async (ctx) => {
    const runtimes = sessionManager
      .listRuntimeCatalog()
      .filter((e) => e.enabled)
      .map(
        (av) =>
          `- **${av.name}** (\`${av.id}\`): ${av.commandFound ? "已检测到命令" : "未在 PATH 检测到"} · ${av.authReady ? "凭证就绪" : "待认证"}`,
      )
      .join("\n");

    const md = [
      `# 🤖 ACP 多运行时智能体控制台`,
      `每个私聊话题（Topic）绑定一个完全隔离的 \`(Runtime, Workspace, Session)\`，互不串线。`,
      ``,
      `### 已启用运行时`,
      runtimes,
      ``,
      `### 常用指令`,
      `- \`/new [runtime] [workspace]\` — 新建隔离会话话题`,
      `- \`/panel\` 或 \`/status\` — 弹出/刷新控制面板与实时状态`,
      `- \`/model\` — 一屏切换模型、思考等级（Low/Med/High/Extra）与模式`,
      `- \`/config\` — 动态配置中心（显示开关、Code Mode、审批等）`,
      `- \`/rename [新名字]\` — 重命名当前会话并同步到侧边栏`,
      `- \`/approval\` — 一键切换审批模式（默认：⚡ 全自动）`,
      `- \`/quota\` — 查询当前运行时配额与速率限制`,
      `- \`/cmds\` / \`/run <name> [args]\` — 查看并调用 Agent 原生斜杠命令`,
      `- \`/sessions\` — 查看/切换全部活跃会话与直达话题`,
      `- \`/stop\` — 立即中断当前正在生成的回复`,
      `- \`/steer <内容>\` — 原地注入纠偏（或中断插队）优先执行新指令`,
      `- \`/compact [重点说明]\` — 主动压缩当前会话上下文（原生运行时支持）`,
      `- \`/rewind [轮数]\` — 回退历史轮次/检查点（原生运行时支持）`,
      `- \`/fork [新标题]\` — 从当前会话分叉出独立新会话/话题（支持分叉的运行时可用）`,
      `- \`/goal [目标内容 | clear]\` — 查看、设置或清除 Codex 线程目标`,
      `- \`/review [base <分支> | commit <sha> | 说明]\` — 启动 Codex 原生代码评审（默认审查未提交变更）`,
      `- \`/queue [clear]\` — 查看或清空当前会话的持久化排队队列`,
      `- \`/auth\` — 查看当前运行时认证状态与登录方法`,
      `- \`/archive\` — 关闭并归档当前话题会话`,
    ].join("\n");

    const startKb = buildRuntimePickerKeyboard(sessionManager.listRuntimeCatalog(), tokens, false);
    const webUrl = config.webapp.enabled ? config.webapp.publicUrl.trim() : "";
    if (webUrl.startsWith("https://")) {
      startKb.row().webApp("🖥️ 打开全屏工作台 (Mini App)", webUrl);
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: md },
      fallbackPlain: md.replace(/[#`*]/g, ""),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: startKb,
    });

    if (config.telegram.replyKeyboardQuickBar && ctx.chat.type === "private") {
      await bot.api
        .sendMessage(ctx.chat.id, "⌨️ 已启用底部快捷控制条", {
          ...(getThreadId(ctx) > 0 ? { message_thread_id: getThreadId(ctx) } : {}),
          reply_markup: buildQuickReplyKeyboard(),
          disable_notification: true,
        })
        .catch(() => undefined);
    }
  });

  bot.command("new", async (ctx) => {
    const rawArgs = ctx.match?.trim() ?? "";
    const parts = rawArgs ? rawArgs.split(/\s+/) : [];
    const argRuntime = parts[0];
    const argWorkspace = parts.slice(1).join(" ");

    if (argRuntime && argWorkspace) {
      await sessionService.createIsolatedSession({
        chatId: ctx.chat.id,
        userId: ctx.from?.id,
        currentThreadId: getThreadId(ctx),
        isPrivateChat: ctx.chat.type === "private",
        runtimeId: argRuntime,
        workspacePath: argWorkspace,
      });
      return;
    }

    if (argRuntime) {
      const rt = sessionManager.resolveRuntime(argRuntime);
      if (rt) {
        const uid = getUserId(ctx);
        const quickWorkspaces = uid
          ? buildQuickWorkspaceEntries(
              (repo.getUserPrefs(uid)?.pinnedWorkspaces ?? []).filter(directoryExistsSync),
              repo.listRecentWorkspaces(uid, 8).filter((r) => directoryExistsSync(r.workspaceRoot)),
            )
          : undefined;
        await sendRichMessageSafe(bot.api, {
          chatId: ctx.chat.id,
          threadId: getThreadId(ctx),
          richMessage: { markdown: formatWorkspaceListMarkdown(config, rt.name, quickWorkspaces) },
          fallbackPlain: `为 ${rt.name} 选择工作区目录`,
          preferRich: config.telegram.preferRichMessages,
          replyMarkup: buildWorkspacePickerKeyboard(config, rt.id, tokens, quickWorkspaces),
        });
        return;
      }
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: "### 🚀 新建隔离会话\n请选择要使用的 Agent 运行时：" },
      fallbackPlain: "🚀 新建隔离会话：请选择要使用的 Agent 运行时",
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildRuntimePickerKeyboard(sessionManager.listRuntimeCatalog(), tokens, false),
    });
  });

  bot.command(["panel", "status"], async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;

    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;

    if (ctx.match?.trim() === "raw") {
      const redacted = JSON.stringify(formatRedactedConfigSummary(config), null, 2);
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `\`\`\`json\n${redacted}\n\`\`\`` },
        fallbackPlain: redacted,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    await panelManager.sendAndPinControlPanel(session.id);
    const card = buildStatusRichMessage(view);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: card.richMessage,
      fallbackHtml: card.fallbackHtml,
      fallbackPlain: card.fallbackPlain,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("model", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendModelPicker(ctx.chat.id, getThreadId(ctx), view);
  });

  bot.command("config", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendConfigCenter(ctx.chat.id, getThreadId(ctx), view);
  });

  bot.command("rename", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const newName = ctx.match?.trim() ?? "";
    const threadId = getThreadId(ctx);

    if (!newName) {
      await promptForRename(ctx.chat.id, threadId, session);
      return;
    }

    if (newName.toLowerCase() === "reset") {
      await sessionService.renameSession(session.id, null);
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId,
        richMessage: { markdown: "🔄 已解除自定义名称锁定，恢复由 Agent / 首轮对话自动命名。" },
        fallbackPlain: "🔄 已恢复自动命名。",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const updated = await sessionService.renameSession(session.id, newName);
    const finalName = updated?.record.customTitle ?? newName;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId,
      richMessage: {
        markdown: `✅ 已重命名当前会话为：**${finalName}**（侧边栏话题标题已同步更新）`,
      },
      fallbackPlain: `✅ 已重命名为：${finalName}`,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command(["approval", "mode"], async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(view.record.approvalMode)}**\n- **全自动**：所有工具请求自动放行\n- **只读自动**：读/搜索类工具自动放行，写入/执行弹窗确认\n- **全部询问**：每次敏感工具调用都弹出审批按钮`,
      },
      fallbackPlain: `当前审批策略: ${view.record.approvalMode}`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildApprovalModeKeyboard(session.id, view.record.approvalMode),
    });
  });

  bot.command("quota", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const { quota, view } = await sessionService.refreshQuota(session.id);
    if (!view) return;

    const card = buildQuotaRichMessage(view.runtimeName, quota, view.capabilities.supportsQuota);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: card.richMessage,
      fallbackHtml: card.fallbackHtml,
      fallbackPlain: card.fallbackPlain,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("stop", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await turnService.cancelTurn(session.id);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: "⏹ 已发送停止信号给当前 Agent 会话。" },
      fallbackPlain: "⏹ 已发送停止信号。",
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("steer", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const text = ctx.match?.trim() ?? "";
    if (!text) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: "用法：`/steer <新指令>`（立即中断当前任务并插队优先执行）" },
        fallbackPlain: "用法：/steer <新指令>（立即中断当前任务并插队优先执行）",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }
    hctx.dispatchTurn({
      chatId: ctx.chat.id,
      inboundThreadId: getThreadId(ctx),
      sessionId: session.id,
      promptText: text,
      displayPrompt: text,
      replyToMessageId: ctx.message?.message_id,
      whenBusy: "steer",
    });
  });

  bot.command("compact", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const instructions = ctx.match?.trim() || undefined;
    const res = await sessionService.compactSession(session.id, instructions ? { instructions } : {});
    if (!res.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `⚠️ 无法压缩上下文：${res.error}` },
        fallbackPlain: `⚠️ 无法压缩上下文：${res.error}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: instructions
          ? `🗜️ 已触发上下文压缩（重点：${instructions}）。`
          : "🗜️ 已触发上下文压缩。",
      },
      fallbackPlain: instructions
        ? `🗜️ 已触发上下文压缩（重点：${instructions}）。`
        : "🗜️ 已触发上下文压缩。",
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("rewind", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const raw = ctx.match?.trim() ?? "";
    const parsedTurns = raw ? Number(raw) : 1;
    if (!Number.isInteger(parsedTurns) || parsedTurns < 1 || parsedTurns > 20) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: "用法：`/rewind [轮数]`（轮数范围 1~20，默认 1）" },
        fallbackPlain: "用法：/rewind [轮数]（轮数范围 1~20，默认 1）",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }
    const res = await sessionService.rewindSession(session.id, { numTurns: parsedTurns });
    if (!res.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `⚠️ 无法回退轮次：${res.error}` },
        fallbackPlain: `⚠️ 无法回退轮次：${res.error}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: `⏪ 已回退最近 ${parsedTurns} 轮上下文。` },
      fallbackPlain: `⏪ 已回退最近 ${parsedTurns} 轮上下文。`,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("fork", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const title = ctx.match?.trim() || undefined;
    const res = await sessionService.forkSession(session.id, { title });
    if (!res.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `⚠️ 无法分叉会话：${res.error}` },
        fallbackPlain: `⚠️ 无法分叉会话：${res.error}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }
    if (!res.topicCreated) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: {
          markdown: `🌿 已分叉并切换到新会话：**${res.record.customTitle || res.record.title}**（\`${res.record.id.slice(0, 8)}\`）`,
        },
        fallbackPlain: `🌿 已分叉并切换到新会话：${res.record.customTitle || res.record.title}`,
        preferRich: config.telegram.preferRichMessages,
      });
    }
  });

  bot.command("goal", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const raw = ctx.match?.trim() ?? "";
    if (!raw) {
      const res = await sessionService.getThreadGoal(session.id);
      if (!res.ok) {
        await sendRichMessageSafe(bot.api, {
          chatId: ctx.chat.id,
          threadId: getThreadId(ctx),
          richMessage: { markdown: `⚠️ 无法读取线程目标：${res.error}` },
          fallbackPlain: `⚠️ 无法读取线程目标：${res.error}`,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
      const msg = res.goal
        ? `🎯 **当前线程目标**（${res.goal.status ?? "active"}）：\n${res.goal.objective}`
        : "🎯 当前线程尚未设置目标。发送 `/goal <目标内容>` 即可设置。";
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: msg },
        fallbackPlain: msg.replace(/[*`]/g, ""),
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    if (raw.toLowerCase() === "clear") {
      const res = await sessionService.clearThreadGoal(session.id);
      const msg = res.ok ? "🎯 已清除当前线程目标。" : `⚠️ 无法清除线程目标：${res.error}`;
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: msg },
        fallbackPlain: msg,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const res = await sessionService.setThreadGoal(session.id, { objective: raw });
    const msg = res.ok
      ? `🎯 已设置线程目标：\n${res.goal?.objective ?? raw}`
      : `⚠️ 无法设置线程目标：${res.error}`;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: msg },
      fallbackPlain: msg,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("review", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const raw = ctx.match?.trim() ?? "";
    let target:
      | { type: "uncommittedChanges" }
      | { type: "baseBranch"; branch: string }
      | { type: "commit"; sha: string }
      | { type: "custom"; instructions: string };

    if (!raw || raw.toLowerCase() === "uncommitted") {
      target = { type: "uncommittedChanges" };
    } else if (/^base\s+\S+/i.test(raw)) {
      target = { type: "baseBranch", branch: raw.replace(/^base\s+/i, "").trim() };
    } else if (/^commit\s+\S+/i.test(raw)) {
      target = { type: "commit", sha: raw.replace(/^commit\s+/i, "").trim() };
    } else {
      target = { type: "custom", instructions: raw };
    }

    const res = await sessionService.startCodeReview(session.id, target);
    const label =
      target.type === "uncommittedChanges"
        ? "未提交变更"
        : target.type === "baseBranch"
          ? `对比分支 ${target.branch}`
          : target.type === "commit"
            ? `提交 ${target.sha}`
            : `自定义：${target.instructions.slice(0, 60)}`;
    const msg = res.ok
      ? `🔎 已启动 Codex 原生代码评审（${label}）。`
      : `⚠️ 无法启动代码评审：${res.error}`;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: msg },
      fallbackPlain: msg,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("queue", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const arg = ctx.match?.trim().toLowerCase() ?? "";
    if (arg === "clear") {
      const removed = turnService.clearQueuedPrompts(session.id);
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `🧹 已清空当前会话排队队列（共移除 ${removed} 条）。` },
        fallbackPlain: `🧹 已清空当前会话排队队列（共移除 ${removed} 条）。`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const items = turnService.listQueuedPrompts(session.id);
    const panel = buildQueuePanel(session.id, items, tokens);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: panel.markdown },
      fallbackPlain: panel.plainFallback,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: panel.keyboard,
    });
  });

  bot.command("sessions", async (ctx) => {
    const list = repo.listSessions({ chatId: ctx.chat.id, limit: 25 });
    if (list.length === 0) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: "暂无活跃会话，请发送 `/new` 创建一个。" },
        fallbackPlain: "暂无活跃会话，请发送 /new 创建一个。",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const userId = getUserId(ctx);
    const activeId = userId ? repo.getUserPrefs(userId)?.activeSessionId ?? null : null;

    const lines = list.map((s, i) => {
      const v = sessionManager.getRuntimeView(s.id);
      const st = v?.connectionStatus === "connected" ? "🟢" : "⚪";
      const curMark = s.id === activeId ? " `当前默认`" : "";
      const name = s.customTitle || s.agentTitle || s.title;
      return `${i + 1}. ${st} **${name}**${curMark}\n   - 运行时: \`${s.runtimeId}\` · 模型: \`${v?.meta.modelLabel ?? "—"}\` · 思考: \`${v?.meta.thinkingLabel ?? "—"}\`\n   - 工作区: \`${s.workspaceRoot}\` · Topic #${s.threadId}`;
    });

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: `### 📚 活跃会话列表 (${list.length})\n\n${lines.join("\n\n")}` },
      fallbackPlain: lines.join("\n"),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildSessionsListKeyboard(list, activeId, getBotUsername(), tokens),
    });
  });

  bot.command("workspace", async (ctx) => {
    const { session } = await resolveCurrentSession(ctx);
    const runtimeId = session?.runtimeId ?? config.runtimes.defaultRuntime;
    const rt = sessionManager.resolveRuntime(runtimeId);
    const uid = getUserId(ctx);
    const quickWorkspaces = uid
      ? buildQuickWorkspaceEntries(
          (repo.getUserPrefs(uid)?.pinnedWorkspaces ?? []).filter(directoryExistsSync),
          repo.listRecentWorkspaces(uid, 8).filter((r) => directoryExistsSync(r.workspaceRoot)),
        )
      : undefined;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: [
          `### 📁 工作区管理`,
          session ? `- **当前工作区**: \`${session.workspaceRoot}\`` : "- 当前尚未绑定工作区",
          `\n${formatWorkspaceListMarkdown(config, rt?.name ?? runtimeId, quickWorkspaces)}`,
        ].join("\n"),
      },
      fallbackPlain: `当前工作区: ${session?.workspaceRoot ?? "未绑定"}`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildWorkspacePickerKeyboard(config, runtimeId, tokens, quickWorkspaces),
    });
  });

  bot.command("cmds", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    if (view.availableCommands.length === 0) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `ℹ️ **${view.runtimeName}** 暂未通告原生斜杠命令。` },
        fallbackPlain: `ℹ️ ${view.runtimeName} 暂未通告原生斜杠命令。`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: `### ⌨️ ${view.runtimeName} 原生命令\n点击按钮直接触发，或使用 \`/run <command> [args]\` 传参调用：`,
      },
      fallbackPlain: `${view.runtimeName} 原生命令：使用 /run <command> [args] 调用`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildSlashCommandsKeyboard(session.id, view.availableCommands, tokens),
    });
  });

  bot.command("run", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const raw = ctx.match?.trim() ?? "";
    if (!raw) {
      await ctx.reply("用法：`/run <命令名> [参数]`");
      return;
    }
    const [cmdName, ...rest] = raw.split(/\s+/);
    const promptText = formatCommandPrompt(cmdName.replace(/^\//, ""), rest.join(" ") || undefined);
    hctx.dispatchTurn({
      chatId: ctx.chat.id,
      inboundThreadId: getThreadId(ctx),
      sessionId: session.id,
      promptText,
      replyToMessageId: ctx.msg?.message_id,
    });
  });

  bot.command("auth", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const authStatus = await sessionService.checkRemoteAuthStatus?.(session.id).catch(() => null);
    const avail = sessionManager.listRuntimeCatalog().find((r) => r.id === session.runtimeId);
    const view = sessionManager.getRuntimeView(session.id)!;
    const authMethods = view.capabilities.authMethods ?? [];
    const kb = new InlineKeyboard();
    const skipDirectAcpAuth = isAntigravityRuntimeId(session.runtimeId);
    for (const m of authMethods) {
      if (m.type !== "terminal" && !skipDirectAcpAuth) {
        const tok = tokens.put({ kind: "auth_do", sessionId: session.id, methodId: m.id });
        kb.text(`🔑 ${m.name ?? m.id}`, `tok:${tok}`).row();
      }
    }
    const webUrl = config.webapp.enabled ? config.webapp.publicUrl.trim() : "";
    if (webUrl.startsWith("https://")) {
      kb.webApp("🖥️ 在工作台登录 / 切换账号", `${webUrl}?startapp=${encodeURIComponent(session.id)}`).row();
    }
    if (view.connectionStatus === "connected" || authStatus?.loggedIn) {
      const logoutTok = tokens.put({ kind: "auth_logout", sessionId: session.id });
      kb.text("🚪 退出登录 (logout)", `tok:${logoutTok}`).row();
    }

    const accountSummary = authStatus?.loggedIn
      ? `✅ ${authStatus.accountLabel ?? "已登录"}${authStatus.synced ? "（已自动同步 ACP）" : ""}`
      : authStatus?.error
        ? `⚠️ 探测异常：${authStatus.error}`
        : avail?.authReady
          ? "✅ 是"
          : "⚠️ 否";

    const md = [
      `### 🔐 运行时认证诊断 (${view.runtimeName})`,
      avail?.supportTier ? `- **兼容等级**: \`${avail.supportTier}\`` : "",
      `- **命令**: \`${avail?.command ?? session.runtimeId}\` (${avail?.commandFound ? "已找到" : "未找到"})`,
      `- **登录状态**: ${accountSummary}`,
      authStatus?.detail ? `- **详情**: ${authStatus.detail}` : "",
      avail?.authHint ? `- **指引**: ${avail.authHint}` : "",
      authMethods.length
        ? `- **ACP 认证方式**: ${authMethods.map((m) => `\`${m.id}\` (${m.type ?? "interactive"})`).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: md },
      fallbackPlain: md.replace(/[#`*]/g, ""),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: kb.inline_keyboard.length > 0 ? kb : undefined,
    });
  });

  bot.command("archive", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionService.archiveSession(session.id);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: `🗄️ 会话 **${session.title}** 已断开进程并归档。` },
      fallbackPlain: `🗄️ 会话 ${session.title} 已归档。`,
      preferRich: config.telegram.preferRichMessages,
    });
  });
}
