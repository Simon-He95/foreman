# Verified delivery gate

Foreman's core promise is not "more agents" or "more threads". It is this:

> A task is complete only when its delivery is independently checked against
> the brief, and the result is summarized as **pass**, **fail**, or
> **needs human** — without making the user inspect every worker thread.

Token cost is relatively cheap. Human attention is the expensive resource.
The review gate spends model tokens to buy a smaller, more trustworthy inbox.

## Why this is the right product bet

Raw multi-agent systems optimize for spawning work. The user still has to
answer: *Did it actually do what I asked? Is the change in scope? Did it run the
tests? Is this screenshot enough?*

Foreman already has the durable ledger, leases, retries, and completion
contracts. The missing layer is semantic acceptance. Adding it turns Foreman
from a task launcher into a **verified delivery system**:

- routine work can auto-complete after an independent pass;
- failed or subjective work arrives as one blocked task with a concrete
  summary and findings, not ten threads to read;
- every completion has an audit trail in the same SQLite ledger;
- review is optional and configurable, so token spend stays a product choice.

This is a differentiator from T3 alone only if review is **independent and
evidenced**. A second agent saying "looks good" is not enough.

## Flow

```text
user brief + acceptance criteria
        ↓
worker thread
        ↓
completion contract (deterministic)
        ↓
independent review thread
        ↓
pass → done
fail → blocked with findings
needs_human → blocked for a human decision
```

The review is a separate T3 thread. The parent task stays visible as one task;
the review child is an implementation detail and is excluded from the dashboard
and task totals. Its thread id and result remain in the ledger for audit.

## What the reviewer checks

The review prompt is generated from:

- the original task title, brief, and `--accept` criteria;
- the worker result;
- the worker worktree path and branch, when T3 reports them;
- instructions to inspect the diff, run relevant tests, and report unrelated
  scope changes.

The reviewer must not modify files or the ledger. It returns one JSON object:

```json
{
  "verdict": "pass",
  "summary": "The requested behavior is implemented and covered by tests.",
  "criteria": [
    { "criterion": "flaky test is covered", "status": "pass", "evidence": "npm test" }
  ],
  "findings": []
}
```

`verdict` is one of:

- `pass` — the parent becomes `done`;
- `fail` — the parent becomes `blocked` with the findings;
- `needs_human` — the parent becomes `blocked` for a subjective, visual,
  security-sensitive, or otherwise unverifiable outcome.

A `pass` containing a `blocker` or `major` finding is downgraded to
`needs_human`. Invalid JSON is also `needs_human`, never a silent pass.

## Trust levels

Do not display an uncalibrated model confidence score. Show what was actually
verified:

| Evidence | Meaning |
| --- | --- |
| completion contract | token/artifact/diff exists |
| deterministic checks | tests/build/typecheck passed |
| independent review | a separate thread checked the delivery against the brief |
| human decision | subjective or high-risk outcome was explicitly accepted |

A passing review is strong evidence, not mathematical proof. The user can open
the review task or ask the master for details when they need the evidence.

## Configuration

Default is `auto`: real T3 tasks are reviewed; mock trial tasks are not, unless
explicitly requested.

```json
{
  "reviewMode": "auto",
  "reviewProvider": null,
  "reviewModel": null,
  "reviewEffort": null
}
```

`reviewMode`:

- `off` — never auto-review;
- `auto` — review T3 tasks, leave mock trials unreviewed;
- `always` — review every task, including mock tasks.

`reviewProvider` / `reviewModel` / `reviewEffort` pin the reviewer. When omitted,
the worker target is reused. For high-risk work, point the reviewer at a
different strong model/provider.

Per-task overrides:

```bash
# Force review even for a mock trial
foreman add "fix login" --brief "..." --review --accept "login test passes"

# Opt out for a trivial task
foreman add "rename a label" --brief "..." --no-review

# Acceptance criteria are included verbatim in the reviewer prompt
foreman add "fix login" \
  --brief "..." \
  --accept "the flaky test is stable for 20 runs; no unrelated files change"
```

API task creation accepts `review: true`, `noReview: true`, and `acceptance`.

## States and UI

While review is running, the parent still uses the `running` status internally
but the dashboard/status card label it **验收中**. On completion:

- `review_state=passed`, `review_verdict=pass` → `done`;
- `review_state=failed`, `review_verdict=fail` → `blocked`;
- `review_state=needs_human` → `blocked`.

The task exposes `reviewSummary`, `reviewTaskId`, and `reviewState` to the
dashboard/API. A blocked review task can be retried; retrying clears the review
state and creates a fresh review for the new attempt.

Review children are excluded from `dashboardTasks`, user task counts, and the
state card's running/queued/blocked lists. They remain queryable in SQLite and
via the task API by id.

## What not to build here

- **Not a cron engine.** Periodic PR checks belong to an external scheduler
  (cron/launchd/self-hosted GitHub Actions) or T3 Workflows; they should call
  `foreman add` with an idempotency key such as `pr-123-<head-sha>`.
- **Not a general debate arena.** Multiple candidate exploration can be a
  recipe: fan out isolated attempts, judge with a rubric, then apply a winner
  behind the review gate. Free-form multi-agent argument is expensive and does
  not produce evidence.
- **Not a replacement for tests.** Review is semantic acceptance on top of
  deterministic checks, not a substitute for them.

## Metrics worth watching

- percentage of tasks that pass review without human intervention;
- human override/false-pass rate on reviewed tasks;
- review cost and added latency per completed task;
- retry rate after failed review;
- percentage of `needs_human` outcomes by task category.

If review raises human override rates or becomes a rubber stamp, reduce the
review scope or improve acceptance criteria; do not just add another reviewer.

## Adjacent opportunities

| Opportunity | Status | Recommendation |
| --- | --- | --- |
| Scheduled PR review | external trigger today (`cron`/launchd/self-hosted Actions) | Do not build a cron engine into Foreman. A watcher should diff the PR head SHA, then call `foreman add` with `pr-<number>-<sha>` idempotency and a read-only brief. |
| Multiple candidates + judge | parallel tasks work; dependency/winner/apply is not native | Add later as a recipe: isolated worktrees, independent candidates, rubric-based judge, human gate before applying the winner. |
| Visual acceptance | screenshots are weak evidence alone | Require Playwright/DOM/console evidence plus viewport screenshots; subjective taste stays with a human. |
| Reviewer quality | same model/provider by default | For high-risk work, pin a different strong model/provider through `reviewProvider` / `reviewModel`. |

These are intentionally outside the first review-gate release. The core bet is
one trusted verdict and one blocked task when humans are needed, not a larger
orchestration surface.
