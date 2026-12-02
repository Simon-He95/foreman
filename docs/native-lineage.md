# Native lineage

Native lineage is **optional**. The one-session interface does not depend on
opening child threads; query the master for task results and details.

When available, Foreman can create a task as a real T3 **subagent child thread**
under the master. This makes the T3 Thread details / Lineage panel useful for
debugging an execution.

## Flow

1. You send a prompt in a T3 thread whose provider is `foreman`.
2. The ACP agent calls `POST /api/ask` with `delegateTasks: true`.
3. The leader returns a pending `add_task` instead of inserting it directly.
4. While the master run is still active, the ACP agent calls T3 MCP
   `delegate_task` with the task brief, model, and effort.
5. T3 creates a child thread with:
   - `parentThreadId = master thread id`
   - `relationshipToParent = subagent`
6. Foreman calls `POST /api/tasks/import` and records the child as a running task.
7. The daemon polls the child, verifies the completion contract, notifies the
   master, and leaves details available through master task lookup.

## Requirements

- **Same project:** the master and the task must be in the same T3 project.
  Foreman compares canonical project paths (real paths) and records a
  `project_key` on tasks; a symlink or alternate path does not create a false
  project mismatch. T3 does not allow a local delegate into a different
  project. Use a master in `demo-repo` for tasks in `demo-repo`; a Scratch
  master falls back to top-level.
- **Active parent run:** delegation happens inside the master's ACP
  `session/prompt`, so the master run must still be active. Automatic leader
  wakeups happen outside a run and therefore create top-level tasks.
- **T3 MCP:** the Foreman provider process must have
  `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION` (T3 supplies these).
- **Known master checkout:** the Foreman ACP provider reports the master's
  `session.cwd`; Foreman stores it as `master_project:<threadId>` and includes
  it in the leader prompt. A project mismatch is therefore visible before the
  task is dispatched. It still falls back to a top-level worker because T3
  does not allow cross-project local delegation.

## Fallback behavior

If delegation is unavailable, Foreman falls back to a top-level `t3 thread
start`. The task still runs, but it will not appear under the master's lineage.
The master reply says that the fallback happened.

## Verification

```bash
foreman status
```

The task's `thread_id` will look like a normal T3 id (`mcp:...`) for a
top-level thread, or a delegated-task id
(`thread:delegated-task:...`) for a native child.

In the T3 DB:

```sql
select thread_id, title,
       json_extract(payload_json, '$.lineage.parentThreadId') as parent,
       json_extract(payload_json, '$.lineage.relationshipToParent') as rel
from orchestration_v2_projection_threads;
```

## Cross-project masters and the side panel

T3 only creates native lineage when the master and task are in the same project.
If the master is a Scratch/other-project thread, Foreman falls back to a
top-level worker, the master reply says so, and the T3 side panel has no native
parent/child relation to show. Open or create the master in the task's project
before expecting the clickable child/lineage experience.

The control plane adds the worker `执行线程` link to start and terminal
notifications, so a fallback task is still directly inspectable even when T3
has no native lineage. Review threads are internal/admin views; their links are
not included in user notifications, and the delivery report carries the verdict.

## Links

A native child link is returned as a T3 thread reference and may look like:

```text
t3-thread://v2/<project-id>/thread:delegated-task:...
```

Foreman stores an `https://app.t3.codes/...` link for the dashboard/notifications
while keeping the T3-native reference in the master message.
