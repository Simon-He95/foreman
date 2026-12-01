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

`WATCH_STOP` stops the watch. A successful tick without that marker schedules
the next run. A failed or blocked tick pauses the watch and notifies the master;
it does not silently keep retrying an unavailable external system.

## User interaction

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
foreman watch pause <watch-id>
foreman watch resume <watch-id>
foreman watch cancel <watch-id>
```

The master/state card exposes active watches (`WATCHES:`), and task lookup can
show the `watch_id`/`watch_run` fields on a run.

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
  read from SQLite.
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
