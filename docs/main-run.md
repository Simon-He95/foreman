# Main Run: a dispatcher, not a stronger worker

Foreman's main Run is intentionally not the agent that explores the repository,
designs the solution, or writes the code. It is the user's single conversation
and the fleet's **dispatcher and task compiler**.

That is why the main model can be cheaper than the worker model. It is also why
"use the strongest model for the main Run" is not a requirement in every
deployment.

## Responsibility split

| Main Run | Worker thread | Foreman control plane |
| --- | --- | --- |
| Understand the requested outcome | Explore the repository | Persist tasks and events |
| Ask one clarifying question when needed | Design and implement | Choose workspace |
| Write a bounded brief and optional acceptance | Run tests and tools | Route model / effort |
| Choose worker category or route | Produce the delivery | Verify completion contracts |
| Report the receipt or look up one task | Return a result | Run independent review and state transitions |

The main Run does not need project context in its own model window. It can ask
the ledger for one task's details when the user explicitly asks for them.

## What is deterministic, and what still needs judgment

The control plane owns the parts that must not depend on model luck:

- task ids, queue, leases, retries, state transitions;
- workspace selection and dirty snapshots;
- provider/model preflight and routing;
- completion contracts;
- review scheduling and verdict parsing;
- compact receipts and bounded context.

The main model still needs judgment for:

- intent: is this a status question, a new task, or a correction?
- scope: what is in and out of the requested outcome?
- acceptance: what would make the delivery acceptable?
- risk: is this ambiguous, destructive, security-sensitive, or high-impact?
- timing: should it dispatch now, ask one question, or wait for the user?

That is a smaller job than implementation, but it is not zero. A model that
cannot reliably emit a valid `add_task` with a meaningful brief is not a viable
dispatcher.

## The task contract

`add_task` requires a meaningful `title` and `brief`. `acceptance` is optional:
when the user did not state one, the reviewer infers the minimum behavior from
the brief rather than inventing a new design standard. The leader is instructed
not to design or explore in its own context.

```json
{
  "type": "add_task",
  "title": "Fix expired-session redirect",
  "brief": "Expired sessions stay on protected pages. Redirect to login and preserve the intended path.",
  "acceptance": "expired sessions redirect to login; a valid session reaches the original page; no unrelated changes",
  "category": "coding"
}
```

The daemon rejects an action without a meaningful brief. It does not require the
main model to know how to implement the task.

## Model strategy

Use the main model for **dispatch quality**, not for implementation depth:

- cheap/medium main model for routine, explicit requests;
- stronger main model for ambiguous, multi-constraint, or high-risk requests;
- strong worker/reviewer models for code, research, and verification;
- pin reviewer provider/model independently when the default worker target is
  not independent enough.

The main and worker models are configured separately. The main model is not
inferred from the worker tier. The product claim is not "any small model works";
it is "the main Run does not need to be a worker-grade model, because the
control plane and workers carry the rest."

A future automatic escalation policy should choose a stronger main model for
ambiguous/high-risk turns. Until then, choose `leaderModel` per master and use a
separate high-risk master if a deployment needs that separation.

The ACP surface does not trust a prose claim of dispatch. When a turn creates
tasks it appends the actual task ids; failed `add_task` actions are shown as
`派发失败`; if the reply says “已派” but no task was confirmed, it appends a
warning. A recurring-monitoring action becomes a durable watch; a combined
fix-plus-monitor request becomes a one-time fix task plus a watch. A cadence
change is an in-place `update_watch` (10m to 20m keeps the same watch id). The
watch creates fresh one-shot tasks on each tick, so a worker never owns the
clock.
See [watches](watches.md) for the lifecycle and notification behavior.

## Prompt budget

The leader prompt is deliberately split into a small role/output contract and a
compact state card. The leader gets at most four rows per active/recent section,
four recent events, and six recent chat lines; detailed task results are fetched
through `lookup` instead of being copied into every turn.

The static prompt must not become a bugfix log. If a rule can be enforced by the
server or ACP layer (task ids, project roots, review scheduling, recurring
monitoring, retries, action limits, workspace choice), it belongs in code, not
in another instruction paragraph. Prompt changes should be reviewed against a
size and behavior test, just like code changes.

`promptBudgetChars` (default 16000) bounds optional prompt context. If
lookup/events/chat push it over budget, recent chat is dropped first, then
recent events, then lookup is clipped with an explicit truncated marker. The
current user message is protected from this trimming; if the base contract plus
the user message itself exceeds the configured budget, the message wins.

## Context compaction and historical tasks

Foreman rebuilds the leader prompt from SQLite on every turn; model-side
compaction cannot erase the ledger. The compact prompt only carries recent
tasks and recent chat. Older progress is recovered with `lookup` by stable task
id or an exact/prefix task title; `foreman status --json` and the dashboard show
the full ledger independently of model context.

A generic phrase like “之前那个任务” without an id or distinctive title may be
ambiguous because the prompt intentionally does not inject all history. Ask for
the task id, a distinctive title, or use the dashboard; do not expect the model
to remember a compacted conversation without a ledger lookup.

## Context budget

Long-running sessions need a context budget, not a giant prompt:

- review children have their own T3 thread and full review data in the ledger;
- the master receives a compact receipt controlled by `notifyDetail`;
- the leader sees bounded recent events/chat and a bounded state card;
- details are fetched through `lookup`, not kept in the prompt forever;
- `notifyDetail: "full"` is an explicit opt-in for longer receipts.

The prompt itself is a short operating contract plus structured state, not a
wall of exception rules. Changing the policy should usually mean changing
deterministic code or the task schema, not adding another paragraph for the
model to remember.

## Quality gates

A cheap dispatcher is only credible when the surrounding system catches bad
dispatch:

1. **Brief required** — no empty `add_task`.
2. **Acceptance optional but explicit** — reviewer does not invent new product
   scope.
3. **Deterministic routing** — model/effort can be omitted by the main model.
4. **Contract verification** — a worker reply alone cannot complete a task.
5. **Independent review** — `pass` / `fail` / `needs_human` against the task.
6. **Truthful lifecycle** — no false `cancelled`; unconfirmed stops are
   `blocked`.
7. **Evidence on demand** — full review details stay in SQLite/API and are not
   injected into the main conversation.

## Recorded dispatch dogfood

A real `POST /api/ask` turn was run on 2026-12-01 with:

- main Run model: DimAgent `deepseek-v4.1-flash` (the cheap dispatcher);
- worker/reviewer: T3 Dim worker, isolated worktree from a dirty snapshot;
- task: `tsk_mx3ymk6s_6b9c61`, review `tsk_mx3ymuqp_b61c06`;
- main reply: `已派出 1 个 worker ...` with one `add_task`;
- result: `done` / `pass`; main checkout untouched.

The first attempt also exposed two deterministic gaps that are now fixed:
unsupported tier-default effort falls back to the model default, and a writing
brief labeled `light` is detected as mutating and isolated in a worktree. This
is exactly the intended product boundary: the main model can be cheap, but the
control plane must not depend on its category label for safety.

This is one dogfood, not a model benchmark. Use the matrix below before claiming
a particular small model is production-ready for every workload.

## How to evaluate a cheaper main model

Run the same representative prompts with small/medium/strong main models and
compare:

- valid JSON/action rate;
- percentage of `add_task` calls with a meaningful brief;
- missed clarification rate (dispatch when information is missing);
- duplicate/unsafe dispatch rate;
- acceptance completeness and reviewer false-pass rate;
- end-to-end task pass rate and total cost.

Do not select a main model from a single happy-path chat. Measure dispatch
quality, because the main model's output is the worker's starting context.

## Related

- [Delivery flow](delivery-flow.md) — what the user sees from request to receipt
- [Review gate](review-gate.md) — acceptance precedence and evidence reuse
- [Models and effort](models-and-effort.md) — worker tiers and routing
- [Concepts](concepts.md) — master, worker, task, and ledger semantics

- [Watches](watches.md) — durable scheduled checks and their notification lifecycle.
