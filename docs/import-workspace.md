# Import a workspace

Choose **Import workspace** during setup, type `/migrate`, or open **Settings → Memory & instructions → Import workspace**.

1. Pick an app and choose **Review import**. Only that app’s supported local files are scanned. Check the chat count, project folders and any items under **Needs attention**.
2. Choose what to copy. Open **Permissions and connections** to start chats in Plan mode or see which servers to reconnect. Commands and command networking start off. Skills and schedules are opt-in.
3. Choose **Import selected**. Keep Godmode running until the import finishes. Under **Imported conversations**, use **Transcript** to read the saved text or **Open** to continue. Check the model before sending. Its provider receives the conversation context.
4. Use **Review folder** when a project path is available. Check the path and branch before attaching. The worktree starts at the current Git commit. Uncommitted files stay in the original folder.

**Sync** by repeating the import. Godmode adds new chats and extends untouched ones. It skips divergent histories, including conversations continued in Godmode. **Undo last import** removes unchanged copies and rolls back the latest sync for the selected app. Changed items stay in Godmode. Godmode leaves the original files in place. Optional Antigravity replay runs the connected CLI, which can update its own state. Copies made in the CLI stay there after Godmode undo.

## What transfers

| App | Conversations | Optional extras |
| --- | --- | --- |
| Codex | Active and archived JSONL sessions in `~/.codex` or `CODEX_HOME`, including saved titles | Markdown prompts, personal skills, `~/.agents/skills`, personal `AGENTS.md` and compatible automations |
| Claude Code | Top-level project sessions under `~/.claude/projects` or `CLAUDE_CONFIG_DIR/projects`, excluding subagents | Personal skills, flat Markdown commands, `CLAUDE.md` and supported Desktop or project schedules |
| Antigravity | Readable brain transcripts under `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}` | Local skills, Markdown workflows, global instructions and optional CLI history replay |
| Gemini CLI | Session JSON and JSONL under `~/.gemini/tmp/*/chats`, including log edits and rewinds | Personal skills, `GEMINI.md` and simple static TOML prompts |
| Pi | Current branch of session trees in `~/.pi/agent/sessions` or `PI_CODING_AGENT_DIR/sessions` | Personal skills, Markdown prompts and supported thinking levels |

- **History** keeps supported user and assistant text in a local transcript. Long chats use a shorter working history. Raw tool events, private reasoning blocks and attachments are excluded. Message text can still contain sensitive information. Existing individual imports can gain a transcript without replacing their conversation. The limit is 256 MiB per JSONL file and 32 MiB per Gemini JSON file. Linked and unreadable files are skipped.
- **Models and permissions** can match exact connected models and map supported reasoning levels. Check the fallback model if no match is available. Godmode retains its privacy and memory settings. Credentials, hooks and grants stay behind. MCP names are reminders to reconnect manually.
- **Skills** save selected prompts and personal instructions as local Markdown skills. Review the original text before selecting it. Existing names are skipped. Companion files and scripts are excluded.
- **Schedules** start paused and read-only. Check the preview, then review the model, project and permissions in **Loops → Run on a schedule**. Jobs start fresh while Godmode runs. Pause the original before enabling a copy. Codex supports simple hourly, daily and weekly rules with explicit times.

## Claude schedules

Godmode matches local Desktop prompts in `scheduled-tasks/*/SKILL.md` to the timing in the app’s `claude-code-sessions/*/*/scheduled-tasks.json` manifests. It previews up to three local runs for supported five-field cron schedules or the exact time for a future one-time task. Unmatched prompts remain available as optional skills. Old, ambiguous, session-bound and incompatible schedules need review. Approval rules, notifications and execution history stay in Claude.

For project jobs, choose **Add project schedules** and select the project’s `.claude/scheduled_tasks.json` file (up to 480 KiB). Godmode accepts explicitly recurring entries. Select a project folder in Loops if needed. Godmode never searches repositories using paths from chat history. Session-only or cloud jobs without local records are unavailable.

## Older Antigravity conversations

1. Choose **Antigravity → Review import**. This reads local transcripts without starting the CLI.
2. If conversations are missing, choose **Check App and CLI history** in Godmode. This lists sessions using your connected Antigravity CLI with ACP enabled. The check doesn’t copy chat databases.
3. Select **Import App chats** to include supported App conversations without a readable local transcript or existing CLI copy. Choose **Import selected**. Godmode tries native replay first when the CLI lists a conversation. If needed, it copies the App’s conversation database into the CLI and requests the messages there. No manual copy is needed for compatible chats.

**Where the data goes.** The CLI copy contains the full conversation database, including tool history. Godmode retains supported message text. Undo in Godmode leaves CLI copies intact. Copies are independent snapshots. Future imports never replace an existing CLI database, so later edits to the App original may need a fresh transcript.

The CLI runs in a temporary working folder with telemetry disabled. It can contact Google, run configured hooks or migrate older extension sessions. Godmode sends no model prompt and denies tool requests. Private, local-only, strict ZDR and ephemeral modes prevent CLI replay.

**Compatibility.** Google’s [ACP interface](https://antigravity.google/docs/ide/extensions/acp/) covers CLI history. The optional copy uses [compatible local App databases](https://github.com/google-antigravity/antigravity-cli/issues/1672) in `~/.gemini/antigravity/conversations`. This is version-dependent. If an App database changes during import, let the conversation finish and review again. For unsupported formats, try [Antigravity’s own picker](https://antigravity.google/docs/cli/commands/resume/) or use `/import` with a Markdown transcript. IDE-only binary files and legacy `.pb` files are excluded from copying.

## Ask an agent to prepare the move

> Preview my local Claude Code workspace with `godmode migrate claude --desktop --preview`. Show me the destination, counts and exceptions. Keep my originals intact. Wait for my review before importing anything.

Use `codex`, `claude`, `antigravity`, `gemini` or `pi` consistently. Preview is read-only. Quit Godmode before CLI writes to its data directory. In the app, use `/migrate` without quitting.

```sh
godmode migrate claude --desktop --preview
godmode migrate claude --desktop --apply REVISION
godmode migrate claude --desktop --sync NEW_REVISION
godmode migrate claude --desktop --undo BATCH
```

Use the reviewed preview’s `revision` and the last import’s `batch`. Preview again before syncing. Apply and sync import chats by default. Append `--all` only after reviewing every skill and eligible schedule. The CLI runs without connected providers, so choose a model when you open the chat.

`--desktop` targets the standard desktop data directory. `--data DIRECTORY` and `G0D_DATA_DIR` take priority. For a source checkout, `node bin/godmode.mjs migrate codex --preview` targets the checkout’s local data directory.
