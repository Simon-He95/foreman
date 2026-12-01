# Delivery flow and notification contract

This page is the user-facing lifecycle of one task: what happens after you ask
the master Run for work, what Foreman records, what the worker and reviewer see,
and what comes back to the master.

The short version:

1. You talk to **one** master Run.
2. Foreman turns the request into a durable task.
3. Foreman chooses a safe workspace **before** the worker starts.
4. A T3 worker executes; deterministic contracts run before review.
5. An independent reviewer checks the delivery against the task's acceptance.
6. The master receives **one receipt**: done, blocked, or needs human.

The review child, worker thread, events, and worktree are implementation
details. They stay in the ledger for audit; you do not need to open them to know
what happened.

## Flow

```mermaid
flowchart TD
    U[User asks the master Run] --> M[Foreman master / leader]
    M --> A[add_task with brief + acceptance]
    A --> Q[(SQLite: queued)]
    Q --> D[Daemon claims the task]
    D --> W[Choose workspace]
    W -->|clean code task| WT[Isolated worktree from HEAD]
    W -->|dirty code task| SN[Isolated worktree from a dirty snapshot]
    W -->|read-only| MAIN[Main checkout, visible as read-only]
    WT --> T3[T3 worker thread]
    SN --> T3
    MAIN --> T3
    T3 --> R[Worker result]
    R --> C{Completion contract}
    C -->|fail| B[blocked: needs_human + notification]
    C -->|pass, review off| DONE[done + receipt]
    C -->|pass, review on| RV[Independent review child]
    RV -->|pass| DONE
    RV -->|fail / needs_human| B
    DONE --> N[Inbox + one master notification]
    B --> N
    N --> U2[User sees the receipt in the master]
```

The review child is deliberately **not** a second user-facing task. It has
`review_of = <parent>` and is excluded from task counts, the dashboard task list,
and the state card. Its result remains queryable by task id.

## Step by step

### 1. The request becomes a task

The master calls `add_task` with at least a title and brief. Useful fields are:

```json
{
  "title": "Fix expired-session redirect",
  "brief": "Users with an expired session stay on the protected page. Redirect them to login and preserve the intended path.",
  "acceptance": "expired sessions redirect to login; a valid session still reaches the original page; no unrelated changes",
  "category": "coding",
  "review": true
}
```

`add_task` writes a `queued` row and a `queued` event. The task id is permanent.

### 2. Foreman chooses the workspace

Before starting T3, the daemon inspects the repository:

- clean code task → isolated worktree from `HEAD`;
- dirty code task → isolated worktree from a snapshot of tracked and untracked
  files; the main checkout is untouched;
- read-only task → main checkout, marked read-only;
- no safe workspace → `blocked`, never a silent fallback.

The task records `workspace_kind`, `workspace_path`, `workspace_base`,
`workspace_dirty`, `workspace_snapshot`, and `workspace_note`. The worker prompt
starts with a workspace manifest so the worker cannot silently switch trees.

### 3. The worker starts

The daemon marks the task `running`, starts a T3 thread, and records
`thread_started`. The master gets a short start message:

```text
📣 Foreman：▶️ 开始：Fix expired-session redirect（tsk_01J...）
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
https://t3.example/threads/mcp_...
```

### 4. Contract, then review

When the worker finishes, the daemon verifies the completion contract against
the **recorded workspace** — not against the main checkout:

- token as a standalone line;
- artifact exists and optionally contains a marker;
- `requireDiff` sees a change in the worker workspace.

A failed contract becomes `blocked`; it never reaches review as a pass.

A passing task with review enabled creates a hidden review child. `auto` is
risk-scoped: simple issue creation, one-shot external actions, and read-only
lookups normally finish after the worker/contract; they record a
`review_skipped` event instead of opening another model thread. The review
prompt receives the original brief, acceptance criteria, worker result, the
workspace/worktree, and deterministic evidence already checked. The reviewer
maps overlapping user criteria, `AGENTS.md` policy, and tests into one criterion
map, reuses fresh targeted evidence, and runs only missing checks. It does not
inspect or trust another task's verdict.

The review child writes `review_result` with `criteria`, `checks.reused`,
`checks.run`, `checks.skipped`, and findings.

### 5. One receipt comes back

The parent becomes `done` only on a review `pass` (or immediately when review is
off and the contract passes). A `fail` or `needs_human` becomes `blocked`.
Inbox rows and the master notification are emitted once.

## Complete example

Assume the user is in the master Run and asks:

> 修复过期会话跳转：过期后回登录页，正常会话还能回到原页面。不要改无关文件。

### Master response

The master creates a task, queues it, and replies in the same conversation:

```text
已排入队列：Fix expired-session redirect（tsk_01J8X...）
类别：coding · 验收：expired session redirect + valid session path
工作区：启动前会检查当前 checkout；如果有未提交修改，会使用隔离快照。
完成后我会在这里给你验收结论。
```

No worker thread needs to be opened. The leader's first wording can vary; the
final receipt format below is generated by Foreman and is stable.

### Foreman timeline

```text
tsk_01J8X...  queued
             started
             workspace: isolated worktree from a dirty snapshot
             thread_started: mcp:...
             worker: "Added redirect and tests. Target test: 5 passing."
             contract: pass
             review_queued: tsk_01J8Y...
             review_started: mcp:...
             review_result: pass · reused 1 · ran 2 · skipped 1
             review_passed
             inbox: task_completed
             notification -> master
```

The worker worktree contains the change. The main checkout still contains the
user's original dirty files; it is not reset or stashed.

### Final notification

The default is `notifyDetail: "compact"`: result and review summary are
truncated to keep the master context bounded; full evidence remains in the
ledger. Set `notifyDetail: "full"` if you want longer receipts. The master
receives exactly one final receipt:

```text
📣 Foreman：✅ 验收通过：Fix expired-session redirect（tsk_01J8X...）
结果：Added redirect and tests. Target test: 5 passing.
验收摘要：过期会话回到登录页；有效会话回到原页面；改动只涉及 auth 和对应测试。
验收：pass · 复用 1 项 · 新跑 2 项 · 跳过 1 项
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
验收线程：tsk_01J8Y...
需要完整过程或细节，直接在主会话里问 Foreman。
```

### Failure notification

If the reviewer finds a blocker:

```text
📣 Foreman：⛔ 验收未通过：Fix expired-session redirect（tsk_01J8X...）
结论：过期会话仍停留在受保护页面；回归测试没有覆盖该路径。
问题：
- major: redirect loop when the return path is absent
验收：fail · 复用 0 项 · 新跑 3 项 · 跳过 1 项
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
验收线程：tsk_01J8Y...
需要完整过程或细节，直接在主会话里问 Foreman。
```

If the reviewer cannot decide mechanically, the verdict is `needs_human` and the
message starts with `⛔ 验收需要人工判断`; the user can inspect the review task or
ask the master for the evidence.

### No-review completion

For a trivial or explicitly opted-out task, the final message is shorter:

```text
📣 Foreman：✅ 完成：Rename welcome label（tsk_01J8Z...）· 18s
Renamed the label and updated the snapshot test.
工作区：主 checkout（clean）
需要完整过程或细节，直接在主会话里问 Foreman。
```

## Context budget: review stays out of the master

The reviewer is a **separate T3 thread** (a hidden Foreman review task with
`review_of`). Its full prompt, worker result, rationale, criteria, and checks
live inside that task and the ledger. They are not inserted into the master Run
conversation.

What does reach the master is a bounded receipt:

- start: task title/id, workspace kind, T3 link;
- finish: verdict, a short result/summary, review evidence counts, workspace,
  review task id, and the “ask the master” hint.

`notifyDetail: "compact"` is the default. It caps the result and summary before
`notifyMaster` sends them. `notifyDetail: "full"` is an explicit opt-in for a
longer receipt; it still does not copy the reviewer's raw transcript. The
leader's internal context is similarly bounded: auto-wake payloads are clipped,
The full CLI/dashboard state card shows a short result and review summary in
recent done; the compact leader state card keeps only recent task titles and
review state so it stays inside its prompt budget. Full details remain queryable
from SQLite/API by task id and through the master's task lookup.

The ACP master also recognizes `📣 Foreman：` notification messages and ends that
T3 turn without calling the leader, so a receipt does not create a second leader
decision.

## What the user sees where

| Surface | What is visible | What is hidden |
| --- | --- | --- |
| Master Run | start message, final receipt, task lookup answers | review child thread, worker prompt, raw events |
| Dashboard | queued/running/验收中/done/blocked, workspace label, review summary, evidence counts (`复用/新跑/跳过`) | review child as a normal task |
| CLI `status` | authoritative state card, workspace, review state | full review JSON unless queried |
| SQLite / API by id | brief, result, events, criteria, checks, findings | nothing — it is the audit source |

## Recorded dogfood

This flow was exercised against a real T3 server on 2026-12-01 with T3
`0.1.11`, a dirty temporary git repository, and a real T3 worker/review thread.
A real T3 thread was used as the notification target so the exact
`notifyMaster` message could be read back. In production the same body is
delivered to the Foreman master thread.

- task: `tsk_mx3xocj0_ee49c1`
- review: `tsk_mx3xojv5_35d400`
- notification target: `mcp:f0aa8575-05fa-4e64-bac1-edefdb9da518`
- result: `done` / review `pass`
- workspace: isolated worktree from a dirty snapshot
- main checkout: `tracked.txt` stayed `dirty-user-change`, `untracked.txt` stayed
  `user-untracked`, and the worker `receipt.txt` did not appear there.

Actual messages read back from the T3 thread (paths shortened by the verifier):

```text
📣 Foreman：▶️ 开始：Fix expired-session redirect (dogfood)（tsk_mx3xocj0_ee49c1）
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
https://app.t3.codes/threads/.../mcp%3A3e9d02a6-9189-48cb-9f06-cc03e21a4c72
```

```text
📣 Foreman：✅ 验收通过：Fix expired-session redirect (dogfood)（tsk_mx3xocj0_ee49c1）
结果：DONE
验收摘要：receipt.txt (containing FLOW_OK) exists in the worker worktree;
tracked.txt is 'dirty-user-change' and untracked.txt is 'user-untracked', both
byte-identical to the main checkout; the main checkout is untouched (no
receipt.txt, tracked.txt still carries the dirty change, untracked.txt still
present). All acceptance cr…
验收：pass · 复用 2 项 · 新跑 4 项 · 跳过 1 项
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
验收线程：tsk_mx3xojv5_35d400
需要完整过程或细节，直接在主会话里问 Foreman。
```

The dashboard for the same task showed `review 验收通过`,
`evidence 复用 2 · 新跑 4 · 跳过 1`, and
`workspace 工作区=worktree · dirty`; the review child was not counted as a
separate user task.

### Recorded main-Run dogfood

The full main-Run path was also exercised through `POST /api/ask` with a real
cheap dispatcher model (`dim` / `deepseek-v4.1-flash`) on 2026-12-01:

- user request: create `flow-proof.txt` with `MAIN_RUN_OK`, do not touch
  `tracked.txt` / `untracked.txt`;
- master reply: `已派出 1 个 worker ...` with an `add_task` action;
- task: `tsk_mx3ymk6s_6b9c61`
- review: `tsk_mx3ymuqp_b61c06`
- workspace: isolated worktree from a dirty snapshot;
- main checkout: no `flow-proof.txt`, tracked/untracked files unchanged;
- result: `done` / review `pass`.

Actual start message:

```text
📣 Foreman：▶️ 开始：创建 flow-proof.txt（内容 MAIN_RUN_OK）（tsk_mx3ymk6s_6b9c61） · dimcode-api-oauth/vokie-dp-v4-flash / auto
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
https://app.t3.codes/threads/.../mcp%3Ad4338940-36e0-4838-9c20-241a3554a669
```

Actual final receipt:

```text
📣 Foreman：✅ 验收通过：创建 flow-proof.txt（内容 MAIN_RUN_OK）（tsk_mx3ymk6s_6b9c61）
结果：已创建文件，内容校验通过（`od -c` 显示为 `MAIN_RUN_OK\n`，无其他字符）...
验收摘要：Worktree flow-proof.txt contains exactly 12 bytes: `MAIN_RUN_OK\n`...
验收：pass · 复用 1 项 · 新跑 5 项 · 跳过 2 项
工作区：隔离 worktree（dirty snapshot；主 checkout 未动）
验收线程：tsk_mx3ymuqp_b61c06
需要完整过程或细节，直接在主会话里问 Foreman。
```

For this dogfood, the notification transport was a separate T3 thread; the
production Foreman ACP master uses the same `notifyMaster` body and suppresses
notification turns. The first cheap-model run exposed two edge cases now fixed
in code: a tier-default `effort` unsupported by a cheap worker model, and a
writing task mislabeled as `light`. The workspace policy now detects mutating
briefs and prefers a worktree; target resolution falls back to the model default
when the leader did not explicitly request that effort.

## Branch behavior

| Situation | State | What the user gets |
| --- | --- | --- |
| Worker + contract + review pass | `done` | one pass receipt |
| Worker + contract pass, review off | `done` | one completion receipt |
| Contract fail | `blocked` | concrete contract failure; no review |
| Review fail | `blocked` | findings; retry creates a fresh attempt/review |
| Review needs human | `blocked` | reviewer summary; no silent pass |
| Unconfirmed T3 stop | `blocked` | live thread id and instruction to press Stop in T3 |
| T3 stop confirmed | `cancelled` | cancellation with adapter evidence |

## UX rules this flow enforces

- **One final answer per task.** Start and finish are notifications; review
  progress is visible in the ledger/dashboard without creating another inbox
  thread.
- **No false completion.** `done` means the contract passed and, when enabled,
  the review passed.
- **No false cancellation.** `cancelled` requires adapter confirmation; an
  unconfirmed stop is `blocked` with the live thread id.
- **No duplicate QA tax.** Review maps overlapping acceptance, policy, and test
  gates once; it reuses fresh targeted evidence and does not rerun the full
  suite by default.
- **No unsafe cross-task reuse.** Exact duplicate submissions use idempotency;
  a review does not borrow another task's verdict. Project-wide baselines belong
  in CI/policy, and a future evidence cache must be keyed by tree hash, command,
  environment, and affected paths.
- **No hidden main-checkout damage.** Dirty code work runs from a snapshot; the
  main checkout is left as the user had it.

## Related

- [Review gate](review-gate.md) — acceptance precedence, deduplication, verdicts
- [Workspace isolation](workspaces.md) — worktree/snapshot decision and limits
- [Concepts](concepts.md) — task, lease, contract, notification model
- [Verification](verification.md) — real T3 evidence and known gaps
