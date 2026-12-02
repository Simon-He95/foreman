# Delivery: from task completion to an answer

Foreman is the user's only conversation surface. A worker finishing is an
internal event; it is not a delivery to the user.

The product contract is:

> The user gives one request. Foreman dispatches, verifies, and returns the
> conclusion, evidence, and next step in the same conversation. The user should
> not have to ask a second time.

## Why this layer exists

The task ledger answers “what happened operationally?”. A delivery report
answers “what does the boss need to know now?”. They serve different purposes:

| Layer | Audience | Content |
| --- | --- | --- |
| Task receipt | operator / audit | status, workspace, thread, attempts, raw result |
| Delivery report | user | answer first, evidence, artifacts, risks, next step |

The completion notification must not be the only output. A task can be `done`
while its answer is missing, ambiguous, or not accepted by review.

## Flow

```text
user request
  -> Foreman dispatches with a deliverable/acceptance contract
  -> worker produces a bounded result
  -> review checks the result (when enabled)
  -> task_completed / task_failed / needs_human enters the inbox
  -> LeaderLoop composes a delivery report from a compact envelope
  -> ACP receives the report marker and emits it as an assistant update
  -> user sees the conclusion in the main Run
```

There is one start receipt and one final answer. When `deliveryReport: true`
(default) and the task belongs to the current master, the daemon suppresses the
terminal status receipt entirely; the delivery report is the only finish
message. If delivery reporting is disabled or unavailable, the full terminal
receipt remains the fallback.

This is deliberate: a “✅ completed” card and a conclusion report are two
messages describing the same event. The first is operational bookkeeping; the
second is the product. Users get the second without having to reconcile it with
the first.

## What the worker must return

The leader writes a `deliverable` into the task brief. The worker should return
the user-visible result, not just “done”:

```text
结论：…
依据：…
产物/链接：…
风险/未完成项：…
```

Not every task needs every field. A code task may report the change, tests,
commit/merge, and remaining risk. A research task may return the answer and
sources. A failed task must say `未交付` and why. A watch tick can be more
compact because it is periodic operational work.

## Report rules

The completion report is bounded:

- answer/conclusion first;
- no “ask Foreman for details” instruction;
- no full worker transcript or internal thread dump;
- evidence and artifacts only as needed;
- when review ran, include the verdict and the reused/run/skipped check counts;
- failures are explicit, never disguised as success;
- multiple tasks are grouped by the original request, not one raw worker log
  per task;
- default maximum around 2.4k characters; full evidence remains in SQLite and
  task lookup.

The leader receives a compact envelope containing title, brief, result, error,
review verdict/summary, artifact, and task id. It does not receive the full
conversation or every poll event.

Review is opt-in by risk, not an automatic tax on every request. Read-only
lookups, Q&A, simple messages, and acceptance-only tasks skip it. When a review
is warranted, its thread is an internal/admin detail: user notifications do not
link it, and its user-visible result is a human-readable verdict rather than the
raw JSON schema. The delivery report carries the verdict and evidence.

## Direct answers

Not every request should become a task. When the answer is available from the
current state, time, or earlier conversation, Foreman answers directly. The
leader state card includes `NOW`, so a question such as “现在几点” never needs a
worker. Dispatch is for work that requires external data, tools, code changes,
or independent verification.

## Failure and fallback

- If the leader backend fails, times out, or returns only a status, a
  deterministic report is built from the task result, error, and review.
- If a task is `blocked` or failed, the report says it was not delivered and
  explains the reason.
- A report is sent through the existing master notification transport. The ACP
  wrapper recognizes the `📋 交付报告` marker and emits it as an assistant
  update; it does not re-ask the leader or start another task.
- Watch tick tasks are excluded from normal delivery reports to avoid a report
  every interval; their normal task receipts remain.
- `deliveryReport: false` restores raw completion receipts. `foreman daemon`
  and `foreman up --no-leader-loop` force that fallback because no report
  composer is running.

## Configuration

```json
{
  "deliveryReport": true
}
```

Environment: `FOREMAN_DELIVERY_REPORT=false` to disable.
