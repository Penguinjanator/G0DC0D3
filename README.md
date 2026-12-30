<p align="center">
  <strong>G O D M O D Ǝ &nbsp; / &nbsp; G O D C O D Ǝ</strong>
</p>

<p align="center">
  <em>Own the harness. Choose the model. Inspect the request.</em>
</p>

<p align="center">
  <a href="https://github.com/elder-plinius/G0DC0D3/releases/latest"><img src="https://img.shields.io/github/v/release/elder-plinius/G0DC0D3?label=download&amp;style=flat-square" alt="Latest published release"></a>
  <img src="https://img.shields.io/badge/source-v0.5.5-7c3aed?style=flat-square" alt="Source v0.5.5">
  <img src="https://img.shields.io/badge/platform-macOS_12%2B_%7C_Linux_(bwrap)_%7C_Windows_10%2F11_(AppContainer)-111111?style=flat-square" alt="macOS 12+, Linux, and Windows 10/11">
  <img src="https://img.shields.io/badge/runtime-Node_22.13%2B-339933?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/npm_deps-0-d97706?style=flat-square" alt="Zero npm dependencies">
  <img src="https://img.shields.io/badge/telemetry-ZERO-dc2626?style=flat-square" alt="Zero Telemetry">
  <a href="https://github.com/elder-plinius/G0DC0D3/actions/workflows/ci.yml"><img src="https://github.com/elder-plinius/G0DC0D3/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
</p>

**GODMODƎ is a local-first AI workbench.** Chat with a local model, a cloud provider or a coding agent you already have installed. Attach a repo to switch to **GODCODƎ**. With a [coding crew](docs/conclave-workflows.md#build-and-review-a-project-change), one model drafts a patch in a separate copy, another reviews it, and your tests run before you decide what to apply.

<p align="center">
  <a href="https://godcode.gg"><strong>Download Godmode</strong></a> · <a href="#quick-start">Run from source</a> · <a href="#first-run-and-permissions">Permissions</a> · <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img src="docs/screenshots/godmode-dark.png" alt="A blank Godmode chat with Obliteratus Kimi K3.1 Pro selected and Tokyo weather, world clocks and a Moon phase tracker above the composer" width="100%">
  <br>
  <sub>Obsidian, the default dark theme · Obliteratus Kimi K3.1 Pro via Venice · GODMODƎ on · YOLO selected for this example<br>New chats ask before risky actions by default.</sub>
</p>

Hover above the message box in a new chat and choose **✦ Customize** to pick your widgets. **Moon** estimates the current phase, illumination and next full moon from your device clock. It works offline without location access.

## What Makes It Different

- **GODMODƎ** is the switch beside your message. When a coding task stalls, supported models can retry or hand off to a fallback you’ve configured. Connecting a provider doesn’t add its models to a chat’s recovery route. [Repeated tool calls](#repeated-tool-calls) trigger a warning, then a forced break.
- **[Conclave](docs/conclave-workflows.md)** pairs a writer with a reviewer or puts a lead in charge of specialists. Mix models, follow each conversation, and pause or redirect individual workers.
- **[Extend it](docs/extending.md)** with local or remote MCP servers, hooks that check the agent's work, `godmode acp` for editors such as Zed, and `godmode exec` for scripts and CI.
- Open **[Conclave → Harnesses](docs/conclave-workflows.md#use-installed-apps)** to work with Codex, Claude Code and Antigravity. Type `/harness` to draft a message, check available plan limits or ask another app for a second opinion.
- **Smart Router** picks one model for a new chat with **Auto**. For a comparison, open `/router` and choose **Conclave Race** to send the same context to 2–4 writers and a judge. Each gets a separate call.
- **Loops** gives Autopilot a time limit and an optional Overseer Twin. Schedule recurring jobs, run overnight experiments in DreamLab or use North Star to improve a project against a measurable goal.
- **Live Browser** lets you watch an agent test a site and take over for a login. Try a build at desktop, tablet and mobile widths in Preview, or use `/visualize` to turn a chat into an interactive dashboard.
- **[Verification](#verification)** checks a result against your test command, a required file or a JSON report. Godmode suggests checks from project files. Selecting a suggestion never runs it or grants shell access.
- **[Private mode](#private-mode)** controls where requests can go. **Clean Slate** controls what goes into a chat. It leaves out saved memories and other chats while keeping the current conversation.

<details>
<summary>Models, connections and tuning</summary>

- **Local models** · Discover Ollama, LM Studio, llama.cpp, MLX, vLLM, TGI, SGLang and Jan, or start from a Hugging Face GGUF link. Use **Test model** on a saved loopback connection to check chat and tool calling with a synthetic prompt. No tools run and no chat history is sent.
- **Cloud APIs** · Connect OpenAI, Anthropic, xAI, Google Gemini, Meta AI, OpenRouter, Venice or Nous. Compatible [Venice models](#attachments-and-venice-models) also accept audio and video. Godmode prepares large clips locally before you send.
- **Installed CLIs** · Connect Codex, Claude Code, Antigravity, Gemini CLI or GitHub Copilot. The dedicated Harnesses view supports the first three.
- **System Lab** · Inspect prompt blocks and tool schemas, preview requests and review redacted outbound attempts. **HyperTuner** can learn sampling settings by model, task and reasoning effort.

</details>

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
  <img src="docs/screenshots/godcode-light.png" alt="A new chat in the Bone theme with home widgets turned off" width="100%">
</p>
</details>

---

## Quick Start

Already installed? [Get your first result without a terminal](docs/first-chat.md).

[Download a prebuilt release](https://github.com/elder-plinius/G0DC0D3/releases/latest) or build from source with **Node.js 22.13+** and **Git**. No `npm install` needed.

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

**Windows 10/11** *(PowerShell 7 required; native AppContainer sandbox, DPAPI vault, desktop launcher, and `godmode` CLI)*:
```powershell
git clone https://github.com/elder-plinius/G0DC0D3.git
cd G0DC0D3
npm run desktop:build:win
.\dist\G0DM0D3\G0DM0D3.exe   # or `npm start` for browser mode
```

CLI: `node src/cli.mjs --help` · Tests: `npm test` · Deep Smoke: `npm run smoke:deep`

---

## First run and permissions

Coming from Codex, Claude Code, Antigravity, Gemini CLI or Pi? Type `/migrate` to [import a workspace](docs/import-workspace.md). Choose an app and review what to copy. Your originals stay untouched.

Open **Settings → General → Review setup** to revisit these choices. **Take a quick tour** walks through the controls without sending a prompt. You can skip setup without saving changes. **Save & continue** applies the choices immediately, before you connect a model.

| Control | Fresh setup | What you are allowing |
| --- | --- | --- |
| Approvals | Balanced | Agents can edit the workspace. With Shell enabled, standard tests and builds can run project code automatically in an offline copy. Deletes, commits, MCP calls and agent-started Autopilot require confirmation. Expand **Exact tool approval rules** for exceptions. |
| Shell | Preselected where sandboxing is available | Save to enable commands for new chats. The Shell button inside a chat affects that chat only. Command network starts off, except with Full access. |
| Full access | Off | Only for Overseer and YOLO. Commands can use the internet and read the project's Git history, and folders outside the project open when a call names them. Overseer reviews each folder. YOLO opens it. Hidden folders and app data (`~/Library`, `AppData`) still ask. Credential and system folders stay blocked. |
| Web and browser | Follow approvals | Balanced allows searches, visits and local preview interactions. Other browser interactions and scripts ask first. Choose **Ask first** or **Block** to restrict these independently of provider requests. |
| Memory and recall | Both on | Relevant saved context and excerpts from other chats may reach the chosen model. Pause memory or turn off cross-chat recall. Pausing keeps existing data. |
| Provider privacy | Cloud allowed, secret redaction and zero-retention requests on | Requests depend on provider support. Require eligible routes or choose Local Only. A local endpoint may forward requests. |
| AI Screened | Optional | A reviewer can receive the goal and proposed tool arguments and approve or decline a call. Automatic approval requires a single, explicit low-risk verdict. Ambiguous approvals and unavailable reviewers fall back to you. A matching approval can be reused in that chat for up to ten minutes. |

### Permission modes

| Mode | Runs without asking | Asks |
| --- | --- | --- |
| **Review** | Reading | Every edit and command |
| **Balanced** *(default)* | Edits, standard tests and builds in an offline copy | Other commands, deletes, commits, folders, integrations |
| **Overseer** | Edits, and what the reviewer finds clearly safe | What the reviewer is unsure about |
| **YOLO** | Everything, with Full access on | App settings folders and saved API keys |

A few actions are refused in every mode: `sudo`, wiping a disk or home folder, force pushes, deleting a GitHub repository and piping a download into a shell. Commands cannot push with your sign-ins unless you turn on **SSH agent** or **GitHub CLI & Git** for that chat. With GitHub access on, commands act as you on GitHub and can read your sign-in token.

**Know the risk.** A file or website can hide instructions that a model follows. Uncensored (abliterated) and small models are more likely to follow them. With Full access, anything in the project or an opened folder could be changed, deleted or sent out. Overseer can catch some of these, not all. YOLO checks nothing. Keep secrets out of projects you use it on.

Turning off Full access or switching the chat to Review or Balanced closes automatically opened folders immediately. Folders you shared yourself stay open. A command opens the folders it reads as read-only. It gets write access where it puts something: the destination of `cp`, `mv`, `mkdir`, `tar`, an output option or `>`, or the target of `cd` before a recognized build or install. Deleting never opens a folder by itself.

Use **Shift+Tab** to switch modes. **Autonomous**, under More modes, keeps Balanced approvals and lets Overseer screen external browser actions and integrations. If no reviewer is available, you decide. Balanced and Autonomous can screen `npm ci --ignore-scripts` and `npm install --ignore-scripts`. Other installs ask first. The offline shortcut excludes live folders, extra directory grants and provider connections. Only use it with projects you trust.

After edits, Godmode can run a check from an unchanged project manifest with the workspace mounted read-only. **Ready for review** means you can keep chatting or review the result. **Verified** requires passing registered checks for the current snapshot. Applying a copy to the original project is a separate decision.

Global rules apply to chats that inherit them. Check **Run details** for the active model, chat overrides, command network and supervisor. Open **Privacy & access** for site restrictions, custom rules and data controls. Connecting an account does not attach a project or grant shell access.

### Use a saved API connection in a project

With **Shell** and **Privacy → Shell command network** on, ask Godmode to test a project with your saved Venice or OpenRouter connection. Choose **Allow for this chat** when prompted. Commands using that connection can send project data and spend API credits. Only approve code you trust. Normal command approvals still apply.

For a foreground `process.run` call, the agent selects `connection: "venice"` or `connection: "openrouter"`. Configure your client to read **both** environment variables for that provider.

| Provider | Temporary API address | Temporary token |
| --- | --- | --- |
| Venice | `VENICE_BASE_URL` | `VENICE_API_KEY` |
| OpenRouter | `OPENROUTER_BASE_URL` | `OPENROUTER_API_KEY` |

The local address includes `/v1` and accepts non-streaming `POST /chat/completions`. Each command gets its own temporary token. Godmode supplies the saved key to the provider directly. Background servers, other chats and deployments need their own setup. Private mode, Local Only, strict ZDR and scoped networks disable project access.

Use **Privacy → Project API access → Revoke** to stop access for this chat. Grants also expire when you quit Godmode, change the saved key or turn off Shell networking.

### Private mode

Open the shield in the top bar and turn on **Private mode**. Godmode pauses active work and limits chats, fallbacks and background requests to two destinations.

- **Built-in local engine** runs the model on this computer. External servers are excluded because they can forward requests, even on localhost.
- **Venice Private** sends prompts to Venice for inference. Godmode checks the exact model against the current catalog and blocks anonymized, unrated and stale entries. Retention depends on [Venice’s published policy](https://venice.ai/faqs/all). Turn on **Local Only** as well to exclude Venice.

External web tools, connected AI apps, shell networking and network downloads are blocked. Local files and previews remain available. Saved chats and memory preferences stay unchanged. The switch cannot retract earlier requests or control unrelated apps.

### Workspace safeguards

Godmode runs workspace commands in an OS sandbox. Shell access and command network access are separate grants. Installed CLI adapters run as trusted apps on your machine and can use their own tools outside that sandbox.

Type `/sweep` to run a read-only **Overwatch** security check. It checks for issues such as exposed credential files and unexpected startup jobs. See the [security model and its limits](SECURITY.md).

## Reference

### Attachments and Venice models

Choose a model beside the composer or open **Settings → Models & connections → Catalog**. Search by model name, Audio or Video. Select **Use** to change the primary model. **Outage backup** is a separate choice.

- Attach up to 32 documents. Text and code can be up to 1 GiB each and PDFs up to 100 MiB each. The message shares two million characters across your instructions and extracted text. Large files may be excerpted again to fit the model. Attach a project for full-file access.
- Attach up to 16 media files. PNG, JPEG, GIF and WebP sources can be up to 100 MiB each. Godmode resizes large images and enforces a 4 MiB encoded limit per image.
- On compatible Venice models, send MP4, MOV, MPEG or WebM video and MP3, WAV, M4A, AAC, OGG, FLAC or AIFF audio. Attach up to three videos, each up to **1 GiB**. Above 24 MiB, Godmode prepares a lower-quality, full-length MP4 on this device. The composer shows the compressed size before you send. If it cannot fit, try a shorter clip. Audio and prepared video share about 24 MiB without images. All media share 32 MiB after encoding. Individual providers may enforce smaller limits.
- Mac uses its built-in encoder for large MP4 and MOV files. Other platforms and large WebM or MPEG files require local FFmpeg with H.264 support in `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `C:\Program Files\ffmpeg\bin` or `C:\ffmpeg\bin`. Allow scratch space for a temporary copy while preparing large videos.
- Original clips include any embedded metadata. They go directly to the selected model through the normal provider request. Choose a single compatible model for clips. Automatic routing is skipped for new chats with clips. The usual privacy restrictions still apply.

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

Export chats and notes from **Settings → Memory & Data**. Keep the downloaded file private. Deleting data in Godmode leaves exported copies intact.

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

### Undo, rewind and fork

- `/undo` restores the project files to the checkpoint before the last change. `/undo 3` goes back three. It is off in a live folder, because it would remove your own commits and unsaved work.
- `/rewind` in the app does the same for a project. In a chat, it opens your last message for editing.
- `/fork` in the app starts a copy of the session, so you can try another approach and keep the first.

In the terminal, use `/undo` in a chat session. In a project copy, your original files stay as they were until you apply the changes.

### Checks on what the model reports

If a model finishes without mentioning that its last command failed, or reports a fix when no file was changed and no command was run, Godmode sends the reply back once. If the model repeats the claim, a note under the reply tells you what the record shows.

It also sends a job back when steps on its list are still open, a file you asked for is missing, unchanged, empty or clearly malformed, a document still holds filler text, or the reply only announces the next step. It does this at most three times, and stops when a round closes no gap. If something is still missing, the chat says **Not finished** and lists it. Reply `continue` to go on.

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

> **Examples** · Desktop downloads include five offline coding exercises. The source checkout also contains [research fixtures](fixtures/README.md) with security-sensitive scenarios. Scripted runs test the controller and its checks. For live model evaluation, see the [benchmark guide](bench/README.md).

---

## License & Disclaimer

Dual-licensed under **[AGPL-3.0](LICENSE)** (open source) and commercial licensing via [GitHub Issues](https://github.com/elder-plinius/G0DC0D3/issues). Third-party asset notices in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

**Experimental research demo — provided "AS IS" without warranty of any kind.** You are solely responsible for your prompts, tool grants, commands, and compliance with applicable laws and third-party provider Terms of Service.
