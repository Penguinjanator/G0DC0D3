# Guided Conclave workflows

Open **Conclave** above **Loops** in the sidebar or use the header shortcut.
Both start with **Lead & Team** and focus the mission field on first use.
Reopening the dock in the same chat keeps the current setup. If a mission is
already on stage, use **+ New Mission** to configure the next one.

Choose the shape that fits the job.

| Preset | Shape | Best starting use |
| --- | --- | --- |
| Lead & Team | Lead plans → 1–3 specialists investigate → same lead answers | Divide an investigation across different models |
| Pair Review | Writer → Reviewer → same writer revises once | Everyday proposals, explanations and patch drafts |
| Independent Audit | Correctness + Security + Requirements → combined findings | Review supplied code or designs without anchoring reviewers on one another |
| Draft & Review | Writer → Reviewer + Test planner → final brief | Larger proposals with a separate verification plan |

## Use installed apps

Open **Conclave → Harnesses**, type `/harness`, or find **Open Harnesses** in
the command palette (⌘K or Ctrl+K). To pick a particular app, use `/harness codex`,
`/harness claude` or `/harness antigravity`. These commands open a draft. They never
send a prompt or start a CLI session.

Choose **Plan usage** to check the weekly and five-hour limits reported by
connected apps. **Refresh** checks again. Codex reports its own plan and
Antigravity splits usage by model group. Claude Code shows recent limit
reports from chats started here, when available. For a missing Claude balance,
run `/usage` inside Claude Code. Percentages show remaining plan capacity.
Reset times use your local time zone. No chat is sent to measure usage,
and Godmode never saves these balances to disk.

1. Connect a signed-in CLI in **Settings → Models → Connections**. Open a project
   or attach a repository to a chat. Check the folder displayed in Harnesses. A copy
   or worktree uses its own path, which may appear separately in the other app.
2. Select **Message** next to a connected app or choose it under **Run in**. **Use project brief** copies
   the task objective into the draft so you can edit it before sending.
3. Optionally select **Second opinion**. After a successful answer, Godmode starts
   a new chat in the selected reviewer app. Only the request and final reply
   (up to 7,800 characters each) are forwarded. The reviewer can use its own
   project context. Enable **Return the review** for one final answer from
   the original app. This sends up to 7,800 characters of reviewer feedback
   into the original chat. The review and return use the same run slot.
   Stop the review to cancel the return. Expand the transfer in the transcript
   to see the exact message.
4. Type your message, review the project and confirm sharing. Use the start button
   or press **⌘Enter** or **Ctrl+Enter** in the prompt. Choose **+ New** for
   another. Up to three chats can run concurrently per Godmode task. Active
   chats appear first with elapsed time, stage or latest tool. Select a chat
   for its transcript and last activity. A lost connection pauses sending
   while Godmode retries status reads. It never automatically resends a prompt.
5. **Steer now** adds a message to the active Codex turn. **Queue next**
   schedules one Claude Code or Antigravity follow-up after a successful
   turn. Cancel it before it starts or use **Stop** to end just that chat's
   current turn and discard its queue. A pending automatic review waits for
   the original answer, so the original turn has Stop only.
6. **Delegate** copies the latest message into an editable draft for a new
   app chat or an existing conversation in this project. Check the selected
   destination and text before confirming. Only the text you submit is sent.
   Other messages and tool output are never attached automatically. While
   Harnesses is open, switching chats preserves ordinary drafts and delegation
   edits separately. Cancel a delegation to return to its source.
7. Open **History** to search recent Godmode app chat titles in this exact
   project folder. Chats from up to 50 recent tasks with saved links are
   read-only here. No native app history is scanned. Other copies and Git
   worktrees stay separate.

**Limit** defaults to four minutes. Pick 15 or 30 minutes before submitting
a longer job. The time includes any queued follow-ups, review and final
answer. Each new submission defaults to four minutes. Closing Harnesses leaves
running work alone and clears unsent drafts. Quitting Godmode stops the
work. After an interruption check the original app before resuming. Godmode
saves confirmed IDs without replaying the prompt or queue. Avoid concurrent
follow-ups from two clients. Use **Copy resume command** from the project
folder after the turn finishes.

| Connected CLI | Integration | History and handoff |
| --- | --- | --- |
| Codex | App Server with read-only sandbox and native command tools gated on project execution | **Open in Codex** uses the thread ID. **Refresh history** asks the CLI for recent turns. Paste a single chat link or UUID in **Link Codex chat** to read an existing thread in the exact same workspace. Imported links are read-only. |
| Claude Code | Streaming CLI with session ID and resume. Built-ins limited to Read, Glob and Grep on execution-enabled projects. | Continue from the terminal with `claude --resume` and the ID. |
| Antigravity | Streaming CLI, plan mode and sandbox requested. Requires an execution-enabled project. | Continue from the terminal with `agy --conversation` and the ID. |

The desktop app and CLI must share a local profile for deep links to work.
Automatic live mirroring in another client depends on that client. Claude Code
and Antigravity show turns captured through Godmode. They do not import an
existing native history or sync changes made elsewhere.

These CLIs use their own accounts, context, native tools and billing. They run
outside Godmode's tool sandbox. Use trusted projects and CLI installations.
Godmode filters outbound prompt secrets and stores only recent messages and
tool labels. A CLI's own context and tool traffic go directly to its provider.
Local Only and strict ZDR block these integrations. Tightening privacy stops
active requests. A stopped local process cannot retract an already sent prompt.

Each task keeps up to 12 links and 40 recent messages or tool labels per link
in local app state. Native replies are separate from the normal chat and memory.
**Unlink**, project deletion and **Clear Session** remove the local copies.
Clear the other app's history in that app. No global chat inventory is read.

### Verify with disposable sessions

Run `npm run smoke:apps` to exercise the UI against local protocol fixtures.
This uses no vendor account. Native app visibility and real subscription access
need separate verification in each installed client.

## Set up a mixed team

1. Give the lead a specific question. For example, ask it to explain onboarding friction across setup, error messages and keyboard navigation.
2. Choose a lead model and one, two or three specialists. Pick the first specialist's model and click **Copy specialist 1** to reuse its selection across the visible specialists. You can then override any one of them.
3. Check the route and pass count, then launch. A lead with three specialists takes five passes. Each pass may need multiple model calls. The chat budget still applies.
4. On **Stage**, the lead appears at the center. Select a worker for details. The report count includes only successful specialist reports. **Timeline** and **Cards** retain the other runs in this chat.

For example, use Neon with one Fable specialist, or Astra with three Neon specialists. Availability depends on your own connections. Each selector shows the connection type. Auto follows the chat route and the same provider that returned the plan produces the final answer.

The lead writes one labeled assignment per specialist. Each specialist receives the original mission and the plan, works independently and sends evidence back to the lead. The plan is text. It cannot launch extra agents or change permissions. A failed plan stops dispatch. If some specialist reports are missing, the run is partial. If all are missing, the run fails.

With eight or more connected models, search by name, provider, ID or quantization.
Filtering keeps the current choices available, including pins that no longer match.
Long names show their full label underneath. Clearing the search restores the full list.

For a saved model on this computer, choose **Settings → Models → Test model**.
This sends two small synthetic prompts to the saved loopback endpoint. The first checks for
a chat reply. The second asks for a structured tool call. No tool executes, and the
test sends no project files or conversation history. An unverified result can also mean
the template, output limit or timeout needs attention. This test is optional.

## Talk to a worker

Open a role on **Stage** to read its conversation. On a phone, the team buttons stay above the thread. Close the thread to restore the activity counts, replay and full worker list. Historical attempts are also available through **Timeline** and the worker cards in chat.

The chat journal stores conversations by mission and role. Reopening the same chat after a restart restores the messages. Older messages load on demand, 24 entries at a time. Starting a different mission creates fresh role conversations. A worker has no access to another role’s conversation through the thread controls.

### Lead & Team

Select the specialist on Stage or use **Inspect in Conclave** from a worker card in chat. The inspector shows the original model, how many calls are left and the maximum cost in calls of another specialist pass. During an active worker turn, **Steer** queues input for the worker. After the run, **Ask** sends a question to just that specialist. **Retry** is available for failed reports.

Each follow-up uses the original mission, the plan and the specialist's previous successful report when available. The model also gets compact excerpts from up to four earlier successful replies and their questions. The visible conversation can be longer than the model context. A successful reply replaces that report on Stage. The previous attempts remain in the chat timeline. A failed follow-up preserves the last good report. The lead's answer stays as written until you choose **Update lead answer**, which costs one more logical call. **Reuse team** restores the number of specialists, explicit model choices and Auto slots for a new mission without copying the conversation.

**Pause** interrupts only the chosen specialist. Other specialists can finish, even when one local model handles the roles in sequence. **Resume** runs the interrupted assignment again from its last saved report and live instructions. The interrupted generation and any uncommitted tool observations are discarded. Calls already spent stay charged. Resuming during the original round reenters its queue. If the other reports finish first, resume the paused role and choose **Update lead answer** when ready.

**Delegate** appears on a completed report when another specialist is available. Pick the recipient, enter one instruction and choose **Send**. The recipient gets the selected report as evidence, your instruction and its own context. The source role’s earlier questions stay in its thread. The recipient’s response updates its report, and the source report stays in place. Each handoff requires a user action. A specialist cannot start another chain of delegation.

These actions apply to the current Lead & Team run. Starting new work, changing chats or losing access to the assigned provider can make an action unavailable. An old browser tab cannot replay an action on a newer report. For a missing lead plan, start a new mission.

## Build and review a project change

Open a project task with current checks and select **Coding crew**. This uses the existing project task, including its instructions, permissions, verification checks and remaining call budget. Check the task title before starting. A draft in the guided mission box stays separate.

Choose **Builder** and **Reviewer** from tool-capable models on the task's permitted provider list. The builder works in an isolated copy. The reviewer sees a copy of that candidate, can request a revision and has command execution disabled. A separate verifier runs the registered checks on another copy. Verification takes no model assignment.

A coding crew works in sequence. Select its active builder or reviewer to pause that step. **Resume** uses the existing model. For a crew launched with explicit model choices, **Delegate** lets you choose a different eligible model that the project already allows. **Delegate & resume** shares the worker’s project context and history with that model and continues on the same isolated copy. The deadline, budget, permissions and checks stay in place. The verifier has no model to reassign.

To redirect a running builder or reviewer, select that worker on Stage and choose **Steer**. The inspector distinguishes an instruction waiting for a turn from one added to the worker's context. The latter confirms delivery to the task. Check the resulting work to see whether the model followed it. The independent verifier cannot receive steering instructions.

The picker caps a crew at 12 calls or the remaining task budget, whichever is lower, and ten minutes. Plan Mode, read-only workspaces and missing checks still block coding. Use **Review changes** to inspect the candidate and its checks. Applying a verified candidate requires a separate confirmation. The original project directory stays unchanged. Godmode manages these disposable task copies inside the existing crew engine.

### Review and apply

**Review changes** shows the changed files, the verified copy’s short identifier,
the check results and any reviewer findings. **Use verified copy** changes the task’s
working copy. It leaves the original project alone. If the task, files or verification
record changes, reopen review before deciding.

For a conversation with an attached Git worktree, **Compare patches** opens Code.
Choose up to four models and the files they should read. Proposals run in parallel
against the same inputs. Stage, Cards and Chamber open the selected patch for review.
The same A–D labels follow proposals into Code. **Shared files** counts distinct
paths touched by two or more alternatives. Git supplies the line counts.

- **Git checked** means the patch applied cleanly in a dry run against the selected files.
- **Syntax OK** means every changed file parsed. A fraction shows partial coverage.
  A syntax error identifies the first affected file and line when available.
- Review reconstructs the patch in a temporary directory from the selected bytes.
  It parses up to eight changed JS, MJS, CJS or JSON files, stopping at the first
  error. Plain JS can use either module or CommonJS syntax. No generated code runs.
  Unsupported files, unavailable parsers and older proposals can be unchecked.
- **Apply to branch** adopts one proposal after checking the branch and inputs again.
  A syntax warning changes the button label so you can still choose to apply it.
  Alternatives never merge automatically.
- **Check branch** runs your command on the current branch. To test a proposal,
  apply it first. The displayed result is the last branch check and can become
  stale after an external edit. Neither a dry run nor parsing proves correctness.

## Review workflows

```mermaid
flowchart LR
  D[Drafter] --> R[Reviewer]
  D --> T[Test planner]
  R --> F[Final brief]
  T --> F
```

The drafter finishes before the two independent checks start. The final brief
receives the draft and both reviews. Every role, including the finalizer, has its
own model selector. Pair Review has two selectors: its final revision reuses the
actual writer provider, including when Auto routed the first draft. There is one
revision, not a debate loop. Explicit selections are pinned; an unavailable or failed
model is reported instead of silently replaced. Auto retains the existing chat
route and fallback policy. The existing Custom team modes remain available.

In the three review workflows, cards can move between positions with a pointer or arrow keys. Their stage
numbers and dependencies stay fixed. Small panels present the same sequence as
a vertical list. Layout and selections are session UI state: they reset on chat
changes and session clearing. Switching presets preserves each preset's selections
and layout separately within that session. They are not saved team templates.

## Execution contract

- `GET /api/conclave/workflows` exposes server-owned role definitions, stages,
  edges, capability flags, execution limits and privacy-eligible models.
- `POST /api/conclave/run` accepts `workflowId` and `workflowAssignments` mapping
  role IDs to provider IDs. Empty or missing values mean Auto. Pair Review uses
  `drafter` / `reviewer`; Independent Audit uses `correctness` / `security` /
  `requirements` / `finalizer`; Draft & Review uses `drafter` / `reviewer` /
  `test-planner` / `finalizer`. Lead & Team accepts a numeric `specialistCount` of 1 to 3 and assignments for `lead` and the first N of `specialist-1`, `specialist-2`, `specialist-3`. The picker starts at two and sends its chosen count. Direct API calls without a count use all three slots.
- `POST /api/tasks/:id/conclave/correct` accepts the latest `runId`, numeric
  `revision` and one action from `pause`, `resume`, `delegate`, `followup`, `retry` or `synthesize`. Follow-ups
  require the current report's `workerId` and a question of 1–1,000 characters.
  Pause and resume use the current attempt's `workerId`. Delegation requires a successful source report's `workerId`, a distinct `targetWorkerId` from the same team and an instruction of 1–1,000 characters.
  Retry takes a failed report's `workerId`. Synthesis requires an update waiting
  for the lead. The server checks the task epoch and resolves the route from the run.
- `GET /api/tasks/:id/conclave/thread?runId=…&role=…` returns conversation entries and an optional `before` cursor. Use that cursor to fetch the preceding page.
- Worker-scoped `POST /api/tasks/:id/crew/pause` and `/crew/resume` take `crewId`, `workerId` and the current worker `epoch`. Resume can also take a replacement `providerId`. Empty objects retain the existing crew controls.
- `GET /api/tasks/:id/crew/options` returns the eligible project models, remaining
  crew limit, setup blocker and contract digest. An explicit crew launch sends
  this digest with `assignments.solver` and `assignments.challenger` to the
  existing crew endpoint. Legacy automatic crew routing remains available.
- Client modes, personas and coordinates cannot rewrite a preset's topology.
  Both run endpoints validate the workflow before dispatch.
- The existing Conclave round engine handles checkpoints, budgets, human gates,
  cancellation and resume. No second scheduler or graph execution library is added.
- Each specialist is bounded to eight model turns; the chat's total call budget
  still applies, including finalization. Cloud fan-out is bounded to two active
  roles. Routes that include local inference use one active role per Conclave run.
  This is a per-run limit, not a global GPU scheduler across multiple chats.
- Specialist turns inherit the chat's effort and sampling settings; finalization
  receives the chat's sampling settings. A Fast chat no longer silently gives its
  specialist turns the provider's default medium effort.
- Audit first passes have separate histories and do not receive sibling reports,
  even when local inference serializes them. Only finalization receives all reports.
  Agreement is not treated as proof; disagreements and provenance must survive.
- Guided roles use fixed built-in instructions. Saved custom personas or external
  harness overrides cannot replace them. Custom team behavior remains separate.
- A failed draft blocks dependent reviewers. A failed review remains visible as
  incomplete evidence and produces a partial run, even if synthesis succeeds.
- If every specialist fails, the run fails without asking a finalizer to invent a report.
- Workflow identity, role model selections and finalizer selection are checkpointed
  with the existing task state and removed by the existing task/session wipe.

**These specialists are read-only.** The drafter returns a proposal or patch text;
the test planner supplies reproducible checks marked NOT RUN. Conclave does not
apply code, browse the web or execute smoke tests in these presets. Capability
badges make that visible before launch. Chat permissions can further restrict
inspection. A completed run means the brief
was produced, not that the proposed software passed verification. Executable
verification should later use the existing sandboxed worker/adoption boundary,
with explicit artifacts and real test results passed between stages.

## Why these shapes

[Anthropic's workflow guidance](https://www.anthropic.com/research/building-effective-agents)
supports simple, explicit chains and evaluator feedback where criteria are clear.
[Google Research's comparison of agent systems](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)
finds that coordination benefits depend on task structure, with sequential tasks
sometimes harmed by extra agents. Neither establishes this preset as universally
optimal, or validates Conclave's model-role pairings.

These are starting presets, not empirically ranked Conclave configurations. Before adding automatic architecture
selection, compare it against a single-agent baseline on the same missions,
models and budgets. Measure rubric quality, unresolved defects, wall time, calls,
cost and recovery rate. Keep those measurements local and opt-in; do not market
prior model-fit scores as measured workflow quality.

## Verification

`node --import ./test/helpers/isolated-home.mjs --test test/conclave-workflows.test.mjs test/conclave-presets.test.mjs`
tests topology validation, routing, targeted follow-ups, independent context, real Broker reads,
local/cloud concurrency bounds, human and budget pause/resume, failures and
read-only capabilities with deterministic providers.

`node --import ./test/helpers/isolated-home.mjs --test test/conclave-crew.test.mjs` tests pinned crew roles, isolated workspaces, verification and adoption against a temporary text file.

`node --import ./test/helpers/isolated-home.mjs bench/smoke-conclave-adapters.mjs` exercises the Codex and Claude Code adapters in both directions on macOS and Linux. Stand-in executables simulate the CLI protocols without credentials or network access. The check covers a specialist follow-up and a coding crew interrupted during review, including a fresh runtime opening the same disposable database. The resumed reviewer must receive an instruction through the assigned adapter before the candidate can pass.

`npm run smoke:conclave-workflows` runs an isolated Chromium session through all
four launch flows, returning lead, repeated specialists, resizing, per-preset model selection, keyboard/pointer movement,
capability labels, follow-up, explicit synthesis, retry after a simulated outage, Coding crew setup, candidate review, Custom team and 390px layouts. No paid provider calls are made.

To exercise **Lead & Team** with two already-running loopback providers, run

```sh
CONCLAVE_MODEL_URL=http://127.0.0.1:1234/v1 \
CONCLAVE_MODEL='first-loaded-model-id' \
CONCLAVE_MODEL_URL_B=http://127.0.0.1:8080/v1 \
CONCLAVE_MODEL_B='second-loaded-model-id' \
npm run smoke:conclave-mixed
```

The two models swap roles on a synthetic packing slip. Each run interrupts a live
specialist, reopens the runtime, and checks that the sibling's work survives.
A random tracking reference must survive another restart and a delegated review.
Only the original lead may deliver the final answer. This test disables task
tools and uses disposable state. It requires a response time over 250 ms for
the interrupted turn. It makes no assertion about native CLI session persistence.

For a separate live test of evidence reads against one loaded loopback model, run

```sh
CONCLAVE_MODEL_URL=http://127.0.0.1:8080/v1 \
CONCLAVE_MODEL='your-loaded-model-id' \
CONCLAVE_REPORT=/tmp/conclave-live-report.json \
npm run smoke:conclave-tasks
```

This runs an invoice correction, a null-user/ownership code review and a local
setup UX review through each preset (twelve runs). It records outputs, timings,
calls, evidence reads, structural assertions and narrow content checks. Workspaces
and runtime state are disposable; reports default to the temporary directory.
No model download/reload, cloud calls, file writes by agents or shell execution.
Conclave human gates are set to sovereign to finish the matrix; human checkpoints
are exercised separately in deterministic integration tests. Passing this smoke
does not establish comparative model quality or superiority over a single agent.
The live matrix uses Fast effort, temperature 0, the normal read-only tool set,
a 2,048-token initial specialist output allowance, a 120-second request timeout
and a 240-second deadline per case. Finalization requests up to 6,144 tokens,
subject to the provider's effective ceiling. The provider catalog can raise the
constructor's requested ceiling; that value is not a guaranteed hard cap here.
These deliberately bounded smoke settings differ from normal local-provider
defaults. A failure identifies a problem under this configuration, not a failure
of every model or budget. Fast effort is inherited by specialist turns; the
existing finalization `draft()` API receives sampling settings but not effort.
Set `CONCLAVE_CASE=pair-review:invoice` (or another preset/task pair) to repeat one case.

Set `CONCLAVE_SCREENSHOT_DIR` to save desktop and mobile previews from the smoke.
The repository's full test, typecheck, deep-smoke and desktop-build gates also apply.

### Compare against a single model

Use the same loopback server and model settings as above, then run
`npm run smoke:conclave-tasks -- --compare`. The suite rotates Solo, Pair Review
and Lead & Team (two specialists) across three disposable tasks. Set
`CONCLAVE_REPEATS=3` for three rounds and `CONCLAVE_REPORT` to a private output
path. Each case has the same deadline and 25-call ceiling. The report keeps
individual assertions, response text, time, call counts and available token counts.
Each role must successfully read the requested file. Failed reads and directory
listings do not count. The comparison also checks the 250-word response limit.

Smoke v2 adds evidence checks for both invoice items, empty model lists, separate
chat and tool steps, and blanket classifications of non-200 responses as unreachable.
The code review checks up to eight fenced JavaScript snippets with Node's parser,
including alternative fixes. It never executes them. The fixture checks are
heuristics. Read `contentChecks` and the answer before judging correctness.
Keep comparisons on the same grader version or re-score the saved answers.
A missing token count is unknown. Spending can vary within the same ceiling.
Use one round for diagnostics. Repeat before drawing conclusions about quality.

### Code map

| Concern | Files |
| --- | --- |
| Stage, launch and chat handoff | `public/conclave.js`, `public/workspace-events.js`, `public/app-tasks.js` |
| Search, roles and model pins | `public/conclave-workflows.js`, `src/conclave-workflows.mjs` |
| History, pause and delegation | `public/conclave-threads.js`, `src/conclave-threads.mjs` |
| Worker dispatch and synthesis | `src/runtime-subagents-conclave.mjs`, `src/conclave-engine.mjs` |
| Checked copies and adoption | `src/conclave-contract.mjs`, `src/crew.mjs`, `public/services-hub.js` |
| Parallel proposals and review | `src/worktree-projects.mjs`, `src/syntax-diagnostics.mjs`, `public/desktop.js` |
| Live task smoke and content checks | `bench/smoke-conclave-tasks.mjs`, `bench/conclave-content.mjs` |
