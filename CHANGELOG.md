# Changelog

All notable changes to **G0DC0D3 (`GODMODƎ` / `GODCODƎ`)** are documented in this file.

## Unreleased

**Lost work**

- Keep every message when you send two while a stopped run is still ending. The first one disappeared.
- Keep a helper's finished edits until they are merged, or until the app restarts. They were deleted when the reply ended.
- Let background helpers and commands go on after the reply, as promised. Stop, a deleted chat or less access still ends them.
- Never write `[redacted secret]` over a real key. A model that sees a hidden key and saves the file is now refused.
- Never offer to delete project files only because a very large copy could not be compared in full.
- Never replace a file with a few lines that a local model quoted from it.
- Reject in **Changes** refuses when the file changed since you opened the review. Changes looks at the files again when you come back to the window.
- `/undo` takes back edits that have no checkpoint yet before it touches finished steps. It keeps line endings.
- Keep unsent text when the app is open in two windows, when you return to **New chat**, and when a message fails while you type the next one. Attached files stay with their chat.
- Keep the terminal's chats outside the installed app, so an update no longer removes them. Old ones are brought along.
- Import every chat of an export with more than 200. Choose the file again for the next ones.
- Say in **Delete saved data** that files made in chats and unapplied project changes are deleted too.

**Limits, access and privacy**

- A spending limit now also counts automatic continuation, continued replies, and helpers of a Dream.
- Honor `--calls`, `--max-cost`, `--timeout` and `--recoveries` in the terminal while the app is open.
- Stop background jobs when you turn off Shell, network or Full access, leave YOLO or Overseer, or take a folder back.
- A Deny rule for a folder holds for `./folder/file` and the full path too.
- Show the whole command in the first-command question, where a file moves to, which folder a command runs in, and what an integration sends. Say **Allow for this chat** where the yes lasts.
- Keep `.ssh`, `.gnupg`, `.aws` and `.kube` closed inside a shared folder, for commands too.
- Pass values to sandboxed programs on Linux only through the environment. Other users of the computer could read them.
- Stop a deleted or corrected memory from coming back after the next message, and delete the older note it replaced.

**Local models**

- Let models with 32K of context or less see what they read. Tool descriptions filled their budget.
- Use the context size that llama.cpp or Ollama has loaded, not the size the model was trained for.
- Keep the reply limit when a picture is attached, and keep the picture when a long reply continues.
- Keep two local servers that offer the same model apart.
- Show an answer whole when it mentions a `<think>` tag.

**Everything else**

- Arm chat timers again after a restart. They stayed on screen and never fired. One that came due more than ten minutes ago is called missed instead of starting old work.
- Call a scheduled job that waits for you **needs your answer**, not completed.
- Start again after a crash when another program has the old process number, and open the other chats when one is damaged.
- Recover a chat that said it was running after the disk had been full.
- Fix Send after a slash command, light-theme colors in code strings, JSON numbers in the file viewer, and maths in `\(…\)` and `\[…\]`.
- Count changed lines in large files. Label edited and deleted images correctly. Keep the run permission in patches and pull requests. Make patches work for a project inside a larger repository.
- Answer with more than six windows open on running chats. Four get live text at a time, and the others refresh every second.
- Let a slow update download finish. It stopped after three minutes.
- Start Autopilot from the terminal. `godmode auto` always failed. `list`, `inspect` and `resume` find chats in the open app and in the terminal, and `--json` prints only JSON.
- Keep two copies of the app in one browser signed in.
- Undo and restore show the restored files at once. Alt Y and Alt N work from an empty message box, and Esc in an empty box stops the run. Long chat titles are readable again. A failed try no longer makes the next request larger.

## 0.5.5 (unreleased)

- Keep a conversation click from getting lost when the sidebar refreshes. Switching chats updates the selection in place.
- Scroll through source files without 300-line pages. **Copy file** copies the full source in either pane. Text files up to 16 MiB load on demand.
- Fix saving when Godmode is started with `npm start`. Every file the agent wrote with its own file tools failed, because the private copies sit in a folder whose name the app itself blocks. Only those copies are allowed now. The data folder and all other protected folders stay closed.
- Say so when a file could not be saved. The step reads **Could not save**, the model is told once, and you see a warning if its reply still leaves it out.
- Show what a running command already printed as soon as you open the Terminal tab. The first lines were missing until the command ended.
- Show new activity within about a second. After a quiet spell the window could run up to 10 seconds behind.
- Name the real problem when a single model stops answering, such as a rate limit or an empty answer, instead of "No fallback selected".
- Keep indentation in the review of changes.
- Mark a command you stopped as **Stopped** instead of giving it a green check mark.
- Keep the keyboard in the message box after the first message of a chat and after you allow a step.
- Stop showing the previous chat's activity in a new chat.
- Zoom a PDF or image in the preview panel without resizing chat. Each open preview tab remembers its own zoom.
- Check interrupted memory changes before resuming. An incomplete activity record can no longer make a saved change look like it never happened.
- Review all interrupted steps, even in a long chat. If the list changes while you review it, Godmode asks you to check it again.
- Choose High Contrast or change navigation keys in Settings → General. The sidebar shows task status in words and chats show when older context has been summarized.
- A chat asks once before a helper sends its work to another company's AI, in every permission mode. Unattended runs stay on the chat's own models.
- Large projects run much faster. The app no longer re-reads the whole starting copy dozens of times in every step.
- Keep the owner's interactive shell open for up to eight hours without extending agent commands.
- Count a file saved to an approved folder outside the project, such as the Desktop, as delivered.
- Finish what was asked. Before a job ends, the app checks for open steps, files that are missing, unchanged, empty or clearly malformed, filler text and announced work that was not done. It sends the job back with the exact gap, at most three times, and then says what is still missing.
- Stop marking unfinished steps as done.
- Hand a plan from Codex, Claude Code or Antigravity to Godmode. In **Conclave → Harnesses**, choose **Delegate**, then **Godmode · this chat**. The plan becomes a draft in the chat, and nothing runs until you send it.
- Fix data loss: `/undo` and **Rewind checkpoint** in a live folder removed your own last commit, unsaved edits and new files without asking. Undo is now off there, and restoring a chosen commit says what you lose.
- Fix "read-only" GitHub commands that could write. `gh api -XDELETE` and similar spellings used your GitHub login without GitHub access turned on.
- Refuse to delete a GitHub repository in every mode, including YOLO.
- Stop a model that presses two local buttons in turn forever.
- Limit pictures the model opens to 7 MB, which fits the Claude API after encoding.
- Tell the model again that it cannot extend the command time limit in Settings.
- Run a one-shot terminal request that starts with a path, such as `/orders returns 500`.
- Show the model its own long replies in full, so that a follow-up such as "make paragraph 20 funnier" works. Before, the middle of any reply over about 4,000 characters was cut out.
- Read large files without a hidden gap. The middle of a long read was cut out, and the next page started after it.
- Use your own date, weekday and time zone, for the model, its commands and the habit widget. They used UTC, which is already tomorrow on an American evening.
- Fit about three times as many files in one file list by leaving out fingerprints the model never uses.
- Tell the model when a command was stopped halfway, and that `~` in a command is not your home folder.
- Choose Review, Balanced, Overseer or YOLO on one screen that says what runs, what asks, what is always blocked and what the risk is.
- Add Full access for Overseer and YOLO: internet for commands, folders outside the project and Git history. YOLO turns it on, Overseer reviews each folder, and leaving those modes turns it off.
- Let commands run for two minutes by default instead of 30 seconds.
- Name each project chat after your request. Every chat started in the same folder was named after the folder, so the sidebar showed rows of identical names.

## [0.5.0](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.5.0) — 2026-12-27

- Choose files for an explicit `git.commit` with `paths`, leaving unrelated changes staged or untracked as they were.
- Streamlined `godmode` CLI with remote MCP OAuth sessions, ACP editor support, and approved per-chat project API connections for both commands and background daemons.
- Authentic Overseer Twin voice sampling, zero-lag composer input and search, and self-healing task continuity across long runs, text tool-call rescue, and live browser inspection.
- Symmetrical pixel-matched `GODMODƎ` wordmark across the app and splash screen.

- Import workspace history and schedules from other coding assistants for review.
- Browse code, review changes and run checks in the coding workspace.
- Explain pending approvals with Overseer and make shell network access easier to configure.
- Keep large projects usable when a workspace snapshot reaches its limit.
- Describe a project to the model once and send only what is new after that. Long jobs read far less and slow local models answer sooner.
- Improve the instructions for project work: do every part of a request, act as soon as enough is known, question a wrong cause, survive damaged files, protect the user's records, own a wrong statement, check the result the way the user will use it, and end with a short message that says what is live and what is left. Prompts customized in Settings are kept.
- Copy every kind of file into a project copy: pictures, PDFs, spreadsheets, logs, notebooks and source in any language. Source files come first when space is short. Passwords, keys and databases still stay out.
- Send pictures to local vision models such as Qwen-VL, LLaVA and Gemma. Before, the model was told a picture was attached but never got it. Models that cannot see are now told so.
- Read, search and edit the "Unicode text" files that Windows programs export.
- Tell the model how to open PDFs, spreadsheets, Word files and archives instead of only refusing.
- Stop telling the model that its own edits are news. It read its files again instead of continuing, or told you that you had changed them. Only changes made by commands or by you are listed now.
- Show dates in the commit list the model reads, so it no longer guesses when a version came out.
- Let the model see the branch, tags and new files, and compare a branch with another one. Commands still cannot open `.git`, and the model is now told why Git fails there.
- Call tools by one name. The instructions said `repo.read` while the model was given `repo__read`.
- Tell the model the real command time limit. It could ask for up to two minutes, but was always held to the limit in Settings.
- Start new requests as new, not as "unfinished work".
- Remember everything on a long job until it is summarized. Before, work older than about 35 steps dropped out without a summary.
- Write summaries from all the work they replace, including what the model said along the way and what its commands printed.
- Read, search, edit, apply and undo text files in older encodings, such as exports from accounting software. They keep their encoding.
- Edit, move and delete text files up to 8 MiB. The limit was 1 MiB in one place and 8 MiB in another.
- Run a command even when the model adds a note such as `description` to the call.
- Wait for a local model that is still loading or reading its first message.
- Let the model correct a misnamed tool or path instead of stopping the task.
- Say when a finished reply leaves out a failed command or reports work that was not done.
- Save files correctly when a local model writes its tool calls as text.
- Fix `godmode "task"` while the app is open and `--yolo` in standalone runs. `--yolo` never opens a new folder; that still needs your approval.
- `/plan <message>` and `/build <message>` send the message. Text typed after other commands is no longer lost.
- `godmode exec -m NAME` stops if no model matches, instead of using another one. Unknown options are refused.
- One-shot terminal runs that don't finish exit with a failure code, and mistakes get one clear line instead of a stack trace.
- `/ultra` says whether recovery is on, and copying a transcript starts with your click, as Safari requires.

## [0.4.7](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.7) — 2026-12-19

- Review changes, run saved checks and apply files separately. A stale request leaves the previous results intact.
- Discover tools as needed and show which shell commands need approval. Interrupted steps stay paused after review.
- Keep an early reference such as a project ID or codename through repeated chat summaries.
- Keep toolbar hints visible when hovering or using the keyboard.
- Add **Moon** to the home dashboard for the current phase, estimated illumination and next full moon. It works offline.
- Refresh the home screenshots and add Windows downloads to [godcode.gg](https://godcode.gg).

## [0.4.6](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.6) — 2026-12-17

- Attach videos up to 1 GiB each on compatible Venice models. Godmode compresses large clips locally and shows the prepared size before sending.
- Keep preview controls on one row. Choose a device from the picker and find exports, Console and Auto-QA under More.
- Find Conclave in the sidebar or in the header when the sidebar is hidden. Keep clicks and keyboard focus intact while models refresh.
- Distinguish Split view from the right panel and show toolbar labels on hover or keyboard focus.

## [0.4.5](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.5) — 2026-12-16

- Make update progress, verification and recovery clear. On ad-hoc Mac builds, **Show in Finder** reveals the verified app for manual replacement. Report a running older version when it prevents launch.
- Search and select Venice models from Settings or the chat picker. Retry a failed catalog load and choose an outage backup separately.
- Attach original audio and video to compatible Venice models. Increase limits for large documents, PDFs and images and show when a document is excerpted.
- Improve compact layouts and controls across Settings, setup, Conclave, Loops and chat.

## [0.4.4](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.4) — 2026-12-15

- Keep the browser close button in view as you resize the panel or window. Reset Layout now restores the browser width too.
- Add Private mode to the top bar. It limits routing to the built-in local engine and eligible Venice Private models, pauses active work and clears connected app controls when enabled.
- Group Settings into five everyday sections plus Advanced. Search opens folded controls, and Godmode scans for chat history only when you open Import.
- Add suggested project checks, direct harness messaging and on-demand plan balances where supported.

- Show local harnesses in Conclave before a project is attached. Keep session access separate from discovery.
- Improve automatic model routing, reasoning effort labels, Conclave Race and artifact previews.
- Keep project scripts and test runners under Overseer review in Auto. Remove blanket approval for ripgrep commands.
- Resolve the version and Apple signing requirements before running release tests. Ad-hoc Mac builds require explicit opt-in and are not notarized.
- Check long-form benchmarks against the original task, required paths and executable checks. Report independent judge scores separately from execution time.
- Scan each local model folder independently, group large split GGUF files and make the full list searchable.

## [0.4.1](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.1) — 2026-12-11

- Updated the Windows sandbox and launcher, added context density controls and improved browser startup checks.
- The [release run](https://github.com/elder-plinius/G0DC0D3/actions/runs/48845811585/attempts/2) published both Mac packages with ad-hoc signatures and without notarization. GitHub marked this version stable despite the development-build notice.

## [0.4.0](https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.0) — 2026-12-09

The macOS packages for this release were signed ad hoc. GitHub marked the release stable despite the development-build notice in its release notes.

## [0.3.9] — 2026-12-07

### Added
- **4-Tier Context Density & SOTA Deep Recall**: Replaced the binary Memory toggle with a 4-tier Context Density popover (`Clean`, `Minimal`, `Memory`, `Deep`) featuring tier-aware prompt/native-replay/catalog budgets (up to 24 memories / 10k chars + 10 projects + 15 session digests in Deep Recall), MMR-style lexical diversity deduplication, pinned-first ordering, episodic backfill gating, and ≤25% small-window byte-budget shedding.
- **HyperTuner 3-Decimal (`0.001`) Continuous Precision**: Posterior-weighted continuous local interpolation across adjacent arms on exploit + bounded continuous micro-perturbation on explore/retry, plus `.001` slider precision in Model Controls.
- **Monochrome Precision Temperature Fader & Params Shortcut**: Dieter Rams–style `3px` monochrome vertical temperature fader inside `#model-picker` with tabular 3-decimal readout, live model-range clamping (`0–1` Anthropic / `0–2` OpenAI/Venice/Local / `Lock` for reasoning-locked models), drag/scroll/keyboard (`Shift` for `0.001`), 1-click `Auto` reset, and a `Params` footer shortcut with live override count.
- **README & Site Refresh**: Updated `README.md` for `v0.3.9` with a fresh dark Obsidian blank home screen screenshot (`docs/screenshots/godmode-dark.png` and `site/public/assets/godmode-dark.png`).

### Fixed
- After a first Homebrew install exits with an error, a separately pinned llama-server can run if both the expected executable path and the `llama.cpp` Cellar rack were confirmed absent before and after the attempt and are still absent at startup. An unlinked keg or uncertain install state blocks this recovery. If cancellation races with writing a confirmed-absence record, the pending marker is preserved and any retained record still requires both paths to be absent at startup.

## [0.3.8] — 2026-12-07

### Added
- **Unified Context & Per-Chat Clean Slate Toggle**: Per-chat `Memory` / `Clean slate` switch in the composer; Unified Context injects active projects and recent chats, while Clean Slate strictly strips memories, cross-chat context, auto-learning, and `memory.*` tools for clean red-teaming & benchmarking.
- **Expanded Overwatch Security Sweeps & Forensics**: Added 3 read-only audit phases (MCP/skills config integrity, SSH/credential permissions & unignored `.env` detection, shell profile & cron persistence audit), expandable past-run reports inside the widened Overseer popover, unread badges, and 1-click **Ask model** triage.
- **DreamLab Local & Cloud Upgrades**: Stack-agnostic local hardware discovery (prioritizing loaded models across Ollama, LM Studio, MLX, llama.cpp, vLLM, and custom endpoints), Dreamer Model selector matching chat model priority order, and stackable `GODMODƎ` + `Ultra-Plinian` toggles.
- **Anytime Model Queuing**: Switch models mid-turn without waiting for active tool calls or replies to drain; queued model applies cleanly on the next message.

### Fixed
- **AI Screened (Overseer) Permissions**: Fixed 60–120s silent hangs on CLI/reasoning Overseers via interactive timeouts (`12s` HTTP / `18s` CLI), `1024`-token reasoning budgets, `<think>` stripping, live screening status, and subagent `auto` risk judging.
- **New Chat Navigation & Split View**: Fixed `renderEmpty()` early-return bug, `startConversation()`/`refresh()` race, Split View follow-up HTTP 400 (`mode` vs `delivery`), Split View live SSE streaming, and automatic Split View dismissal on New Chat / task switch.
- **Core Reliability & Pre-Launch Hardening**: Fixed dual Steering+Queued timeline rendering, local Whisper final-pass error reporting, `AcpHarnessProvider.draft()` subprocess cleanup, local/high-effort SSE idle timeouts, OpenAI-Chat multi-tool `index: 0` argument corruption, Visualizer `open()` race, Linux case-only `repo.move` crash reconciliation, `buildCommit` stamping in packaged releases, and extracted `public/visualizer.js`.

## [0.3.7] — 2026-12-06

### Fixed

- Managed llama-server no longer starts after an interrupted or unverified install. Use **Repair Engine (Homebrew)** to refresh its executable receipt, or connect a separate local provider without changing the receipt. To select a separate executable with managed state present, set `G0D_LLAMA_SERVER` and its trusted `G0D_LLAMA_SERVER_SHA256`; status and launch check the override. If the managed receipt is unreadable, direct launch is blocked because an override may alias the managed executable; repair the engine or connect a separate provider instead. A missing, whitespace-only, or incorrectly padded executable path in a nonempty `G0D_LLAMA_SERVER` configuration reports an error instead of silently selecting another binary. Status checks both managed and external pins and reuses a verification result only while file identity is unchanged; launch always rechecks. An unfinished first install records the expected Homebrew executable path before install; only a pinned override that can be shown to be a different file is allowed without a receipt. If separation cannot be established, repair the engine or connect another local provider. External launch failures remain visible. Missing Homebrew no longer leaves the engine in an error state.
- Completion progress now uses observed workspace paths and current snapshot/contract-bound verification. Deleted or renamed deliverables, stale checks, and arbitrary successful shell commands no longer retain test or delivery credit. Observation caches expire when operations, task epochs, or requirements change and stay outside model context budgeting.
- Web search distinguishes provider challenges, throttling, oversized responses, and unrecognized pages from recognized empty results. Empty searches no longer instruct agents to abandon needed research.
- Build identity resolves Git worktree administrative directories and shared loose/packed refs.

- **Clickable chat choices:** clearer `ui.ask` guidance, explicit selections, accessible question groups, and mutually exclusive single-choice/custom answers. Multi-select questions support both offered choices and custom text. Incomplete submissions remain disabled; Skip records no answer.
- **Durable question answers:** validate active question IDs and offered choices before accepting a response; save the tool result and clear the pending question atomically. Custom text stays separate from selected options.

See [the reliability implementation plan](docs/RELIABILITY-PASS.md) for the implemented boundaries and remaining architecture work.

## [0.3.6] — 2026-11-30

### Added
- **Conversation Autopilot & Overseer Twin**:
  - Timed autonomous self-prompting per conversation with milestone completion, optional stop command (stripped for agent-triggered calls), max-turn cap, cooldowns, and auto-pause on human message.
  - Right-click sidebar menu with prominent `Put on Autopilot…` + 1-click `1h / 2h / 6h / 12h` quick-start chips, plus `···` chat toolbar entry and 304-proof live countdown banner.
  - `Settings → Autonomy → Default Autopilot to Overseer Twin` & default duration (`GET`/`PATCH /api/autopilot/settings`), preserving automatic Twin profile fallback until explicitly overridden.
- **9 Overnight Dream Presets**:
  - Expanded Loops → Dreams from 4 to 9 presets in a 3×3 grid (`Free Roam`, `Improve App`, `Hunt Bugs & Security`, `Deep Research`, `Math / Theorem`, `Red Team & Stress`, `Refactor & Simplify`, `Creative Lab`, `Knowledge Synth`) with tailored `cycleDirective`s and live descriptions.
  - Enforced `maxBudgetUsd` spend caps and pause/resume-persistent `maxHours` (`elapsedMs`) tracking in `DreamManager`, with `0o600` persistence for `dreams.json`.
- **Unified Calm Spine & Voice Dictation 2.0**:
  - Unified collapsible activity spine grouping tool calls, thinking traces, and `overseer.judged` checks.
  - Native macOS Speech/NaturalLanguage dictation with word-boundary wake-word guards, 48s graceful rotation, AirPods route debouncing, and airgap on-device mode.

### Fixed
- **Recovery & Routing**:
  - Venice/catalog models hitting `NO_PROGRESS` (read-loop or tool-error stall) now auto-rotate to a different-family fallback model, reset `stallSignature`, and tailor recovery guidance.
  - Overseer `adviseUnblock()` reframes now update the active follow-up message on multi-turn conversations instead of overwriting the initial `objective`.
  - Fixed single-model non-catalog `CONTENT_RESTRICTION` reframe off-by-one (`<= maxAttempts`) and catalog `declinedProviders` reset + `recovery.started` telemetry parity.
- **Autopilot & Accessibility**:
  - Fixed `autopilot-ui.js` overriding backend `hasReadyTwinProfile` fallback with `useTwin: false` before an explicit preference is saved.
  - Added round-robin cursor to `AutopilotManager.tick()` so >4 active threads never starve.
  - Added full WAI-ARIA keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Tab`) to `.task-row-menu`, `role="menuitem"` on quick-start chips, `aria-pressed` on Dream preset/pace/cycles controls, and theme-tokenized danger/focus-visible styles.
- **Native macOS & Modularity**:
  - Added `-framework NaturalLanguage` to `scripts/package-macos.sh`, reset `webContentRestarts` on successful WebKit load in `native/main.swift`, and fail-closed `IOPlatformUUID` key derivation in `native/ProviderKeychain.swift`.
  - Modularized backend (`src/*.mjs` all <2K LOC) and frontend (`public/*.js` all <2.5K LOC) with O(1) `/api/state` fingerprint caching and zero inline `style=` CSP compliance.

## [0.3.3 – 0.3.5] — 2026-11-24 to 2026-11-29
- **Loops & Overnight Dreams** (Local-Only `$0` hardware advisor + `caffeinate` integration), **North Star AutoResearch**, **Memory & Data Command Center** (inline edit, pin/mute, capture policy, bulk actions), **Master Model Brands**, **SQLite `task_snapshots` split & O(1) `/api/state` ETag/304 cache**, **Anthropic/OpenAI native multi-turn prefix-stable replay**, and **300 KiB / 2,500-file repo scalability hardening**.

## [0.3.2] — 2026-11-20
- Initial public release of **Conclave 2.0**, **ACP v1** multi-harness coordination, **HyperTuner** Empirical-Bayes layer, **◈ Visualize** sandboxed sidecar dashboards, **Live Browser 2.0** CDP mirror with Human Takeover, **Brain 2.0** FTS5 + vector memory, and **System Lab**.
