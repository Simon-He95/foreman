# Watches: periodic checks without a long-lived worker

Foreman's watch is a **control-plane schedule**, not a worker loop.

A worker is a one-shot execution; it should not hold a 24-hour lease and sleep
between checks. A watch instead stores a durable schedule, creates a fresh
one-shot task on each tick, and lets the normal task lifecycle provide delivery,
notifications, retry limits, and thread links.

## Lifecycle

```text
create_watch
    |
    v
active -- due tick --> one-shot task -- done + WATCH_CONTINUE --> active
  |                         |
  |                         +-- done + WATCH_STOP --> stopped
  |                         +-- failed/blocked --> blocked (paused)
  |
  +-- expires / max runs / user cancel --> stopped
  +-- user pause --> paused
```

### Each tick

The watch creates a normal Foreman task with:

- title `[Watch] <watch title> · #<run>`;
- a brief containing the watch instructions and an explicit one-tick contract;
- `watch_id` / `watch_run` in the ledger;
- the watch's project, adapter, category, and review mode;
- a normal start notification and terminal notification.

The task brief says:

```text
This is one scheduled tick. Do not wait, sleep, poll, or create another schedule.
...
When the watch terminal condition is reached, print WATCH_STOP on its own line.
Otherwise print WATCH_CONTINUE.
```

`WATCH_STOP` stops the watch. The marker must be the final meaningful line,
optionally wrapped in Markdown bold/backticks; a sentence that merely quotes the
instruction is not a stop. A successful tick without that marker schedules the
next run. A failed or blocked tick pauses the watch and notifies the master; it
does not silently keep retrying an unavailable external system.

### State transitions

| From | Trigger | To | Effect |
| --- | --- | --- | --- |
| active | tick due | active | creates one queued task; `next_run_at` becomes null while it runs |
| active | tick done without `WATCH_STOP` | active | next run = completion time + interval |
| active | tick done with `WATCH_STOP` | stopped | no next run |
| active | tick failed/blocked/lost | blocked | no next run until resume |
| active | user pause | paused | no next run |
| paused / blocked | user resume | active | next run = now + interval |
| active / paused / blocked | user cancel or expiry/max runs | stopped | terminal; create a new watch to restart |

Changing the cadence does not create a new watch or reset run history:
`foreman watch update <id> --interval 20m` keeps the same watch ID. If the
watch is active, its next run moves to now + the new interval; if a tick is
already running, the new interval applies when that tick completes. A
paused/blocked watch keeps no next run until resumed. A stopped watch is
terminal, so create a new watch instead of updating it.

## User interaction

The T3 master is the primary interface. The user does **not** need to open a
terminal or run `foreman watch ...`; those commands are for administration,
debugging, or creating a watch while the master is unavailable. The state card
already gives the master the open watch ids, titles, statuses, and intervals.

One sentence is enough:

- “每 10 分钟检查 PR #719；发现问题就修复、测试，通过后 review/merge；merged 或 24 小时后停止。”
- “把 PR #719 的检查改成每 20 分钟。”
- “先暂停 PR #719 的 watch，修完别的东西再恢复。”
- “取消 PR #719 的 watch。”
- “现在有哪些 watch？”

The leader translates these into `create_watch`, `update_watch`,
`pause_watch`, `resume_watch`, or `cancel_watch` actions. “这个”/“刚才那个”
resolves when exactly one open watch matches; with multiple watches the leader
must use its id or unique title. A stopped watch is terminal, so “恢复” asks to
create a new one.

The master can create a watch directly:

```json
{
  "type": "create_watch",
  "title": "PR #719 follow-up",
  "brief": "Check review state and required checks. If approved and green, merge once. Report what changed.",
  "interval": "10m",
  "expires": "24h",
  "project": "demo-repo",
  "acceptance": "stop when merged/closed or 24h elapses"
}
```

For a combined request, the leader can return both:

- `add_task` for the immediate fix/check;
- `create_watch` for the periodic follow-up.

If a leader still returns one recurring `add_task`, Foreman converts it
deterministically:

- immediate work becomes a one-time task;
- the recurring part becomes a watch;
- the reply includes the watch id and a warning.

Pure recurring monitoring becomes a watch instead of a fake long-lived task.

CLI equivalent:

```bash
foreman watch create "PR #719 follow-up" \
  --brief "Check review/checks once; merge only when allowed; stop when terminal" \
  --interval 10m --expires 24h --project demo-repo

foreman watch list
foreman watch show <watch-id>
foreman watch update <watch-id> --interval 20m
foreman watch pause <watch-id>
foreman watch resume <watch-id>
foreman watch cancel <watch-id>
```

The master/state card exposes open watches (`WATCHES:`: active, paused, or
blocked) with their current interval, scoped to the current master, and task
lookup shows the `watch_id`/`watch_run` fields on a run. The card queries open
rows directly, so newer stopped watches cannot hide an older active one.
The master can also return `update_watch` with `watchId` (or a unique `title`),
`interval`, `expires`, or `maxRuns`; it is an in-place update, not a new watch.
Lifecycle actions are `pause_watch`, `resume_watch`, and `cancel_watch`, each
accepting the same id/title resolution. No command-line step is required for
these operations when the T3 master is available.

## Outages, missed ticks, and notifications

The watch is local control-plane state; the task ledger is authoritative.

| Failure | Behavior |
| --- | --- |
| `foreman up` is stopped | No tick is created. `next_run_at` stays in SQLite. On restart, all overdue slots are coalesced into **one** catch-up tick; missed intervals are not replayed one by one. |
| T3/network unavailable at tick start | The task records a start error and fails once; the watch becomes `blocked`, `next_run_at` is cleared, and a `watch_paused` inbox item plus notification is emitted. Foreman does not blindly retry and risk a duplicate worker. |
| Network drops while a tick runs | Poll errors do not extend the lease. When the lease expires, Foreman asks T3 to confirm the worker stopped; if it cannot confirm, the task is blocked and the watch pauses rather than starting a second worker. |
| Watch trigger/DB write fails | The watch stays active, the next attempt is scheduled for the following interval, and a `watch_trigger_failed` inbox item is written. |
| Notification transport is down | Task completion/failure and watch stop/pause transitions are also persisted in the inbox ledger. The immediate T3 push may be lost during the outage, but the leader sees the durable inbox item after reconnect. A worker start message is best-effort; the task row and state card remain authoritative. |
| Process crashes mid-tick | On restart, `repairWatches` finds the linked task. If it is still queued/running, the tick is left alone; if terminal, its outcome is applied once; if no task was recorded, the next interval is scheduled. |

Resume a blocked watch after the external service is healthy:

```bash
foreman watch resume <watch-id>
```

`watch resume` is intentionally refused for a `stopped` watch; create a new
watch with the desired cadence and expiry. Cancelling a watch stops future
ticks and cancels a queued, not-yet-started tick. A tick already in flight may
still finish, but it cannot resurrect the stopped watch. Resume is also refused
when the last tick's stop is unconfirmed, because a new tick could overlap a
worker that is still live.

## Notifications

The user receives the normal task notifications for every tick:

- start: title/id, workspace, thread link;
- completion or failure: result/error, review status where applicable, thread
  links;
- watch stop: a separate `⏹ 定时任务停止` receipt;
- watch paused/expired: a separate receipt with the reason and last task link.

This keeps scheduled work visible in the same master conversation. A watch tick
does not create a second notification channel or a hidden worker.

## Limits and safety

- Minimum interval: 1 minute.
- Default expiry: 24 hours; configurable per watch. Expired watches stop.
- A watch has at most one in-flight tick; `next_run_at` is cleared while a tick
  runs, preventing overlap. On restart, an active null slot with no linked task
  is rescheduled, and a linked terminal task has its outcome applied exactly
  once; a crash cannot strand the watch forever.
- A user pause/cancel wins over a late terminal event from an in-flight tick.
  A stopped/paused watch is never resurrected by its old task finishing.
  Pausing/cancelling/expiring a watch also cancels a **queued** tick that has
  not started; a tick already running may finish but cannot arm another.
- Resuming while a tick is still running does not arm a second tick; the current
  tick's completion arms the next interval.
- A watch tick uses the normal project-root validation, task lease, retry/block
  behavior, and completion contract/review paths.
- Watch runs are operational checks by default (`reviewMode: "off"`). Set
  `reviewMode: "on"` or `"auto"` when a watch may make code changes and needs
  independent review; this costs an extra review per tick.
- The watch category defaults to `standard` so a coding-route outage does not
  prevent a state check. Immediate code work can still use `coding` and its
  configured route.
- A watch is local to the Foreman daemon. If `foreman up` is not running, no
  tick is created; on restart, pending/active state and the next due run are
  read from SQLite. Overdue intervals coalesce into one catch-up tick.
- Watch ticks use `maxAttempts: 1`; a network failure pauses the watch instead
  of duplicating an uncertain worker. Resume after connectivity is restored.
- A watch does not bypass required checks or force-push. The task brief and
  acceptance must state those constraints explicitly.

## When to use T3 Workflows or an external scheduler

Use a T3 Workflow or external scheduler when you need:

- triggers outside the foreground Foreman process;
- webhooks, approvals, or multi-step durable workflow state;
- scheduling before any Foreman daemon exists;
- platform-level retention/ownership of a recurring job.

The watch feature is the integrated local path. T3 Workflows remain the
preferred path for durable multi-step pipelines and external triggers.

## Recommended PR review watch

For a PR that still needs changes:

```bash
foreman watch create "Review PR #719" \
  --brief "Inspect the latest review, comments, and required checks. If there is a new CHANGES_REQUESTED, report the exact findings and only repair when the watch brief explicitly authorizes it. If APPROVED and required checks are green, merge once, record the merge commit, and stop. Never bypass required checks." \
  --interval 10m --expires 24h --project demo-repo
```

The watch title should describe the target; the brief should describe one tick,
the stopping condition, and the no-force-merge safety rules. The worker prints
`WATCH_STOP` after an actual terminal condition so the scheduler does not keep
polling a merged/closed PR.

Internal design and invariants: [watch-design.md](watch-design.md).
