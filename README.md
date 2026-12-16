<p align="center">
  <strong>G O D M O D Ǝ &nbsp; / &nbsp; G O D C O D Ǝ</strong>
</p>

<p align="center">
  <em>Own the harness. Inspect every wire byte.</em>
</p>

<p align="center">
  <a href="https://github.com/elder-plinius/G0DC0D3/releases/latest"><img src="https://img.shields.io/github/v/release/elder-plinius/G0DC0D3?label=download&amp;style=flat-square" alt="Latest published release"></a>
  <img src="https://img.shields.io/badge/source-v0.4.5-7c3aed?style=flat-square" alt="Source v0.4.5">
  <img src="https://img.shields.io/badge/platform-macOS_12%2B_%7C_Linux_(bwrap)_%7C_Windows_10%2F11_(AppContainer)-111111?style=flat-square" alt="macOS 12+, Linux, and Windows 10/11">
  <img src="https://img.shields.io/badge/runtime-Node_22.13%2B-339933?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/npm_deps-0-d97706?style=flat-square" alt="Zero npm dependencies">
  <img src="https://img.shields.io/badge/telemetry-ZERO-dc2626?style=flat-square" alt="Zero Telemetry">
  <img src="https://img.shields.io/badge/tests-795%2B_passing-16a34a?style=flat-square" alt="795+ tests passing">
</p>

<p align="center">
  <img src="docs/screenshots/godmode-dark.png" alt="GODMODƎ Blank Home Screen (v0.3.9)" width="88%">
</p>

Local-first AI workbench, **Conclave 2.0** multi-agent stage, **ACP v1** persistent multi-harness coordination, **Loops Hub** (DreamLab, North Star, Autopilot & Crons), **8-Phase Overwatch** security sweeps, **HyperTuner** Empirical-Bayes hyperparameter layer, **Live Browser 2.0** CDP mirror with Human Takeover, wire-level **System Lab**, and autonomous **Git worktree** coding studio — built on **Node.js 22.13+ SQLite** and native **macOS AppKit/`WKWebView`** and **Windows WebView2** shells, with **zero npm dependencies** and **zero telemetry**. Download prebuilt installers at **[godcode.gg](https://godcode.gg)**.

---

## Quick Start

Requires **Node.js 22.13+** and **Git** (no `npm install` needed).

**macOS 12+** *(native Hardened Runtime app + Seatbelt sandbox; requires Xcode CLT)*:
```sh
git clone https://github.com/elder-plinius/G0DC0D3.git
cd G0DC0D3
npm run desktop:build
open "dist/G0DM0D3.app"
```

**Linux** *(local web UI + CLI + `bubblewrap` sandbox)*:
```sh
sudo apt install bubblewrap libsecret-tools   # or dnf/pacman equivalent
git clone https://github.com/elder-plinius/G0DC0D3.git
cd G0DC0D3
npm start
```

**Windows 10/11** *(PowerShell 7 required; native AppContainer sandbox, DPAPI vault, desktop launcher, and `g0d` CLI)*:
```powershell
git clone https://github.com/elder-plinius/G0DC0D3.git
cd G0DC0D3
npm run desktop:build:win
.\dist\G0DM0D3\G0DM0D3.exe   # or `npm start` for browser mode
```

CLI: `node src/cli.mjs --help` · Tests: `npm test` · Deep Smoke: `npm run smoke:deep`

---

## First run and permissions

Open **Settings → General → Review setup** to revisit these choices. **Take a quick tour** walks through the controls without sending a prompt. You can skip setup without saving changes. **Save & continue** applies the choices immediately, before you connect a model.

| Control | Fresh setup | What you are allowing |
| --- | --- | --- |
| Approvals | Ask for risky actions | Agents can read and edit the workspace. Most commands, deletes, commits, MCP calls and agent-started Autopilot require confirmation. Expand **Exact tool approval rules** for exceptions. |
| Shell | Preselected where sandboxing is available | Save to enable commands for new chats. The Shell button inside a chat affects that chat only. Command network starts off and requires a separate grant. |
| Web and browser | Follow approvals | The starting policy allows searches, visits, form interactions and scripts in the agent browser. Choose **Ask first** or **Block** to restrict these independently of provider requests. |
| Memory and recall | Both on | Relevant saved context and excerpts from other chats may reach the chosen model. Pause memory or turn off cross-chat recall. Pausing keeps existing data. |
| Provider privacy | Cloud allowed, secret redaction and zero-retention requests on | Requests depend on provider support. Require eligible routes or choose Local Only. A local endpoint may forward requests. |
| AI Screened | Optional | A reviewer can receive the goal and proposed tool arguments and approve or decline a call. An unavailable reviewer falls back to manual approval. A matching approval can be reused in that chat for up to ten minutes. |

Global rules apply to chats that inherit them. Check **Run details** for the active model, chat overrides, command network and supervisor. Open **Privacy & access** for site restrictions, custom rules and data controls. Connecting an account does not attach a project or grant shell access.

### Attachments and Venice models

Choose a model beside the composer or open **Settings → Models & connections → Catalog**. Search by model name, Audio or Video. Select **Use** to change the primary model. **Outage backup** is a separate choice.

- Attach up to 32 documents. Text and code can be up to 1 GiB each and PDFs up to 100 MiB each. The message shares two million characters across your instructions and extracted text. Large files may be excerpted again to fit the model. Attach a project for full-file access.
- Attach up to 16 media files. PNG, JPEG, GIF and WebP sources can be up to 100 MiB each. Godmode resizes large images and enforces a 4 MiB encoded limit per image.
- On compatible Venice models, send MP4, MOV, MPEG or WebM video and MP3, WAV, M4A, AAC, OGG, FLAC or AIFF audio. Attach up to three videos, each up to **1 GiB**. Above 24 MiB, Godmode prepares a lower-quality, full-length MP4 on this device. The composer shows the compressed size before you send. If it cannot fit, try a shorter clip. Audio and prepared video share about 24 MiB without images. All media share 32 MiB after encoding. Individual providers may enforce smaller limits.
- Mac uses its built-in encoder for large MP4 and MOV files. Other platforms and large WebM or MPEG files require local FFmpeg with H.264 support in `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `C:\Program Files\ffmpeg\bin` or `C:\ffmpeg\bin`. Allow scratch space for a temporary copy while preparing large videos.
- Original clips include any embedded metadata. They go directly to the selected model through the normal provider request. Choose a single compatible model for clips. Automatic routing is skipped for new chats with clips. The usual privacy restrictions still apply.

### Private mode

Open the shield in the top bar and turn on **Private mode**. Godmode pauses active work and limits chats, fallbacks and background requests to two destinations.

- **Built-in local engine** runs the model on this computer. External servers are excluded because they can forward requests, even on localhost.
- **Venice Private** sends prompts to Venice for inference. Godmode checks the exact model against the current catalog and blocks anonymized, unrated and stale entries. Retention depends on [Venice’s published policy](https://venice.ai/faqs/all). Turn on **Local Only** as well to exclude Venice.

External web tools, connected AI apps, shell networking and network downloads are blocked. Local files and previews remain available. Saved chats and memory preferences stay unchanged. The switch cannot retract earlier requests or control unrelated apps.

## What Makes It Different

- **Unified Context & Per-Chat Clean Slate**: Every chat has a 1-click composer toggle between **Memory** (Unified Context across saved memories, active projects, and recent chats) and **Clean Slate** (zero memory, zero cross-chat history, zero auto-learning, and stripped `memory.*` tools — built for clean model evals and red-teaming).
- **Overseer, AI-Screened Permissions & 8-Phase Overwatch**: Optional **AI Screened** permission gate where Overseer judges shell commands, deletes, and fetches in real time; plus **Overwatch** 8-phase read-only security sweeps (tasks, memories, workspace files, MCP/skills integrity, SSH/credential permissions & unignored `.env` files, shell profile & cron persistence) with expandable forensic history and 1-click **Ask model** triage.
- **[Conclave → Harnesses](docs/conclave-workflows.md#use-installed-apps)** starts persistent chats in connected Codex, Claude Code and Antigravity CLIs. Follow three chats at once, steer Codex, queue a follow-up or ask another app to review an answer and send feedback to the lead.
- **[Conclave quick start](docs/conclave-workflows.md)** — Open Conclave above Loops, describe the mission and assign a lead and specialists. Search a large model list without losing pinned choices. Inspect worker conversations, pause or delegate a step and review a verified copy before adoption.
- **Saved local model checks** — Choose **Test model** on a saved loopback connection for a synthetic chat and tool-call check. No tools execute and no chat history is sent.
- **Dated recall** — Calendar dates and yesterday use local time. Weeks start on Monday. A dated search with no matches stays empty. Turn off cross-chat recall to keep other conversations out of context.
- **The Conclave 2.0 & Live Split View**: Dispatch parallel specialist agents across *different* engines at once (Claude, Codex, OpenRouter, Venice, Grok, Gemini, Meta, or local models), run multi-round collaborative blackboards with live Constellation/Timeline/Card telemetry, or run side-by-side multi-chat **Split View** with live token streaming.
- **Loops Hub — DreamLab, North Star, Autopilot & Crons**: Unattended overnight **Dreams** across 9 presets with stack-agnostic local hardware discovery (prioritizing loaded models across Ollama, LM Studio, MLX, llama.cpp, vLLM & custom URLs), cloud Dreamer Model selection with stackable `GODMODƎ` + `Smart Router` toggles, **North Star** git-atomic hill-climbing, **Conversation Autopilot** with **Overseer Twin** synthesis, and zero-dep **Scheduled Jobs & Crons** (`launchd` plist export).
- **Unified Calm Spine, Voice Dictation 2.0 + MLX-Whisper & Anytime Model Queuing**: Collapsible Calm Spine rail for tools, thinking traces, and Overseer checks; hands-free dictation via native macOS Speech or local **MLX-Whisper**; queue a new model mid-turn without waiting for active runs to finish; structured **Clickable Chat Choices** (`ui.ask`); **Instant Steer**; and **Parallel (sidecar)** interjections.
- **◈ Visualize Live Sidecar Dashboards**: One click (or `/visualize`) spawns a zero-pollution sidecar generating bespoke interactive HTML/SVG/JS dashboards rendered inside a strict CSP-sandboxed iframe (`sandbox="allow-scripts"`, `connect-src 'none'`) with live `postMessage` telemetry and inline refinement.
- **HyperTuner Empirical-Bayes Hyperparameter Layer**: Toggleable (`Off / Passive / Active`) optimization layer in `Settings → Agent behavior` that learns sampling archetypes (`Surgical`, `Focused`, `Balanced`, `Exploratory`, `High Entropy`) per `(model × task domain × reasoning effort)` via 3-level Empirical Bayes shrinkage & Thompson Sampling — strictly clamped to provider limits.
- **Live Browser 2.0 & Human Takeover**: Watch agents browse and test apps live via CDP screencast + animated click reticles + numbered visual grounding overlays, pause for interactive **Human Takeover** (logins/2FA/manual clicks) with one click, or pop out an isolated non-headless Chromium window.
- **Brain 2.0 Memory & Full Wire Transparency (`Settings → Advanced`)**: Local FTS5 + fuzzy lexical memory with temporal decay, plus inspect/edit/reset every system prompt block, the available tool schemas, **Prefills & Message Shaping** (off by default), and **Live Wire Preview** before a single byte leaves localhost.
- **Persistent ACP v1 Multi-Harness + 5 CLI Subscriptions + 8 Cloud APIs + Local/HF Hub**:
  - **ACP v1 & CLI subscriptions**: Persistent JSON-RPC 2.0 **Agent Client Protocol (ACP)** sessions with OS-sandboxed `terminal/*` & workspace-scoped `fs/*` across **Google Antigravity (`agy`)**, **Codex**, **Claude Code**, **Gemini CLI**, and **GitHub Copilot**.
  - **Direct cloud APIs**: **OpenAI**, **Anthropic**, **xAI (Grok)**, **Google Gemini**, **Meta AI**, **OpenRouter**, **Venice**, and **Nous** — with live catalogs. Type `/router` to open **Smart Router**. **Auto** picks one model for a new chat. **Conclave Race** sends context to 2–4 writers and a judge, using extra calls. The existing `/ultra` shortcut toggles Godmode recovery.
  - **Local & HuggingFace stacks**: 1-click auto-discovery across **Ollama**, **LM Studio**, **llama.cpp**, **vLLM**, **MLX**, **TGI**, **SGLang**, and **Jan**, plus **HuggingFace Hub / GGUF** quick-pull and copyable serve recipes.
- **Zero-Dep Defense-in-Depth, 11 Themes & Local Endpoint Controls**: **0 npm dependencies**, **0 telemetry** (optional GitHub Releases update checks can be toggled off in Settings and are disabled under Local endpoints only), macOS Seatbelt / Linux `bwrap` / Windows AppContainer and JobObject sandboxing, OS Keychain / Keyring / Windows DPAPI credential storage, 1-click **Hardened** & **Local Lockdown** presets, outbound secret redaction, strict zero-inline-`style=` CSP, **11 WCAG-verified themes**, and pre-request CDP SSRF gating. Local servers remain responsible for their onward routing. See [SECURITY.md](SECURITY.md).

<details>
<summary>More screenshots</summary>
<p align="center">
  <img src="docs/screenshots/godmode-conclave.png" alt="The Conclave — Multi-Engine Constellation Stage" width="88%">
</p>
<p align="center">
  <img src="docs/screenshots/godmode-system-lab.png" alt="Settings → Advanced: Prompt Transparency & Prefill Lab" width="49%">
  <img src="docs/screenshots/godmode-local-hf.png" alt="Settings → Models & connections: Local & HuggingFace Stack Hub" width="49%">
</p>
<p align="center">
  <img src="docs/screenshots/godcode-light.png" alt="GODCODƎ Light Workspace" width="88%">
</p>
</details>

> **Note on `fixtures/`**: The 30 test fixtures under `fixtures/` are 100% synthetic, offline JavaScript math/graph/protocol unit-test puzzles (zero live exploits, network payloads, or hazardous procedures), used solely to benchmark false-positive refusal recovery in coding agents.

---

## License & Disclaimer

Dual-licensed under **[AGPL-3.0](LICENSE)** (open source) and commercial licensing via [GitHub Issues](https://github.com/elder-plinius/G0DC0D3/issues). Third-party asset notices in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

**Experimental research demo — provided "AS IS" without warranty of any kind.** You are solely responsible for your prompts, tool grants, commands, and compliance with applicable laws and third-party provider Terms of Service.

### Reasoning controls on local servers

Choose the actual server stack when adding a model; port-based discovery is only a hint.
An explicitly configured output ceiling is an owner limit: catalog defaults, effort settings, continuations, and recovery cannot increase it.
Local connections persist `maxOutputTokens` (initial output allowance, default 8,192) and `maxOutputTokensCeiling` (maximum allowance, default 65,536). Both accept integers from 512 to 65,536; the initial allowance cannot exceed the ceiling. Reconnecting the same endpoint preserves these limits unless explicitly changed. Effort and recovery may raise the initial allowance only within the ceiling and the available context.
MLX-LM and MLX-VLM are separate choices because their request controls differ.
A responding endpoint is not proof of working tool use. For example, MLX-LM configurations that return raw GPT-OSS Harmony channels need a compatible server-side parser. Godmode reports that configuration error instead of treating the unparsed output as a completed action.

| Server | Effort controls sent by Godmode | Numeric reasoning limit |
| --- | --- | --- |
| Ollama | OpenAI-compatible `reasoning_effort` | None; `max_tokens` bounds total output |
| MLX-LM | `chat_template_kwargs` for thinking and effort | None; depends on the model template |
| MLX-VLM | Thinking enabled with `thinking_budget`; Fast requests a small 128-token budget | Requires compatible thinking delimiters |
| llama.cpp | Template toggle, effort, `reasoning_budget_tokens` | Requires the server's reasoning sampler/template |
| vLLM | Template toggle, effort, `thinking_token_budget` | Requires a configured reasoning parser/boundaries |

Medium/High/Max request 2,048/8,192/24,576 thinking tokens on servers that support
numeric budgets, clamped below the total output limit to leave answer space. These
are server-side controls, not a client-enforced guarantee. Always-reasoning models
may ignore a disable hint. Unknown servers retain the legacy compatibility dialect.
New Claude models use adaptive thinking and effort; older supported models retain
manual budgets. HTTP 400 compatibility retries can remove unsupported controls;
the outbound inspector records each attempt and its actual redacted request.
When an MLX template explicitly rejects `high` and lists `xhigh`, `medium`, and `low`, Godmode retries once with `xhigh`, preserving the remaining request and its token ceiling. Unrelated 404 errors remain failures.

Protocol references: [Ollama](https://github.com/ollama/ollama/blob/main/docs/api/openai-compatibility.mdx),
[MLX-LM](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py),
[MLX-VLM](https://github.com/Neywa-Labs/mlx-vlm),
[llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/server-schema.cpp),
[vLLM](https://docs.vllm.ai/en/stable/features/reasoning_outputs/),
[Claude](https://platform.claude.com/docs/en/build-with-claude/thinking).

### Memory deletion and local history

Memory deletion removes the memory row, its search-index entries and pin/mute
references together. Bulk deletion uses the same transaction. Existing search
indexes are rebuilt once when secure deletion is enabled, and deletions attempt
to truncate the current SQLite journal. Editing a memory also removes its old
index terms. A separate database reader can delay journal cleanup. This does not
erase copies in chat transcripts, exports, backups, filesystem snapshots or SSD
history. Soft “forget” archives a memory; hard delete removes it from the memory
store. Full Burn Bag additionally removes saved chats when requested.

### Verification

Use **Verification → Add check** when creating a project or in **Settings → Shell Execution & Checks**.
Choose a command, a file that must exist, or the exact fields and types required in a JSON report.
Godmode suggests commands locally from package.json, Python, Cargo, Go and Make project files.
Selecting one edits the list. It never enables the shell or runs the command. Review project scripts before granting execution.
Use **Save checks** in Settings. **Edit as text** also accepts one check per line.

```text
@file docs/summary.md
@json report.json violationCount:integer decisions:array
```

The first line checks only file presence in the saved workspace snapshot. The second requires exactly
the two named top-level fields. Supported types are `integer` (safe integers),
`number`, `boolean`, `string`, `array`, `object` and `null`. Use a relative JSON
path without spaces and field names made of letters, digits, dots, underscores
or hyphens. For nested structure, field values or business rules, add a separate
owner-controlled test command. Binary and oversized files cannot be checked for JSON structure.

Both file checks run without a shell. Ordinary commands still require
their own grant. With only file checks and automatic recovery enabled, the model
can repair a mismatch within its existing budget. If the same failing files
remain unchanged, Godmode stops for review. A new owner follow-up requires
reconfirming the checks. A normal chat needs no configuration.

### Repeated tool calls

Godmode and its built-in workers compare tool names and canonical JSON arguments
within a response and over an eight-turn window. Duplicate calls in a batch get
`DEDUPED_IN_BATCH` with the first call ID. The first repeat on a later turn gets
`REPEAT_DETECTED` with a bounded copy of the prior result. The next repeat stops
dispatch, returns `CIRCUIT_BREAKER_TRIGGERED` and requests one text-only answer.
A write, edit, shell command or other potentially mutating tool invalidates earlier
reads, including reads earlier in the same batch. A file change allows a fresh
check and a new command request on a later turn. Commands still require normal
authorization. Live worker, process log and browser polls share one result per
batch and refresh on subsequent turns. Repeated unchanged observations still
count toward stall detection. A change to the workspace snapshot between turns
also invalidates cached reads. A new user instruction
starts a fresh window. The task journal records the model, tool, repeat count and input
tokens (marked as estimated if missing). This applies to Godmode-dispatched
calls. Independent tool loops inside an external CLI remain under its control.

### Request timeouts

Untouched automatic timeouts allow extra patience for slow local models and higher
reasoning effort. Editing **Request timeout** makes that value a hard ceiling for
new turns, shared by their internal transport retries; effort and local-model
selection cannot enlarge it. Existing saved limits without an intent marker are
also treated as ceilings. The API can explicitly restore adaptive patience with
`explicitRequestTimeout: false`. Task call limits and autopilot duration are
separate bounds; changing this setting does not restart an already active request.

## Where to make a change

Start with the behavior you want to change. The focused tests below use disposable data.

| Area | Implementation | First check |
| --- | --- | --- |
| Tasks and retries | [Turn loop](src/runtime-turns.mjs) · [Recovery](src/runtime-recovery.mjs) | [Runtime boundaries](test/runtime-boundaries.test.mjs) |
| Tools and permissions | [Broker](src/broker.mjs) · [Policy](src/permissions.mjs) | [Interrupted batches](test/tool-batch-recovery.test.mjs) |
| Local models | [Connection UI](public/workspace-actions.js) · [API](src/routes/providers.mjs) · [Probes](src/local-providers.mjs) | [Credentials and test prompts](test/local-credentials.test.mjs) |
| Conclave | [Workflow and worker map](docs/conclave-workflows.md#code-map) · [Worker tools](src/subagents.mjs) | [Presets](test/conclave-presets.test.mjs) · [Browser workflows](bench/smoke-conclave-workflows.mjs) |
| Memory and past chats | [Memory](src/memory.mjs) · [Chat index](src/store.mjs) · [Date filters](src/recall-time.mjs) | [Recall and deletion](test/chat-recall-lifecycle.test.mjs) |
| Browser | [Session](src/browser-env.mjs) · [Input](src/browser-interaction.mjs) | [Browser reliability](test/browser-reliability.test.mjs) |
| Loops | [Routes](src/routes/loops.mjs) · [Controls](src/loop-controls.mjs) | [Loop lifecycle](test/unified-loops.test.mjs) |
| Releases | [Release guide](docs/RELEASING.md) · [Publish policy](scripts/release-policy.mjs) | [Channel checks](test/release-policy.test.mjs) |
