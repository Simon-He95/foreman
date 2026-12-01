import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { verifyContract } from "../src/contract.mjs";
import { prepareWorkspace, workspaceManifest } from "../src/workspace.mjs";

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-workspace-"));
  const git = (...args) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 10000 });
  assert.equal(git("init", "-q").status, 0);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "tracked.txt"), "base\n");
  assert.equal(git("add", "tracked.txt").status, 0);
  assert.equal(git("commit", "-qm", "base").status, 0);
  return {
    dir,
    git,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("legacy t3Worktree configs map to explicit workspace policies", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-workspace-config-"));
  try {
    fs.writeFileSync(
      path.join(dir, "foreman.config.json"),
      JSON.stringify({
        t3Worktree: false,
        dataDir: ".foreman",
        projectPath: ".",
      }),
    );
    const legacyOff = loadConfig({ cwd: dir });
    assert.equal(legacyOff.workspaceMode, "auto");
    assert.equal(legacyOff.notifyDetail, "compact");
    fs.writeFileSync(
      path.join(dir, "foreman.config.json"),
      JSON.stringify({
        t3Worktree: true,
        dataDir: ".foreman",
        projectPath: ".",
      }),
    );
    assert.equal(loadConfig({ cwd: dir }).workspaceMode, "always");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace auto isolates artifact-producing tasks even without a category", () => {
  const repo = tempRepo();
  try {
    const workspace = prepareWorkspace(
      {
        id: "tsk_artifact",
        project_path: repo.dir,
        adapter: "t3",
        artifact_path: "delivery.txt",
      },
      { workspaceMode: "auto" },
    );
    assert.equal(workspace.workspace_kind, "worktree");
  } finally {
    repo.cleanup();
  }
});

test("workspace auto detects a mutating brief even when the leader says light", () => {
  const repo = tempRepo();
  try {
    const workspace = prepareWorkspace(
      {
        id: "tsk_light_but_writes",
        project_path: repo.dir,
        adapter: "t3",
        category: "light",
        title: "create flow-proof.txt",
        brief: "Create a proof file in the project.",
      },
      { workspaceMode: "auto" },
    );
    assert.equal(workspace.workspace_kind, "worktree");
    assert.equal(workspace.workspace_dirty, 0);
  } finally {
    repo.cleanup();
  }
});

test("workspace auto uses a clean worktree for coding tasks", () => {
  const repo = tempRepo();
  try {
    const workspace = prepareWorkspace(
      {
        id: "tsk_clean",
        project_path: repo.dir,
        adapter: "t3",
        category: "coding",
      },
      { workspaceMode: "auto" },
    );
    assert.equal(workspace.workspace_kind, "worktree");
    assert.equal(workspace.workspace_dirty, 0);
    assert.equal(workspace.workspace_snapshot, null);
    assert.match(workspaceManifest(workspace), /isolated-worktree/);
  } finally {
    repo.cleanup();
  }
});

test("workspace auto snapshots tracked and untracked changes without touching main", () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo.dir, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(repo.dir, "untracked.txt"), "new\n");
    const workspace = prepareWorkspace(
      {
        id: "tsk_dirty",
        project_path: repo.dir,
        adapter: "t3",
        category: "coding",
      },
      { workspaceMode: "auto" },
    );
    assert.equal(workspace.workspace_kind, "worktree");
    assert.equal(workspace.workspace_dirty, 1);
    assert.match(workspace.workspace_snapshot, /^refs\/foreman\/workspaces\//);
    const tracked = repo.git("show", `${workspace.workspace_snapshot}:tracked.txt`);
    assert.equal(tracked.stdout, "dirty\n");
    const untracked = repo.git("show", `${workspace.workspace_snapshot}:untracked.txt`);
    assert.equal(untracked.stdout, "new\n");
    assert.equal(fs.readFileSync(path.join(repo.dir, "tracked.txt"), "utf8"), "dirty\n");
    assert.equal(fs.readFileSync(path.join(repo.dir, "untracked.txt"), "utf8"), "new\n");
  } finally {
    repo.cleanup();
  }
});

test("completion contracts inspect the prepared workspace, not main", () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo.dir, "tracked.txt"), "dirty\n");
    const workspace = prepareWorkspace(
      {
        id: "tsk_contract",
        project_path: repo.dir,
        adapter: "t3",
        category: "coding",
      },
      { workspaceMode: "auto" },
    );
    const worktree = path.join(repo.dir, "contract-worktree");
    assert.equal(
      repo.git("worktree", "add", "--detach", worktree, workspace.workspace_base).status,
      0,
    );
    fs.writeFileSync(path.join(worktree, "artifact.txt"), "WORKSPACE_OK");
    const result = verifyContract(
      {
        project_path: repo.dir,
        workspace_path: worktree,
        artifact_path: "artifact.txt",
        artifact_contains: "WORKSPACE_OK",
        require_diff: 0,
      },
      { result: "done" },
    );
    assert.equal(result.ok, true);
    assert.equal(
      fs.existsSync(path.join(repo.dir, "artifact.txt")),
      false,
    );
    repo.git("worktree", "remove", "--force", worktree);
  } finally {
    repo.cleanup();
  }
});

test("workspace auto leaves read-only tasks in the dirty main checkout", () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo.dir, "tracked.txt"), "dirty\n");
    const workspace = prepareWorkspace(
      {
        id: "tsk_read",
        project_path: repo.dir,
        adapter: "t3",
        category: "deep",
      },
      { workspaceMode: "auto" },
    );
    assert.equal(workspace.workspace_kind, "main");
    assert.equal(workspace.workspace_dirty, 1);
    assert.match(workspace.workspace_note, /read-only/);
  } finally {
    repo.cleanup();
  }
});

test("workspace fails closed for a coding task outside git or with never+dirty", () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-nogit-"));
  const repo = tempRepo();
  try {
    assert.throws(
      () =>
        prepareWorkspace(
          {
            id: "tsk_nogit",
            project_path: plain,
            adapter: "t3",
            category: "coding",
          },
          { workspaceMode: "auto" },
        ),
      /requires a git repository/,
    );
    fs.writeFileSync(path.join(repo.dir, "tracked.txt"), "dirty\n");
    assert.throws(
      () =>
        prepareWorkspace(
          {
            id: "tsk_never",
            project_path: repo.dir,
            adapter: "t3",
            category: "coding",
          },
          { workspaceMode: "never" },
        ),
      /refuses a dirty checkout/,
    );
  } finally {
    repo.cleanup();
    fs.rmSync(plain, { recursive: true, force: true });
  }
});
