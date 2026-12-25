# GODMODƎ / G0DC0D3 — Architecture & Engineering Playbook (for Coding Agents)

> **Zero external npm runtime dependencies · Zero telemetry · Strict CSP (`style-src 'self'`, zero inline `style=`) · Node.js ≥22.13 (`node:sqlite`) · Native macOS WKWebView + Swift.**

## 1. Repository Map

### Backend (`src/` — Native ESM `.mjs`)
- **Core Runtime & Turn Engine:**
  - `src/runtime.mjs` — `Runtime` core constructor, SSE stream pub/sub, `createTask`, pause/cancel/resume/policy/checks.
  - `src/runtime-turns.mjs` — `_run()` main turn & tool execution loop.
  - `src/runtime-helpers.mjs` — Pure status constants, validators, followup helpers, `copyWorkspaceSafely`, `attachRuntimeMixin`.
  - `src/runtime-subagents-conclave.mjs` — `agent.spawn`/`message`/`wait`/`adopt`, parallel sidecars, worker steering, Conclave orchestration.
  - `src/runtime-recovery.mjs` — `_learnCompletion` + `_recover` failover & retry state machine.
  - `src/runtime-overseer-ops.mjs` — Model groups, Privacy/Permissions/Browser, Overseer/Overwatch/Advisor, `burnSession`, `purgeTask`, `resolveApproval`, `reportRefusal`.
  - `src/runtime-lifecycle.mjs` — `autoTitleTask`, `forkTask`, hybrid compaction, `rewindTask`, `submitMessage`, `addMessage` (in-place chronological autopilot rolling), Cron Scheduler.
- **Providers, Context & Tooling:**
  - `src/provider-sampling.mjs` owns sampling limits and compatibility. `src/provider-thinking.mjs` handles streamed and buffered reasoning tags. `src/gguf-library.mjs` shares model discovery and shard sizing with `src/local-engine.mjs`.
  - `src/providers.mjs` (barrel) → `src/providers-http.mjs` (`HttpProvider` for `anthropic`, `openai-responses`, `openai-chat`, protocol-whitelisted `draft()` sampling + `max_tokens`/`max_output_tokens` clamping) + `src/providers-cli.mjs` (Codex, Claude, Gemini, Antigravity, ACP, Copilot CLI bridges).
  - `src/context-builder.mjs` + `src/prompts.mjs` + `src/native-replay.mjs` — Byte-budgeted context assembly, turn-invariant KV-cache-stable `system` prompt under `nativePrefixStable` (with `detectedStack` & `projectGuidance` preserved in `buildVolatileStateTail()` across Turn 2+), bijective `reconcileNativeToolPairs()` matching both raw `call.id` and `${task.id}:${call.id}`.
  - `src/broker.mjs` + `src/tool-schema.mjs` + `src/permissions.mjs` + `src/runner.mjs` + `src/process-daemons.mjs` — Sandboxed foreground & background tool execution (Seatbelt/bwrap, loopback-only dev servers via `process.start`/`logs`/`stop`, read-only macOS Keychain `gh` auth when `network: true`), multimodal `repo.read` image inspection, `scopedPath`/`scopedSearchPath` (leading `./` & directory-prefix safe), JSON Schema contracts (optional `expectedHash`), 5 permission presets + `READ_ONLY_SHELL_ALLOW_RULES` + semantic `HARD_DENY_SHELL_RULES`.
  - `src/mcp-registry.mjs` + `bin/godmode.mjs` + `src/cli.mjs` — 1-Click MCP Server Registry, live stdio JSON-RPC 2.0 probe & live Broker `mcp.list`/`mcp.call` execution, plus zero-dep interactive ANSI terminal TUI (`godmode`, 1-click install via `/api/cli/install-godmode`).
  - `src/store.mjs` + `src/memory.mjs` + `src/worktree-projects.mjs` — SQLite WAL (`PRAGMA synchronous=NORMAL`, 100% cached `_stmt()` runtime queries across all 3 stores, `Store.mutationVersion`, `task_snapshots` split table, `listTaskSummaries()`).
- **Autonomy & Model Metadata:**
  - `src/autopilot.mjs` — Conversation Autopilot (O(1) idle tick via `_activeIds`, O(1) `summary()` via `_activeIds`/`_configuredIds` synced on `purgeTask`/`burnSession`, real `provider.draft()`, boot auto-pause `init()`, double-layer `stop_command` defense + `planMode` gate).
  - `src/overseer-twin.mjs` — Local prompting persona profile (feeds Conversation Autopilot + Shadow suggestions; `_saveQueue`-chained `reset()`).
  - `src/dream.mjs` + `src/northstar.mjs` — Overnight Dreams & Git-atomic North Star AutoResearch (sandboxed evals, `realpathSync` root/home/dotdir guard, 4K-file / 128 MiB secret/symlink-filtered snapshots).
  - `data/model-benchmarks.json` + `src/model-catalog.mjs` — Single source of truth for model families, brand regexes (`brands`), and benchmarks.
  - `src/server.mjs` + `src/routes/*.mjs` — Local HTTP/SSE server, `STATIC_FILES` whitelist, O(1) fingerprint-cached `/api/state` ETag/304 responses, modular route handlers.

### Frontend (`public/` — Zero-Bundler Strict-CSP Modules, every `.js` <2.5K LOC)
- **JavaScript (loaded in deterministic `<script defer>` order via `public/index.html`):**
  - `public/model-icons.js` — Monochrome `currentColor` SVG brand icons dynamically compiled from `window.__G0D_MODEL_BRANDS` (synced eagerly on `/api/state` load).
  - `public/app.js` (~1.5K) + `public/app-tasks.js` — Core state, API client, Home Dashboard, Composer + Task Actions, Checkpoints, Usage Strip, Slash Commands, OpenRouter list.
  - `public/services-hub.js` — Connected Services Hub, Direct Catalogs, API/CLI toggles, Overseer/Overwatch/Advisor/Router panels, Sidebar `renderTasks()`, Event Descriptions.
  - `public/timeline.js` — Activity ledger, Conversation Messages, Unified Calm Spine (`conversationWork` + `renderTimeline` with index-based `inActiveTurn` & cross-mode reasoning handoff), Diff/Files/Checks/Inspector.
  - `public/workspace-docks.js` — Panel Splitters, Live Artifact/Game Canvas Dock, Command Palette (`⌘K`), `renderSelected`, SSE Streaming, `refresh()`, Save-as-Skill, Benchmark, About.
  - `public/workspace-events.js` (~1.4K) + `public/workspace-actions.js` — Task row menus, Ultra/Effort popovers + Recent Projects, Project Popover, Local/HF Stack, DOM Event Bindings, `initializeSession`.
  - `public/model-picker.js` — `/commands` & `@file` Autocomplete, Unified Model Picker, `G0DVisualizer` live sidecar dock, `window.G0DApp` bridge & boot `initializeSession()`.
  - `public/settings.js` (~2.1K) + `public/settings-studio.js` — Settings Studio split into connections/routing/models + search/transparency/schedules/memory/privacy.
  - `public/conclave-stage.js` (~1.1K) + `public/conclave.js` — Conclave presets, demo state, radar & canvas stage drawers + Conclave arena UI & roster builder.
  - `public/autopilot-ui.js` — Right-click Autopilot dialog, live countdown banner, 15s 304-proof ticker, Twin profile & Loops cross-sync.
  - `public/dictation.js` — Voice Dictation 2.0 (pause-reset accumulation, `Intl.Segmenter` CJK words & spacing, boundary-safe segment dedupe, non-greedy number guard, Backspace & chat-switch isolation via `pointerdown` + `G0DDictation.flushAndStop()`, modal-safe `⌘⇧M` / `Esc`).
  - `public/gguf-library.js` renders searchable local model rows for `public/loops.js`.
  - `public/loops.js`, `public/northstar.js`, `public/browser-live.js`, `public/themes.js`, `public/message-format.js`.
- **Stylesheets (modularized by domain; flat duplicate workspace rules merged):**
  - `public/styles.css` — Design tokens & primitives.
  - `public/workspace.css` — Core layout, sidebar, header, composer, diff/files/code, light theme base.
  - `public/panels-settings.css` — Settings Studio, Connected Services Hub, Router, Transparency, Schedules, North Star.
  - `public/conclave-docks.css` (~2.1K) + `public/browser-docks.css` — Conclave Arena, Roster, Live Browser Mirror & Split Docks.
  - `public/polish-spine.css` (~1.7K) + `public/responsive-polish.css` — Unified Calm Spine, Visualizer, GODMODƎ Switch, Mermaid, Plan Card & Responsive Polish.
  - `public/features.css` — Brand Icons, Voice Dictation 2.0 bar, Conversation Autopilot UI.
  - `public/themes.css` + `public/desktop.css` — All 11 dark & light themes and native macOS desktop chrome.

### Native Desktop (`native/`)
- `native/main.swift` — WKWebView desktop host, Keychain storage, native bridge (`dictation` + Airgap `onDeviceOnly`, cancels mic on WebView crash & app quit).
- `native/Dictation.swift` — Serial `audioQueue`, `AudioBufferList`-safe `copyBuffer()`, Float32/Int16/Int32 interleaved-safe `computeRmsLevel()`, `NLTokenizer` CJK word segmentation, 150ms debounced `AVAudioEngineConfigurationChange` AirPods recovery, `finishingBaseCommitted` duplication-free 48s overlap preservation.
- `native/windows/` — Native Windows WebView2 + Win32 `JobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) launcher (`G0DM0D3Launcher.cs`, `G0DM0D3.csproj`, `scripts/package-windows.ps1`).

---

## 2. Hard Engineering Invariants

1. **Zero Inline Styles (Strict CSP):** Never emit `style="..."` in HTML or JS strings; use classes in `public/*.css`.
2. **Every Static Asset Must Be Registered:** New files in `public/` MUST be added to both `STATIC_FILES` in `src/server.mjs` and `<script>` / `<link>` in `public/index.html`.
3. **Never Call `store.listTasks()` in Polls/Summaries:** Use `store.listTaskSummaries()` (never joins `task_snapshots`).
4. **Never Call `this.db.prepare()` at Runtime:** Always use `this._stmt(sql)` across `store.mjs`, `memory.mjs`, and `worktree-projects.mjs`.
5. **Permission Calls Exact Signature:** `evaluatePermission(rules, toolName, args)` → require `perm?.action === 'allow'`.
6. **KV-Cache Stability:** Keep volatile counts, stack, project guidance, and memories out of `system` when `context.nativePrefixStable === true`; deliver them via `buildVolatileStateTail()` (native replay) and `taskContextData()` (Turn 1 / non-tool).
7. **Complete Burn Bag Wipes:** Any new persisted store (SQLite table, FTS index, file, or in-memory Set/Map) MUST be wiped in `burnSession()` (`src/runtime-overseer-ops.mjs`).
8. **Zero Telemetry & Zero External URLs:** All fonts, icons, and syntax highlighters are local-only; obey `privacy.localOnly` Airgap mode everywhere.

---

## 3. Mandatory Verification Gates (Run Sequentially — Never Concurrently)

1. `npm test` — Full unit, security, replay, and real loopback wire integration suite.
2. `npm run typecheck` — Zero-runtime-dep `tsc --noEmit -p tsconfig.json` static check.
3. `npm run smoke:deep` — 20-check raw-CDP headless Chromium E2E gauntlet (`src/browser-env.mjs`: 11-theme WCAG, 3 viewports, Layer 14b Autopilot/Brands/Voice DOM, Layer 15 zero CSP/console/network errors).
4. `npm run desktop:build` — Native Swift compilation & signed `dist/G0DM0D3.app` bundle.
