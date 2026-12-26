# Extending G0DC0D3

Connect tools with MCP, run your own checks with hooks, use G0DC0D3 inside your editor, and run it from scripts.

## MCP servers

Add servers in **Settings → Privacy & access → MCP servers**: pick one from the list, add a remote server by URL, or import them from Claude Code or Cursor.

- **Local servers** run as commands inside the task's sandbox, with its folder and network access.
- **Remote servers** use MCP Streamable HTTP. They need `https://`, except on this computer. An access token is sent only to that URL. It's kept in your system credential store, or until you close the app if there isn't one. If the server uses a sign-in page (OAuth), add it without a token, then select **Sign in**. Access is renewed automatically. The older HTTP+SSE transport isn't supported.

Each chat keeps its own connection, so an open page or in-memory data carries over between calls. The connection closes after five idle minutes, after a timeout or cancellation, and when privacy settings change. If folder access, network access or credentials change, the next call opens a new one. Calls need approval unless you change that in Permissions.

Imported remote servers come without their headers, because those often hold a token in plain text. Add the token again in Settings.

## Hooks

Put hooks in `~/.g0dc0d3/hooks.json`. The format follows Claude Code.

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "repo.write", "hooks": [{ "type": "command", "command": "node ~/hooks/no-secrets.mjs" }] }],
    "PostToolUse": [{ "matcher": "repo.patch", "command": "npx eslint . >&2 || exit 2" }],
    "Stop": [{ "command": "npm test >&2 || exit 2" }]
  }
}
```

| Event | Runs | Can it stop something? |
|---|---|---|
| `SessionStart` | Before a chat's first reply | No. Its output is added as context |
| `UserPromptSubmit` | Once per message | Yes. The message stays in the queue, unseen by the model, until you edit or remove it |
| `PreToolUse` | Before a tool runs | Yes |
| `PostToolUse` | After a tool succeeds | No. An objection goes to the agent as feedback |
| `Stop` | When the agent says it's done | Yes, up to three times per run |

**Input.** Each hook gets JSON on stdin: `hook_event_name`, `session_id`, `cwd`, and `tool_name`, `tool_input`, `tool_response`, `prompt` or `last_assistant_message` where they apply. Tool names are G0DC0D3's own, such as `repo.write` and `process.run`, so change the matchers when you copy a hook from Claude Code. `*` matches anything, and `repo.write|repo.patch` matches either.

**Answer.** Exit 2 to object; stderr is the reason. Or exit 0 and print JSON:

```json
{ "hookSpecificOutput": { "permissionDecision": "deny", "permissionDecisionReason": "No secrets in source files." } }
```

`additionalContext` adds a note for the agent. A hook can only restrict: `allow` never skips an approval, `ask` stops the call, and rewriting a call with `updatedInput` isn't supported.

**Limits.** Hooks run in the sandbox with the network off, for 5 seconds by default (`timeout` in seconds or `timeoutMs`, up to 15 seconds). If a `PreToolUse` hook crashes, times out or prints broken JSON, the call is blocked. Other events carry on. Hooks from a repository run only if you allow them.

## Editors

`godmode acp` lets any editor that speaks the [Agent Client Protocol](https://agentclientprotocol.com), such as Zed or a JetBrains IDE, use G0DC0D3 as its agent. In Zed, add this to `settings.json`:

```json
{
  "agent_servers": {
    "G0DC0D3": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/G0DC0D3/bin/godmode.mjs", "acp"],
      "env": { "VENICE_API_KEY": "...", "G0D_VENICE_MODELS": "MODEL" }
    }
  }
}
```

It works on the folder you have open, so **changes land in your real files**. Choose a mode in the editor:

- **Ask first** (the default) shows a diff and asks before every edit and command.
- **Edit freely** edits without asking. Commands and deletions still ask.
- **Plan** only reads.

You can switch models, stop a reply, attach images and files, and reopen earlier sessions. MCP servers set up in the editor work too, and are kept in memory only. Commands run in the sandbox with the network off. Add `--max-cost 5` to limit each session's spending.

Some limits:

- Keys come from the environment. Keys saved in the macOS app stay in the app.
- Editor chats and their privacy settings are separate from the app's.
- The agent reads files from disk, so save your changes first.

## Scripts and CI

```sh
godmode exec "fix the failing test"
git diff | godmode exec --json --max-cost 0.50 --patch fix.patch -
```

It works on a copy of the repository you're in, so your files don't change. Use `--patch FILE` to save the changes. The answer goes to stdout and progress to stderr. With `--json`, stdout has one event per line, ending in `result`.

| Exit code | Meaning |
|---|---|
| 0 | Finished |
| 1 | Failed |
| 2 | Wrong usage, or no model connected |
| 3 | Needs your approval or an answer |
| 4 | Reached the call or spending limit |

`exec` never approves anything. It stops at the first request, or with `--on-approval deny` refuses it and carries on.

## Project instructions

G0DC0D3 reads `AGENTS.md`, `CLAUDE.md` and `.g0dc0d3.md`:

- Files at the top of the project always apply.
- Files in a folder apply once the work reaches that folder. More specific ones come last.
- A line with only `@docs/style.md` includes that file. Files outside the project are never included.
- Larger models get more room, up to about 24,000 characters. If something is cut, the agent is told to read the rest.

These files guide the agent, but can't override you or grant permissions.

## Spending limits

Set one in **Settings → Agent behavior → Advanced recovery limits**, or with `--max-cost`. The chat pauses once its estimated cost reaches the limit, so the last call can go slightly over.

Costs use list prices, or the provider's reported charge when there is one. Local models and account plans count as $0. If a model has no known price, or doesn't report what a reply used, the chat pauses instead of guessing. The total covers replies, chat summaries, Smart Router drafts and sub-agents, but not AI reviews or Conclave.
