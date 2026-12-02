# Why Foreman

> T3 Code runs the agents. Foreman makes a stream of ad-hoc work survivable.

Foreman is for one operator running several coding-agent tasks at once and
asking, repeatedly:

- what is actually running?
- did it really finish?
- what was lost when the control plane restarted?
- why did that one stop?
- what happened ten minutes ago?

T3 already owns the agent runtime and thread UI. Foreman does not compete with
that. It adds the operational layer T3 does not try to be.

## The three promises

### 1. No duplicate, no silent loss

Task intake can carry an idempotency key. Leases and heartbeats distinguish
"running" from "silent". A missing T3 thread becomes `lost`, not an optimistic
`done`. The daemon and SQLite ledger survive control-plane restarts.

### 2. "Done" is a fact, not a message

An agent ending its turn is not proof of completion. A task can require a
completion token, a non-empty artifact, an artifact marker, or a git diff.
Failure becomes `blocked` with the exact contract error, not a false success.
On real T3 tasks the verified-delivery gate is risk-scoped: code changes,
artifact/diff work, high-risk operations, and explicit `--review` get an
independent `pass` / `fail` / `needs_human` verdict. Simple lookups, messages,
and Q&A skip it. The review thread is internal/admin; the operator sees the
verdict, evidence, and reused/run/skipped counts in the delivery report, not raw
JSON or a second thread to inspect.

### 3. One operator answer

The long-lived master session is the interface. It dispatches work, answers
questions that need no execution directly, absorbs completions, and can look up
the ledger for a task's brief, result, error, and event trail without making the
operator visit every thread. A task produces a start receipt and one final
delivery report; the terminal status card is folded into that report.

## T3 boundary

| Layer | Owns |
| --- | --- |
| T3 Code | agent execution, providers/models, threads/runs, approvals, diffs/worktrees, native Workflows, thread UI |
| Foreman | dynamic task queue, durable lifecycle, idempotency, leases/recovery, completion contracts, routing policy, one-session operations surface |

If the work is one thread or a fixed pipeline, use T3 directly. If the work is a
moving queue that must survive restarts and be explainable later, use Foreman.

## Proof in 90 seconds

```bash
npm run demo:resilience
```

The demo shows the three durability promises against the deterministic mock
adapter:

1. duplicate intake returns the same task;
2. an agent result without the required token becomes `blocked`;
3. a running task survives a control-plane restart and completes once.

The test suite also covers direct answers and risk-scoped review, so simple work
does not create a task or a second review thread.

For real T3 coverage and CI evidence, see [verification.md](verification.md).

## 1.0 scope

In scope:

- idempotent intake, durable state, leases, restart recovery
- completion contracts and explicit blocked states
- one-session status/detail lookup
- health, metrics, doctor, migration safety
- T3 worker/master integration and first-run setup

Explicitly later:

- T3 Workflows replacement
- high-availability/multi-control-plane
- full Windows worker/launchd parity
- budget enforcement and billing
- multi-master/multi-tenant routing

## What to watch

These are the product metrics that distinguish an operations layer from a
dashboard:

- duplicate intake avoided
- tasks lost after restart
- automatic/manual retries
- completion-contract rejection rate
- age of oldest queued/running task
- notification delivery failures

`/api/metrics` exposes the first five directly; notification delivery is covered
by `master test` and the notifier tests.
