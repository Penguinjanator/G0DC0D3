# Import a workspace

Choose **Import workspace** during setup, type `/migrate`, or open **Settings → Memory & instructions → Import workspace**.

1. Pick an app and choose **Review import**. Only that app’s supported local files are scanned. Check the chat count, project folders and any items under **Needs attention**.
2. Choose what to copy. Open **Permissions and connections** to start chats in Plan mode or see which servers to reconnect. Commands and command networking start off. Skills and schedules are opt-in.
3. Choose **Import selected**. Keep Godmode running until the import finishes. Under **Imported conversations**, use **Transcript** to read the saved text or **Open** to continue. Check the model before sending. Its provider receives the conversation context.
4. Use **Review folder** when a project path is available. Check the path and branch before attaching. The worktree starts at the current Git commit. Uncommitted files stay in the original folder.

**Sync** by repeating the import. Godmode adds new chats and extends untouched ones. It skips divergent histories, including conversations continued in Godmode. **Undo last import** removes unchanged copies and rolls back the latest sync for the selected app. Changed items stay in Godmode. Godmode leaves the original files in place. Optional Antigravity CLI replay runs the connected app, which can update its own state.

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

Start with **Review import**. This reads local transcripts without starting Antigravity. If chats are missing, choose **Check CLI history** in the desktop app. This requires a connected Antigravity CLI with ACP enabled. Godmode lists sessions for review and rechecks the list on import. Only missing chats are replayed. No prompt is sent, and Godmode denies tool requests.

This optional step runs the installed CLI in a temporary folder with telemetry disabled. The CLI can contact Google, run configured hooks or migrate older extension sessions into its own store. Private, local-only, strict ZDR and ephemeral modes prevent CLI replay.

Google’s [ACP interface](https://antigravity.google/docs/ide/extensions/acp/) only exposes supported CLI history. For an App chat, [import a copy into the CLI](https://antigravity.google/docs/search/) with `/resume` → **Other**, then check CLI history again. For IDE-only chats without readable logs, use `/import` with a Markdown transcript. Godmode does not decode opaque databases or binary files.

Use `/import` for individual chats and exports. For a live link to an existing thread, see [Conclave → Harnesses](conclave-workflows.md#use-installed-apps).

## Ask an agent to prepare the move

> Preview my local Claude Code workspace with `g0d migrate claude --desktop --preview`. Show me the destination, counts and exceptions. Keep my originals intact. Wait for my review before importing anything.

Use `codex`, `claude`, `antigravity`, `gemini` or `pi` consistently. Preview is read-only. Quit Godmode before CLI writes to its data directory. In the app, use `/migrate` without quitting.

```sh
g0d migrate claude --desktop --preview
g0d migrate claude --desktop --apply REVISION
g0d migrate claude --desktop --sync NEW_REVISION
g0d migrate claude --desktop --undo BATCH
```

Use the reviewed preview’s `revision` and the last import’s `batch`. Preview again before syncing. Apply and sync import chats by default. Append `--all` only after reviewing every skill and eligible schedule. The CLI runs without connected providers, so choose a model when you open the chat.

`--desktop` targets the standard desktop data directory. `--data DIRECTORY` and `G0D_DATA_DIR` take priority. For a source checkout, `node bin/g0d.mjs migrate codex --preview` targets the checkout’s local data directory.
