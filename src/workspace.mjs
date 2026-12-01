import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function git(projectPath, args, { env = {}, allowFail = false } = {}) {
  const result = spawnSync("git", ["-C", projectPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 15000,
  });
  if (!allowFail && result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result;
}

function looksMutatingTask(task) {
  const text = `${task.title || ""} ${task.brief || ""}`;
  return /(fix|implement|create|write|edit|modify|delete|remove|rename|move|refactor|migrate|update|add|生成|创建|写入|修改|删除|移除|重命名|移动|重构|实现|修复|迁移|更新|新增|补上|编辑)/i.test(
    text,
  );
}

function countDirty(status) {
  return status
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean).length;
}

export function inspectWorkspace(projectPath) {
  const root = git(projectPath, ["rev-parse", "--show-toplevel"], {
    allowFail: true,
  });
  if (root.status !== 0) {
    return {
      git: false,
      projectPath,
      root: null,
      head: null,
      branch: null,
      dirty: false,
      dirtyCount: 0,
      reason: (root.stderr || root.stdout || "not a git repository").trim(),
    };
  }
  const head = git(projectPath, ["rev-parse", "HEAD"], { allowFail: true });
  if (head.status !== 0) {
    return {
      git: true,
      projectPath,
      root: root.stdout.trim(),
      head: null,
      branch: null,
      dirty: false,
      dirtyCount: 0,
      reason: "repository has no HEAD commit",
    };
  }
  const branch = git(projectPath, ["symbolic-ref", "--short", "HEAD"], {
    allowFail: true,
  });
  const status = git(
    projectPath,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { allowFail: true },
  );
  const dirtyCount = status.status === 0 ? countDirty(status.stdout) : 0;
  return {
    git: true,
    projectPath,
    root: root.stdout.trim(),
    head: head.stdout.trim(),
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    dirty: dirtyCount > 0,
    dirtyCount,
    reason: null,
  };
}

/**
 * Build a commit that represents the current working tree, including staged,
 * unstaged and untracked files, without touching the user's checkout. A
 * temporary index is used and a ref keeps the commit alive for the worktree.
 */
function createDirtySnapshot(projectPath, taskId, state) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-index-"));
  const indexPath = path.join(tempDir, "index");
  const ref = `refs/foreman/workspaces/${taskId}`;
  try {
    const env = { GIT_INDEX_FILE: indexPath };
    git(projectPath, ["read-tree", state.head], { env });
    git(projectPath, ["add", "-A"], { env });
    const tree = git(projectPath, ["write-tree"], { env }).stdout.trim();
    const headTree = git(projectPath, ["rev-parse", `${state.head}^{tree}`])
      .stdout.trim();
    if (tree === headTree) return { base: state.head, snapshot: null };
    const commit = git(
      projectPath,
      [
        "commit-tree",
        tree,
        "-p",
        state.head,
        "-m",
        `Foreman workspace snapshot ${taskId}`,
      ],
      {
        env: {
          GIT_AUTHOR_NAME: "Foreman",
          GIT_AUTHOR_EMAIL: "foreman@localhost",
          GIT_COMMITTER_NAME: "Foreman",
          GIT_COMMITTER_EMAIL: "foreman@localhost",
        },
      },
    ).stdout.trim();
    git(projectPath, ["update-ref", ref, commit]);
    return { base: ref, snapshot: ref };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function prepareWorkspace(task, config = {}) {
  const projectPath = task.project_path;
  const base = {
    mode: task.workspace_mode || config.workspaceMode || "auto",
    kind: "main",
    path: projectPath,
    base: null,
    branch: null,
    dirty: false,
    snapshot: null,
    note: null,
  };
  if (!projectPath || task.review_of || task.adapter !== "t3") {
    return {
      workspace_mode: base.mode,
      workspace_kind: "main",
      workspace_path: projectPath,
      workspace_base: null,
      workspace_branch: null,
      workspace_dirty: 0,
      workspace_snapshot: null,
      workspace_note: task.review_of
        ? "review task uses the main checkout; the worker worktree is provided in the prompt"
        : "non-T3 adapter; no worktree isolation",
    };
  }
  if (!["auto", "always", "never"].includes(base.mode)) {
    throw new Error(
      `unknown workspace mode: ${base.mode} (use auto, always, or never)`,
    );
  }
  const state = inspectWorkspace(projectPath);
  const mutating =
    task.category === "coding" ||
    Number(task.require_diff || 0) === 1 ||
    Boolean(task.artifact_path) ||
    looksMutatingTask(task);
  const wantsWorktree =
    base.mode === "always" || (base.mode === "auto" && mutating);
  if (!wantsWorktree) {
    if (base.mode === "never" && mutating && state.git && state.dirty) {
      throw new Error(
        "workspaceMode=never refuses a dirty checkout for a code task; commit/stash the changes or use auto/always",
      );
    }
    return {
      workspace_mode: base.mode,
      workspace_kind: "main",
      workspace_path: projectPath,
      workspace_base: state.head,
      workspace_branch: state.branch,
      workspace_dirty: state.dirty ? 1 : 0,
      workspace_snapshot: null,
      workspace_note: state.git
        ? state.dirty
          ? `main checkout is dirty (${state.dirtyCount} entries); task is read-only`
          : "clean main checkout"
        : "not a git repository; no worktree isolation",
    };
  }
  if (!state.git) {
    throw new Error(
      `workspaceMode=${base.mode} requires a git repository: ${state.reason || projectPath}`,
    );
  }
  if (!state.head) {
    throw new Error(
      `workspaceMode=${base.mode} requires a HEAD commit: ${state.reason || projectPath}`,
    );
  }
  if (state.dirty) {
    const snapshot = createDirtySnapshot(projectPath, task.id, state);
    return {
      workspace_mode: base.mode,
      workspace_kind: "worktree",
      workspace_path: null,
      workspace_base: snapshot.base,
      workspace_branch: state.branch,
      workspace_dirty: 1,
      workspace_snapshot: snapshot.snapshot,
      workspace_note: `isolated worktree from a snapshot of ${state.dirtyCount} dirty entries; main checkout untouched`,
    };
  }
  return {
    workspace_mode: base.mode,
    workspace_kind: "worktree",
    workspace_path: null,
    workspace_base: config.workspaceBase || config.t3WorktreeBase || "HEAD",
    workspace_branch: state.branch,
    workspace_dirty: 0,
    workspace_snapshot: null,
    workspace_note: "isolated worktree from a clean checkout",
  };
}

export function workspaceManifest(task) {
  if (!task || !task.workspace_kind) return "";
  const dirty = Number(task.workspace_dirty || 0) === 1 ? "dirty" : "clean";
  if (task.workspace_kind === "main") {
    return `WORKSPACE
mode: main-checkout
path: ${task.workspace_path || task.project_path}
checkout: ${dirty}
rule: do not modify the checkout unless the task explicitly asks for it`;
  }
  return `WORKSPACE
mode: isolated-worktree
path: ${task.worktree_path || "(created by T3)"}
base: ${task.workspace_base || "HEAD"}${task.workspace_branch ? ` (${task.workspace_branch})` : ""}
checkout: ${dirty}${task.workspace_snapshot ? " snapshot" : ""}
do-not-touch: ${task.project_path}
rule: all edits, tests, and artifacts must stay in this worktree`;
}

export function workspaceTaskPatch(workspace) {
  return {
    workspace_mode: workspace.workspace_mode,
    workspace_kind: workspace.workspace_kind,
    workspace_path: workspace.workspace_path,
    workspace_base: workspace.workspace_base,
    workspace_branch: workspace.workspace_branch,
    workspace_dirty: workspace.workspace_dirty,
    workspace_snapshot: workspace.workspace_snapshot,
    workspace_note: workspace.workspace_note,
    worktree_path: workspace.workspace_kind === "worktree" ? workspace.workspace_path : null,
    worktree_branch: workspace.workspace_kind === "worktree" ? workspace.workspace_branch : null,
  };
}
