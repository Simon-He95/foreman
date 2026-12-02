# Troubleshooting

## The master says it has no web/weather tools

That is expected: the master is a controller, not a browser. It should ask for a
missing city and create a task for a worker. Foreman workers can use shell,
network, or browser tools depending on the provider.

If the master refuses instead of delegating, check that `leaderMode` is `dim`
(or another model with the current prompt) and that the leader prompt is up to
date (`npm start`).

## Master says it ran `gh` / checked the web, but results are mock

Check the state card for `ADAPTER: mock` or a `PROJECTS:` entry with `[mock]`,
the dashboard mock banner, and recent results beginning with
`mock worker finished`. This can happen when Foreman was started without a
config, or when the default project still has `adapter=mock` after the global
adapter was switched. No real shell/network work ran.

Fix the project, then restart Foreman:

```bash
cd /path/to/your/repo
foreman init --force
# init chooses an available provider/model from the T3 catalog.
# To pin one: --provider <provider-id> --model <model-slug>
foreman project set default --adapter t3
# restart the control plane; existing mock tasks stay historical
```

The second command matters: an existing `default` project can still carry
`adapter=mock` and override the new global `adapter=t3` setting. Do not trust a
completed task whose result is a mock placeholder.

If the master still claims real data after this, use `foreman status` and check
`ADAPTER: t3` plus `PROJECTS: default@...[t3]` before retrying.

## FC 调用失败：`dima exec` / `Interactive approval required`

This is not a provider outage. The leader model tried to call a tool such as
`exec`, and a non-interactive leader session cannot approve it. Foreman now
runs `dima exec` with `--permission read-only` and tells the leader not to use
tools; update the control plane and restart it. The leader can still answer
from the state card or use the ledger lookup, while workers keep their normal
project permissions.

## `The provider could not start this turn`

Usually an ACP session resume problem. Foreman advertises `session/resume`; make
sure the provider process is the current version. Retry the turn; if it persists,
inspect:

```bash
tail -50 ~/.t3/userdata/logs/provider/events.<thread>.log
```

## Master says it dispatched but no task appears

Check the actual ledger rather than the prose reply:

```bash
foreman status
```

New ACP replies include confirmed task ids and show `派发失败` or
`没有收到任务创建确认` when the leader returned text without a successful
`add_task`. A No-project/Scratch master is valid; task project paths are still
checked against `allowedProjectRoots` before dispatch.

If the request is periodic (“every 5 minutes”, “long-term monitor”, “poll”),
Foreman creates a durable watch instead of a long-lived worker. A pure monitor
becomes only a watch; a combined immediate-fix-plus-monitor becomes a one-time
fix task plus a watch. Each tick is a fresh one-shot task and its normal
start/terminal notifications are delivered to the master. `WATCH_STOP` stops
the watch; expiry or a failed/blocked tick pauses it. See
[watches.md](watches.md), or use T3 Workflows/external scheduler when you need
triggers outside Foreman.

## A worker notification does not open the agent, or the side panel has no lineage

Check the master project first:

```bash
foreman status --json
```

T3 only supports native child lineage when the master thread and the task are in
the same project. A Scratch master (or any other-project master) falls back to a
top-level T3 worker; the task still runs, but the T3 side panel cannot show a
parent/child relationship. Create/open a master in the task project.

Current releases include the worker `执行线程` link in the start receipt, so the
worker remains directly reachable even for a cross-project fallback. With
delivery reporting active, the terminal status receipt is suppressed and the
delivery report is the finish message; raw terminal receipts remain when
delivery reporting is off. Review threads are internal/admin views and are not
linked from user notifications; the delivery report carries the verdict and
evidence. If links are absent, the running process is an older build;
install/restart it.

## No completion notification

```bash
foreman master show
foreman master test
```

With the default `deliveryReport: true`, a missing terminal `✅ 完成` receipt
is expected: the finish message is the one `📋 交付报告` from the leader loop.
If neither arrives, check that `foreman up` is running with the leader loop
(not `--no-leader-loop`) and that the ledger has an unconsumed inbox item.
`deliveryReport: false` restores the raw terminal receipt.

If the bound master thread was deleted, `master show` still prints its id but
T3 will reject it. Create/bind a new one:

```bash
foreman master create --title "Foreman 主控"
```

## A task is `lost` because its T3 thread disappeared

Foreman reconciles T3 thread references shortly after boot and every 15 minutes.
If a running task's thread no longer exists, the task is marked `lost`; Foreman
does not silently start a replacement worker. Review the task, then click
**重试** if you want a new thread.

Terminal tasks with deleted threads keep their history but clear the dead
`thread_id`/`thread_link` automatically. No maintenance command is required.
For control-plane diagnosis, the dry-run form is:

```bash
foreman doctor --reconcile-threads
```

## Cancel says the task is stopped but the T3 thread is still running

T3 CLI 0.1.x has no `thread stop` / `thread cancel` subcommand. Foreman now
uses the T3 native `orchestration.forceStopThread` WebSocket RPC when the local
T3 server is reachable; it issues a short-lived `orchestration:operate` session
and revokes it after the call.

If the RPC is unavailable or rejected, the ledger must not pretend otherwise.
The task moves to `blocked` with:

```text
cancel requested but the worker may still be live ... Use Stop in T3
```

The T3 thread id is kept. Open the thread in T3, press **Stop**, then retry or
cancel the Foreman task again. A terminal or already-missing thread can still be
cancelled immediately. Set `t3Url` / `FOREMAN_T3_URL` if the T3 server is not
the default local desktop runtime.

## The master says `dima timed out after 120000ms`

That is a leader-backend timeout, not proof that a task was created. Foreman
returns a rule-based status report and does not invent tasks. Check the ledger
with `foreman status`; if the request should be retried, use a faster/stronger
leader model or raise `leaderTimeoutMs` / `FOREMAN_LEADER_TIMEOUT_MS` (the ACP
bridge waits for that timeout plus 10 seconds). The ACP surface also appends a
“没有收到任务创建确认” warning when a prose dispatch
claim has no confirmed task id. A slow `dima` turn must not be treated as a
worker failure.

## A task is `blocked` with “completion token was not a standalone line”

The worker did not print the token on its own line. Foreman appends an
instruction to the brief for new tasks. For an existing task, retry with a clearer
brief or remove the token contract if it is not useful.

```bash
curl -X POST http://127.0.0.1:3777/api/tasks/<id>/retry
```

## Native lineage is missing

Check:

1. master provider is `foreman`
2. master project == task project
3. the T3 MCP environment is present in the provider process
4. the task was created from the master, not `foreman add`

A Scratch master cannot delegate into `demo-repo`; use a master in the target
project.

## Model option rejected

T3 model options differ. Foreman reads the model's `role: reasoning` option
descriptor and maps its provider-neutral effort to an advertised value. If the
descriptor is missing or the cache is stale, set `t3ReasoningOption` as a
fallback and restart T3/Foreman to refresh the catalog. The task error includes
the rejected option and supported values when the catalog can determine them.

## `master create` fails

- Check T3 is running: `foreman doctor`
- Register the provider: `npm run t3:register-foreman`, restart T3
- Check `t3 thread start ... --provider foreman --model dima::deepseek-v4.1-flash` manually

## Dashboard/API is unreachable

```bash
foreman status
lsof -nP -iTCP:3777 -sTCP:LISTEN
```

If remote, remember the token and do not expose plain HTTP.


## FC model picker is empty or stale

Foreman reads T3's provider cache for resolution and exposes its provenance, but
the cache is a snapshot, not a live capability/auth RPC. After registering a
provider or changing its models:

```bash
npm run t3:register-dima   # if using the Rust alpha
# restart T3
cd /path/to/foreman
foreman models             # inspect discovered FC choices
foreman doctor             # checks T3, FC choices, and the bound master FC
```

If a dima choice is missing, add an explicit fallback in `leaderChoices` and
restart T3 so the Foreman provider advertises it. If the dashboard says the
catalog is stale, restart T3 and refresh the dashboard.

## A task says `target_json` / catalog revision mismatch

Target plans are intentionally snapshots. A queued task is revalidated against
the current catalog when it is claimed; a running task keeps the target it
started with. A worker assignment includes the control plane's exact target, so
a worker with a different `t3Home` should not choose another model. Retry a
blocked task after fixing the route to create a new target plan.

## Upgrading or restoring the ledger

Before a schema migration, Foreman writes a timestamped
`foreman.db.pre-v<schema>-<timestamp>.bak` next to the ledger. If startup
reports that the database schema is newer than the installed build, install the
newer Foreman package instead of opening it with the old one. To restore:

```bash
kill "$(cat .foreman/foreman.pid)"   # or Ctrl-C the foreground process
cp .foreman/foreman.db.pre-v6-*.bak .foreman/foreman.db
foreman doctor
foreman up
```

Remove stale `-wal`/`-shm` files only after the control plane is stopped and you
have copied the desired backup in place.

## Authentication failure

`Provider authentication is required` is classified as a non-retryable auth
error. The task is blocked rather than consuming its retry budget. Fix the T3
provider login/auth state, then retry the task. The dashboard's current-Run
warning can indicate the same problem before you dispatch work.


## Effort picker shows the wrong values

T3 caches model option descriptors at provider startup. If an effort picker
still shows generic values after changing a provider's capabilities, restart T3
and reopen the model picker. For dima DeepSeek V4.1 Flash the registered choices
are `none`, `high`, and `max`. If the FC picker still shows one shared effort
list for every model, restart T3 so it reloads the per-model `_meta` metadata.

If a completion card says the report is being generated but no report appears, check that the leader loop is running and `deliveryReport` is enabled. `foreman daemon` and `foreman up --no-leader-loop` intentionally use raw task receipts.
