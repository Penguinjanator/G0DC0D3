# Import a Codex workspace

Start with **Import workspace from Codex** during setup, type `/migrate` in a new chat, or go to **Settings → Memory & instructions → Import workspace**. Choose **Review import** to scan again.

1. Check the conversation count and project paths. Open **Permissions and connections** to see your Codex settings. Choose Plan mode to review work before editing. Commands and command networking start off.
2. Choose the skills and schedules you trust. Check the next three local run times. **Import selected** creates local copies. You can close Settings while the app stays open.
3. Open **Imported conversations**. **Transcript** shows the saved message text. **Open** continues the chat in Godmode. Check the selected model before sending, since that provider will receive context. **Review folder** opens the repository form with a suggested path. Check the path and branch before attaching. The worktree starts at the current Git commit. Uncommitted files stay in the source folder.
4. Review **Loops → Run on a schedule**. Imported jobs are paused and read-only. Check the model, project and permissions. Pause the corresponding Codex job before enabling the copy to avoid duplicate runs.

**Run the import again** to add new chats and extend untouched ones. If either app rewrites past messages, or you continued a chat in Godmode, the importer leaves divergent histories alone. Review any warnings. **Undo last import** removes unchanged copies and rolls back the latest sync. Changed items stay in Godmode. Undo never changes the source.

## What transfers

| Source | Behavior |
| --- | --- |
| Codex sessions and archived sessions | Reads local JSONL under `~/.codex` or the configured `CODEX_HOME`. The workspace scan includes older chats beyond the individual chat picker. Each file must be at most 256 MiB. Unreadable, malformed and linked files are skipped. |
| History | Stores supported user and assistant text outside the active model context. Long chats get a shorter working history. System wrappers, private reasoning, raw tool events and attachments are excluded. Text may still contain sensitive information. Existing single-chat imports gain a transcript without replacing the conversation. |
| Models and permissions | Can match connected models and map reasoning effort. If no exact model matches, check the default before sending. Your existing privacy and memory settings still apply. No credentials or permission grants are imported. MCP server names are reminders to reconnect separately. |
| Skills | Select Markdown instructions from Codex prompts, personal skills, `~/.agents/skills` or Codex’s personal `AGENTS.md`. Personal instructions become an optional skill. No scripts or companion files are installed. Existing skill files are preserved. |
| Schedules | Reads local `automations/*/automation.toml`. Supports simple hourly, daily and weekly rules with explicit times. A job starts fresh while Godmode runs. Chat-bound, unsupported, multi-project and mismatched time-zone schedules need manual review. Cloud-only tasks and operating system jobs are outside this import. |

For a single chat or another app, use `/import` and choose **Individual chats** or upload an export. Memory extraction is opt-in there. For a read-only link to a live Codex thread, see [Conclave → Harnesses](conclave-workflows.md#use-installed-apps).

## Ask an agent to prepare the move

> Preview my local Codex workspace with `g0d migrate codex --desktop --preview`. Show me the destination, counts and exceptions. Keep my originals intact. Wait for my review before importing anything.

The preview is read-only. Use the same destination for each command. Quit Godmode before applying from the CLI so the app and CLI do not own the same database. In the app, use `/migrate` without quitting.

```sh
g0d migrate codex --desktop --preview
g0d migrate codex --desktop --apply REVISION
g0d migrate codex --desktop --sync NEW_REVISION
g0d migrate codex --desktop --undo BATCH
```

Replace `REVISION` with the reviewed preview’s `revision` and `BATCH` with the last import’s `batch`. Preview again before syncing. Apply and sync both import chats by default. Append `--all` only after reviewing every skill and eligible schedule. CLI import runs without connected providers, so choose a model when you open the chat.

`--desktop` targets the standard desktop data directory. `--data DIRECTORY` and `G0D_DATA_DIR` take priority. For a source checkout, use `node bin/g0d.mjs migrate codex --preview` without `--desktop` to target the checkout's local data directory.
