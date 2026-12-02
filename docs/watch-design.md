# Watch design

Status: implemented in the 1.9.0 tree. This document describes the internal
design; the user-facing lifecycle is in [watches.md](watches.md).

## Goal

Let one master request a periodic check such as “inspect PR #719 every ten
minutes, repair only when authorized, stop after merge/close” without keeping a
worker alive for the whole period.

The watch is a **control-plane schedule**. Each due slot creates a normal,
short-lived Foreman task. The normal task path remains responsible for project
validation, workspace preparation, routing, leases, completion contracts,
notifications, review, and thread links.

## Master-first UX

The T3 master owns the conversation. `WATCHES:` in the state card lists every
open watch with `id(status; title; every Nm)`, so the leader can answer “有哪些
watch / 改成 20 分钟 / 暂停 / 恢复 / 取消” without a shell command.

Leader actions:

- `create_watch` — create;
- `update_watch` — change interval/expiry/max runs/title/brief in place;
- `pause_watch`, `resume_watch`, `cancel_watch` — lifecycle, user-triggered
  only;
- no `list_watches` action: the bounded state card is the source for listing.

`foreman watch ...` is an administrative/debugging surface, not a required
user step. When there is exactly one open watch, the action may omit
`watchId`/`title`; multiple open watches require a unique title or explicit id.

## Non-goals

- Not a general workflow engine: multi-step pipelines, webhooks, approvals,
  and external triggers remain T3 Workflows or an external scheduler.
- Not a cron service when `foreman up` is not running. A local watch has no
  opportunity to tick without the daemon.
- Not a blind retry loop. An uncertain worker must never be duplicated just to
  recover from a network error.
- Not a replacement for the task ledger or the normal notification path.

## Data model

### `watches`

| Column | Purpose |
| --- | --- |
| `id` | Stable `watch_...` id |
| `master_thread_id` | Master conversation that owns the watch |
| `title`, `brief`, `acceptance` | Next tick's task material |
| `project_id`, `project_path`, `project_key` | Resolved task target |
| `adapter`, `category`, `review_mode` | Task execution policy |
| `interval_ms` | Minimum 1 minute at the API/CLI boundary |
| `next_run_at` | Next due time; `NULL` while a tick is in flight or the watch is not active |
| `expires_at` | Hard stop time |
| `status` | `active`, `paused`, `blocked`, `stopped` |
| `last_task_id` | Most recent tick task, for receipts/recovery |
| `run_count`, `max_runs` | Run accounting and optional cap |
| `created_at`, `updated_at` | Audit fields |

### `tasks.watch_id` / `tasks.watch_run`

A tick is still a normal task row. These columns link it to its watch and
record which run it represents. They are additive migration fields; old task
rows remain valid. The unique `(project_key, idempotency_key)` index protects a
due slot from creating two tasks when the daemon crashes between the watch
update and task insert.

## State machine

```text
                 user pause
    active ───────────────────────> paused
       │  ^                            │
       │  │ resume                     │ resume
       │  └────────────────────────────┘
       │
       │ due slot: next_run_at=null, create [Watch] task
       ▼
   one-shot tick
       │
       ├─ done, no WATCH_STOP ───────> active (next = finish + interval)
       ├─ done, WATCH_STOP ──────────> stopped
       ├─ failed/blocked/lost ───────> blocked
       └─ expiry/max/user cancel ───> stopped
```

`stopped` is terminal. `watch resume` refuses it; create a new watch if the
user wants a new schedule. A late terminal event from a tick cannot resurrect a
paused, blocked, or stopped watch.

## Tick algorithm

1. `runDueWatches` selects active rows with a non-null `next_run_at <= now`.
2. It re-checks expiry and `max_runs`.
3. It clears `next_run_at` before inserting the task. This is the overlap guard:
   the watch cannot schedule a second tick while the first is unresolved.
4. It inserts a normal queued task titled `[Watch] <title> · #<run>` with:
   - the watch's project/adapter/category/review policy;
   - `watch_id` / `watch_run`;
   - `maxAttempts: 1`;
   - a scheduled-slot idempotency key.
5. After insertion it records `last_task_id` and the task's `watch_run` as
   `run_count`; a failed trigger does not consume a run. `claimQueued` starts it
   through the ordinary adapter and task lifecycle, but first refuses a watch
   tick whose watch is paused/stopped/blocked/expired/maxed and cancels it.
6. On the terminal event, `finishWatchTask`:
   - applies expiry/max checks;
   - stops on `WATCH_STOP`;
   - otherwise schedules `next_run_at = now + interval_ms`;
   - on failure/block/loss, clears the slot and marks the watch `blocked`.

The task brief explicitly says this is one scheduled tick and the worker must
not sleep, poll, or create another schedule. `WATCH_STOP` must be the final
meaningful line; the parser tolerates Markdown wrappers but requires the line to
reduce to the exact marker, so quoting the instruction does not stop the watch.
`WATCH_CONTINUE` is advisory; lack of `WATCH_STOP` also means continue.

## Crash and restart recovery

`repairWatches` runs every daemon tick for active watches with a null slot:

- expiry or max reached: stop;
- no linked task: schedule one interval in the future (do not double-run);
- linked task queued/running/review: leave it alone;
- linked task terminal: apply its outcome exactly once through
  `finishWatchTask`.

`latestWatchTask` finds the task by `watch_id`, not only by `last_task_id`, so a
crash after task insertion but before the `last_task_id` update is recoverable.
`watchTickInFlight` treats queued/running/review as in flight; resume and due
selection use it so a second tick is never armed while one is unresolved.

Missed intervals while the daemon was down are coalesced: the overdue watch
runs once on restart, not once per missed interval.

## Cadence and lifecycle updates

`update_watch` / `foreman watch update` changes the existing watch in place:

- same watch id and run history;
- active with a future slot: next run moves to `now + new_interval`;
- active with a tick in flight: the current tick completes, then the new
  interval is used;
- paused/blocked: update the stored interval; remain paused/blocked until
  resume; resume while a tick is in flight leaves `next_run_at = NULL`;
- stopped: reject; create a new watch;
- pausing/cancelling cancels a queued, not-yet-started tick; a running tick can
  finish but cannot resurrect the watch;
- title/brief, expiry, and max runs can also be updated.

The master can identify a watch by `watchId`, a unique title, or the sole open
watch. Ambiguous titles are rejected with the candidate ids. A stopped watch is
never updated in place.

## Failure semantics

| Failure | Design response | Why |
| --- | --- | --- |
| `foreman up` stopped | No tick; on restart one catch-up tick | A local scheduler cannot run without its process; replay would cause a burst |
| T3/network unavailable at tick start | One failed task; watch becomes `blocked` | Retrying an uncertain start can duplicate a worker |
| Network drops during a tick | Do not extend the lease on poll failure; after expiry ask the adapter to confirm stop | The old worker may still be live |
| Stop cannot be confirmed | Block the task and pause the watch | Never run a second worker blindly |
| Trigger/DB insertion failure | Keep active, schedule next interval, write `watch_trigger_failed` inbox | A transient control-plane failure should not permanently kill the watch |
| Notification transport down | Task terminal/watch stop/pause transitions are also written to the inbox ledger | Immediate T3 push is best-effort; state must survive reconnect |
| Crash mid-tick | `repairWatches` applies the linked task outcome once | Avoid both a stranded null slot and duplicate ticks |

## Notifications

Each tick uses the ordinary task notification path:

- start receipt with task id, workspace, and thread link;
- completion/failure receipt with result/error and review status;
- stop/pause/expiry/trigger-failure adds a watch lifecycle receipt.

`watch_stopped`, `watch_paused`, and `watch_trigger_failed` are also appended to
the inbox. The leader loop consumes them so a T3 push failure during a network
outage does not silently lose the transition. Worker start messages remain
best-effort by design.

## Safety and limits

- Interval minimum: 1 minute at the leader/CLI boundary.
- Default expiry: 24 hours.
- A tick uses `maxAttempts: 1`; a failed or uncertain tick pauses the watch.
- A watch tick inherits normal project-root validation, workspace policy,
  completion contracts, and review behavior.
- Watch code may change files; use `reviewMode: "on"`/`"auto"` and no
  force-push/no bypass-check instructions in the brief where appropriate.
- A stopped/paused/blocked watch is never auto-reactivated by an old task.

## Testing and invariants

Covered by the integration suite:

- create_watch persistence and state-card visibility;
- due tick creates exactly one `[Watch]` task, with one-tick brief;
- queued ticks are cancelled if the watch is paused/stopped/expired/maxed;
- `WATCH_STOP` stops; no marker reschedules;
- update 10m → 20m keeps one watch id and moves the next slot;
- daemon restart repairs a null slot;
- duplicate/overlap and stop/pause resurrection guards;
- offline coalescing of multiple missed intervals;
- expiry stop and inbox receipt;
- network-like start failure produces blocked, not blind retry;
- existing task lifecycle, review, workspace, and notification tests remain
  green.

The implementation is intentionally local and conservative. If an external
trigger or durable multi-step recovery is required, use T3 Workflows or an
external scheduler and call `foreman add` with an idempotency key.
