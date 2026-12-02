# Changelog

All notable changes to Foreman are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [1.9.0] - 2026-12-02

### Added

- Durable watches: `create_watch` / `foreman watch` schedules a one-shot check
  or repair task on an interval, persists it in SQLite, prevents overlapping
  ticks, stops on `WATCH_STOP` or expiry, and uses the normal task start/terminal
  notifications and thread links. A combined recurring add_task is converted
  into a one-time immediate task plus a watch; a pure recurring monitor becomes
  a watch instead of a fake long-lived worker. A crash-recovery repair
  reschedules a stranded active watch and applies a linked terminal tick once.
- `update_watch` / `foreman watch update` changes an existing watch's cadence,
  expiry, or max runs without creating a duplicate; changing 10m to 20m keeps
  the same watch id and defers the next tick to now + 20m.
- Watch lifecycle is master-first: `pause_watch`, `resume_watch`, and
  `cancel_watch` work in one T3 conversation sentence; `foreman watch` remains
  an optional admin/debug surface.
- Watch stop detection now accepts a Markdown-wrapped final `WATCH_STOP` but
  ignores a sentence that merely quotes the instruction; queued ticks are
  cancelled on pause/cancel/expiry, resume cannot overlap an in-flight tick,
  and open watches are queried directly so stopped rows cannot hide them.
- Watch outages are explicit: daemon downtime coalesces overdue ticks into one
  catch-up run, network/start failures pause the watch instead of starting a
  second worker, and stop/pause/trigger failures persist an inbox item so a
  dropped T3 notification can be recovered after reconnect.
- Completion delivery: after a task finishes, the leader loop turns the bounded
  task result/review into a conclusion-first report, delivered to the main
  conversation through the ACP report marker. Failed/blocked outcomes are
  explicitly marked as not delivered; multiple tasks are grouped by request and
  worker transcripts stay out of the main context.
- Single finish message: when delivery reporting is active, the terminal status
  receipt is suppressed and the delivery report is the only finish message. The
  start receipt remains. This removes the “✅ 完成/结论报告正在生成” card that
  competed with the actual answer.
- Reports now carry review proof: the verdict plus reused/run/skipped check
  counts are included in both the leader envelope and the deterministic
  fallback report.
- Direct answers: trivial greetings and current-time/date questions are answered
  by the leader without dispatching a worker, and task briefs can carry an
  explicit `deliverable` for the final user-visible result.
- Delivery fallback: if the leader backend fails, times out, or returns only a
  status, a deterministic report is built from the task result/error/review. Raw
  completion receipts remain for `deliveryReport: false`, daemon-only mode, and
  `--no-leader-loop`.
- Review ergonomics: `auto` review no longer triggers on acceptance alone; it is
  reserved for code/artifact/diff/high-risk work or explicit review. Review
  tasks render a human-readable verdict (the raw JSON stays in the ledger),
  review-thread links are not included in user notifications, and the review
  child is excluded from user task counts.

### Verification

- `npm test`: 132 passing; cross-platform suite: 2 passing.

## [1.8.4] - 2026-12-01

### Fixed

- If an automatic worker route points at a model that T3 does not advertise,
  Foreman now falls back to another configured/advertised route instead of
  rejecting the whole task. Explicit user model/provider/effort choices still
  fail rather than being silently overridden. The fallback is surfaced in the
  task warning and ACP receipt.

### Verification

- `npm test`: 108 passing; cross-platform suite: 2 passing.

## [1.8.3] - 2026-12-01

### Fixed

- Combined “fix now + monitor” requests are no longer rejected as pure
  recurring tasks. Foreman dispatches the immediate fix/check once, strips the
  polling instructions, appends a one-time task contract, and returns a warning
  that ongoing monitoring needs a T3 Workflow or external scheduler.
- Pure recurring-monitor actions are still rejected instead of creating a fake
  long-lived task.

### Verification

- `npm test`: 107 passing; cross-platform suite: 2 passing.

## [1.8.2] - 2026-12-01

### Fixed

- No-project/Scratch masters are valid control surfaces again; only task project
  paths are validated against `allowedProjectRoots`. This restores dispatch from
  a master created without a T3 project.
- Start and terminal notifications include the worker and review thread links,
  so top-level cross-project fallback tasks remain directly reachable even when
  T3 has no native parent/child lineage to display in the side panel.
- Verified with the full 107-test suite and cross-platform checks.

### Known boundary

- T3 native side-panel lineage is still available only for a master and task in
  the same T3 project. Cross-project tasks run as top-level threads with
  notification links and an explicit fallback message.

## [1.8.1] - 2026-12-01

### Added

- Risk-scoped automatic review: code/worktree/artifact/diff/acceptance/high-risk
  T3 work is reviewed; simple issue/message/read-only work records a
  `review_skipped` reason. External-only work is not promoted to review merely
  because workspace isolation created a worktree.
- Compact main Run prompt and state: four rows per active/recent section, four
  recent events, six recent chat lines, and task details behind lookup.
- `promptBudgetChars` (`FOREMAN_PROMPT_BUDGET_CHARS`, default 16000): trims
  optional chat/events and clips oversized lookup while protecting the current
  user message.
- Historical task lookup after model-side context compaction, including exact
  title matching and persisted result/event evidence.

### Fixed

- ACP receipts now include actual ids for direct, imported T3 delegated tasks,
  and top-level fallbacks; failed `add_task` actions are surfaced instead of
  being hidden behind prose.
- No-project/Scratch masters remain valid conversation surfaces; only task
  project paths are checked against `allowedProjectRoots` before dispatch.
- Recurring monitoring actions are rejected by the control plane with a T3
  Workflow/external scheduler error instead of creating a fake long-lived task.
- Leader timeout falls back to a rule report and is covered by a regression test;
  the ACP wait follows `leaderTimeoutMs` plus a ten-second margin.
- Start and terminal notifications now include the worker and review thread
  links, so top-level cross-project fallback tasks remain directly reachable
  even though T3 cannot show native lineage for them.

### Verification

- `npm test`: 106 passing; cross-platform suite: 2 passing.
- Real source-level ACP run: PR #717 and MR !2419 were already merged; two
  real T3 tasks completed and both independent reviews passed.

## [1.8.0] - 2026-12-01

### Added

- Verified delivery gate: real T3 tasks are independently reviewed by a separate
  thread by default. A pass completes the parent; a fail or `needs_human`
  verdict blocks it with a structured summary. `--review` / `--no-review`,
  `--accept`, and `reviewMode` control the policy; the reviewer can inspect the
  worker worktree and is hidden from the user's task list.
- Workspace isolation: `workspaceMode` (`auto`/`always`/`never`) selects
  isolated worktrees for code tasks, dirty snapshots for uncommitted changes,
  and main-checkout read-only tasks. Artifact/diff contracts and review use the
  recorded workspace.
- Review acceptance deduplication: one criterion map across user acceptance,
  `AGENTS.md`/project policy, and tests; fresh worker evidence is reused when it
  applies to the current tree, and the full suite is no longer re-run by
  default. Review results record `source`, `reused`, and reused/run/skipped
  checks for audit.
- Delivery flow documentation with an end-to-end task walkthrough, workspace and
  review branches, and the exact master notification receipts.
- Main Run product contract: dispatcher-only responsibilities, bounded context,
  optional acceptance from the leader, a shorter operating prompt, and
  model-evaluation guidance for cheaper main models.
- Deterministic task-contract and routing hardening: `add_task` requires a
  meaningful brief; artifact/mutating briefs are isolated even when a cheap
  dispatcher labels them `light`; unsupported tier-default effort falls back to
  the model default.
- Fresh-install and upgrade hardening: `foreman init` writes `workspaceBase` and
  `notifyDetail`, normalizes tier efforts to advertised model capabilities, and
  existing `t3Worktree:false` configs still load as `workspaceMode:auto`.
  Schema v8 adds the workspace columns to an existing v7 ledger without losing
  tasks.
- Start and final master notifications now include the workspace, review evidence
  counts, duration, and review task id; the dashboard exposes the same review
  evidence counts. `notifyDetail: "compact"` (default) keeps the main Run
  context bounded; `full` opts into longer receipts.

### Changed

- Legacy `t3Worktree: false` configs now map to `workspaceMode: "auto"` because
  older `foreman init` wrote `false` by default. Use explicit
  `workspaceMode: "never"` to force the main checkout.

### Fixed

- Cancel now uses the T3 native `orchestration.forceStopThread` RPC when
  available, and otherwise reports an unconfirmed cancel as `blocked` instead
  of falsely marking the task `cancelled`.

## [1.7.1] - 2026-11-30

### Changed

- `foreman init` now defaults to the T3 adapter and the current directory. Use
  `--adapter mock` only for a no-T3 trial; `--project`, `--data-dir`, `--port`,
  and `--leader rule` are no longer required for the normal setup.

## [1.7.0] - 2026-11-30

### Added

- Global configuration is now the default: `foreman init` writes
  `~/.foreman.config.json`, and `foreman up`/other commands use it from any
  directory. `foreman init --local` keeps a project-local
  `foreman.config.json`; local config overrides the global default.

## [1.6.1] - 2026-11-29

### Fixed

- `leaderMode: dim` no longer passes the unsupported `--effort` flag to
  `dim exec`. DimAgent 0.5.x has no reasoning-effort CLI option, so the leader
  now runs with the model's default effort instead of failing every turn and
  falling back to the rule reply.

## [1.6.0] - 2026-11-29

### Added

- Task creation is idempotent via `--idempotency-key` and
  `idempotencyKey` on `POST /api/tasks`; duplicate submissions return the
  existing task instead of enqueueing a second worker.
- `/api/health` now includes the package/schema version, master binding, and
  readiness fields.
- `/api/metrics` exposes Prometheus-compatible `foreman_*` gauges and counters
  for task counts, worker health, idempotent replays, retries, contract
  failures, missing threads, queue/running age, uptime, and build identity.
- `foreman doctor --json` provides a machine-readable, secret-free diagnostic
  summary for support and CI.
- `docs/verification.md` records the automated/CI/real-T3 coverage matrix and
  explicit platform limits.
- CI now includes a Windows backend/CLI smoke job; the full POSIX-shell worker
  suite remains macOS/Linux.
- `npm run demo:resilience` proves idempotent intake, contract rejection, and
  restart recovery without requiring T3 or credentials.

### Fixed

- Minimum runtime is now Node.js **22.13**, the first release where
  `node:sqlite` is available without an experimental flag.
- Invalid adapters and leader modes now fail at config load instead of starting
  a control plane with silently degraded behavior.
- `foreman doctor` scopes T3/provider checks to the configured adapter and
  leader mode, and reports optional failures as warnings rather than fatal
  errors. Mock-mode first runs no longer fail because T3 is absent.
- Database migrations take a timestamped backup before upgrading an existing
  ledger and refuse to open a database written by a newer Foreman build.
- `foreman master test` waits for the T3 send and exits nonzero when delivery
  fails; notification failures are reported instead of silently queued.
- `foreman status` no longer creates a fresh `.foreman` ledger in an
  unconfigured directory; it explains how to initialize or pass `--cwd`.
- `foreman init --register` now uses an existing config instead of failing with
  "already exists".
- `foreman master create` uses the same creation path as the server, including
  the `t3` adapter/catalog preflight, binding checks, and project selection.
- The Foreman ACP provider honors `FOREMAN_CONFIG` and resolves a relative
  `dataDir`/access-token path against that config file, so a T3 `foreman`
  provider can target a project other than the package root.

## [1.5.4] - 2026-11-27

### Fixed

- `foreman init --help` and `foreman up --help` now print usage without
  creating a config, data directory, or control-plane process.
- Added `--cwd` for `init` and `up` so a target repository can be configured
  and started without changing the shell directory first.
- `foreman init --adapter t3` now discovers an available provider/model from
  the T3 catalog instead of assuming `dim` / `deepseek-v4.1-flash`; invalid
  explicit targets fail before a config is written, and the default leader is
  `rule` unless a specific leader is requested.
- `foreman init --adapter t3` now lists the enabled T3 worker providers/models,
  offers numbered provider/model selection in the interactive wizard, prints
  copyable override commands, defaults the project to the current directory,
  and registers the Foreman provider automatically (`--no-register` opts out).

## [1.5.2] - 2026-11-27

### Fixed

- `dima` leader turns now run with `--permission read-only` and explicitly
  forbid tool use. A model that tried `exec` could otherwise hit an
  interactive approval prompt in a non-interactive session, exit 3, and force
  the rule-report fallback.

## [1.5.1] - 2026-11-26

### Fixed

- Mock mode is now explicit in the state card (`ADAPTER: mock`), mock
  completions are labeled `🧪 MOCK`, and the leader is forbidden from claiming
  real `gh`/web/repository work while the mock adapter is active. The dashboard
  shows a mock warning and `foreman up` warns when no config file or a stale
  mock default project is present.
- The Foreman ACP provider no longer appends raw applied-action JSON to master
  replies by default; it is available only with `FOREMAN_ACP_SHOW_ACTIONS=1`.
- `--leader-effort` is now honored by `foreman up` and other commands that load
  config from flags; previously it was silently ignored outside `foreman init`.
- Dashboard model-routing rows reflow on narrow screens instead of clipping the
  effort selector; the header status line wraps on very narrow screens so mode,
  worker, and FC details are not cut off. Oversized API request bodies now return
  an explicit 413 instead of resetting the connection.
- Setup/FC defaults now prefer the configured provider's first advertised model
  when no leader model is pinned, instead of an arbitrary T3 cache entry.

## [1.5.0] - 2026-11-26

### Added

- **One-session interface**: the long-lived master thread is the primary
  product surface. It receives all completions and can answer task details
  without opening worker threads.
- Master **task and conversation lookup** for details that are not in the state
  card. The leader can request a bounded SQLite lookup (task brief, result,
  error, contract, and recent events, or `chat:` history), then answer in the
  same conversation.
- Explicit `tsk_...` references in a master message preload that task's ledger
  detail, so ID-based questions do not require a second round trip.
- T3-backed leader sessions are reused per master/provider/model instead of
  creating a new internal “Foreman leader turn” thread on every message.
- Dashboard first-run panel when no master is bound: checks T3, shows the
  default FC/project, and can create and bind the master via
  `POST /api/master/create` or fall back to the CLI command.
- Dashboard interaction pass: master chat is first on narrow windows, model
  routing/results/errors collapse, tasks can be filtered and sent to the master
  with one click, and the bound session id is copyable.
- Dashboard copy and task cards now center the master session; execution thread
  links were removed from notifications and de-emphasized in the board.
- Dashboard **Data** panel for previewing and deleting old terminal task
  records with an explicit retention window and confirmation.
- Dashboard task board defaults to active work plus the 20 most recent terminal
  tasks, with an explicit **全部历史** toggle.
- Automatic T3 thread reconciliation on daemon boot and every 15 minutes:
  missing terminal thread references are cleared, and missing active threads
  are marked `lost` instead of silently starting a duplicate worker.
- Verified retry for blocked tasks with expired leases: a deleted or terminal
  T3 thread can be retried safely; a live thread is still refused.
- Clear product boundary: T3 native Workflows own deterministic pipelines,
  schedules, webhooks, and approvals; Foreman owns the dynamic task queue.
  Dashboard adds a read-only T3 Workflows status check instead of rebuilding
  the workflow engine.
- npm update checks on daemon boot and every six hours, an **update** status pill
  in the dashboard, and a **数据 → 检查更新** action. `foreman update --check`
  and guarded `--apply` refuse to replace active work or a source checkout.
- Immutable per-task target plans with provider/model, actual reasoning
  option/value, source, and catalog revision. Local daemons and worker
  assignments use the control plane's plan rather than re-resolving a
  possibly different T3 cache.
- Typed `modelTiers` configuration with per-tier provider/model/effort targets;
  legacy bare tier fields remain supported.
- Catalog provenance (`source`, `revision`, `observedAt`, `stale`) in state,
  `/api/model-routes`, `foreman models`, and the dashboard. ETags change when
  the T3 cache changes.
- Non-retryable T3 auth/model error classification; auth failures block the
  task instead of consuming retries.
- Dashboard **Model routing** panel with provider/model/effort validation
  against the T3 catalog snapshot, per-category editing, “use current Run for
  all”, and a read-only catalog-aware route summary.
- Dashboard shows catalog provenance/age, actual reasoning option values,
  per-model effort choices, actionable repair suggestions for invalid routes,
  and keeps Save disabled until the route table is dirty.
- `/api/model-routes` API for reading, validating, and updating the current
  master's routing policy.
- Model catalog preflight warnings for custom registrations and unavailable
  targets before a T3 task starts.
- Failed tasks that never got a thread are re-planned against the current
  routes on retry, instead of preserving a stale provider/model.
- Provider/model resolution, reasoning option ids, and effort values are
  catalog-driven. A bare model slug is accepted only when one advertised
  provider owns it, or when a preferred provider is known to advertise it.
- The same preflight runs before local dispatch, worker claim, retry, and the
  T3 adapter call, so an old invalid queued task cannot start a thread just
  because it bypassed the dashboard.

- User-directed worker model routes (`workerModelRoutes` / `set_model_routes`)
  keyed by `default`, `light`, `standard`, `deep`, and `coding`, with a
  `modelOverride` escape hatch for one-off requests.
- The leader prompt now includes the current master's full FC identity
  (`provider::model`, effort, routes), and the state card uses the calling
  master rather than always the primary master.

### Fixed

- The release script now uses npm's browser/security-key 2FA flow by default.
  OTP is an explicit fallback (`--auth otp` / `--otp` / `NPM_OTP`) instead of
  the default stdin prompt; staged releases are discovered through
  `npm stage list` and approved with the same auth mode.
- Provider and model are kept together when routing work. A bare model slug is
  resolved against the current master or a route instead of silently falling
  back to an unrelated provider.
- Model namespace prefixes such as `dimcode-api-oauth` are rejected as provider
  instance ids before T3 starts.
- Removed provider-name and model-name switches from the reasoning path. The
  option id and supported values come from each model's T3 descriptor; the
  `t3ReasoningOption` value is only a fallback when no catalog is readable.
- Setup no longer invents provider-specific strong/coding model names. Tier
  defaults now fall back to the selected worker model, while per-category
  routes are the explicit way to use a different provider/model.
- Project identity is persisted as a canonical `project_key` (registered
  project id or real path), and native-lineage checks compare canonical paths.

## [1.2.1] - 2026-11-25

### Fixed

- Dima `deepseek-v4.1-flash` advertises its real reasoning choices
  (`none`, `high`, `max`) instead of generic T3 effort labels.
- Foreman FC effort options are derived from the selected provider/model
  capabilities instead of always exposing the global effort vocabulary.
- Foreman advertises per-model reasoning-effort metadata in ACP so T3 updates
  the effort picker when switching FC models.
- Restarting T3 refreshes the provider/model option descriptors.

## [1.2.0] - 2026-11-25

### Added

- `leaderModel` and `leaderEffort` are passed to the legacy `dim exec` leader
  backend; `foreman init --leader-model/--leader-effort` and `foreman models`
  expose the master/leader policy separately from worker tiers.
- T3 FC model/effort selection: the Foreman ACP provider advertises configured
  provider/model choices and effort options; each master thread can choose its
  own leader provider, model, and effort at creation time.
- `leaderProvider` / `leaderChoices` and a native `dima` leader backend.
- FC selection is persisted per T3 master thread, per-master turn queues avoid
  cross-master blocking, task notifications route to the creating master, and
  fallback replies are visibly marked.
- Per-task `provider` selection through CLI `--provider`, `POST /api/tasks`,
  task cards, and leader `add_task` actions. Reasoning option ids are selected
  per provider (`thought_level`, `effort`, `reasoningEffort`), including when a
  task overrides the default provider.
- `forceModel` / `forceProvider` hard locks for deployments that require every
  worker thread to use one model/provider.
- T3 provider registration for the Rust DimAgent alpha (`dima`) and a dedicated
  guide (`docs/dima.md`).

### Notes

- `t3Provider` remains the default worker provider; per-task provider overrides
  are used by the T3 adapter and native lineage.
- The T3 master thread's model selector does not control the Foreman leader;
  configure `leaderModel` / `leaderEffort` in Foreman.
- `forceModel` / `forceProvider` intentionally ignore explicit task overrides.

## [1.1.0] - 2026-11-25

### Added

- Rust DimAgent alpha (`dima`) integration through `dima acp`.
- `npm run t3:register-dima` writes the **DimAgent Rust (dima)** T3 provider.
- `docs/dima.md` covers TUI vs ACP, model catalog refresh, permissions, and
  switching Foreman from `dim` to `dima`.

### Notes

- The TUI (`dima`) and ACP gateway (`dima acp`) use the same harness; T3 launches
  the ACP gateway.
- Dima's model catalog and authentication are separate from the old `dim` CLI.
  Refresh models and set explicit `modelFast` / `modelStrong` / `modelCoding`
  before switching Foreman to `dima`.

## [1.0.0] - 2026-11-25

### Added

- Design rationale (`DESIGN.md`), command reference (`docs/commands.md`), and
  a macOS CI job.
- `foreman models` for the effective model catalog.
- SQLite schema versioning and additive migrations (`PRAGMA user_version`).
- One-command release flow with bumpp and npm publishing.

### Changed

- Read-only research lookups use the fast model; only actual code edits use the
  coding/Opus tier.
- README/Quickstart now lead with npm installation and the T3 dependency matrix.

### Known limits

- T3 completion is still polled; MCP events/webhooks are future work.
- The T3 provider/model catalog is explicit config, not auto-discovered.
- One control plane per SQLite ledger; no HA.
- Worker transport is HTTP; TLS is external.

## [0.1.3] - 2026-11-25

### Added

- `npm run release` one-command release flow with a bumpp version prompt.

### Fixed

- Simple read-only research with API URLs or "代码搜索" in its brief is now
  `standard` (fast model) instead of `coding` (Opus). Only tasks with an actual
  edit intent select the coding model.

## [0.1.2] - 2026-11-25

### Fixed

- Pass the leader prompt to `dim exec` over stdin instead of argv. Large
  structured prompts can otherwise be rejected as an unknown argument.

## [0.1.1] - 2026-11-25

### Changed

- Publish the CLI as `foreman-ops` on npm.
- Lead the README/Quickstart with the npm install path and spell out the
  Node/T3/provider dependency matrix.
- Replace the dashboard's dark gradient/pill/left-border theme with the light
  editorial ledger UI.
- Refresh dashboard and social-preview screenshots.
- Make setup helper output use the installed `foreman` command.

## [0.1.0] - 2026-11-25

### Added

- Durable SQLite task ledger, leases, heartbeats, retries, and restart reattach.
- `mock` and `t3` adapters; T3 ACP provider bridge.
- Rule, DimAgent, Claude, and Codex leader backends.
- `foreman init` interactive/non-interactive setup wizard.
- Completion contracts: token, artifact, artifact marker, and git diff.
- Dashboard, REST API, ETag polling, bearer auth, and allowed project roots.
- Project registry and per-task model / reasoning-effort selection.
- Worker mode with per-worker tokens, project filters, attempt fencing,
  worker-side contract evidence, drain/resume/revoke, and launchd service.
- Native T3 lineage: Foreman master -> T3 child thread via MCP `delegate_task`.
- Documentation set, recipes, dashboard screenshot, CI, and community files.

### Known limits

- One control plane per SQLite ledger; no HA.
- Worker transport is HTTP; terminate TLS externally.
- T3 completion is polled; MCP events/webhooks are future work.
- No token/cost budget enforcement yet.
