# Verification and release evidence

This page records what is covered by automated tests, what is covered by the
CI matrix, and what was exercised against a real T3 Code server. It is the
source of truth when a release note says "covered" or "verified".

## Automated coverage

Run from a source checkout:

```bash
npm test
npm run test:cross-platform
npm run demo:resilience
npm run verify-release
npm pack --dry-run
npm audit --omit=dev
```

`npm test` currently covers 132 tests, including:

| Area | Representative coverage |
| --- | --- |
| Ledger and schema | additive migrations, v7→v9 workspace/watch migration, migration backup, newer-schema refusal, idempotency unique index |
| Watches | durable create_watch/CLI state, one-sentence leader pause/resume/cancel, update interval in place without a duplicate, due tick → one-shot task, one-tick brief, exact/Markdown WATCH_STOP while ignoring quoted instruction, queued-tick cancellation on pause/stop/max, no overlapping resume, unconfirmed-stop resume refusal, network-start failure pauses instead of retrying blind, crash-recovery of a null active slot, no resurrect after stop/pause, open-watch visibility beyond stopped rows |
| Task lifecycle | enqueue, claim, lease/heartbeat, retry, cancel, resume, completion contracts, lost-thread reconciliation |
| Cancellation truthfulness | live-thread cancel is blocked until T3 confirms stop; queued cancel still completes; T3 RPC force-stop is covered by a real smoke |
| Workspace isolation | clean worktree, artifact/brief-intent worktree, dirty tracked/untracked snapshots, read-only main, no-git/never fail-closed, contract/review inspect the workspace |
| Review acceptance deduplication | one criterion map, evidence freshness/reuse, skip full suite by default, cross-task boundary, evidence provenance, compact receipts, human-readable review result with raw JSON retained only in the ledger |
| Main Run contract | requires a meaningful task brief; accepts optional acceptance; compact dispatcher prompt/state; prompt budget/lookup clipping; historical task lookup; durable watches for recurring checks and in-place `update_watch` cadence; combined fix/monitor as one-time task plus watch; unavailable automatic route fallback; unsupported tier-effort fallback; minimal model target |
| Completion delivery | conclusion-first fallback report, review evidence counts in the report, failed/blocked reports, leader-loop report delivery, report fallback when the leader fails, terminal receipt suppressed in delivery mode, task deliverable in the worker brief, ACP `📋 交付报告` assistant update, direct time answer without dispatch |
| Verified delivery | risk-scoped automatic T3 review, acceptance-only tasks skip review, external-only skip, simple-task skip with reason, explicit mock review, pass/fail verdicts, worktree context, task-project root guard; No-project/Scratch master accepted, ACP delegated task-id receipts, worker notification links, internal review threads |
| HTTP API | auth, Host/Origin checks, body limits, project roots, task actions, dashboard add fallback, `/api/state`, `/api/setup` |
| Idempotency | DB-level duplicate, HTTP first/duplicate response, CLI `add --idempotency-key`, dashboard-generated key |
| Observability | `/api/health` readiness, `/api/metrics` counters/latencies, `doctor --json` shape and optional checks |
| Master behavior | cross-master concurrent turns, stale-FC handling under `leaderMode: rule`, no-catalog rejection, T3 session reuse |
| Notifications | synchronous delivery success/failure and fire-and-forget routing |
| Workers | same-host claim/complete, restart reattach, worker project filters, contract evidence |
| Safety | config rejection, artifact path escape, stale attempt fencing, migration backup, unconfigured `status` refusal, dim leader argv compatibility |
| Config discovery | global config default from any cwd, local config precedence, config-relative data/project paths, fresh local init smoke |

On a machine with DimAgent authenticated, the real leader smoke is required
before release:

```bash
npm run smoke:real-dim -- --yes
```

It invokes actual `dim exec` in a temporary project and fails on the
`--effort`/fallback regression. `npm run demo:resilience` is the deterministic
90-second proof of the operator promises: duplicate intake, contract rejection, and control-plane
restart recovery. It uses the mock adapter, so it is safe in CI and does not
need T3 or credentials.

`test/cross-platform.test.mjs` deliberately avoids POSIX shell scripts. It
covers config loading, SQLite, idempotency, server startup, health, metrics, and
setup on any Node platform and is what the Windows smoke job runs.

## Fresh install and upgrade smoke

A fresh local mock install was exercised from an empty directory:

```bash
foreman init --local --yes --adapter mock --project . --data-dir ./.foreman
foreman status
```

The generated config contains `workspaceMode: "auto"`, `workspaceBase: "HEAD"`,
and `notifyDetail: "compact"`, and `status` starts without requiring T3.
A fresh T3-style init with a cheap Dim model was also exercised; its
`modelTiers` light/standard/deep/coding efforts were normalized to the model's
advertised `auto` rather than writing unsupported `none`/`max` values.

For upgrades, the test suite creates a v7-shaped ledger, re-opens it with the current
schema, and verifies the workspace columns are added without losing tasks.
Legacy `t3Worktree: false` configs map to `workspaceMode: "auto"`; no config
rewrite is required.

## CI matrix

| Runner | Node | Command |
| --- | --- | --- |
| Ubuntu | 22.13.0 | `npm test`, release check, pack |
| Ubuntu | 24 | `npm test`, release check, pack |
| macOS | 24 | `npm test`, release check, pack |
| Windows | 22.13.0 | `test:cross-platform`, release check, pack |

Observed in the release candidate: Ubuntu 22.13/24, macOS, Windows, and GitGuardian checks all
passed. Windows coverage is intentionally a backend/CLI smoke, not a claim that
the POSIX-shell worker fixtures are portable; a full Windows worker matrix
requires replacing those fixtures and is not claimed by this release.

## Dashboard double-submit smoke

A mock control plane was started with `startServer`, the dashboard was opened in
the shared browser, and the add form was submitted twice in the same tick. The
form uses one generated `idempotencyKey` per open/draft; `/api/state` showed
exactly one `queued` task with one id. This is the browser-level counterpart to
the HTTP/DB idempotency tests.

## Real T3 smoke

Environment used for this verification: macOS, T3 Code `0.1.11`, a running T3
server, and the configured `dim` provider. No credentials are committed.

### Worker thread

```bash
T3="$HOME/.t3/runtime/versions/0.1.11/t3"
cd /tmp/foreman-real-t3/project
"$T3" thread start --base-dir "$HOME/.t3" \
  --provider dim \
  --model dimcode-api-oauth/vokie-dp-v4-flash \
  --title "Foreman GA smoke" --wait --json . \
  'Reply with exactly OK and do not use tools.'
```

Observed: `status: "completed"`, `reply: "OK"`.

### Master and ACP round trip

1. Create a temporary project and a T3 project entry.
2. Run `foreman init --yes --adapter t3 --no-register ...` in that project.
3. Start the control plane with `foreman up --no-leader-loop`.
4. Start T3 with the ACP provider's config path, so the provider addresses the
   same project/data directory:

   ```bash
   FOREMAN_CONFIG=/tmp/foreman-real-t3/project/foreman.config.json \
     "$T3" serve --base-dir "$HOME/.t3" --port 3773 --no-browser
   ```

5. Create and test the master:

   ```bash
   foreman master create --title "Foreman GA smoke"
   foreman master show
   foreman master test
   ```

Observed:

- Before adding the temp project to T3, `/api/health` returned `503` with
  `adapterHealth.ok:false` and the project-mismatch detail; after adding it,
  the same endpoint returned `200`/`ok:true`.
- `master create` returned a real `mcp:...` thread id.
- T3 showed the `foreman` provider and `dim::...` model.
- The first prompt (`现在什么情况？`) was answered by the rule leader with
  "现在没有任何任务…".
- `master test` printed `notification delivered`.
- `master show` reported the bound FC and project.
- The temporary T3 project, master binding, and data directory were removed
  after the run.

This validates the real T3 server, provider registration, ACP bridge,
`/api/ask`, rule-leader fallback, and notification delivery. It does not claim
that every provider (Codex/Claude/dima) is authenticated and configured on every
machine; those are provider-specific setups.

### Verified delivery gate

A real T3 read-only task was run through the review gate on 2026-11-30:

- worker reply: `OK`;
- review verdict: `pass`;
- reviewer verified `git status --porcelain` was empty;
- the parent became `done` and the review task stayed out of the user task list.

This validates the separate review thread, worktree context, JSON verdict, and
parent completion path against a real T3 server.

### Main Run dispatch dogfood

A real `POST /api/ask` turn used DimAgent `deepseek-v4.1-flash` as the cheap
dispatcher on 2026-12-01:

- task `tsk_mx3ymk6s_6b9c61`, review `tsk_mx3ymuqp_b61c06`;
- one `add_task` with a brief and acceptance;
- worker/reviewer in a dirty-snapshot worktree;
- parent `done`, review `pass`, main checkout untouched.

The first cheap-model attempt exposed an unsupported tier-default `effort` and
a writing task mislabeled `light`; both now have deterministic fixes and tests.
This dogfood is evidence for the workflow, not a claim that every small model is
safe for every request. See [main-run.md](main-run.md) and
[delivery-flow.md](delivery-flow.md#recorded-main-run-dogfood).

### Prompt budget, history lookup, and original case

On 2026-12-01 a source-level ACP run used the compact leader prompt, a real
`dim` leader, the real T3 worker adapter, and the review gate:

- the original PR #717 / MR !2419 request produced two real tasks;
- both external changes were already merged, so no duplicate approve/merge was
  attempted;
- both worker tasks completed and both independent reviews returned `pass`;
- the master received actual task ids; the pre-watch run warned that ongoing
  monitoring belonged to a scheduler, which is now the durable watch feature;
- the temporary control-plane ledger was removed after the run.

The same verification included a populated 16-task ledger and a 30k-character
lookup: the leader prompt stayed within `promptBudgetChars`, and an older task
that was absent from the compact state card was recovered by task-title lookup.
These are source-level integration checks; they do not claim that every provider
or every machine has the same external credentials.

### Workspace isolation, contract, and review

A real T3 task was run through the workspace/review path on 2026-12-01 with a
dirty git repository:

- tracked file modified (`dirty\n`) and an untracked file added before intake;
- Foreman created a snapshot commit and a T3 worktree without touching the main
  checkout;
- the worker created `artifact.txt` inside that worktree; the completion
  contract read it from the worktree, not the main tree;
- the independent review (`tsk_mx3hkf4n_389d5c`) passed and verified
  `tracked.txt` and `untracked.txt` were byte-identical to the main copies;
- the parent (`tsk_mx3hk60n_47aa99`) became `done`, `workspace_path` pointed at
  the T3 worktree, and the main checkout still had its original dirty/untracked
  files and no `artifact.txt`;
- the reviewer reused the deterministic contract check, deliberately skipped
  the full test suite because neither acceptance nor project policy required it,
  and recorded both in `checks.reused` / `checks.skipped`;
- the actual start and final master messages were delivered to a real T3 thread
  and read back, including workspace and review evidence. The complete
  walkthrough is in [delivery-flow.md](delivery-flow.md#recorded-dogfood).

A direct T3 snapshot smoke also started a thread with
`--worktree refs/foreman/workspaces/<task>`; the worker read both the dirty
tracked file and the untracked file from the snapshot.

### Programmatic T3 stop

A live T3 thread was stopped through the T3 native
`orchestration.forceStopThread` RPC on 2026-11-30:

- Foreman issued a short-lived `orchestration:operate` session;
- opened the authenticated `/ws` RPC with protocol 2;
- received `outcome: "released"`;
- T3 reported the thread as `interrupted` and `activeRunId: null`.

The Foreman adapter returns `stopped: true, method: "t3-rpc"` only after that
acknowledgement; failed RPCs leave the task blocked rather than falsely
cancelled.

## Mock and release smoke

```bash
foreman init --yes --adapter mock --project . --data-dir data
foreman doctor --json
```

Observed: exit 0, `ok:true`; absent T3 is reported as an optional `WARN`, not a
required failure. In an unconfigured directory, `foreman status` exits 1 without
creating `.foreman` and points at `init`/`--cwd`.

Release metadata is checked by `scripts/verify-release.mjs`; tagged builds also
require `HEAD` to be exactly `v<package-version>`. The release script runs the
same check after bumping the version, before publishing.

## What is not covered

- Full Windows worker/process/launchd behavior.
- Real remote-worker transport over a network with TLS.
- A project-level evidence cache across different tasks. Review currently
  reuses evidence within the task's own attempt; exact duplicate submissions
  are deduplicated by idempotency key, not by semantic task similarity.
- Snapshot size limits, submodule reproduction, and automatic cleanup of old
  snapshot refs.
- A live Foreman ACP master conversation in this dogfood run; the notification
  transport was a real T3 thread. The Foreman ACP `/api/ask` path is covered by
  the automated integration suite and the separate master smoke.
- Every provider authentication path (Codex, Claude, dima, and third-party ACP).
- T3 desktop UI behavior beyond the CLI/HTTP surface exercised above.

These are explicit limits, not implied passes. Keep the PR description and
release notes in sync when this table changes.

## Related

- [Delivery flow](delivery-flow.md)
