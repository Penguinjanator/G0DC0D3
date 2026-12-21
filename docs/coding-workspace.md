# Review project work

Attach a folder and ask for a change. In **Review 1 file**, the conversation stays beside the diff when space permits. On narrow screens use × to return to chat. Switch among Changes, Files, Checks, Terminal and an existing Preview without losing the preview session.

- **Changes** shows the current difference from the starting copy. Compare opens a read-only patch for a recent automatic Git checkpoint. A checkpoint records an edit turn and a single request may span several turns. Live folders do not offer this history.
- **Review** a hunk with ✓. This marks it for your own reference. A different workspace snapshot starts unmarked. Use the plus on a line to attach a note to the old or new side. Adjust the end line for a range. Remove an outdated note and select the lines again after a change. Unsent notes stay in this window.
- **Checks** lets you save suggestions or file assertions without granting permission. Run saved checks asks separately. A file check verifies existence only.
- **Terminal** opens the agent's output. Use **+ Terminal** to run a command yourself in an idle project. Tabs hold independent logs until you switch projects or close them. Each run starts a fresh sandboxed process, with no persistent working directory, interactive stdin or PTY. Review the command before confirming. It can edit files and clears prior verification. It cannot grant tools to the agent.
- **Review destination** shows the original path and selected files before you apply. Finishing without applying leaves the original alone. Workspace checkpoints include all uncommitted work in that workspace.
- **Git Worktrees → Git changes** stages and unstages individual files on the managed branch. Review every staged file before committing. This does not push or stage changes in your original checkout.
- **Open in editor** on macOS asks before opening an isolated copy outside the sandbox. The app requests a line jump for VS Code or Cursor. Other editors may open at the start. Other hosts offer **Copy location**.
- **SSH workspace** accepts the local path of a folder you mounted using SSHFS. Your operating system owns the connection. Use a trusted mount and keep it connected when applying changes. Commands and checks run locally. A native remote agent, SSH key management and remote command execution are outside this workflow.
