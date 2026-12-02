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
and task totals. It is not linked from user notifications; the delivery report
contains the verdict, a short evidence summary, and reused/run/skipped counts.
The full review JSON remains in the ledger for audit, while the review task's
user-visible result is rendered as a human-readable verdict.

When delivery reporting is active, the parent's terminal status receipt is also
suppressed. There is one start receipt and one final report; the internal review
does not produce a second user-facing completion message.

## What the reviewer checks

The review prompt is generated from:

- the original task title, brief, and `--accept` criteria;
- the worker result;
- the worker worktree path and branch, when T3 reports them;
- deterministic completion-contract evidence already checked by Foreman;
- instructions to read the applicable `AGENTS.md`/`CLAUDE.md`/`CONTRIBUTING`
  policy, deduplicate overlapping gates, reuse fresh evidence, run only missing
  checks, and report unrelated scope changes.

## Acceptance precedence and deduplication

Review must not become a second full QA pass. The reviewer builds one criterion
map from four different layers:

| Layer | Role | Can it expand acceptance? |
| --- | --- | --- |
| Explicit task acceptance (`--accept`) | The delivery contract | No — this is the scope |
| `AGENTS.md` / `CLAUDE.md` / `CONTRIBUTING` / test docs | Project policy and required checks | No — it can add a policy finding, not a new product requirement |
| Tests, build, lint, contracts | Evidence that a criterion is satisfied | No — a green suite only proves what it covers |
| Independent review | Judgment and gap-filling | No — it verifies, it does not invent scope |

The decision rule is: **one distinct outcome, one criterion, one strongest
piece of evidence.** If the user's acceptance, an `AGENTS.md` rule, and a test
gate all describe "login still works", they are one criterion with one test
result, not three checks. Reuse evidence when it is specific, fresh, and applies
to the current worktree/tree. Run only the smallest missing check needed to close
a gap. Do not rerun the entire suite by default.

### Acceptance cases

| Case | Situation | Reviewer action | Expected result |
| --- | --- | --- | --- |
| Explicit + policy overlap | User says "login test passes"; `AGENTS.md` also requires that test | Map both to one criterion; reuse one fresh result | Pass, with one deduplicated criterion |
| User acceptance is narrower | User asks for a focused behavior; the repo has a broad test suite | Judge the focused behavior; use the suite only as supporting evidence unless policy requires it | Pass without running every suite |
| Worker evidence is fresh | Worker names the targeted command, result, and worktree; tree is unchanged | Inspect the diff and reuse the specific evidence; do not rerun the same command | Pass, `checks.reused` records it |
| Worker says "tests pass" with no command/result | A claim without reproducible evidence | Not reusable; run the smallest relevant check, or return `needs_human` if it cannot run here | Pass only with real evidence |
| Test gate does not prove the outcome | Unit tests are green but acceptance is visual/subjective | Do not invent a test gate; use screenshot/DOM evidence when available, otherwise ask for a human | `needs_human`, not a weaker pass |
| Full suite is required by policy | `AGENTS.md` explicitly requires the full suite | Run/accept it once for this tree; do not add unrelated checks | Pass if the suite and acceptance both hold |
| High-risk change | Auth, migration, destructive data, payments, release | Independently rerun the targeted safety check; do not reuse worker-only claims | Pass only with independent evidence |
| Another task already passed | A parallel task in the same project passed the full suite | It is not evidence for this task; use the current tree and scope. Do not fetch or infer another task's verdict. A project-wide baseline belongs in CI or policy and must match the exact revision to count | Reject cross-task reuse |
| Required check unavailable | CI or a local dependency cannot be run | Mark the criterion `unknown`; do not guess | `needs_human` |
| Acceptance is absent | The brief is the only specification | Infer the minimum behavior; do not add nice-to-haves | Smallest defensible review |
| Acceptance conflicts with policy/safety | User asks for something forbidden by `AGENTS.md` or security policy | Preserve the user's deliverable intent in the summary, report the policy conflict, and ask for a decision | `needs_human` |
| Simple external action | Create one issue, send one message, or perform a read-only lookup; worker result has the URL/result | Do not open a review thread; use the worker result and contract | `done`, with no review cost |

### Cross-task boundary

Review threads deliberately have **no cross-task conversation**. A reviewer
must not assume that another task, another review, or the worker's prior thread
already checked this delivery. The current task's brief, acceptance, worktree,
contract, and result are the review packet.

This is a safety boundary, not a missing feature:

- exact duplicate submissions are deduplicated at intake with idempotency keys;
- semantically overlapping tasks are not auto-merged, because two tasks touching
  the same files can still have different acceptance criteria;
- project-wide baseline checks belong in CI or `AGENTS.md` policy, not in an
  implicit claim that "someone else already ran this";
- inside one task, the reviewer may reuse the worker's fresh check evidence for
  the same attempt; it does not receive another review's verdict as proof.

A future project-level evidence cache can be added when it is keyed by the full
tree hash, command, environment, and affected paths. It should never be keyed by
task title or a model's memory.

The reviewer's JSON includes `criteria[].source`, `criteria[].reused`, and a
`checks` object (`reused`, `run`, `skipped`) so the ledger shows why a check was
not repeated. The review task's `review_result` event stores the same map; the
parent notification remains a short verdict and summary.

The reviewer must not modify files or the ledger. It returns one JSON object:

```json
{
  "verdict": "pass",
  "summary": "The requested behavior is implemented and covered by tests.",
  "criteria": [
    {
      "criterion": "flaky test is covered",
      "status": "pass",
      "evidence": "targeted login test, 4 passing",
      "source": "worker",
      "reused": true
    }
  ],
  "checks": {
    "reused": ["worker's targeted login test on the unchanged worktree"],
    "run": ["diff and scope review"],
    "skipped": ["full npm test: not required by acceptance or AGENTS.md"]
  },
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

Default is `auto`: only risk-bearing T3 tasks are reviewed; simple read-only or
single-side-effect tasks are not. Mock trials are not reviewed unless explicitly
requested.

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
- `auto` — review T3 tasks that are code changes, use an isolated worktree for
  code, have artifact/diff work, or match a high-risk operation; simple issue
  creation / lookup / Q&A / one-shot external action skips review. Acceptance
  criteria alone do not trigger review;
- `always` — review every task, including mock tasks.

An external issue/message action remains skipped even if workspace isolation
created a worktree for it; the worktree is not by itself evidence of a code
change. High-risk keywords still take precedence; an explicit `--review` or
`reviewMode: on` is the intentional override for simple work.

`reviewProvider` / `reviewModel` / `reviewEffort` pin the reviewer. When omitted,
the worker target is reused. For high-risk work, point the reviewer at a
different strong model/provider.
The decision is recorded as a `review_skipped` event with its reason. A task
owner can force a second pass with `--review` / `reviewMode: always`, or skip it
with `--no-review`. A worker thread ending successfully is already sufficient
evidence for a simple issue creation; opening another model thread there is
pure cost.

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

- **Not a general cron engine.** Foreman's watch is a local periodic check
  that creates one-shot tasks; external triggers or multi-step pipelines belong
  to cron/launchd/self-hosted Actions or T3 Workflows. A watch brief should
  still use an idempotency-friendly target such as `pr-123-<head-sha>`.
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
- percentage of `needs_human` outcomes by task category;
- percentage of checks reused versus newly run, and skipped-check reasons.

If review raises human override rates or becomes a rubber stamp, reduce the
review scope or improve acceptance criteria; do not just add another reviewer.

## Adjacent opportunities

| Opportunity | Status | Recommendation |
| --- | --- | --- |
| Scheduled PR review | external trigger or Foreman watch | Use a watch for local `create_watch`/CLI checks; each tick is a one-shot task, and the brief should diff the PR head SHA before acting. External triggers remain the choice when Foreman is not running. |
| Multiple candidates + judge | parallel tasks work; dependency/winner/apply is not native | Add later as a recipe: isolated worktrees, independent candidates, rubric-based judge, human gate before applying the winner. |
| Visual acceptance | screenshots are weak evidence alone | Require Playwright/DOM/console evidence plus viewport screenshots; subjective taste stays with a human. |
| Reviewer quality | same model/provider by default | For high-risk work, pin a different strong model/provider through `reviewProvider` / `reviewModel`. |

These are intentionally outside the first review-gate release. The core bet is
one trusted verdict and one blocked task when humans are needed, not a larger
orchestration surface.
