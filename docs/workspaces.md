# Workspace isolation

This is the implemented workspace-isolation policy. It is intentionally a
control-plane decision, not an agent decision.

## Why control-plane selection

The dispatched worker does **not** inspect the repository or decide whether to
use a worktree. Earlier versions followed a `t3Worktree` boolean, could run a
code task in a dirty main checkout, and forced artifact/diff contracts into the
main tree. A worker could collide with the user's temporary edits, and review
could inspect the wrong tree.

`workspaceMode` replaces that ambiguity. `foreman init` writes
`workspaceMode: "auto"`; `t3Worktree` remains a compatibility alias. Artifact
and diff contracts and review checks now use the recorded workspace.

## Decision

**The control plane owns workspace selection. The worker never chooses by
itself.** The implementation lives in `src/workspace.mjs`; the daemon prepares a
workspace before the T3 thread starts and records the result on the task.

A worker choosing a worktree from inside an agent turn is nondeterministic and
can make the safety property depend on model behavior. Foreman inspects the
repository deterministically before starting the T3 thread, records the
decision in the ledger, and puts a workspace manifest in the prompt.

The policy is:

> Never let a code-mutating worker touch a dirty user checkout by default. If
> isolation is impossible, block the task instead of silently falling back to
> the main tree.

## Policy

`workspaceMode`:

- `auto` — default; choose by task intent and repository state;
- `always` — isolate every task;
- `never` — use the main checkout; code tasks are blocked if the checkout is
  dirty. Use `auto` or `always` for dirty code work.

| Task intent | Clean checkout | Dirty checkout |
| --- | --- | --- |
| Code mutation / `--require-diff` / artifact-producing or mutating brief | worktree from current `HEAD` | worktree from a **dirty snapshot** |
| Research / review / read-only | main checkout | main checkout (read-only sees the user's state) |
| Explicit `--workspace always` | worktree | worktree + snapshot |
| Explicit `--workspace never` | main checkout | code task blocked when dirty |

“Dirty” means staged changes, unstaged changes, or untracked files under the
project root. Ignored files are not included by default.

## Workspace decision before start

The daemon inspects the project with read-only git commands:

```text
git rev-parse --show-toplevel
git rev-parse HEAD
git symbolic-ref --short HEAD
git status --porcelain=v1 -z --untracked-files=all
```

Then it records:

```text
workspace_mode      auto | always | never
workspace_kind      worktree | main
workspace_path      absolute path used by the worker
workspace_base      base branch/sha
workspace_branch    branch used by the worktree, if any
workspace_dirty     true | false
workspace_snapshot  ref used for a dirty snapshot, if any
workspace_note      human-readable explanation
```

The T3 adapter receives this decision. It must not independently decide to run
in the main tree. Because a cheap dispatcher can mislabel a writing task as
`light`, `auto` also recognizes a small deterministic set of mutating verbs in
the title/brief (for example create/write/fix/rename and their Chinese
equivalents) and isolates those tasks.

## Dirty snapshot

A worktree from `HEAD` does not include the user's uncommitted changes. If a code
task needs those changes, Foreman builds a snapshot without touching the user's
checkout:

1. `git read-tree HEAD` into a temporary `GIT_INDEX_FILE`;
2. `git add -A` against that temporary index;
3. `git write-tree` and `git commit-tree` create a commit object;
4. `git update-ref refs/foreman/workspaces/<task-id>` keeps the commit alive;
5. T3 creates the worktree from that ref.

The snapshot includes staged, unstaged, and untracked **non-ignored** files. It
does not modify the user's index or checkout. A clean tree uses `HEAD` (or the
configured `workspaceBase`/`t3WorktreeBase`).

The snapshot is an input to the task, not a commit in the user's branch. The ref
and manifest remain in the ledger for audit.

## Contracts and review

A task's `workspace_path` is the workspace for:

- artifact path resolution;
- `requireDiff` verification;
- test and build commands;
- review worktree context.

`verifyContract` resolves against `task.workspace_path || task.project_path`.
The review gate receives the recorded worktree path and a workspace manifest,
so it inspects the same tree as the worker rather than reconstructing the path
from an unrelated thread response.

## What the worker sees

The T3 brief begins with a bounded machine-generated manifest:

```text
WORKSPACE
mode: isolated-worktree
path: (created by T3)
base: refs/foreman/workspaces/tsk_...
checkout: dirty snapshot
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
- `t3Worktree: false` → `auto` (older `foreman init` wrote false by default;
  use explicit `workspaceMode: never` to force the main checkout);
- absent → `auto`.

`foreman init` writes `workspaceMode: "auto"` and no longer writes
`t3Worktree: false`. Loading an older config maps `t3Worktree: false` to
`auto`; the file itself is not rewritten. Set `workspaceMode: "never"`
explicitly to force the main checkout.

Per-task overrides:

```bash
foreman add "fix login" --workspace auto
foreman add "inspect only" --workspace always
foreman add "run in main" --workspace never
```

`--worktree` / `--no-worktree` remain aliases for `always` / `never`.
Explicit `FOREMAN_T3_WORKTREE` values are mapped the same way as config-file
values; set `FOREMAN_WORKSPACE_MODE` when you want a definitive new policy.

## UI and audit

The task card, state card, and CLI show one workspace line:

```text
workspace: isolated worktree · snapshot of dirty main · main untouched
workspace: main checkout · dirty · read-only
```

A dirty main checkout is visible before the user assumes the worker used it. A
blocked workspace decision says why and what the user can do.

## Failure modes

- **No git repository:** no worktree is possible. `auto` blocks code mutation
  unless the user explicitly chooses `never`; read-only can use main.
- **Unborn branch:** no base commit. `auto`/`always` code tasks block with an
  actionable error; `never` explicitly uses the main checkout.
- **Untracked files:** included in the snapshot (non-ignored); they are not
  silently omitted.
- **Ignored files:** not included in the snapshot. A task that requires ignored
  files must make that explicit or use a different workspace policy.
- **Large/binary dirty state:** there is no size limit in this release; the
  snapshot may be large. This is a known limit, not a silent fallback.
- **Concurrent tasks:** each code task gets its own worktree; no two workers
  share a main checkout.
- **Retry:** the new attempt runs workspace preparation again; the task-id
  snapshot ref is refreshed and the new outcome is recorded.

## Non-goals

- Letting the model decide whether it wants a worktree.
- A general sandbox or secret boundary.
- Automatically merging a worktree into the user's branch. Merge/apply is a
  separate reviewed action.
- Reimplementing T3's worktree UI. Foreman chooses and records the workspace;
  T3 executes in it.

## Acceptance tests

Covered by `test/workspace.test.mjs` and the integration suite:

1. Clean code task creates a worktree; the main checkout remains unchanged.
2. Dirty code task uses a snapshot containing tracked and untracked changes; the
   main checkout remains unchanged.
3. Read-only task uses the main checkout and is visibly marked dirty/read-only.
4. Artifact/diff contracts resolve against the worktree, not main.
5. Review gate sees the same workspace and snapshot as the worker.
6. No-git or `never` plus a dirty code task blocks; it never silently falls back
   to the main tree.
7. The daemon prepares the workspace before starting a T3 task.
8. Legacy `t3Worktree` configs map to `auto`/`always`.

Not covered in this release: snapshot size limits, submodule reproduction, and
automatic cleanup of old snapshot refs.
