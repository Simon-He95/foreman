# Workspace isolation

This is a design proposal for how Foreman should choose a workspace for a task.
It is intentionally a control-plane decision, not an agent decision.

## Current behavior (the gap)

The dispatched worker does **not** inspect the repository or decide whether to
use a worktree. The T3 adapter follows configuration:

- `t3Worktree: true` asks T3 to create a worktree for the thread;
- `t3Worktree: false` runs in the project checkout;
- an artifact or `requireDiff` contract currently forces the main checkout so
  the contract can be verified against `task.project_path`.

There is no inspection of the current branch, staged/unstaged changes, or
untracked files. The worker cannot know that the main checkout is dirty unless
the prompt says so.

There is also an inconsistency to fix: `loadConfig` defaults `t3Worktree` to
`true`, while `foreman init` currently writes `t3Worktree: false`. A freshly
initialized installation therefore runs in the main checkout, not a worktree.

This is unsafe for a coding-agent product: a worker can collide with the user's
temporary edits, and a review can inspect the wrong tree.

## Decision

**The control plane owns workspace selection. The worker never chooses by
itself.**

A worker choosing a worktree from inside an agent turn is nondeterministic and
can make the safety property depend on model behavior. Foreman should inspect
the repository deterministically before starting the T3 thread, record the
decision in the ledger, and put a workspace manifest in the prompt.

The policy should be:

> Never let a code-mutating worker touch a dirty user checkout by default. If
> isolation is impossible, block the task instead of silently falling back to
> the main tree.

## Policy

Add `workspaceMode`:

- `auto` — default; choose by task intent and repository state;
- `always` — isolate every task;
- `never` — use the main checkout; code tasks are blocked if the checkout is
  dirty unless the user explicitly opts in.

| Task intent | Clean checkout | Dirty checkout |
| --- | --- | --- |
| Code mutation / `--require-diff` / artifact-producing code task | worktree from current `HEAD` | worktree from a **dirty snapshot** |
| Research / review / read-only | main checkout | main checkout (read-only sees the user's state) |
| Explicit `--workspace always` | worktree | worktree + snapshot |
| Explicit `--workspace never` | main checkout | main checkout only with explicit opt-in; otherwise blocked |

“Dirty” means staged changes, unstaged changes, or untracked files under the
project root. Ignored files are not included by default.

## Workspace decision before start

The daemon should inspect the project with read-only git commands:

```text
git rev-parse --show-toplevel
git rev-parse HEAD
git symbolic-ref --short HEAD
git status --porcelain=v1 -z
git ls-files --others --exclude-standard -z
```

Then it records:

```text
workspace_mode      auto | always | never
workspace_kind      worktree | main | snapshot-worktree
workspace_path      absolute path used by the worker
workspace_base      base branch/sha
workspace_branch    branch used by the worktree, if any
workspace_dirty     true | false
workspace_snapshot  ref used for a dirty snapshot, if any
workspace_note      human-readable explanation
```

The T3 adapter receives this decision. It must not independently decide to run
in the main tree.

## Dirty snapshot

A worktree from `HEAD` does not include the user's uncommitted changes. If a code
task needs those changes, create a snapshot without touching the user's checkout:

1. `git stash create` creates a commit object for the current working tree and
   index without modifying the checkout. If there are no changes, use `HEAD`.
2. Create a ref such as
   `refs/foreman/workspaces/<task-id>/snapshot` pointing at that commit. This
   prevents garbage collection while the task runs.
3. Create the T3 worktree from that ref.
4. Copy untracked files from `git ls-files --others --exclude-standard` into the
   worktree. Enforce limits on file count and total bytes.
5. Tell the worker and reviewer that the worktree is a **snapshot**, not a
   branch checkout.

If the repository is unborn, the snapshot cannot be created, an untracked file
cannot be copied, or the size limit is exceeded, mark the task `blocked` with an
actionable error. Do not silently use the dirty main checkout.

The snapshot is an input to the task, not a commit in the user's branch. It can
be removed when the task and review are terminal. The ref and manifest remain
in the ledger for audit.

## Contracts and review

The current workaround of disabling worktrees for artifact/diff contracts must
go away. A task's `workspace_path` becomes the workspace for:

- artifact path resolution;
- `requireDiff` verification;
- test and build commands;
- review worktree context.

The review gate already accepts a worker worktree path; it should use the
recorded `workspace_path` rather than reconstructing it from a thread response.

## What the worker sees

The T3 brief should begin with a bounded machine-generated manifest:

```text
WORKSPACE
mode: isolated-worktree
path: /.../foreman-workspaces/tsk_...
base: main @ 1a2b3c4
branch: foreman/tsk_...
checkout: dirty snapshot (3 modified, 1 untracked)
do-not-touch: /path/to/user/main/checkout
```

For a read-only task:

```text
WORKSPACE
mode: main-checkout
path: /path/to/user/checkout
checkout: dirty (read-only; do not modify)
```

The worker may read the manifest and ask for clarification, but it cannot
silently switch the workspace. The ledger and prompt stay in agreement.

## Configuration and compatibility

Preferred configuration:

```json
{
  "workspaceMode": "auto",
  "workspaceBase": "HEAD"
}
```

`workspaceMode` is the new policy. The old `t3Worktree` flag remains as a
deprecated compatibility alias:

- `t3Worktree: true` → `always`;
- `t3Worktree: false` → `never`;
- absent → `auto`.

`foreman init` should write `workspaceMode: "auto"` and stop writing
`t3Worktree: false`. Existing configs are not silently changed; `foreman init
--force` or an explicit config edit adopts the new default.

Per-task overrides:

```bash
foreman add "fix login" --workspace auto
foreman add "inspect only" --workspace always
foreman add "run in main" --workspace never
```

`--worktree` / `--no-worktree` remain aliases for `always` / `never`.

## UI and audit

The task card and state card should show one workspace line:

```text
workspace: isolated worktree · snapshot of dirty main · main untouched
workspace: main checkout · dirty · read-only
```

A dirty main checkout should be visible before the user thinks the worker used
it. A blocked workspace decision must say why and what the user can do.

## Failure modes

- **No git repository:** no worktree is possible. `auto` blocks code mutation
  unless the user explicitly chooses `never`; read-only can use main.
- **Unborn branch:** no base commit. Block code tasks with an actionable error.
- **Untracked files:** include them in the snapshot within limits, or block;
  never silently omit them from a code task that may depend on them.
- **Submodules:** record them; if the snapshot cannot reproduce them, block
  rather than pretending isolation is complete.
- **Large/binary dirty state:** apply a size limit; block with a reason.
- **Concurrent tasks:** each code task gets its own worktree; no two workers
  share a main checkout.
- **Retry:** choose a fresh workspace and snapshot for the new attempt; clean up
  the old workspace after the old attempt is terminal.

## Non-goals

- Letting the model decide whether it wants a worktree.
- A general sandbox or secret boundary.
- Automatically merging a worktree into the user's branch. Merge/apply is a
  separate reviewed action.
- Reimplementing T3's worktree UI. Foreman chooses and records the workspace;
  T3 executes in it.

## Acceptance tests

Implementation is not complete until these pass:

1. Clean code task creates a worktree; the main checkout remains byte-for-byte
   unchanged.
2. Dirty code task uses a snapshot containing staged, unstaged, and untracked
   files; the main checkout remains unchanged.
3. Read-only task uses the main checkout and is visibly marked dirty/read-only.
4. Artifact/diff contracts resolve against the worktree, not main.
5. Review gate sees the same workspace and snapshot as the worker.
6. Unborn branch, snapshot failure, and size limit produce `blocked`, never a
   silent main-tree fallback.
7. `workspaceMode: always|never|auto` and legacy `t3Worktree` mapping are
   covered by tests.
8. A retry gets a fresh workspace and does not reuse a dirty old attempt.
