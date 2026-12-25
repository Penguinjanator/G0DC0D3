# Reliability pass: evidence before orchestration

This is an incremental plan derived from BLIT-Bench harness development and God Mode source review. Fixture outcomes validate harness behavior; they are not model-performance scores. The runtime, SQLite journal, sandbox, and provider integrations remain the foundation.

## Implemented in this pass

- Completion evidence is a projection of an observed workspace plus current verification. File presence is explicitly distinguished from content correctness. Exact workspace-relative paths replace suffix matching.
- File observations contain paths and hashes, not file content. Their cache is valid only for the same task contract, epoch, and operation revision. Status rendering uses that cache without filesystem scans on every poll. Changes made outside the harness become visible at the next workspace observation; the UI projection is not a filesystem watcher.
- Current verification must match the observed snapshot and task contract. Historical pass events cannot restore cleared, failed, or stale verification. Registered check names and commands must match actual results. Test-command credit requires a recognized registered test command; arbitrary `process.run` success is insufficient. Owner-selected checks establish only their declared coverage, not independent proof of every requirement.
- The existing final verifier remains authoritative for code completion. This pass fixes progress reporting and its recovery inputs; it does not introduce a second completion gate.
- Evidence snapshots stay out of model context accounting. The actual prompt serializer does not transmit this UI cache, so counting it would trigger needless compaction.
- Search returns an empty success only for recognized no-result markup. Challenges, rate limits, oversized responses, and unrecognized pages produce distinct tool errors. They are returned to the agent through bounded existing tool recovery, without switching inference providers to repair a search outage. Privacy/target restrictions remain unchanged.
- Build identity supports ordinary Git checkouts, detached heads, and linked worktrees with shared loose or packed refs.

Legacy runs lacking snapshot/contract-bound evidence receive no new verification credit. Their raw histories remain intact. Generated task requirements are still heuristic; explicit requirement contracts are follow-up work.

## Next changes, in dependency order

| Change | Owner and boundary | Acceptance evidence |
| --- | --- | --- |
| Backend-specific local profiles | Provider adapter owns protocol serialization; record backend/version, model/template identity, supported controls and observed probe results separately | Real tool round trip, cancellation, and reasoning-control probes on each supported deployment; Fast/Medium/High/Max wire settings and effective limits agree; unknown settings stay unknown |
| Task and evidence contracts | Runtime owns requirements; verifier binds results to requirement IDs, artifact revisions and checker identity | Relevant edits invalidate checks; unrelated edits retain explicitly scoped checks; follow-up requirements cannot inherit unearned credit |
| Recovery reconciliation | Broker owns effect receipts; controller owns whether dependent work may continue | Before/after-commit timeouts, interrupted batches, restart and cancellation produce no blind mutation replay; safe reconciliation reads can resolve uncertainty |
| One execution controller | Runtime owns budget, cancellation, continuation and completion; automation features submit work/advice | Same call/result history and policy invariants across direct APIs, CLI delegates, scheduled work and Conclave; delegated harness lifecycle ownership is explicit |
| Independent autonomy, effort and permission controls | Task policy grants scope; all tools/workers enforce it | Approved project work proceeds without repeated prompts; new scope remains explicit; local-only mode constrains fallback and recovery |
| Execution-enabled Conclave | Existing three read-only presets remain; evaluate Builder → checks → reviewer → one revision as a separate workflow | Isolated worker workspaces, resource limits, actual diff/check evidence, and measured improvement over a single-agent baseline |
| Evidence-based UI | UI projects journal and verifier state | Working/checking/recovering/blocked/delivered/verified states agree with recorded events; verification scope and incomplete checks remain visible |
| BLIT runtime adapter | Execute through real Runtime/Broker/provider/sandbox; retain independent scoring | Frozen tasks and planned trial inventory, raw traces and artifacts, first-attempt versus recovered results, explanatory correctness, effect history, latency and cost |

For local models, an endpoint listing models establishes discovery only. Keep generation, tool use, cancellation, and reasoning-control checks separate. A universal small thinking budget is not supported by the earlier diagnostic: enforcing a tighter budget improved speed but could reduce accuracy. Higher effort should provide a coherent supported allowance, not promise better answers.

For the runtime adapter, preserve a development set and a held-out evaluation set. Compare deployments and orchestration with paired repeated trials, report infrastructure failures separately, and retain all planned trials. Do not reuse deterministic fixture success as evidence of real-model reliability.

## Review and regression checks

`test/verified-progress-search.test.mjs` exercises stale/deleted/renamed artifacts, shell-created files, registered checks, contract/snapshot mismatch, unresolved effects, persisted runtime status, search challenges/empty pages/throttling/response limits, and build identity. The long-form release scenario registers and executes its acceptance check instead of inferring verification from a process command.

Run repository gates sequentially: `npm test`, `npm run typecheck`, `npm run smoke:deep`, and `npm run desktop:build`. The PR records actual results; this document does not claim a real-model rerun or completed implementation of the follow-up table.
