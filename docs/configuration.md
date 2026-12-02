# Configuration

Foreman resolves configuration in this order:

1. `FOREMAN_CONFIG` or an explicit config path
2. `foreman.config.json` in the current directory
3. `~/.foreman.config.json` as the global default
4. built-in defaults

Environment variables and CLI flags override file values. Relative paths in a
config (`dataDir`, `projectPath`, `t3Project`) resolve relative to that config
file's directory. `foreman init` writes the global config by default; use
`--local` for a project-local file. `--cwd` selects a specific config directory
and disables the global fallback. `FOREMAN_GLOBAL_CONFIG` can point the global
default at another path (useful for tests or multiple user profiles). The ACP
wrapper also honors `FOREMAN_CONFIG` and resolves relative paths against that
file.

Start with:

```bash
cp foreman.config.example.json foreman.config.json
# or
foreman init
```

## Core

| key | env | meaning |
|---|---|---|
| `dataDir` | `FOREMAN_DATA_DIR` | SQLite, pid, logs, master metadata |
| `projectPath` | `FOREMAN_PROJECT` | default project for new tasks |
| `allowedProjectRoots` | `FOREMAN_ALLOWED_ROOTS` | roots a task may use |
| `adapter` | `FOREMAN_ADAPTER` | `mock` or `t3` (init defaults to `t3`) |
| `executionMode` | `FOREMAN_EXECUTION_MODE` | `local` or `worker` |
| `concurrency` | `FOREMAN_CONCURRENCY` | daemon task concurrency |
| `maxAttempts` | `FOREMAN_MAX_ATTEMPTS` | retry budget |
| `port` / `host` | `FOREMAN_PORT` / `FOREMAN_HOST` | dashboard bind |
| `authToken` | `FOREMAN_TOKEN` | dashboard/API bearer token |
| `leaderMode` | `FOREMAN_LEADER` | default leader backend: `rule`, `dim`, `dima`, `codex`, `claude` |
| `leaderProvider` | `FOREMAN_LEADER_PROVIDER` | FC provider id; defaults from `leaderMode` (`claude` → `claudeAgent`) |
| `leaderModel` | `FOREMAN_LEADER_MODEL` | default FC model |
| `leaderEffort` | `FOREMAN_LEADER_EFFORT` | default FC effort; passed to Codex/dima/T3 leaders, ignored by the `dim` CLI because it has no effort flag |
| `leaderChoices` | `FOREMAN_LEADER_CHOICES` | optional explicit FC choices: `{provider, model, label}`; merged with T3 discovery |
| `leaderTickMs` | `FOREMAN_LEADER_TICK_MS` | automatic wake/report polling interval; default `5000`ms |
| `leaderTimeoutMs` | `FOREMAN_LEADER_TIMEOUT_MS` | per-turn leader backend timeout; default `120000`; a timeout falls back to a rule report, not a fake dispatch |
| `promptBudgetChars` | `FOREMAN_PROMPT_BUDGET_CHARS` | leader prompt character budget; default `16000`; optional lookup/events/chat are dropped or clipped first, never the user request |
| `reviewMode` | `FOREMAN_REVIEW_MODE` | `off`, `auto` (default; risk-bearing T3 tasks), or `always` |
| `reviewProvider` / `reviewModel` / `reviewEffort` | `FOREMAN_REVIEW_PROVIDER` / `FOREMAN_REVIEW_MODEL` / `FOREMAN_REVIEW_EFFORT` | optional independent reviewer target; defaults to the worker target |
| `notifyDetail` | `FOREMAN_NOTIFY_DETAIL` | `compact` (default) keeps the master receipt bounded; `full` includes the long result/summary. Full review JSON stays in the ledger in both cases |
| `deliveryReport` | `FOREMAN_DELIVERY_REPORT` | `true` (default) composes a conclusion-first report after task completion and suppresses the separate terminal status receipt; `false` falls back to raw task receipts. Requires the leader loop; `foreman daemon` and `--no-leader-loop` force raw receipts |

## T3

| key | env | meaning |
|---|---|---|
| `t3Bin` | `FOREMAN_T3_BIN` | T3 CLI path |
| `t3Project` | `FOREMAN_T3_PROJECT` | project to create worker threads in |
| `t3Provider` | `FOREMAN_T3_PROVIDER` | worker provider id, e.g. `dim`, `dima`, `codex`, `claudeAgent` |
| `t3Model` | `FOREMAN_T3_MODEL` | default worker model |
| `workspaceMode` | `FOREMAN_WORKSPACE_MODE` | `auto` (default), `always`, or `never`; controls main/worktree selection |
| `workspaceBase` | `FOREMAN_WORKSPACE_BASE` | base ref for a clean worktree; defaults to `HEAD` (or legacy `t3WorktreeBase`) |
| `t3Worktree` | `FOREMAN_T3_WORKTREE` | legacy alias: `true` → always, `false` → auto |
| `t3WorktreeBase` | `FOREMAN_T3_WORKTREE_BASE` | worktree base ref |
| `t3Url` | `FOREMAN_T3_URL` | T3 server URL used for programmatic Stop; defaults to the desktop runtime |
| `t3ReasoningOption` | `FOREMAN_T3_REASONING_OPTION` | fallback reasoning option id only when the T3 catalog has no descriptor; the model's `role: reasoning` descriptor id and allowed values win when available |
| `modelFast` | `FOREMAN_MODEL_FAST` | light/standard model |
| `modelStrong` | `FOREMAN_MODEL_STRONG` | deep/research model (legacy bare form) |
| `modelCoding` | `FOREMAN_MODEL_CODING` | coding/refactor model (legacy bare form) |
| `modelTiers` | `FOREMAN_MODEL_TIERS` | typed tier targets: `{light, standard, deep, coding}` each `{provider, model, effort}`; preferred over legacy bare fields |
| `forceModel` | `FOREMAN_FORCE_MODEL` | optional hard worker-model lock; ignores task overrides |
| `forceProvider` | `FOREMAN_FORCE_PROVIDER` | optional hard worker-provider lock; ignores task overrides |
| `workerModelRoutes` | `FOREMAN_WORKER_MODEL_ROUTES` | optional category routes: `light`, `standard`, `deep`, `coding`, `default`; each is `{provider, model, effort}` |

The leader model is independent from workers. For example, a smart leader and
cheaper workers:

```json
{
  "leaderMode": "dim",
  "leaderModel": "gpt-6.2-astra",
  "t3Provider": "codex",
  "t3Model": "gpt-6-astra",
  "modelFast": "gpt-6-astra",
  "modelStrong": "gpt-6-astra",
  "modelCoding": "gpt-6-astra"
}
```

To make **all** workers use one model without allowing overrides, set
`forceModel`. To use one provider without allowing per-task overrides, set
`forceProvider`. Without the force locks, `modelTiers` (or the legacy
`modelFast` / `modelStrong` / `modelCoding` fields) are the tier defaults and
`t3Provider` is the default provider for targets that omit one.

## User-directed model routes

Workers do **not** automatically inherit the FC model. The FC exposes its
current `provider / model / effort` to the leader, and the user can choose how
work maps to models. A route stores the complete T3 identity, because a model
slug is only unique within its provider:

```json
{
  "workerModelRoutes": {
    "default": {
      "provider": "dima",
      "model": "deepseek-v4.1-flash",
      "effort": "max"
    },
    "deep": {
      "provider": "dim",
      "model": "dimcode-api-oauth/gpt-6.2-astra",
      "effort": "max"
    },
    "coding": {
      "provider": "claudeAgent",
      "model": "claude-opus-5-5",
      "effort": "max"
    }
  }
}
```

Routes are evaluated after task classification: a specific tier route wins, then
`default`, then the legacy fast/strong/coding tiers. A route's `effort` is
authoritative; if omitted, the task's explicit effort or the tier default is
used. `fast` is an alias for `light`; `deep` also accepts `research` / `explore`;
`coding` also accepts `fix` / `repair`.

Routes can be set in a conversation. The leader persists them per master thread
with the `set_model_routes` action:

```json
{
  "type": "set_model_routes",
  "routes": {
    "deep": { "provider": "dima", "model": "deepseek-v4.1-flash", "effort": "max" },
    "coding": { "provider": "claudeAgent", "model": "claude-opus-5-5", "effort": "max" }
  }
}
```

For a one-off model request, the leader sets `modelOverride: true` on
`add_task`; this bypasses routes for that task. To intentionally make all
categories use one pair, use `set_model_routes` with `all`:

```json
{
  "type": "set_model_routes",
  "all": {
    "provider": "dima",
    "model": "deepseek-v4.1-flash",
    "effort": "max"
  }
}
```

This is still a user-directed choice, not automatic inheritance. Model/provider
identity is validated before T3 starts: `dimcode-api-oauth` is a model namespace,
not a T3 provider instance. The current routes are printed by `foreman models`
and included in the leader's prompt as `worker-routes`.

Per-task overrides:

```bash
foreman add "review this PR" --provider codex --model gpt-6-astra
```

The API accepts `provider` and `model` in `POST /api/tasks`; the leader can emit
`provider` in an `add_task` action. The T3 adapter and native delegation use the
task's provider, falling back to `t3Provider`.

## Native lineage

For user-triggered tasks from a master, the ACP agent calls T3
`delegate_task`. This only works when:

- the master thread's project == the task project
- the T3 MCP endpoint is available in the provider environment
- the master is currently processing a run

Otherwise Foreman falls back to top-level `t3 thread start`; work still runs,
but T3 Lineage will not show the parent relationship.

## Master

The active notification target is stored in the Foreman DB (`meta.master_thread_id`),
not in `foreman.config.json`.

```bash
foreman master create --title "Foreman 主控"
foreman master show
foreman master set <thread-id>
foreman master test
```

`master create` uses `t3Project`, provider `foreman`, the default FC model
choice, and binds the new thread automatically. In T3, the Foreman provider's
model picker and effort picker set the leader for that master thread. The
master's checkout is reported by the ACP provider and stored as
`master_project:<threadId>`; the leader prompt and state card show it. A
No-project/Scratch master is valid and can dispatch to allowed task projects;
use a master in the same T3 project only when native child lineage is required.

The selection is stored in `meta.master_fc:<t3-thread-id>` and is reused when
the T3 thread resumes. Tasks created by a master carry that `master_thread_id`
for notification routing. Automatic leader wakeups use the primary
`master_thread_id` and its stored FC; use `foreman master set <thread-id>` to
switch the primary. T3 must be restarted after changing the provider/model
catalog or registration.

## Task-level flags

```bash
foreman add "fix login" \
  --brief "reproduce and fix the flaky login test" \
  --model dimcode-api-oauth/gpt-6.2-astra \
  --effort max \
  --done-token DONE
```

- `--model`: model slug
- `--effort`: `auto|none|high|max`
- `--done-token`: optional completion contract

## Worker mode

In `worker` mode the daemon only schedules. A worker connects to the control
plane and claims tasks:

```bash
foreman worker \
  --control http://control-host:3777 \
  --worker-id box-1 \
  --worker-capacity 2 \
  --worker-token-file /path/to/token
```

See [Workers](workers.md) and [Security](security.md).
