# G0DC0D3 Harness Benchmarks

Deterministic offline suites measuring controller durability, fault recovery, tool/sandbox isolation, and overseer self-optimization using scripted providers, real file operations, SQLite persistence, and independent fixture probes.

> Scripted repairs are known implementations used to verify controller mechanics. Their success does **not** measure live model coding quality.

## Commands

```sh
# Full test suite (includes adversarial harness cases)
npm test

# Scripted adversarial benchmark (JSON on stdout, progress on stderr)
npm run bench -- --output /tmp/g0dc0d3-bench-out

# Self-optimization & Overseer eval scoreboard (10/10)
npm run bench:self-opt

# End-to-end offline smoke suite
npm run smoke

# Awkward-model suite: any model, real work, nothing broken
npm run smoke:north-star
```

`smoke:north-star` runs the real `godmode` command against a local server that makes the mistakes models make: wrong tool names, wrong paths, tool calls written as text, slow starts and false reports. It checks the saved files and what the owner is told. Add `-- --quick` to skip the 65-second wait, `-- --only yolo` to pick checks by name, or `-- --src ../other-checkout` to compare versions.

## Live coding benchmark

Measures a real model in G0DC0D3 on the 34 Python exercises of [Aider's Polyglot set](https://github.com/Aider-AI/polyglot-benchmark), at a pinned commit. It costs real money and stops at your spending limit.

In the app, open **Settings → Advanced → Open diagnostics**, choose a model and select **Start**. It uses your saved connection. From a terminal, keys come from the environment:

```sh
G0D_VENICE_MODELS=MODEL VENICE_API_KEY=... node bench/polyglot.mjs --provider venice:MODEL --max-cost 5
```

- The agent sees the instructions and the empty stub, never the tests. It works offline, with no web, browser or MCP tools.
- The original tests grade its answer in a new sandboxed folder. After a failure it sees the test output and gets one more try.
- Before spending anything, the runner checks that every reference answer passes and every empty stub fails on your computer.
- An exercise the model never answered, such as during an outage, is reported as not graded rather than failed.
- A stopped run can continue where it left off. `report.json` and `RESULTS.md` update after every exercise.

Results cover one language and one run. The report includes a 95% range; don't compare it with Aider's six-language leaderboard.

## Long-form grading

To try the runner without a model, run `node bench/smoke-portable.mjs`. It uses an isolated local server, real task calls and scripted answers. The smoke test intentionally omits one meeting slot on the second attempt. It must find exactly one mixed case, two consistent cases and nine unknown model grades.

Run the portable smoke suite with a configured model using the following command. This launches **nine** candidate tasks. A paid endpoint can charge for all nine. Each attempt starts a new task and workspace with Clean Slate context and learning disabled. The default is one attempt at Medium. A supplied `--url` stores benchmark tasks on that server, so use a disposable instance.

```sh
npm run bench:godmode -- --suite bench/suites/portable.json --providers candidate-id --effort high --attempts 3 --skip-grade
```

A temporary runtime requires authentication and starts without copying desktop connections. Add `--use-saved-connections` only if you want it to copy connection metadata and the saved vault into its temporary directory. Keys in the macOS Keychain are available only to the app. The directory is removed on normal shutdown. Use a dedicated test account for paid comparisons. The flag cannot be combined with `--url`.

Use `--attempts` from 1 through 5 and `--effort fast|medium|high|max`. For a controlled comparison, use one candidate, freeze model weights, server, sampling settings, inference hardware and budgets, and repeat the same suite. Compare the suite SHA-256 and selected case IDs in `summary.json`. The effort label records the request. Server support and compatibility retries can change what reaches the model.

The three examples check refund arithmetic, calendar boundaries and duplicate-event reconciliation. They require Node and `sh` for verification. Each command compares data from an output file to a known answer. These public smoke tasks exercise the harness and are too small for model rankings.

The runner interleaves cases by attempt. It saves a summary before starting and replaces it after every result. Check `remaining` and `timedOut` before comparing runs. An API failure stops the run and leaves unfinished attempts visible. File and command checks are skipped for unfinished turns.

* `requirements` tracks finished turns that satisfy every requested file and check. Cases without requirements have an unknown objective result.
* `graded` tracks independent verdicts. Invalid, missing or skipped grades stay unknown. For each measure, `all`, `any` and `mixed` count cases with all attempts scored. Report the complete-case denominator and unknowns together.
* `candidateMs` gives nearest-rank p50 and p95 from dispatch through observed completion or timeout, including polling. Judge time is separate. `withRecovery` counts attempts with a recovery or model switch, regardless of outcome.

## Comparing harnesses

Separate average success from reliability. For a three-attempt study, publish how many tasks passed at least once, on every attempt and only sometimes. For efficiency, report elapsed time alongside success and the number of recovery attempts. CLI timing excludes setup, independent verification and model judging. An unfinished run is incomplete even if its completed cases all passed.

The [Harness Leaderboard method](https://huggingface.co/spaces/harness-hub/harness-leaderboard/blob/main/README.md) uses repeated trials on Terminal-Bench 2.1 and DeepSWE. Its [public aggregate data](https://huggingface.co/buckets/harness-hub/harness-leaderboard/tree/results) covers different models, tasks, timing and scoring. Keep these local results separate until the same tasks, serving conditions, model revision and evaluator have been used.

## Optional independent judge

For a reviewed suite and configured providers, use `npm run bench:godmode -- --suite cases.json --providers candidate-id --grader judge-id`. Verification commands run locally inside the same OS boundary as Shell, with a read-only workspace and network access disabled. Only run suites whose commands and inputs you trust.

Name every candidate with `--providers`. A judge must be selected separately with `--grader`. Omit it for checks only. The runner never reserves a connected model for judging.

Give each criterion a unique name. The judge sees the original prompt, required files, check results and bounded excerpts. The runner requires one integer from 1 to 5 per criterion and computes the mean. A pass requires a mean of at least 4, a finished turn, every exact relative path and every verification command exiting successfully. Owner-review handoffs count as finished only for `UNREGISTERED_ACCEPTANCE`. Invalid or unavailable grades have null scores and verdicts. Count these separately when comparing runs. The report records `requirementsMet`, missing files, candidate `durationMs` and `gradingMs`.
