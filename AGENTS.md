# AGENTS.md — Coding Agent & Contributor Guide (`tele_bot`)

This repository is a Bun + TypeScript Telegram Bot acting as a full-featured, strictly isolated client for multiple **ACP (Agent Client Protocol)** runtimes via npm `@yitom/acp-client` and **grammY** (Telegram Bot API 10.1–10.5).

---

## 1. Tech Stack & Commands

- **Runtime / Package Manager**: Bun (`package.json` uses `"type": "module"` and `"bun:sqlite"`).
- **Primary Dependencies**:
  - `@yitom/acp-client` (`^0.1.16` from npm — **do not** replace with a local `file:` dependency unless explicitly requested)
  - `@agentclientprotocol/sdk`
  - `grammy` (`^1.48.0`, shipping Bot API 10.5 types in `@grammyjs/types`)
  - `hono` (`^4.13.x`, Mini App REST/Webhook HTTP framework)
  - `zod`, `yaml`

Run after any code changes:

```bash
bun run typecheck       # tsc --noEmit (must pass with 0 errors)
bun test                # bun test across tests/*.test.ts
bun run smoke:runtimes  # non-destructive runtime & Widget zlib-9 size check
bun run web:typecheck   # Mini App frontend tsc --noEmit
bun run web:build       # Mini App production bundle into webapp/dist/
```

Dev / start commands:

```bash
bun run dev             # bun --watch src/index.ts
bun run start           # bun src/index.ts
```

---

## 2. Module Map

- `src/shared/contracts.ts`: Pure TypeScript DTOs and WebSocket wire events shared between backend (`src/`) and frontend (`webapp/`).
- `src/domain/models.ts`, `src/domain/rules.ts`: Pure framework-free domain entities, events, errors, and business rules.
- `src/ports/inbound.ts`, `src/ports/outbound.ts`: Hexagonal inbound use-case interfaces (`SessionUseCases`, `TurnUseCases`, `WorkspaceUseCases`, `NotificationUseCases`) and outbound port interfaces (`SessionRepositoryPort`, `AgentRuntimePort`, `ChannelPresenterPort`, `WorkspaceFsPort`, `EventBusPort`).
- `src/application/*.ts`: Use-case services (`AppEventBus`, `SessionService`, `TurnService`, `WorkspaceService`, `NotificationService`) depending strictly on domain & port interfaces.
- `src/adapters/*.ts`: Driven adapters (`sqlite-repository.adapter.ts`, `acp-runtime.adapter.ts`, `local-workspace.adapter.ts`, `telegram-channel.adapter.ts`).
- `src/bootstrap/container.ts`, `src/index.ts`: Hexagonal composition root and slim entrypoint supporting clean dependency injection for black-box integration testing.
- `src/config/schema.ts`, `src/config/loader.ts`: Zod config schema, `${VAR}` / `${VAR:-default}` env interpolation, path normalization, `validateWorkspacePath`, and `formatRedactedConfigSummary`.
- `src/storage/db.ts`, `src/storage/repository.ts`: `bun:sqlite` WAL database (`sessions`, `turns`, `user_prefs`, `event_log`) with active uniqueness on `(chat_id, thread_id)` (`WHERE archived = 0`).
- `src/telegram/mermaid-renderer.ts`: Headless Chrome + offline `mermaid` renderer turning ` ```mermaid ` blocks into 2x PNGs cached by SHA-256 LRU and embedded via `InputRichMessage.media`.
- `src/webapp/auth.ts`, `src/webapp/workspace-fs.ts`: Telegram `initData` HMAC-SHA256 + `allowedUserIds` auth guard (blocking `devBypass` behind Cloudflare Tunnel / proxy headers) and symlink-safe read-only workspace/Git diff explorer.
- `src/server/app.ts`, `src/server/middleware/auth.ts`, `src/server/routes/*.ts`: Hono HTTP server + `Bun.serve` WebSocket (`/ws`) bridge (`AppHttpServer`) driving inbound ports, serving `/health`, `/webhook/notify`, `/api/{bootstrap,sessions,turns,workspace}`, and static `webapp/dist/`.
- `tests/architecture-boundaries.test.ts`, `tests/integration/*.ts`: Automated hexagonal layer import checks and mock-adapter black-box integration tests (`FakeAcpController` + mock grammY `Bot`).
- `webapp/`: React 19 + Vite + Tailwind v4 + **shadcn/ui (Base UI via CLI)** + **`@assistant-ui/react`** + **`streamdown`** + Zustand + TanStack Query Mini App workbench frontend.
- `src/acp/runtime-catalog.ts`: Resolves enabled, built-in, and custom ACP runtimes and probes local binary + credential readiness.
- `src/acp/compatibility.ts`: Cross-agent capability probing (`RuntimeCapabilities`), config option normalization (`model`, `thinking`/`effort`, `mode`, booleans), tool approval classification (`pickAutoApproveOptionId`, `isReadOnlyToolCall`), and `@yitom/acp-client@0.1.14` shims.
- `src/acp/event-normalizer.ts`: Maps raw ACP `session/update` payloads into the `NormalizedAgentEvent` discriminated union.
- `src/acp/session-manager.ts`: Manages per-session isolated `AcpClient` connections, `openOrRestoreSession` (`resume → load → new`), approval mode routing (`auto_all` / `auto_readonly` / `ask`), health check & idle reaping loop, and `disposeAll()`.
- `src/telegram/bot-api-10.ts`: Safe wrappers around Bot API 10.1–10.5 (`setMySettings`, `createForumTopic`, `editForumTopic`, `sendRichMessage`, `sendRichMessageDraft`, `sendWidget`, `editMessageWidgetData`, `answerWidgetQuery`) with HTML/plain fallbacks.
- `src/telegram/rich-renderer.ts`: `sanitizeRichMarkdown`, streaming `<tg-thinking>` draft builder, final Rich Message chunker (`<= 32,768` chars, `.md` attachments for oversized outputs), and structured `InputRichBlock` status/quota cards.
- `src/telegram/stream-session.ts`: `ActiveTurnRegistry` + `TelegramStreamTurn` (throttled `sendRichMessageDraft` updates, periodic `draftHeartbeatMs` keepalive + `typing` action, native `stopped_message_generation` cancellation).
- `src/telegram/widget-panel.ts`, `src/telegram/status-card.ts`: Bot API 10.4 compact HTML Widget (`TelegramWidget.chatData` / `TelegramWidget.request`), `PanelManager` syncing Topic title, Widget state, and fallback Rich Status Card.
- `src/telegram/permissions-ui.ts`: Inline button approval prompts tied to `AbortSignal` when mode is `ask` or `auto_readonly`.
- `src/telegram/commands/pickers.ts`, `src/telegram/commands/router.ts`, `src/telegram/handlers/*.ts`: `ShortTokenRegistry`, strict allowlist guard, and modular handlers (`commands.ts`, `widgets.ts`, `callbacks.ts`, `messages.ts`, `context.ts`).
- `src/notifications/event-bus.ts`: Async Topic alerts and optional standalone HTTP webhook (`GET /health`, `POST /notify`).

---

## 3. Architectural Invariants & Pitfalls (Do Not Break)

1. **`@yitom/acp-client` Compatibility Shims (`0.1.14` / `0.1.15+`)**:
   - Keep `createAntigravityCliRuntimeInfo()`, `authenticateCompat()`, `probeQuotaCompat()`, and `SessionManager`'s explicit `pendingPermissions` abort tracking in `src/acp/runtime-catalog.ts` and `src/acp/compatibility.ts` so both `0.1.14` and `0.1.15+` work seamlessly.
2. **Strict Session & Process Isolation**:
   - Every active `(chat_id, thread_id)` record owns its own `ManagedSession` and dedicated `AcpClient` instance (`workspaceRoot`, env, proxy, resources, `acpSessionId`).
   - Never share `acpSessionId` or `AcpClient` across different runtimes, workspaces, or Telegram topics.
   - Always call `sessionManager.disposeAll()` on shutdown (`SIGINT`/`SIGTERM`) to clean up child processes.
3. **Cross-Agent Capability-Driven UI**:
   - ACP agents vary in whether they expose `model`, `thinking`/`effort`, `mode`, `resumeSession`, `loadSession`, `probeQuota`, `available_commands_update`, `promptCapabilities.image`, or `codeMode`.
   - Always gate UI controls and prompt behavior on `RuntimeCapabilities` and live `configOptions`; never hardcode model IDs or assume every runtime supports quota/thinking/resume.
4. **Telegram Bot API 10.x Hard Limits**:
   - **Rich Messages**: `<= 32,768` UTF-8 chars, `<= 500` blocks, `<= 16` nesting levels, `<= 20` table columns. Always preserve `sanitizeRichMarkdown()` (escapes unknown `<Tag>` outside code fences) and the `RichMessage → HTML → Plain` fallback chain.
   - **Draft Streaming**: `sendRichMessageDraft` previews expire in ~30s and disallow new file uploads; keep `draftHeartbeatMs` `< 30,000` (default `15,000`) and finalize turns via `sendRichMessageSafe()`. `draft_id` must be a non-zero positive integer.
   - **Interactive Widgets (`sendWidget`)**: Uncompressed HTML `<= 32,768` bytes (no NUL), `zlib.deflateSync(html, { level: 9 })` **must stay `<= 4,096` bytes** (keep target `<= 3,800` bytes and verify in `tests/widget-panel.test.ts`), `chat_data` `<= 1,024` bytes (`encodeWidgetState`), `TelegramWidget.request()` payload `<= 64` bytes, and `answerWidgetQuery` must be called within 15 seconds. Widget JS runs in QuickJS with no network access.
   - **Callback Data**: Telegram `callback_data` is capped at 64 bytes; route arbitrary runtime IDs, config IDs/values, and workspace paths through `ShortTokenRegistry`.
5. **Security & Repo Hygiene**:
   - All Telegram updates (`message`, `callback_query`, `widget_query`, `stopped_message_generation`) must pass through the `telegram.allowedUserIds` allowlist middleware in `src/telegram/commands/router.ts`.
   - Validate all user-entered paths via `validateWorkspacePath()`.
   - Never commit `.env`, `config.yaml`, `data/`, or `*.sqlite*` files.
6. **Frontend UI & Community-First Policy (`webapp/`)**:
   - **Strictly forbidden** to hand-write shadcn / Base UI components or build custom UI wrappers on top of `@radix-ui/*`. Do **NOT** install `@radix-ui/*` in `webapp/`.
   - **All base UI primitives and components MUST be installed via the official `shadcn` CLI** (`bunx shadcn@latest add ...`) using the **Base UI** variant (`@base-ui/react`, `base-*` style in `webapp/components.json`).
   - **Do not reinvent the wheel**: chat threads/bubbles/reasoning/tool-calls, streaming Markdown, code highlighting, LaTeX math, and Mermaid pan/zoom/fullscreen MUST use established community libraries (`@assistant-ui/react` + `@assistant-ui` Base UI registry, `streamdown` + `@streamdown/{mermaid,code,math,cjk}`, official `shadcn` Base UI).
