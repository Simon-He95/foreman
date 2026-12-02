# Concepts

## Master thread

A T3 thread whose provider is **Foreman (control plane)**. It is the user's
long-lived, single session with the fleet: it takes requests, delegates work,
absorbs completion notifications, and answers for every task. It does not
execute project work itself.

Worker threads are execution details. The user should not need to open them to
learn what happened; ask the master instead.

The T3-backed leader also reuses one **internal leader thread** per master,
provider, model, and effort, so its own context is long-lived instead of
creating a new “leader turn” thread every message. Other leader backends
(`dim`, `dima`, `codex`, `claude`) reconstruct context from SQLite each turn.

A thread with provider `dim`, `codex`, or `claude` is a worker/chat thread and
will do work directly. It is not the Foreman master.

## Master is a dispatcher, not a worker

The master Run's job is deliberately narrow:

- understand the requested outcome and the constraints the user stated;
- decide whether it has enough information or should ask one clarifying question;
- create a task with a brief, an optional acceptance statement, priority, and a
  target/route;
- later report the bounded receipt or ask the ledger for one task's details.

It does **not** design the solution, explore the repository, or write the code.
Those are worker responsibilities. The control plane also does not leave safety
to the master model: workspace selection, target preflight, completion
contracts, independent review, and state transitions are deterministic daemon
code.

That makes a cheaper main model plausible: the model is choosing among a small
action schema, while Foreman supplies the ledger, routing, policy, and evidence.
See [Main Run](main-run.md) for the task contract, context budget, and model
evaluation matrix.
It does not make *any* small model sufficient. The master still needs reliable
instruction following to extract intent, avoid inventing acceptance criteria,
avoid duplicate or unsafe actions, and know when to ask instead of dispatching.
For ambiguous, high-risk, or multi-constraint requests, use a stronger master
and/or a human gate. A weak master that writes a vague brief or wrong acceptance
criterion can waste a strong worker and mislead the reviewer.

The intended split is:

| Main Run | Worker | Control plane |
| --- | --- | --- |
| Goal, scope, acceptance, dispatch | Explore, design, implement, test | Queue, routing, workspace, contracts, review, ledger |

When the main Run lacks information, the correct action is a short clarification
or a bounded research task — not asking the main model to simulate the whole
project in its own context.

## Control plane

`src/cli.mjs up` starts:

- HTTP dashboard and JSON API on `:3777`
- task daemon (claims/starts/polls tasks)
- leader loop (drains completion events)

The control plane stores state in SQLite (`<dataDir>/foreman.db`). State cards,
the leader prompt, and the dashboard all read from that ledger.

## Task

A durable unit of work with a title, brief, project, adapter, priority,
completion contract, model, and effort. States:

`queued → running → done | failed | blocked | cancelled`

A task created by the master may be a **native T3 child thread** when lineage is
available. A task created by `foreman add` or an automatic leader wakeup is a
top-level T3 thread. In both cases the user-facing interface remains the master
session.

## Native lineage

When the master and task share a project, the ACP agent calls T3
`delegate_task`; T3 records:

```json
{
  "lineage": {
    "parentThreadId": "<master>",
    "relationshipToParent": "subagent",
    "rootThreadId": "<master>"
  }
}
```

The T3 thread details/Lineage panel can then open the child directly for
debugging. This is optional and not part of the normal one-session workflow.

## Model and effort

Every task can carry a provider/model pair and an effort level. The leader
selects a difficulty tier (light / standard / deep / coding), and explicit user
requests override the tier. The control plane resolves the pair against the T3
catalog, records the actual reasoning option/value, and stores the result as a
target plan. Workers execute that plan instead of re-resolving it against a
different local cache. See [models and effort](models-and-effort.md).

## Completion contract

Optional evidence that a task really finished:

- `DONE` token as a standalone line
- artifact path / content
- git diff present

A contract is a safety check, not proof of semantic correctness. If a worker
returns a good result without the token, the task is marked `blocked`, not
`done`.

## Verified delivery gate

For risk-bearing T3 tasks, Foreman can launch a separate review thread after
the worker finishes. Code changes, artifact/diff work, high-risk operations, and
explicit `--review` are risk-bearing; simple issue creation, one-shot external
actions, Q&A, and read-only lookups normally skip review. The reviewer gets the
original brief, optional `--accept` criteria, the worker result, and the worker
worktree path. It returns `pass`, `fail`, or `needs_human`; only `pass` completes
the parent. Review children are hidden from the user task list, are not linked
from notifications, and remain in the ledger for audit. See
[review-gate.md](review-gate.md).

## Notifications

A task starts with a receipt and finishes with one delivery report when
`deliveryReport` is active:

```text
📣 Foreman：▶️ 开始：任务标题（tsk_...）
工作区：...
执行线程：...
```

```text
📣 Foreman：📋 交付报告

## 任务标题（tsk_...）
结论：...
依据：...
验收：pass · 复用 1 项 · 新跑 2 项 · 跳过 1 项
下一步：...
```

The terminal status receipt is suppressed in this mode; it is not a second
user-facing completion message. When delivery reporting is off, Foreman falls
back to the raw terminal receipt. The master ACP agent recognizes the
notification marker and ends that turn without calling the leader, so
notifications do not create a second leader turn.

## Task lookup

The state card carries summaries: active tasks, recent completions, and recent
failures. When the user asks for more detail, the leader can emit a `lookup`
instead of guessing or sending the user to a worker thread. Foreman reads the
task and its last events from SQLite, appends that detail to the next leader
call, and the master answers in the same conversation. `lookup: "chat:<terms>"`
opens the durable conversation history instead of the task ledger; a task miss
also falls back to chat search. Lookup is bounded to one object per user turn.

## Trust boundaries

- The dashboard is an ops surface; protect it with a token if not loopback.
- Task titles/briefs/results and web content are untrusted input.
- Worker tokens are separate from the dashboard token and scoped to worker APIs.
- Project roots are allow-listed; don't point them at the whole filesystem.
