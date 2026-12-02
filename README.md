<p align="center">
  <img src="docs/assets/logo.svg" alt="Foreman — control plane for coding-agent fleets" width="520">
</p>

**One long-lived session for your whole coding-agent fleet.**

[English](README.md) · [简体中文](README.zh-CN.md)

[![CI](https://github.com/Simon-He95/foreman/actions/workflows/ci.yml/badge.svg)](https://github.com/Simon-He95/foreman/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/foreman-ops.svg)](https://www.npmjs.com/package/foreman-ops)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](package.json)
[![Status: 1.9](https://img.shields.io/badge/status-1.9-2f6b4f.svg)](#status)

You talk to one Foreman session. It dispatches work to as many worker threads
as the task needs, watches the whole history, receives every completion, and
answers “what happened?” from a SQLite ledger — not from model memory. The
worker threads are execution details; you do not have to visit them.

This is not a better multi-agent orchestration engine. It is the **one-session
operations layer** around T3's existing delegation and workflow primitives.

![Foreman dashboard](docs/assets/dashboard-live.png)

## What feels different in 1.9

Foreman 1.9 is answer-first, not receipt-first:

- **Ask, don't dispatch** — greetings and current time/date are answered directly.
  They do not create a task or a review thread.
- **One start, one answer** — a task gets a start receipt and then a
  conclusion-first delivery report. When delivery reporting is active, the
  terminal status receipt is suppressed instead of competing with the answer.
- **Review only where it pays** — code, artifact/diff work, high-risk
  operations, and explicit `--review` requests get an independent acceptance
  pass. Simple lookups, messages, and Q&A do not. Review is an internal/admin
  thread; users see the verdict and evidence in the report, not raw JSON.
- **Every report carries proof** — conclusion, evidence, artifacts, review
  verdict, reused/run/skipped check counts, and the next step.

Foreman is the missing operations layer between you and a coding-agent UI:

- **One session** — a long-lived master thread is the only interface. It takes
  new requests, keeps the queue moving, and summarizes the whole fleet in one
  conversation.
- **A cheaper main Run is viable** — the master is a dispatcher and task
  compiler, not a worker. Workspace, routing, contracts, and review are
  deterministic control-plane work; use a strong worker where depth is needed.
  See [the Main Run contract](docs/main-run.md).
- **All details are queryable from the master** — completed work, failures,
  artifacts, and event trails live in the ledger. The master looks up details on
  demand; users do not need to open each task thread.
- **First-run binding** — when no master is bound, the dashboard checks T3 and
  can create/bind the master in one click instead of making you wire it by hand.
- **Durable ledger** — tasks, leases, attempts, events, inbox, chat. Restarting
  the process does not forget what was running.
- **Idempotent task creation** — `--idempotency-key` (or `idempotencyKey` on
  `POST /api/tasks`) makes retries/double-clicks return the existing task.
- **Leases, not guesses** — a silent worker is not a completed worker. Missing
  T3 threads are reconciled and marked `lost` rather than silently restarted;
  terminal history is kept unless explicitly pruned.
- **Push completions** — terminal states land in an inbox and wake the leader;
  you get one start message and one conclusion-first delivery report, not a
  terminal status receipt plus a thread to babysit.
- **Truthful dispatch** — confirmed task ids are shown; a prose “dispatched”
  claim without an `add_task` confirmation is surfaced as a warning. Recurring
  checks are registered as durable watches, not long-lived worker loops.
- **Update awareness** — checks npm every six hours and surfaces a safe,
  task-aware update path; no silent hot replacement of running work.
- **Delivery, not just completion** — when a task finishes, Foreman returns a
  conclusion-first report in the main conversation, including evidence and
  review state; the terminal receipt is folded into that report rather than
  becoming a competing status message. The user does not have to ask a second
  time. See [delivery](docs/delivery.md).
- **One answer** — counts and status come from the same SQLite ledger; the CLI
  and dashboard use the full state card, while the leader gets a compact,
  budgeted version.
- **Proof of work** — optional completion contracts: a token, a non-empty
  artifact, an artifact marker, or a git diff.
- **Workspace isolation** — code tasks use isolated worktrees; uncommitted
  changes are snapshotted without touching your checkout; read-only tasks stay
  visible in the main checkout. See [workspace isolation](docs/workspaces.md).
- **Verified delivery** — risk-bearing T3 tasks (code changes, artifacts/diffs,
  high-risk operations, or explicit `--review`) get an independent acceptance
  review by default. Simple issue creation, messages, read-only lookups, and
  Q&A skip it; an external action is not promoted to review just because
  workspace isolation created a worktree for it. Acceptance criteria alone do
  not create a second thread. A pass becomes `done`; a fail or subjective
  outcome becomes one `blocked` task with a summary and findings. Review
  threads are internal/admin views and are not linked from user notifications;
  the delivery report contains the verdict and evidence. See
  [the review gate](docs/review-gate.md).
- **Durable watches** — periodic checks are SQLite-backed watches that create
  fresh one-shot tasks, never a worker that sleeps for 24 hours. Create, change
  cadence (10m → 20m), pause, resume, or cancel in one master sentence; the
  `foreman watch` CLI is optional administration. See
  [watches](docs/watches.md).
- **A delivery report, not a thread archaeology exercise** — the master receives
  a compact result, acceptance verdict, workspace, and review evidence; full
  review detail stays queryable in the ledger. The complete path from request to
  notification is in [the delivery flow](docs/delivery-flow.md).
- **Review without duplicate QA** — the reviewer maps user acceptance, project
  policy (`AGENTS.md`), and test gates into one criterion map. Fresh focused
  evidence is reused, and the full suite is not re-run by default. See
  [acceptance deduplication](docs/review-gate.md#acceptance-precedence-and-deduplication).
- **Optional T3 lineage** — child threads can show up in T3's Lineage view for
  debugging, but the one-session experience does not depend on navigating them.

## What it is, and what it is not

Foreman is not another agent runtime. [T3 Code](https://t3.codes) is the
execution layer and worker UI; a T3 ACP provider (DimAgent, Codex, Claude, or a
compatible provider) supplies the model and tools. Foreman supplies the
control plane: queueing, leases, retries, recovery, contracts, and status.

It is also **not a workflow engine**. T3's native Workflows own deterministic
pipelines, schedules, webhooks, and approval steps; Foreman owns the dynamic,
ad-hoc queue: “this new request now, these three in parallel, route the hard one
to the strong model, tell me what failed.” The two should compose, not
duplicate.

### T3 native vs. Foreman

T3 Code already provides the execution substrate:

- **Threads and runs** with provider/model selection, approvals, diffs, and worktrees.
- **Native delegation**: `delegate_task` can create a child thread with lineage while the
  parent run is active.
- **Native Workflows**: deterministic TypeScript pipelines with schedules, webhooks,
  approvals, checkpointed steps, retries, and concurrency pools. Depending on the
  T3 build they may be lab-gated; enable them in Settings → Labs → Workflows.
- **Thread UI and mobile access** for inspecting and driving individual workers.

Foreman deliberately does **not** rebuild those primitives. It adds the operations layer
for work that arrives continuously and does not fit a fixed pipeline:

| Question | T3 native | Foreman |
| --- | --- | --- |
| How do I spawn an agent? | Start a thread or `delegate_task` inside a parent run | Same T3 execution, behind a durable queue with priorities |
| How do I run a known multi-step pipeline? | Native Workflows | Defers to T3 Workflows; not a workflow engine |
| How do I check a PR every ten minutes? | Native Workflows (if enabled) | `create_watch` → one-shot task per tick, with normal receipts |
| Where do I see one fleet-wide conversation? | Each thread has its own conversation | One long-lived master session is the interface |
| Where is an earlier discussion? | Read that thread's history | Ask the master; it can search the durable SQLite chat history |
| Where do I track ad-hoc work over time? | Thread list and run state | SQLite ledger: queued/running/blocked/done/failed/lost, attempts, leases |
| What happens after a crash or silence? | T3 thread state remains | Heartbeats, leases, retries, lost detection, thread reconciliation, reattach |
| How do I ask “what exactly happened in task X?” | Open the child thread and read it | Ask the master; it performs a bounded ledger lookup and answers in the same session |
| How do I choose models for a batch of work? | Per-thread model selection | Central routes by difficulty/category, with explicit per-task overrides |
| How do I know the worker actually finished? | Inspect the thread/run | Optional completion contracts: token, artifact, artifact marker, or git diff |
| How do I know it delivered the right thing? | Read the diff/thread and judge | Independent acceptance review with `pass` / `fail` / `needs_human`, plus the evidence trail |
| What is the UI? | The thread/worker UI | The master session; the dashboard is a secondary ops surface, and worker threads are debug details |

**Division of labor**

- Deterministic, repeated, webhook/schedule/approval pipelines → **T3 Workflows**.
- A local periodic check against the same project → **Foreman watch**.
- A single in-conversation child-agent step → **T3 `delegate_task`**.
- A stream of ad-hoc requests that needs one durable conversation, priority, routing,
  recovery, and “what happened?” answers → **Foreman**.

Use T3 directly when one thread and one task are enough, or when the work is a
fixed pipeline. Use Foreman when the work is a moving queue and the user should
not have to manage the thread list.

**Design rules**

1. **The master session is the product.** One long-lived conversation is the user
   interface; child threads are execution details and never required navigation.
2. **The ledger is the truth.** Status, results, failures, and details are read from
   SQLite, not model memory or a reconstructed thread list.
3. **Lookup beats opening threads.** When the state card is only a summary, the master
   asks the ledger for a bounded task record or a `chat:` conversation search and answers
   in the same conversation.
4. **Dynamic work is queued; deterministic work is delegated.** Foreman owns priority,
   leases, retries, recovery, and routing. T3 owns the agent runtime and native workflows.
5. **Contracts are evidence, not proof.** A completion can require a token, artifact,
   or diff; the verified-delivery gate adds independent semantic acceptance on top.
6. **T3 lineage is optional.** It is a debugging view, not the one-session UX.

This is why Foreman is neither “another orchestration layer” nor a T3 replacement. It is
the missing **one-session operations layer** between a person and an agent fleet. The
one-page positioning and the three operational promises are in
[docs/why-foreman.md](docs/why-foreman.md); full rationale, module map, and non-goals:
[DESIGN.md](DESIGN.md).

### Why one session

One long-lived conversation is the product, not a chat veneer over a thread
list. The master has a durable view of every active and recent task, receives
completion/failure notifications, and can ask the ledger for a specific task's
brief, result, error, and event trail. That lookup happens inside the same
conversation, so there is one place to ask and one place to answer. Opening a
worker thread is a debugging escape hatch, not a required workflow.

Illustrative exchange:

```text
you:    Dispatch these three directions; use the strong model for the hard one.
master: Queued A (standard), B (standard), and C (deep). C is on the strong model.

you:    Why did the second one fail? What did it actually do?
master: I’ll check the ledger. It hit a test timeout after locating X, changing Y,
        and getting stuck at Z. Retry on the current route, or show the full event trail?
```

No second chat window, no thread list, no “please open the child thread”.

Durability lives in the session and the ledger, not in a model's context window.
Each turn gets the current state card plus recent conversation; older task or chat
detail is retrieved on demand. T3-backed leaders also reuse one internal leader
thread instead of starting a fresh thread per turn.

```text
you ── one master session ──> Foreman leader (rule | claude | codex | dim)
                                  │  ▲
                                  │  └── task detail lookup (SQLite)
                       SQLite: tasks / events / inbox / chat
                                  │
                       daemon: claim → lease → poll → retry → reattach
                                  │
                       adapter: mock | t3
                                  │
                    T3 Code → worker threads → Claude / Codex / Dim / ACP
                                  └── execution detail, not the user interface

deterministic / scheduled / approval pipelines ──> T3 native Workflows
                                  (Foreman does not duplicate this engine)
```

T3 can run without Foreman. Foreman can run without T3 in `mock` mode. Together
they give an agent fleet a durable, inspectable memory and a single source of
truth. Design rationale, non-goals, and the module map live in
[DESIGN.md](DESIGN.md).

## Choose a path

| Goal | Needs | First-run time | Start |
| --- | --- | --- | --- |
| See the ledger and dashboard | Node.js >= 22.13 | ~2 min | `npm install -g foreman-ops` then `foreman demo --duration 20` |
| Run a mock control plane | Node.js >= 22.13 | ~3 min | `foreman init --yes --adapter mock` then `foreman up` |
| Run real coding agents | Node.js + T3 Code + an authenticated ACP provider | 10–20 min | [T3 setup](#use-with-t3-code) |
| Chat with Foreman inside T3 | the real path + a registered provider | +5 min | `foreman master create` |

Foreman does **not** bundle T3 Code and does **not** include a model provider.
T3 is the execution layer and worker UI; a provider such as DimAgent, Codex, or
Claude supplies the model and tools. There is no one-click desktop installer
yet. The CLI is published as **`foreman-ops`** on npm:

```bash
npm install -g foreman-ops
```

Source checkout remains available for contributors and the latest unreleased
changes.

| Dependency | Required for | Notes |
| --- | --- | --- |
| Node.js >= 22.13 | everything | uses `node:sqlite` |
| T3 Code 0.1.x | real agents, T3 master | separate app/server; tested with `0.1.11` |
| ACP provider + auth | real agents | DimAgent is the reference path; Codex/Claude work through T3 |
| Git project directory | real agents | native lineage needs the master and task in the same T3 project |
| macOS / Linux / Windows | tested platforms | full CI suite on macOS/Linux; Windows has a backend/CLI smoke job; launchd service is macOS-only |
| Ports `3773` / `3777` | T3 / Foreman dashboard | change them if occupied |

If you do not install T3, you can still run the mock demo and the dashboard.
Mock tasks exercise the queue, leases, retries, notifications, and UI; they do
not edit your code or run a model.

## Quickstart

Requirements: Node.js **>= 22.13**. T3 Code is only needed for real worker
threads; the demo and mock control plane use a local adapter.

### 1. Install the CLI

From npm:

```bash
npm install -g foreman-ops
foreman --help
```

Contributors can run the current `main` from source:

```bash
git clone https://github.com/Simon-He95/foreman.git
cd foreman
npm install
npm test
npm install -g .
```

### 2. Try the mock demo (no model needed)

```bash
foreman demo --duration 20
```

From a source checkout, `npm run demo -- --duration 20` is equivalent.

This starts a control plane, dispatches mock tasks, wakes the leader on
completion, and prints the briefing. The demo is intentionally isolated from
your normal data directory. It does not need T3 or a model, and it does not edit
your project.

### 3. Run the wizard

```bash
foreman init
```

The wizard writes the global `~/.foreman.config.json` with mode `0600` by
default (`--local` writes `foreman.config.json` in the current project). It
defaults to the **T3 adapter** and the current directory; pass `--adapter mock`
only for a no-T3 trial. It configures:

- project directory and allowed roots
- T3 worker provider/model (or the mock adapter for trials)
- leader (`rule`, `dim`, `claude`, or `codex`)
- worker provider/model and fast / strong / coding model tiers
- data directory and dashboard port
- optional T3 provider registration

For scripts and CI:

```bash
foreman init --yes --adapter mock
```

### 4. Start the control plane

```bash
foreman up
# dashboard: http://127.0.0.1:3777
```

Add work from another terminal:

```bash
foreman add "Fix the flaky login test" \
  --brief "Find the race and add a regression test" \
  --priority 80

foreman status
foreman ask "What is running, what is queued, and what is blocking?"
```

## Use with T3 Code

T3 Code is a **separate dependency**: install/start it yourself, add the project,
and authenticate at least one ACP provider. Foreman can run in front of it and
keep the operational state outside the model context. The provider registration
below requires a T3 restart before the **Foreman (control plane)** provider
appears.

```bash
# 1. Verify, start T3, and add your project
npx t3@latest --version
npx t3@latest serve --no-browser --port 3773
npx t3@latest project add /path/to/your/repo

# 2. Authenticate your ACP provider in T3, then configure + register Foreman
foreman init

# From a source checkout, npm run t3:register-foreman does the registration.
# For the DimAgent worker, the source-only helper is: npm run t3:register-dim

# 3. Restart T3 so the new provider appears, then start Foreman
foreman up

# 4. Create the T3 master thread that receives notifications
foreman master create --title "Foreman"
```

If no master is bound, the dashboard also shows a **first-run panel** that checks
T3, shows the default FC/project, and can create and bind the master in one click.

![First-run master binding](docs/assets/first-run.png)

Then create a T3 thread with provider **Foreman (control plane)** and talk to
it normally. This is the normal one-session path: the master reads state,
creates/cancels/retries tasks, receives completions, and answers task details
from the ledger. Work happens in worker threads, but you do not need to open
them. The dashboard/CLI remain available as ops fallbacks, not the primary UX.

If you already have a master thread:

```bash
foreman master set mcp:<thread-id>
foreman master show
foreman master test
```

Native lineage requires the master and the task to share the same T3 project.
A master in a different project, or a non-Foreman thread, falls back to a
top-level worker thread. See [Native lineage](docs/native-lineage.md). The Rust
DimAgent alpha can be registered as the `dima` provider; see
[DimAgent Rust](docs/dima.md).

## Daily operation

Normal use needs **two long-running processes**, started in this order:

1. **T3 Code** — desktop app, or `npx t3@latest serve --no-browser --port 3773`.
   Keep it running; worker threads live inside T3.
2. **Foreman** — after one global `foreman init`, run it from any directory:

   ```bash
   foreman up
   ```

   Use `foreman init --local` when this repository needs a config that differs
   from the global default; `foreman up --cwd /path/to/your/repo` selects a
   specific config directory.

   `foreman up` is a blocking process. It runs the daemon, leader loop, API, and
   dashboard, so keep that terminal open (or use tmux / `foreman service`).

Then choose one interface:

- **T3 master** — open the bound thread (`foreman master show`) and chat there.
  Create it once with `foreman master create --title "Foreman"`; the provider is
  **Foreman (control plane)**.
- **Dashboard / CLI** — open `http://127.0.0.1:3777` or run
  `foreman add ...` / `foreman status` from another terminal.

The dashboard is optional. If you close the `foreman up` process, queued and
running tasks stop progressing; restarting `foreman up` reattaches by thread id.
If you close T3, its worker threads disappear. Foreman reconciles thread
references automatically, marks affected running tasks `lost`, and does not
silently start replacement workers. For unattended 24/7 operation on macOS,
use `foreman service` and keep T3 running as a service/app as well.

Do not run two `foreman up` processes against the same data directory; the pid
lock will reject the second one.

## Core concepts

One leader reads a durable SQLite ledger; tasks get leases and attempts; terminal
states wake the leader through an inbox; optional contracts add evidence. Native
lineage is the T3 path for a task, not a second runtime. See
[docs/concepts.md](docs/concepts.md) and [DESIGN.md](DESIGN.md).

## Commands

The common commands are `init`, `up`, `add`, `status`, `ask`, and `master`.
Full command/flag reference: [docs/commands.md](docs/commands.md).

## Verified delivery

Real T3 tasks get an independent acceptance review by default. The reviewer
gets the brief, `--accept` criteria, worker result, and worker worktree, then
returns `pass`, `fail`, or `needs_human`. A pass completes the parent; the other
two leave one blocked task with a concise finding summary. Review children are
hidden from the user task list and remain in the ledger for audit. Review maps
user acceptance, project policy, and test gates into one criterion map; fresh
targeted evidence is reused and the full suite is not rerun by default.

```bash
foreman add "Fix the flaky login test" \
  --brief "Find the race and add a regression test" \
  --accept "the flaky test passes 20 runs; no unrelated files change"
```

Use `--no-review` for trivial work, `--review` to force a mock/trial review, or
set `reviewMode` to `off`, `auto` (default; risk-bearing T3 tasks), or `always`. The reviewer
can be pinned with `reviewProvider` / `reviewModel` / `reviewEffort`. See
[the verified delivery gate](docs/review-gate.md).

## Models and effort

The leader chooses a tier: simple lookup and ordinary work use the fast model,
deep research uses the strong model, and only actual code edits use the coding
model. Override it on any task:

```bash
foreman add "Audit the payment callback" \
  --brief "Focus on concurrency and idempotency" \
  --model dimcode-api-oauth/gpt-6.2-astra \
  --effort max
```

The **leader** has an independent `leaderMode` / `leaderProvider` /
`leaderModel` / `leaderEffort`; worker threads use `t3Provider`, `t3Model`, and
the fast/strong/coding tiers. In the FC, you can also assign provider/models by
task category: “research with X, fixes with Y, default with Z.” Foreman persists
those routes per master (`workerModelRoutes`) and shows the current FC identity
and route table to the leader. Routes are provider-qualified; a one-off request
uses `modelOverride`. The optional `forceModel` / `forceProvider` locks remain
available when a deployment truly needs a fixed fleet. Provider/model identity
and reasoning option ids are resolved from the T3 catalog; a bare model slug
claimed by multiple providers is rejected instead of guessed from its string.

The control plane stores each task's resolved target plan (provider/model,
actual reasoning option/value, source, and catalog revision) and passes it to
workers, so a worker with a different T3 cache cannot silently choose another
model. Typed `modelTiers` can assign a different provider/model to each tier.

When you create a **Foreman (control plane)** thread in T3, its model picker
lists configured FC provider/model choices and its effort picker sets the
leader effort for that thread. `leaderChoices` can add explicit provider/model
choices; otherwise Foreman discovers models from the enabled T3 provider
caches. The choice is persisted per T3 thread and reused on resume; turns are
queued per master, and task notifications return to the master that created
them. Check the effective values and choices with `foreman models` and
`foreman master show`. See
[Models and effort](docs/models-and-effort.md). The dashboard also has a
**Model routing** panel: it shows the current Run's provider/model/effort and
project, validates routes against the T3 catalog snapshot, lets you assign
`default` / `light` / `standard` / `deep` / `coding` targets, and has a
one-click “use current Run for all” action. Invalid targets are surfaced before
a task starts. Restart T3 after adding a provider/model so its cache refreshes.

## Documentation

- [Docs index](docs/README.md)
- [Quickstart](docs/quickstart.md)
- [Concepts](docs/concepts.md)
- [Main Run](docs/main-run.md)
- [Delivery flow](docs/delivery-flow.md)
- [Verified delivery gate](docs/review-gate.md)
- [Workspace isolation](docs/workspaces.md)
- [Configuration](docs/configuration.md)
- [Native lineage](docs/native-lineage.md)
- [Models and effort](docs/models-and-effort.md)
- [Workers](docs/workers.md)
- [Security](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- Recipes: [research](docs/recipes/research.md) ·
  [code fix](docs/recipes/code-fix.md) ·
  [review](docs/recipes/review.md) ·
  [current info](docs/recipes/current-info.md)

## Security

Foreman is local-first and privileged: it can start agents that edit code and
use the network.

- Keep `allowedProjectRoots` narrow.
- Do not expose the dashboard without TLS and a bearer token.
- Use per-worker tokens for remote workers; revoke them when done.
- Never commit `foreman.config.json`, tokens, or data directories.
- Treat leader actions as code execution. Review unattended/destructive paths.

See [SECURITY.md](SECURITY.md) and [docs/security.md](docs/security.md).

## Status

Foreman is **1.9.x**. The ledger, leases, retries, completion contracts,
risk-scoped verification, delivery reports, direct answers, durable watches,
mock/T3 adapters, dashboard, worker mode, native lineage path, schema
migrations, Linux/macOS CI, and a Windows smoke job are implemented and covered
by the test suite (`npm test`). The real T3 + DimAgent path was exercised
end-to-end against T3 `0.1.11`; see [docs/verification.md](docs/verification.md).

Known limits and the roadmap are tracked in
[docs/README.md](docs/README.md#status-and-limits) and
[issues](https://github.com/Simon-He95/foreman/issues). Release notes live in
[CHANGELOG.md](CHANGELOG.md). In particular:

- one control plane per SQLite ledger; no HA yet
- worker transport is HTTP; bring your own TLS
- no budget enforcement yet
- T3 completion is polled each tick; MCP events/webhooks are next
- tier targets are explicit config (`modelTiers` or legacy tier fields); model identity is resolved against the T3 catalog snapshot
- the catalog is cache-backed, not a live capability/auth RPC; auth failures are blocked as non-retryable
- master notifications are user-role messages in T3, not OS notifications

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md)
and run `npm test` before opening a PR.

## License

[MIT](LICENSE) © 2026 Simon He
