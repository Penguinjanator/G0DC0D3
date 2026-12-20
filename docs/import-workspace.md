# Import a workspace

Choose **Import workspace** during setup, type `/migrate`, or open **Settings → Memory & instructions → Import workspace**.

1. Pick an app and choose **Review import**. Only that app’s supported local files are scanned. Check the chat count, project folders and any items under **Needs attention**.
2. Choose what to copy. Open **Permissions and connections** to start chats in Plan mode or see which servers to reconnect. Commands and command networking start off. Skills and schedules are opt-in.
3. Choose **Import selected**. Keep Godmode running until the import finishes. Under **Imported conversations**, use **Transcript** to read the saved text or **Open** to continue. Check the model before sending. Its provider receives the conversation context.
4. Use **Review folder** when a project path is available. Check the path and branch before attaching. The worktree starts at the current Git commit. Uncommitted files stay in the original folder.

**Sync** by repeating the import. Godmode adds new chats and extends untouched ones. It skips divergent histories, including conversations continued in Godmode. **Undo last import** removes unchanged copies and rolls back the latest sync for the selected app. Changed items stay in Godmode. Neither action writes to the source.

## What transfers

| App | Conversations | Optional extras |
| --- | --- | --- |
| Codex | Active and archived JSONL sessions in `~/.codex` or `CODEX_HOME`, including saved titles | Markdown prompts, personal skills, `~/.agents/skills`, personal `AGENTS.md` and compatible automations |
| Claude Code | Top-level project sessions under `~/.claude/projects` or `CLAUDE_CONFIG_DIR/projects`, excluding subagents | Personal skills, flat Markdown commands, `CLAUDE.md` and local scheduled-task prompts. Recreate the timing in Loops. |
| Antigravity | Readable brain transcripts under `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}` | Local skills, Markdown workflows and global instructions. For binary-only history, use `/import` with a Markdown transcript. |
| Gemini CLI | Session JSON and JSONL under `~/.gemini/tmp/*/chats`, including log edits and rewinds | Personal skills, `GEMINI.md` and simple static TOML prompts |
| Pi | Current branch of session trees in `~/.pi/agent/sessions` or `PI_CODING_AGENT_DIR/sessions` | Personal skills, Markdown prompts and supported thinking levels |

- **History** keeps supported user and assistant text in a local transcript. Long chats use a shorter working history. Raw tool events, private reasoning blocks and attachments are excluded. Message text can still contain sensitive information. Existing individual imports can gain a transcript without replacing their conversation. The limit is 256 MiB per JSONL file and 32 MiB per Gemini JSON file. Linked and unreadable files are skipped.
- **Models and permissions** can match exact connected models and map supported reasoning levels. Check the fallback model if no match is available. Godmode retains its privacy and memory settings. Credentials, hooks and grants stay behind. MCP names are reminders to reconnect manually.
- **Skills** save selected prompts and personal instructions as local Markdown skills. Review the original text before selecting it. Existing names are skipped. Companion files and scripts are excluded.
- **Schedules** come from Codex `automations/*/automation.toml` with simple hourly, daily or weekly rules and explicit times. Check the next three local runs. Copies start paused and read-only in **Loops → Run on a schedule**. Check the model and permissions and pause the original before enabling a copy. Jobs start fresh while Godmode runs. Chat-bound jobs, multiple projects, different time zones and unsupported rules need manual review. The importer does not follow paths from chat history into projects to find jobs.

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
