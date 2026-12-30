# AGENTS.md — Coding Agent & Contributor Guide (`tele_bot`)

This repository is a Bun + TypeScript Telegram Bot acting as a full-featured, strictly isolated client for multiple **ACP (Agent Client Protocol)** runtimes via npm `@yitom/acp-client` and **grammY** (Telegram Bot API 10.1–10.5), paired with a unified **Hono + Bun WebSocket** Mini App workbench (`webapp/`).

> **Documentation Index**:
> - [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md): Hexagonal Architecture (Ports & Adapters), dependency rules, streaming sequences, session isolation, SQLite ER schema, and frontend topology (with Mermaid diagrams).
> - [docs/OPERATIONS.md](./docs/OPERATIONS.md): Unified HTTP/WS API reference, env override order, ingress tunnel deployment (Cloudflare Tunnel / self-hosted `frp` + Caddy / SSH `-R`), and troubleshooting.
> - [README.md](./README.md): Quickstart, command summary, and project overview.

---

## 1. Tech Stack & Commands

- **Runtime / Package Manager**: Bun (`package.json` uses `"type": "module"` and `"bun:sqlite"`).
- **Backend Core Dependencies**:
  - `@yitom/acp-client` (`^0.4.11` from npm — **do not** replace with a local `file:` dependency unless explicitly requested)
  - `@agentclientprotocol/sdk`
  - `grammy` (`^1.48.0`, shipping Bot API 10.5 types in `@grammyjs/types`)
  - `hono` (`^5.0.4`, Mini App REST, Webhook & static SPA server)
  - `pele` + `@resvg/resvg-js` (zero-Chrome synchronous Mermaid → SVG + Rust PNG rasterizer), `zod`, `yaml`
- **Mini App Frontend (`webapp/`)**:
  - React 19 + Vite + Tailwind v4 + **official `shadcn` CLI Base UI (`@base-ui/react`, `"style": "base-nova"`)** + **`@assistant-ui/react`** + **`streamdown`** (`@streamdown/{code,math,cjk}` + `pele/lazy` DiagramPlugin) + **`@tanstack/markdown`** (workspace Markdown preview) + Zustand + TanStack Query.

Run after any code changes:

```bash
bun run typecheck       # tsc --noEmit (must pass with 0 errors)
bun test                # bun test across tests/**/*.test.ts (includes boundary & black-box tests)
bun run test:mobile     # Playwright Core + Chrome mobile composer, queue handoff, stalled sockets, long history and resize
bun run test:stability  # Offline gateway load and GC samples. Add --long and a build directory for extended Chrome checks.
bun run check:changed   # parallel change-aware fast check (targeted tests + touched side typecheck)
bun run check:gate      # parallel CI/release gate (skips untouched webapp/backend side; pass --all for full)
bun run --silent ops:mcp          # Local operator stdio transport for tele_ops_check
bun run --silent ops:doctor --issues-only  # Compact local gateway triage without model calls
bun run smoke:runtimes  # Offline discovery & Widget check. Real quota probes require --with-quota.
bun run bench:codex-native # 5-point live acceptance & latency benchmark for codex-native (pass --compare-acp for head-to-head)
bun run web:typecheck   # Mini App frontend tsc --noEmit
bun run web:build       # Atomic Mini App release into webapp/.releases/ + symlink webapp/dist (retaining prior hashed assets)
bun run web:publish <build-dir> # Incrementally publish existing fresh artifacts locally or to a configured SSH target
bun run easytier:install --dry-run # Preview the opt-in Linux package. Omit --dry-run to install the verified binaries only.
bun run easytier:status  # Check local package integrity without starting a mesh
bun run webrtc:build    # Build optional Go pion/webrtc sidecar into sidecars/webrtc-relay/bin/
bun run deploy:reload   # Send SIGUSR2 graceful-drain reload to supervised tele-bot.service
bun run deploy:smart    # Change-aware parallel gate + single-build parallel publish + optional remote/local SIGUSR2 reload
bun run deploy          # Full parallel gate + atomic web:build + graceful SIGUSR2 reload
```

Dev / start commands:

```bash
bun run dev             # bun --watch src/index.ts
bun run start           # bun src/index.ts
```

---

## 2. Hexagonal Architecture, Dependency Matrix & Module Map

### Dependency Boundaries (Enforced by `tests/architecture-boundaries.test.ts`)

| Layer | Allowed Imports | Forbidden Imports (Test-Enforced) |
| :--- | :--- | :--- |
| `src/shared/*` | Pure TypeScript only | Zero Node/Bun/framework/domain/adapter imports |
| `src/domain/*` | `src/shared/*` | `grammy`, `hono`, `bun:sqlite`, `@yitom/acp-client`, `puppeteer-core`, `pele`, `@resvg/resvg-js`, `@earendil-works/pi-codemode`, `@modelcontextprotocol/*`, `ports`, `application`, `adapters`, `telegram`, `server`, `storage`, `acp`, `mcp`, `bootstrap` |
| `src/ports/*` | `src/domain/*`, `src/shared/*`, `src/config/*` (types) | `grammy`, `hono`, `bun:sqlite`, `puppeteer-core`, `pele`, `@resvg/resvg-js`, `@earendil-works/pi-codemode`, `@modelcontextprotocol/*`, `application`, `adapters`, `telegram`, `server`, `storage`, `acp`, `mcp`, `bootstrap` |
| `src/application/*` | `src/domain/*`, `src/ports/*`, `src/shared/*`, `src/config/*` | `grammy`, `hono`, `bun:sqlite`, `puppeteer-core`, `pele`, `@resvg/resvg-js`, `@earendil-works/pi-codemode`, `@modelcontextprotocol/*`, `adapters`, `telegram`, `server`, `storage`, `acp`, `mcp`, `bootstrap` |
| `src/server/*` | `src/ports/*`, `src/domain/*`, `src/shared/*`, `src/webapp/auth.ts`, `hono`, `zod` | `grammy`, `bun:sqlite`, `puppeteer-core`, `pele`, `@resvg/resvg-js`, `@earendil-works/pi-codemode`, `@modelcontextprotocol/*`, `telegram`, `storage`, `acp`, `mcp`, `notifications`, `adapters`, `bootstrap` |
| `src/notifications/*`, `src/media/*` | `src/ports/*`, `src/domain/*`, `src/config/*`, `pele`, `@resvg/resvg-js` | `grammy`, `hono`, `bun:sqlite`, `src/telegram`, `src/adapters`, `src/bootstrap` |
| `src/adapters/*` | `src/ports/outbound.ts`, `src/domain/*`, `src/shared/*`, concrete infra (`storage` / `acp` / `telegram` / `media` / `webapp`) | `hono`, `src/server`, `src/bootstrap` |
| `src/bootstrap/*` | Composition root (`createAppContainer`) — wires all layers together | Do not duplicate wiring singletons outside `container.ts` |

### Module Map

- `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`: Authoritative architecture handbook (Mermaid diagrams) and API/deployment runbook.
- `src/shared/contracts.ts`, `src/shared/quota-format.ts`, `src/shared/acp-format.ts`, `src/shared/markdown-links.ts`, `src/shared/file-citations.ts`, `src/shared/gateway-env.ts`: Pure TypeScript DTOs (`ChannelId`, `PrincipalId`, `ExternalChatId`, `ExternalThreadId`), WebSocket wire events (`ping`/`pong`, `queue_updated`), cross-runtime quota countdown/window/status formatting, pure ACP config/error formatting, unified local `file://` citation cleanup, and gateway secret-stripping utilities shared between backend (`src/`) and frontend (`webapp/` via `@shared/*`).
- `src/domain/models.ts`, `src/domain/rules.ts`: Pure framework-free domain entities (`AuthenticatedUser`, `ChannelCapabilities`, `ChannelTarget`, `TurnSnapshot`, `PermissionPromptPayload`), events, errors, and principal/ownership rules.
- `src/ports/inbound.ts`, `src/ports/outbound.ts`: Hexagonal inbound use-case interfaces (`SessionUseCases`, `TurnUseCases`, `WorkspaceUseCases`, `PermissionUseCases`, `MediaExportUseCases`, `TerminalUseCases`, `NotificationUseCases`) and outbound port interfaces (`SessionRepositoryPort`, `AgentRuntimePort`, `McpProviderPort`, `ChannelPresenterPort`, `ChannelRegistryPort`, `ChannelPluginPort`, `TurnChannelDeliveryPort`, `WebAuthProviderPort`, `WebAuthServicePort`, `WebRtcRelayPort`, `PermissionBridgePort`, `MermaidRenderPort`, `TerminalPort`, `WorkspaceFsPort`, `EventBusPort`).
- `src/application/*.ts`: Channel-agnostic use-case services & coordinators (`AppEventBus`, `ChannelRegistry`, `TurnStreamCoordinator`, `PermissionCoordinator`, `CompositeWebAuthService`, `SessionService`, `TurnService`, `WorkspaceService`, `PermissionService`, `MediaExportService`, `TerminalService`, `NotificationService`) depending strictly on domain & port interfaces (zero `config.telegram` or `t.me/` dependencies). Mini App streams carry turn changes and timestamped snapshots, with display elapsed time advanced locally. Periodic thinking ticks belong to channel delivery.
- `SessionService` delegates to session-query, session-creation, session-import, session-controls and session-auth. ACP managed types live in managed-session.ts. SessionDiscovery owns probe clients and caches, SessionQuota owns refresh logic, and SessionManager owns live sessions.
- SessionMetrics tracks new gateway submissions only. Keep numeric samples and outcome codes in local SQLite, scoped to the session owner. Retain 30 samples per session across the latest 128 sessions, purge on archive and skip late finishes. Never export telemetry or store message or tool content in metrics.
- Keep OpenTelemetry providers scoped to each gateway or Worker. Pass W3C traceparent only over the internal startTurn RPC. Record real Agent activity at the executing host, never on replay. The Pi telemetry bridge accepts only fixed sandbox and upstream stages. Never export traces to the network or persist raw SDK attributes, exception messages, code, tool names or arguments. Preserve session ownership and archive cleanup.
- For tele_bot gateway triage, use `tele_ops_check` with empty arguments when available. Otherwise run `bun run --silent ops:doctor --issues-only` on the monitoring host. For repeated checks pass the last issue fingerprint as `previous` or `--previous`. An unchanged result preserves the incident severity. Use `--minutes 15` without the filter for bounded evidence before reading targeted logs. The CLI opens SQLite read-only. The HTTP diagnosis uses the dashboard's signed operator policy. Reuse the same diagnosis rules in both.
- Track local Agent usage only when operations principals are configured. Count an actual acp.run once. Use its latest validated turn_cumulative report, keep missing costs unknown and exclude context occupancy, snapshots and replays. Clear usage on archive.
- Keep tele_bot_ops read-only. Bind it to operator-owned private Telegram sessions only when operations.mcp is enabled, exclude dev bypass identities and check ownership and archive status on every call. Keep local stdio limited to trusted OS accounts. Use fixed targets from operations.services. Batch local systemd and Docker checks by scope with fixed binaries and arguments. Cache only display name, kind, timing, status and numeric evidence such as restart counts, expiration timestamps or space usage. Verify TLS identity and trust on the configured public hostname. Keep edge certificate alerts separate from origin HTTP failures. Use local metadata only for disk and SQLite. Redis probes send only PING over loopback. Never store raw command output, identifiers or service URLs. MCP calls never accept targets or execute probes.
- Scope operations hints to the current connection and recheck grants on hints, tool listings and reads. Preserve raw message history and slash commands. Distinguish descriptor delivery, listing and the first successful read using fixed event codes without request or result data.
- OperationsMonitor samples host aggregates every 30 seconds when enabled. Restrict the dashboard to explicitly configured, authenticated operators. Never grant dev bypass or peer tokens dashboard access. Peer tokens read only the latest local aggregate. Keep credentials, origins and session identifiers out of operations_samples and the dashboard.
- TurnRegistry owns active session slots, cancellation and drain. TurnRecovery owns Worker subscriptions and replay. PromptSubmission and TurnExecutor share PromptAttachments. Pause after uncertain dispatch and reconcile the original turn ID on Worker hello.
- `src/application/durable-prompt-queue.ts` handles persisted prompt management, startup recovery and handoff to `TurnService`. Emit the next turn’s initial delta before removing the queued item from the UI. A failed native steer may interrupt only the turn it targeted.
- For queued prompts, claim before preparation. Transactionally replace the claim with the initial turn before runtime dispatch. Retry only failed opens with bounded delays. Release abandoned claims on initial recovery only. Persist explicit stops during retry waits. Never replay uncertain submissions.
- `src/application/download-artifact-cache.ts` limits temporary downloads to 64 entries and 64 MiB per gateway. Expire entries after five minutes even when idle and clear them on shutdown. Direct MCP file delivery skips this cache.
- With `worker_socket`, recover from the first valid Worker hello and every successful reconnect. A failed connection must leave unfinished turns and queued prompts untouched during startup recovery.
- `src/adapters/*.ts`: Driven adapters (`sqlite-repository.adapter.ts`, `acp-runtime.adapter.ts`, `cli-runtime-auth.adapter.ts`, `config-mcp.adapter.ts`, `codemode-mcp.adapter.ts`, `file-delivery-mcp.adapter.ts`, `pele-mermaid.adapter.ts`, `bun-terminal.adapter.ts`, `local-workspace.adapter.ts`, `noop-channel.adapter.ts`, `dev-bypass-web-auth.adapter.ts`, `telegram-web-auth.adapter.ts`, `telegram-channel.adapter.ts`, `webrtc-relay.adapter.ts`).
- During ICE recovery and automatic WebRTC stability checks, keep the candidate out of all traffic pools. Recheck the same transport after the observation window before promoting it when a fallback is available. Keep anonymous entry warmups out of latency scores.
- For WebRTC path badges, use the selected ICE pair and physical interface prefixes. Send only a bounded scope in pongs. TURN takes precedence. Never infer LAN from latency or candidate types alone.
- Keep the relay as one Go package. main.go wires config and peer cleanup. signaling.go and ice.go handle negotiation and network policy. datachannel.go routes traffic to http_proxy.go, websocket_proxy.go and upload.go. Build the package with `go build .`.
- Run `go test -race -count=1 ./...` in `sidecars/webrtc-relay` for relay changes. Keep WebRTC handshake and heartbeat counts separate. Count a shared heartbeat and its timeout retry once. Discard stale results across ICE recovery, network changes and transport replacement.
- `sidecars/webrtc-relay/`: Optional Go `pion/webrtc/v4` P2P sidecar multiplexing HTTP API (`/api/*`, `/health`) and WebSocket tunnels (`/ws`, `/ws/terminal`) over a WebRTC DataChannel (`tele-bot`), managed on loopback via `WebRtcRelayAdapter`. ICE restart offers pass the existing `pcId` via `WebRtcRelayPort.createAnswer`. Verify principal ownership and serialize negotiation per peer.
- `src/mcp/*.ts`: Lazy-activated MCP Aggregator & QuickJS-WASM Code Mode runtime (`upstream-client.ts`, `codemode-sandbox.ts`, `proxy-server.ts`) backing `CodemodeMcpProvider` via `@earendil-works/pi-codemode` and `@modelcontextprotocol/{client,server}`, plus built-in loopback HTTP MCP server (`file-delivery-server.ts`) backing `FileDeliveryMcpProvider` (`tele_send_file`) for direct delivery of workspace files and permitted absolute outputs to chat.
- `src/bootstrap/container.ts`, `src/index.ts`: Hexagonal composition root (`createAppContainer`) supporting optional Telegram (`telegram.enabled: false`), external `ChannelPluginPort[]`, custom `WebAuthProviderPort[]`, and pluggable `McpProviderPort[]` (defaulting to `CodemodeMcpProvider` for `config.mcp.servers` + runtime `mcpServers` with lazy QuickJS Code Mode orchestration).
- `src/config/schema.ts`, `src/config/loader.ts`: Zod config schema (optional `telegram`, `media`, `mcp` with `servers`/`orchestrationMode`, `session.defaultCodeMode: "on"`, `webapp.allowedPrincipals`, `webapp.devBypassPrincipalId`, and 5 primary runtimes: `antigravity-cli`, `opencode`, `codex-native` with optional `isolatedCodexCodeModeHome`, `claude`, `cursor-cli`), `${VAR}` / `${VAR:-default}` env interpolation, path normalization, `validateWorkspacePath`, and `formatRedactedConfigSummary`.
- `src/storage/db.ts`, `src/storage/repository.ts`: `bun:sqlite` WAL database (`sessions` with `channel`/`external_chat_id`/`external_thread_id`/`owner_principal_id`/`channel_meta_json` plus legacy numeric projections, `turns` with deferred progress commits & `interrupted` recovery, `pending_prompts` persistent follow-up/steer queue with `request_id` idempotency, `user_prefs` keyed by `principal_id`, `event_log`) with active uniqueness on `(channel, external_chat_id, external_thread_id)` (`WHERE archived = 0`). Recent workspaces are derived from session history, not a dedicated table.
- Keep history pagination and retention ordered by `created_at DESC, rowid DESC`. SQLite scans the ascending `idx_turns_session_time(session_id, created_at)` backward to preserve timestamp ties.
- `src/media/mermaid-renderer.ts`: Native zero-Chrome `pele` (Mermaid → SVG) + `@resvg/resvg-js` (SVG → 2x PNG) renderer using bundled `assets/fonts/NotoSansSC-Regular.otf` (`loadSystemFonts: false`), CSS variable/theme expansion, and SHA-256 LRU cache (re-exported by `src/telegram/mermaid-renderer.ts` for compatibility).
- EasyTier is optional. Keep installation out of normal install/build/deploy and web requests. Use only `webapp.directOrigins.easytier` from live bootstrap for routing. Keep mesh secrets, TUN setup and daemon lifecycle outside the gateway and Worker.
- `webapp/src/lib/connection.ts` (paired with `webapp/src/lib/webrtc-transport.ts`) owns route selection for API, attachments and both WebSockets using LAN first and latency-based selection for other routes. Accept HTTPS origins and WebRTC ICE configs only from live authenticated same-origin bootstrap, never cached data or query parameters. Keep dev bypass off with direct routes. Never replay mutations, terminal input or uploads on failover.
- Telegram session renewal uses only same-origin POST /api/auth/renew from the Mini App. Keep refresh proofs out of URLs, persisted state and bootstrap responses. Bind both proof types to signed initData, check the allowlist on every request, and enforce the 30-day absolute limit. Reconnect sockets with current credentials without replaying user input.
- `src/webapp/auth.ts`, `src/webapp/workspace-fs.ts`: Telegram `initData` HMAC-SHA256 + `allowedUserIds` / `allowedPrincipals` auth guard (blocking `devBypass` behind Cloudflare Tunnel / proxy headers), symlink-safe read-only workspace/Git diff explorer, and isolated `.tele_bot_uploads/` attachment storage.
- `src/server/app.ts`, `src/server/middleware/auth.ts`, `src/server/routes/*.ts`: Channel-agnostic Hono HTTP server + `Bun.serve` WebSocket (`/ws` & `/ws/terminal`) bridge (`AppHttpServer`) driving inbound ports with `WebAuthServicePort`, `channelHttpMounts`, and per-principal `ownerPrincipalId` scoping, serving `/health`, `/webhook/notify`, `/dl/:token/:fileName`, `/api/{bootstrap,sessions,turns,workspace,attachments,permissions,export}`, and static `webapp/dist/`.
- `src/telegram/plugin.ts`: Self-contained Telegram `ChannelPluginPort` factory (`createTelegramChannelPlugin`) wiring grammY `Bot`, `PanelManager`, `ActiveTurnRegistry`, `PermissionUiManager`, `TelegramChannelAdapter`, and `TelegramWebAuthProvider`.
- `webapp/src/lib/platform.ts`: Frontend platform bridge decoupling auth headers/query params, viewport/fullscreen, haptics, and file downloads from Telegram WebApp SDK (`webapp/src/lib/telegram.ts`).
- `tests/architecture-boundaries.test.ts`, `tests/integration/*.ts`: Automated hexagonal layer import checks and mock-adapter black-box integration tests (`FakeAcpController` + mock grammY `Bot`).
- Apply WebSocket `hello` in one store update for streams, permissions and queues. Match reconnects by turn ID, falling back to start time for older frames. Reject queue reads and mutation receipts started before the latest snapshot or session queue change. Keep optimistic queue previews out of persisted data and preserve subsequent edits on rollback.
- Use the gateway turn registry for session running flags. After silence, the watchdog may clear an unchanged live stream only when the session is idle and refreshed history confirms a final phase for that turn ID.
- Never replace a final turn with a delayed progress snapshot. If the visible history starts with an unfinished turn and the connected socket has no matching stream, refresh history once to recover a missed completion.
- Resolve project configuration in the runtime host. Keep discovery read-only, redact command arguments, credentials and document bodies, and recheck reviewed IDs on every connection. Never share project pools, grants or document snapshots across sessions. Native entries stay under runtime control. Preserve raw prompt history and slash commands. Record skill reads only on successful requests for authorized snapshots.
- Keep project commands out of runtime-wide caches and native steer. Revalidate their IDs at invocation. Never translate foreign execution policies or infer successful child execution from a delegation request.
- Keep context occupancy separate from `turnSpend`. Use live `handle.controls` for session actions and only expose turn-count rewind for conversation history. Project resource discovery boundaries are documented in `docs/PROJECT-CONFIG.md`.
- Chat heartbeat probes share one outstanding ping and may shorten its deadline. Reset reconnect backoff on a successful hello. Preserve live and recent replies when virtualizing historical Markdown.
- Use `ConnectionManager.readMedia` for image reads and authenticated export parts. Keep signed native HTTPS URLs separate. Do not replay export POSTs or switch routes after cancellation or authorization errors.
- Format Codex file citations at presentation time. Keep raw history and code examples intact. Bind file actions to the owning reader session and validate the file and administrator directory policy again on export. A citation alone never authorizes delivery.
- Reader images use the authenticated session raw-file API and shared reader references. External files require an exact output reference in a completed answer of this session. Only authenticated session MCP delivery may precede answer persistence. Only offer the separate authenticated download preview on explicit interaction and never on authorization failure. Never send local files to the chat merely because Markdown mentions them. Keep Blob URLs scoped to the mounted preview.
- Scope the gallery to the selected reader session. Use completed answer references in reading order, deduplicate by path and never enumerate directories. Keep each file action bound to the visible slide and close the gallery on session change.
- Workspace and reader previews share src/shared/preview-formats.ts and a same-origin Range endpoint with a per-preview HttpOnly cookie. Keep credentials out of URLs. Recheck ownership, output policy and file identity on each read. Revoke on close. Use the existing AudioPlayer and VideoPlayer. Load PDF.js only on demand and use the size from the authorized open for range reads. Keep previews out of the export cache.
- Keep workspace Markdown HTML disabled. Resolve local image and document paths relative to the opened file. Use the owning session for media reads, the shared Pele adapter for Mermaid, and untrusted KaTeX rendering. Preserve the source view.
- Keep stream pacing local to the latest live part. Preserve full text for copy and persistence. Never animate history on mount or replay snapshots. Respect reduced motion, selection and manual scroll interruption.
- TurnReaderView composes useTurnHistory, useReaderSync, useTurnSubmission, useTurnQueueActions and the useComposer* hooks. Keep one mutation set and one attachment adapter per mounted reader. LiveTurnBadge and LiveNoticeBanner update their own clocks.
- `webapp/src/lib/history-cache.ts` limits unobserved TanStack Query histories to eight sessions with one 30-turn page each. Keep mounted readers intact and discard late pages that would leave gaps. Frontend tests using Mini App dependencies live in `webapp/tests/`.
- `webapp/`: React 19 + Vite + Tailwind v4 + **shadcn/ui (Base UI via CLI)** + **`@assistant-ui/react`** + **`streamdown`** + **`@tanstack/markdown`** + Zustand + TanStack Query Mini App workbench frontend (with inline early `/api/bootstrap` prefetch in `webapp/index.html` + `webapp/src/lib/early-bootstrap.ts` and lazy `StreamdownRenderer` loading).
- Keep resumable uploads behind WorkspaceUseCases and WorkspaceFsPort. Serialize file uploads per page. Reconcile uncertain receipts with digest-bound begin before resuming. Keep upload backpressure and failures separate from chat. Use binary frames only after upload_ready on the dedicated tele-bot-upload-v1 DataChannel. Use `src/shared/large-upload.ts` for limits, authorize each operation, and expose an attachment only after validating its complete SHA-256. Keep ordinary files on disk when preparing prompts. Exercise the real mobile file picker flow in `tests/mobile-large-upload.ts`.
- `deploy/`: Generic service and ingress templates (`tele-bot.service.example`, `cloudflared-config.example.yml`, `frps.example.toml`, `frpc.example.toml`, `Caddyfile.edge.example`).
- `src/acp/runtime-catalog.ts`: Resolves enabled, built-in, and custom ACP runtimes and probes local binary + credential readiness via zero-spawn `discoverLocalRuntime`.
- `src/acp/compatibility.ts`: Cross-agent capability probing (`RuntimeCapabilities` including `hasSessionCapability` for `resume`/`close`/`delete`/`list` and `0.4.1+` `AcpAgentCapabilities` for `steering`/`compaction`/`rewind`/`fork`), `handle.modes` synthesis into config options (routing synthesized `mode` updates through `handle.setMode` before `setConfigOption`), config option normalization (`model`, `thinking`/`effort`, `mode`, booleans), unified `probeRuntimeQuota` fallback, structured `AppError.nextAction` guidance (`formatAcpErrorWithGuidance`), tool approval classification (`pickAutoApproveOptionId`, `isReadOnlyToolCall`), `logoutCompat`, and compatibility helpers (supported baseline is `@yitom/acp-client@^0.4.11`).
- `src/acp/event-normalizer.ts`: Maps raw ACP `session/update` payloads into the `NormalizedAgentEvent` discriminated union.
- `src/acp/codex-code-mode.ts`: App-isolated `CODEX_HOME` (`dataDir/codex-home`) provisioner setting `[features] code_mode = true` and syncing `auth.json` without mutating user `~/.codex`.
- `src/acp/session-manager.ts`: Manages per-session isolated `AcpClient` connections (`processScopeKey`, optional `reuseWarmProcess`, gateway-secret-filtered `terminalEnv`, `suppressReplayUpdates: true`, capability-gated `codeMode`, and pluggable `McpProviderPort[]` merging/lifecycle), `openOrRestoreSession` (`resume → load → new`), per-session pending permission and elicitation cancellation, `logout`, `setSessionMode`, `onLog` event capture, health check & idle reaping loop, and `disposeAll()`.
- Timestamp tool events before Worker replay. Count running calls by tool ID, excluding synthetic approvals, plans and subagent updates. Preserve pending questions on successful turns.
- Keep Code Mode upstream calls and proxy writes on one per-session FIFO limiter. Pressure affects new admissions only. Apply session.buildJobs defaults only to managed Agent launches and preserve existing build environment values.
- Optional Linux memory management belongs to `src/acp/session-memory.ts` and the session health loop. Give each external launch its own soft-limit scope. Never reclaim a running, opening, compacting, authorizing, approval-pending or queued session. Pressure can accelerate release of at most one resumable idle connection per tick. Preserve the session binding.
- Existing Codex native threads use restore-only with excludeTurns. Never persist a replacement ID on restore failure. Confirm native compaction from the matching thread and turn before logging completion or publishing refreshed usage. Keep long-running compact POSTs out of the 30-second WebRTC relay.
- A prompt owns its connection's busy flag even without an event sink. Share identical local-session discovery requests only within the same runtime, workspace scope, result limit and timeout. Shutdown cancels discovery and closes its temporary clients.
- ACP connection attempts and disconnects live in session-connection.ts, normalized events in session-events.ts, runtime controls in session-controls.ts, prompt/steer/cancel in session-prompts.ts and the idle loop in session-health.ts. Keep the registry on SessionManager and skip claimed prompts during reclamation.
- `src/acp/session-resources.ts` owns each connection attempt’s MCP attachments and closes them on failure, disconnect or shutdown. Discard late results from closed attempts.
- `src/acp/session-permissions.ts` handles ACP tool, terminal, and form/URL approval callbacks. Read the live session mode for every request. Cancel or deny requests requiring manual approval when no handler is available.
- `src/telegram/bot-api-10.ts`: Safe wrappers around Bot API 10.1–10.5 (`setMySettings`, `createForumTopic`, `editForumTopic`, `sendRichMessage`, `sendRichMessageDraft`, `sendWidget`, `editMessageWidgetData`, `answerWidgetQuery`) with HTML/plain fallbacks.
- `src/telegram/rich-renderer.ts`: `sanitizeRichMarkdown`, streaming `<tg-thinking>` draft builder, final Rich Message chunker (`<= 32,768` chars, `.md` attachments for oversized outputs), and structured `InputRichBlock` status/quota cards.
- `src/telegram/stream-session.ts`: `ActiveTurnRegistry`, `TelegramTurnDelivery` (`TurnChannelDeliveryPort`), and `TelegramStreamTurn` facade (throttled `sendRichMessageDraft` updates, periodic `draftHeartbeatMs` keepalive + `typing` action, native `stopped_message_generation` cancellation).
- `src/telegram/widget-panel.ts`, `src/telegram/status-card.ts`: Bot API 10.4 compact HTML Widget (`TelegramWidget.chatData` / `TelegramWidget.request`), `PanelManager` syncing Topic title, Widget state, and fallback Rich Status Card.
- `src/telegram/permissions-ui.ts`: Telegram InlineKeyboard permission card presenter (`presentPermissionPrompt`) and callback handler forwarding to `PermissionCoordinator`.
- `src/telegram/commands/pickers.ts`, `src/telegram/commands/router.ts`, `src/telegram/handlers/*.ts`: `ShortTokenRegistry`, strict allowlist guard, and modular handlers (`commands.ts`, `widgets.ts`, `callbacks.ts`, `messages.ts`, `context.ts`).
- `src/notifications/event-bus.ts`: Channel-agnostic async alert dispatcher and optional standalone HTTP webhook (`GET /health`, `POST /notify`) delegating to `NotificationUseCases`.

---

## 3. Extension & Testing Workflows

- **Adding a backend feature / use case**:
  1. Add pure DTOs/domain types in `src/shared/contracts.ts` and `src/domain/models.ts`.
  2. Add new port signatures in `src/ports/outbound.ts` (and implement in `src/adapters/*`) only if new infrastructure I/O is needed.
  3. Add use-case methods to `src/ports/inbound.ts` and implement pure orchestration in `src/application/*-service.ts`.
  4. Wire into `src/server/routes/*` and/or `src/telegram/handlers/*` and `src/bootstrap/container.ts`.
- Keep ordinary tests, CI and release checks independent of host Agent accounts. Inject quota probes alongside fake clients. Do not start an interactive prompt for Antigravity quota discovery. Only run `bun run test:live:agy` when real CLI OAuth acceptance is explicitly requested.
- **Adding black-box integration tests**:
  - Reuse `createIntegrationHarness()` in `tests/integration/harness.ts`, which boots `createAppContainer()` with an in-memory SQLite DB, an offline `grammy` API transformer, a programmable `FakeAcpController`, and a real `AppHttpServer` on an ephemeral port.
  - Keep `tests/architecture-boundaries.test.ts` green after every refactor.
- **Adding Mini App UI components (`webapp/`)**:
  - Run `cd webapp && bunx shadcn@latest add <component>` so primitives are generated from the configured Base UI preset (`"style": "base-nova"`, `@assistant-ui` registry in `webapp/components.json`).

---

## 4. Architectural Invariants & Pitfalls (Do Not Break)

1. **`@yitom/acp-client` (supported baseline `^0.4.11`)**:
   - Depend on the published npm package and import only from the Core entrypoint `@yitom/acp-client` (never `@yitom/acp-client/internal`). `0.4.11` builds on `0.4.x` with native runtimes (`codex-native`, `claude-native`, `claude-sdk`, `pi-native`) including Codex/Claude native `modes` + Fast/Plan controls, zero-spawn `discoverLocalRuntime`, unified `probeRuntimeQuota` (Antigravity CLI `/usage`, OpenCode 2.x/Go, Claude OAuth, Codex ISO resets, `unavailable` status), first-class session controls (`steer`, `compact`, `rewind`, `fork`, `modes`), normalized session updates (`context_usage`, `provider_notice`, `plan_proposed`, `subagent_update`, `thread_goal`), and dialect-annotated permission requests (`kind: "question"`, `nonAutoApprovable: true`, `securityWarning`) which MUST never be auto-approved even under `auto_all`.
   - Keep `createAntigravityCliRuntimeInfo()`, `authenticateCompat()`, `logoutCompat()`, `probeQuotaCompat()`, and `SessionManager`'s explicit `pendingPermissions` / `pendingElicitations` abort tracking in `src/acp/runtime-catalog.ts`, `src/acp/compatibility.ts`, and `src/acp/session-manager.ts`.
2. **Strict Session & Process Isolation**:
   - Every active `(channel, external_chat_id, external_thread_id)` record owns its own `ManagedSession` and dedicated `AcpClient` instance (`workspaceRoot`, env, proxy, resources, `acpSessionId`).
   - Never share `acpSessionId` or `AcpClient` across different channels, runtimes, workspaces, or threads/topics.
   - Always call `sessionManager.disposeAll()` on shutdown (`SIGINT`/`SIGTERM`) to clean up child processes.
3. **Cross-Agent Capability-Driven UI**:
   - ACP agents vary in whether they expose `model`, `thinking`/`effort`, `mode`, `resumeSession`, `loadSession`, `probeQuota`, `available_commands_update`, `promptCapabilities.image`, or `codeMode`.
   - Always gate UI controls and prompt behavior on `RuntimeCapabilities` and live `configOptions`; never hardcode model IDs or assume every runtime supports quota/thinking/resume.
4. **Telegram Bot API 10.x Hard Limits**:
   - **Rich Messages**: `<= 32,768` UTF-8 chars, `<= 500` blocks, `<= 16` nesting levels, `<= 20` table columns. Always preserve `sanitizeRichMarkdown()` (escapes unknown `<Tag>` outside code fences) and the `RichMessage → HTML → Plain` fallback chain.
   - **Draft Streaming**: `sendRichMessageDraft` previews expire in ~30s and disallow new file uploads; keep `draftHeartbeatMs` `< 30,000` (default `15,000`) and finalize turns via `sendRichMessageSafe()`. `draft_id` must be a non-zero positive integer, and `draftUnsupported` must NEVER block `onLiveDelta` WS updates to the Mini App.
   - **Interactive Widgets (`sendWidget`)**: Uncompressed HTML `<= 32,768` bytes (no NUL), `zlib.deflateSync(html, { level: 9 })` **must stay `<= 4,096` bytes** (keep target `<= 3,800` bytes and verify in `tests/widget-panel.test.ts`), `chat_data` `<= 1,024` bytes (`encodeWidgetState`), `TelegramWidget.request()` payload `<= 64` bytes, and `answerWidgetQuery` must be called within 15 seconds. Widget JS runs in QuickJS with no network access.
   - **Callback Data**: Telegram `callback_data` is capped at 64 bytes; route arbitrary runtime IDs, config IDs/values, and workspace paths through `ShortTokenRegistry`.
5. **Security & Repo Hygiene**:
- All Telegram updates (`message`, `callback_query`, `widget_query`, `stopped_message_generation`) must pass through the `telegram.allowedUserIds` allowlist middleware in `src/telegram/commands/router.ts`, and long-running turns MUST be dispatched via non-blocking `hctx.dispatchTurn()` so sequential `getUpdates` polling never blocks `/stop`, `stopped_message_generation`, or approval callbacks.
   - Multi-user allowlist scoping: enforce `isSessionOwnedByUser(session, principalId)` across REST endpoints, terminal WS upgrades, media exports, and WS stream filtering (`ownerPrincipalId`).
   - Keep the Cloudflare/proxy-header check (`cf-connecting-ip`, `cf-ray`, `x-forwarded-for`) blocking `devBypass` in `src/webapp/auth.ts`.
   - Validate all user-entered paths via `validateWorkspacePath()` (`realpath` against `allowedRoots`; invalid configured roots must not fall back to `$HOME`).
   - Strip gateway/deploy secrets (`TELEGRAM_BOT_TOKEN`, `TELE_BOT_*`, `TUNNEL_TOKEN`, ...) from PTY and ACP child environments (`src/shared/gateway-env.ts`) without removing runtime API keys.
   - `POST /webhook/notify` must fail closed (`401`) when `notifications.webhook.secret` is unset, and compare secrets with SHA-256 `timingSafeEqual`.
   - `session.defaultApprovalMode: auto_all` is an intentional default for a personal local gateway behind `telegram.allowedUserIds`; keep HTTP listening on loopback (`127.0.0.1`).
   - Never commit `.env`, `config.yaml`, `data/`, `*.sqlite*`, real domains/tokens, or personal emails.
6. **Frontend UI & Community-First Policy (`webapp/`)**:
   - **Strictly forbidden** to hand-write shadcn / Base UI components or build custom UI wrappers on top of `@radix-ui/*`. Do **NOT** install `@radix-ui/*` in `webapp/`.
   - **All base UI primitives and components MUST be installed via the official `shadcn` CLI** (`bunx shadcn@latest add ...`) using the **Base UI** variant (`@base-ui/react`, `"style": "base-nova"` in `webapp/components.json`).
   - **Do not reinvent the wheel**: chat threads/bubbles/reasoning/tool-calls, streaming Markdown, code highlighting, LaTeX math, and Mermaid pan/zoom/fullscreen MUST use established community libraries (`@assistant-ui/react` + `@assistant-ui` Base UI registry, `streamdown` + `@streamdown/{mermaid,code,math,cjk}`, official `shadcn` Base UI).
   - **Never define inline component functions inside render** for `@assistant-ui/react` `Thread` `components` slots (e.g. `ComposerExtra`); declare module-level stable components backed by React Context so composer inputs/attachments do not remount during streaming ticks.
7. **Mini App Cross-Platform WebView & Mobile UX Invariants (iPad / Android / iOS)**:
   - **Fullscreen & Safe-Area Viewport Clamping**: On Bot API 8.0+, call `Telegram.WebApp.requestFullscreen()` on init (so iPad breaks out of its ~390×580 modal into full-screen split-pane mode) and sync `safeAreaInset` / `contentSafeAreaInset` to CSS variables (`--tg-effective-top-inset`, `--tg-effective-bottom-inset`). Always clamp viewport height to `Math.min(tg.viewportStableHeight, window.innerHeight)` plus `max-h-[100dvh]`, and pad mobile bottom nav with `max(0.5rem, var(--tg-effective-bottom-inset), env(safe-area-inset-bottom))` so Android fullscreen gesture bars never clip bottom tabs.
   - **Narrow-Screen Composer Layout**: Every horizontal composer action bar MUST give the left scrollable control cluster `min-w-0 flex-1` and the right send/cancel cluster `shrink-0` (never fragile `100vw` width math) so controls never collide on 360px phones.
   - **Cross-Platform Media Picker & WebKit Compression**: Never rely on a bare `<input type="file">` without `accept` for mobile photo uploads (Android WebView opens File Manager instead of the Photo Picker); expose an explicit Base UI menu separating **Photos** (`accept="image/*" multiple`), **Camera** (`accept="image/*" capture="environment"`), and **Files** (`multiple`) backed by persistent mounted `<input>` refs. For client-side image compression, always encode to `image/jpeg` (never `image/webp` via `canvas.toBlob`, which iOS/iPadOS WebKit silently falls back to uncompressed PNG), report live upload progress (`XMLHttpRequest.upload.onprogress`), and serve attachments with `ownerUserId` scoping, `nosniff`, `content-security-policy: sandbox`, and `Content-Disposition: attachment` for SVG/non-raster files.

---

## 5. Documentation Sync Rules

When changing layers, ports, HTTP/WS endpoints, Telegram commands, config schema keys, or env vars, update the corresponding docs in the same task:
- Layering, ports, DB schema, or data flows -> `docs/ARCHITECTURE.md` & `AGENTS.md`
- HTTP routes, WS events, env vars, or deployment steps -> `docs/OPERATIONS.md`
- User-facing features, commands, or config templates -> `README.md`, `config.example.yaml`, and `.env.example`
