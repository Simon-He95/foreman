import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  local_path TEXT NOT NULL,
  default_adapter TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'online',
  capacity INTEGER NOT NULL DEFAULT 1,
  running INTEGER NOT NULL DEFAULT 0,
  projects TEXT,
  version TEXT,
  protocol_version INTEGER,
  token_hash TEXT,
  token_hint TEXT,
  token_created_at INTEGER,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  watch_id TEXT,
  watch_run INTEGER NOT NULL DEFAULT 0,
  master_thread_id TEXT,
  idempotency_key TEXT,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  adapter TEXT NOT NULL DEFAULT 'mock',
  project_id TEXT,
  project_path TEXT NOT NULL,
  project_key TEXT,
  category TEXT,
  workspace_mode TEXT,
  workspace_kind TEXT,
  workspace_path TEXT,
  workspace_base TEXT,
  workspace_branch TEXT,
  workspace_dirty INTEGER NOT NULL DEFAULT 0,
  workspace_snapshot TEXT,
  workspace_note TEXT,
  worker_id TEXT,
  attempt_id TEXT,
  permission_mode TEXT,
  provider TEXT,
  model TEXT,
  effort TEXT,
  target_json TEXT,
  catalog_revision TEXT,
  target_source TEXT,
  reasoning_option TEXT,
  reasoning_value TEXT,
  completion_token TEXT,
  artifact_path TEXT,
  artifact_contains TEXT,
  require_diff INTEGER NOT NULL DEFAULT 0,
  acceptance TEXT,
  review_mode TEXT,
  review_of TEXT,
  review_state TEXT,
  review_verdict TEXT,
  review_summary TEXT,
  review_result TEXT,
  review_task_id TEXT,
  review_thread_id TEXT,
  worktree_path TEXT,
  worktree_branch TEXT,
  thread_id TEXT,
  thread_link TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  lease_until INTEGER,
  not_before INTEGER,
  heartbeat_at INTEGER,
  last_polled_at INTEGER,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  master_thread_id TEXT,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  acceptance TEXT,
  project_id TEXT,
  project_path TEXT NOT NULL,
  project_key TEXT,
  adapter TEXT NOT NULL DEFAULT 't3',
  category TEXT,
  review_mode TEXT,
  interval_ms INTEGER NOT NULL,
  next_run_at INTEGER,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_task_id TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  max_runs INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watches_due ON watches(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_watches_master ON watches(master_thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  type TEXT NOT NULL,
  payload TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  task_id TEXT,
  payload TEXT,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_finished ON tasks(status, finished_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_seq ON events(seq);
CREATE INDEX IF NOT EXISTS idx_inbox_unconsumed ON inbox(consumed_at, seq);
CREATE INDEX IF NOT EXISTS idx_chat_id ON chat(id);
`;

export const STATUSES = [
  "queued",
  "running",
  "blocked",
  "done",
  "failed",
  "lost",
  "cancelled",
];

const TASK_FIELDS = new Set([
  "parent_id",
  "watch_id",
  "watch_run",
  "master_thread_id",
  "title",
  "brief",
  "status",
  "priority",
  "adapter",
  "project_id",
  "project_path",
  "project_key",
  "category",
  "workspace_mode",
  "workspace_kind",
  "workspace_path",
  "workspace_base",
  "workspace_branch",
  "workspace_dirty",
  "workspace_snapshot",
  "workspace_note",
  "worker_id",
  "attempt_id",
  "permission_mode",
  "provider",
  "model",
  "effort",
  "target_json",
  "catalog_revision",
  "target_source",
  "reasoning_option",
  "reasoning_value",
  "completion_token",
  "artifact_path",
  "artifact_contains",
  "require_diff",
  "acceptance",
  "review_mode",
  "review_of",
  "review_state",
  "review_verdict",
  "review_summary",
  "review_result",
  "review_task_id",
  "review_thread_id",
  "worktree_path",
  "worktree_branch",
  "thread_id",
  "thread_link",
  "attempts",
  "max_attempts",
  "lease_until",
  "not_before",
  "heartbeat_at",
  "last_polled_at",
  "result",
  "error",
  "started_at",
  "finished_at",
]);

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export const SCHEMA_VERSION = 9;

// Additive migrations only. The schema is created with CREATE IF NOT EXISTS,
// then each migration brings older ledgers up to the current shape. Never
// rewrite or drop a user's task/chat rows in a migration.
const MIGRATIONS = [
  {
    version: 1,
    up(db) {
      ensureColumn(db, "tasks", "completion_token", "TEXT");
      ensureColumn(db, "tasks", "artifact_path", "TEXT");
      ensureColumn(db, "tasks", "artifact_contains", "TEXT");
      ensureColumn(db, "tasks", "require_diff", "INTEGER NOT NULL DEFAULT 0");
      ensureColumn(db, "tasks", "not_before", "INTEGER");
      ensureColumn(db, "tasks", "project_id", "TEXT");
      ensureColumn(db, "tasks", "worker_id", "TEXT");
      ensureColumn(db, "tasks", "attempt_id", "TEXT");
      ensureColumn(db, "tasks", "thread_link", "TEXT");
      ensureColumn(db, "tasks", "model", "TEXT");
      ensureColumn(db, "tasks", "effort", "TEXT");
      ensureColumn(db, "workers", "token_hash", "TEXT");
      ensureColumn(db, "workers", "token_hint", "TEXT");
      ensureColumn(db, "workers", "token_created_at", "INTEGER");
      ensureColumn(db, "workers", "protocol_version", "INTEGER");
    },
  },
  {
    version: 2,
    up(db) {
      ensureColumn(db, "tasks", "provider", "TEXT");
    },
  },
  {
    version: 3,
    up(db) {
      ensureColumn(db, "tasks", "master_thread_id", "TEXT");
    },
  },
  {
    version: 4,
    up(db) {
      ensureColumn(db, "tasks", "target_json", "TEXT");
      ensureColumn(db, "tasks", "catalog_revision", "TEXT");
      ensureColumn(db, "tasks", "target_source", "TEXT");
      ensureColumn(db, "tasks", "reasoning_option", "TEXT");
      ensureColumn(db, "tasks", "reasoning_value", "TEXT");
    },
  },
  {
    version: 5,
    up(db) {
      ensureColumn(db, "tasks", "project_key", "TEXT");
    },
  },
  {
    version: 6,
    up(db) {
      ensureColumn(db, "tasks", "idempotency_key", "TEXT");
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency ON tasks(project_key, idempotency_key) WHERE idempotency_key IS NOT NULL",
      );
    },
  },
  {
    version: 7,
    up(db) {
      for (const [column, definition] of [
        ["acceptance", "TEXT"],
        ["review_mode", "TEXT"],
        ["review_of", "TEXT"],
        ["review_state", "TEXT"],
        ["review_verdict", "TEXT"],
        ["review_summary", "TEXT"],
        ["review_result", "TEXT"],
        ["review_task_id", "TEXT"],
        ["review_thread_id", "TEXT"],
        ["worktree_path", "TEXT"],
        ["worktree_branch", "TEXT"],
      ]) {
        ensureColumn(db, "tasks", column, definition);
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_tasks_review_of ON tasks(review_of)",
      );
    },
  },
  {
    version: 8,
    up(db) {
      for (const [column, definition] of [
        ["category", "TEXT"],
        ["workspace_mode", "TEXT"],
        ["workspace_kind", "TEXT"],
        ["workspace_path", "TEXT"],
        ["workspace_base", "TEXT"],
        ["workspace_branch", "TEXT"],
        ["workspace_dirty", "INTEGER NOT NULL DEFAULT 0"],
        ["workspace_snapshot", "TEXT"],
        ["workspace_note", "TEXT"],
      ]) {
        ensureColumn(db, "tasks", column, definition);
      }
    },
  },
  {
    version: 9,
    up(db) {
      ensureColumn(db, "tasks", "watch_id", "TEXT");
      ensureColumn(db, "tasks", "watch_run", "INTEGER NOT NULL DEFAULT 0");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_tasks_watch ON tasks(watch_id, created_at DESC)",
      );
    },
  },
];

export function schemaVersion(db) {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version) || 0;
}

function migrate(db, dbPath = null) {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `database schema ${current} is newer than this Foreman build (${SCHEMA_VERSION}); upgrade Foreman instead of opening it with an older version`,
    );
  }
  if (current === SCHEMA_VERSION) return;
  if (dbPath && dbPath !== ":memory:" && current > 0 && fs.existsSync(dbPath)) {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${dbPath}.pre-v${SCHEMA_VERSION}-${stamp}.bak`;
    fs.copyFileSync(dbPath, backup);
    try {
      fs.chmodSync(backup, 0o600);
    } catch {
      // best effort
    }
  }
  for (const migration of MIGRATIONS) {
    if (current >= migration.version) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  const initialVersion = schemaVersion(db);
  if (initialVersion > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `database schema ${initialVersion} is newer than this Foreman build (${SCHEMA_VERSION}); upgrade Foreman instead of opening it with an older version`,
    );
  }
  db.exec(SCHEMA);
  migrate(db, dbPath);
  if (dbPath !== ":memory:") {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // best effort
    }
  }
  return db;
}

export function newId(prefix = "tsk") {
  return `${prefix}_${Date.now().toString(36)}_${crypto
    .randomBytes(3)
    .toString("hex")}`;
}

export function now() {
  return Date.now();
}

export function getTask(db, id) {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) ?? null;
}

export function findTaskByIdempotencyKey(db, projectKey, idempotencyKey) {
  if (!projectKey || !idempotencyKey) return null;
  return (
    db
      .prepare(
        "SELECT * FROM tasks WHERE project_key = ? AND idempotency_key = ? LIMIT 1",
      )
      .get(String(projectKey), String(idempotencyKey)) ?? null
  );
}

export function listTasks(db, { status, limit = 200 } = {}) {
  if (status) {
    return db
      .prepare(
        "SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at ASC LIMIT ?",
      )
      .all(status, limit);
  }
  return db
    .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
    .all(limit);
}

export function dashboardTasks(db, { terminalLimit = 200 } = {}) {
  const active = db
    .prepare(
      "SELECT * FROM tasks WHERE status IN ('queued', 'running', 'blocked') AND review_of IS NULL ORDER BY priority DESC, created_at ASC",
    )
    .all();
  const recent = db
    .prepare(
      "SELECT * FROM tasks WHERE status NOT IN ('queued', 'running', 'blocked') AND review_of IS NULL ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT ?",
    )
    .all(terminalLimit);
  return [...active, ...recent];
}

export function recentTerminalTasks(db, statuses, limit = 12) {
  if (!statuses.length) return [];
  const marks = statuses.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT * FROM tasks WHERE status IN (${marks}) AND review_of IS NULL
       ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT ?`,
    )
    .all(...statuses, limit);
}

export function addProject(db, input) {
  const name = String(input.name ?? "").trim().slice(0, 80);
  if (!name) throw new Error("project name is required");
  if (/[\\/]/.test(name)) throw new Error("project name cannot contain / or \\");
  const localPath = String(input.path ?? "").trim();
  if (!localPath) throw new Error("project path is required");
  if (getProject(db, name)) throw new Error(`project already exists: ${name}`);
  const id = input.id || newId("prj");
  const ts = now();
  db.prepare(
    `INSERT INTO projects
      (id, name, local_path, default_adapter, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    localPath,
    input.adapter || null,
    input.enabled === false ? 0 : 1,
    ts,
    ts,
  );
  return getProject(db, id);
}

export function getProject(db, idOrName) {
  const key = String(idOrName ?? "").trim();
  if (!key) return null;
  return (
    db
      .prepare("SELECT * FROM projects WHERE id = ? OR name = ? LIMIT 1")
      .get(key, key) ?? null
  );
}

export function listProjects(db, { includeDisabled = false } = {}) {
  const where = includeDisabled ? "" : "WHERE enabled = 1";
  return db
    .prepare(`SELECT * FROM projects ${where} ORDER BY name ASC`)
    .all();
}

export function updateProject(db, idOrName, patch = {}) {
  const project = getProject(db, idOrName);
  if (!project) return null;
  const fields = [];
  const values = [];
  for (const key of ["name", "local_path", "default_adapter", "enabled"]) {
    if (patch[key] !== undefined) {
      fields.push(`${key} = ?`);
      values.push(key === "enabled" ? (patch[key] ? 1 : 0) : patch[key]);
    }
  }
  if (fields.length === 0) return project;
  db.prepare(
    `UPDATE projects SET ${fields.join(", ")}, updated_at = ? WHERE id = ?`,
  ).run(...values, now(), project.id);
  return getProject(db, project.id);
}

export function upsertWorker(db, input) {
  const id = String(input.id ?? "").trim();
  if (!id) throw new Error("worker id is required");
  const ts = now();
  db.prepare(
    `INSERT INTO workers
      (id, name, status, capacity, running, projects, version,
       protocol_version, last_heartbeat_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       status = excluded.status,
       capacity = excluded.capacity,
       running = excluded.running,
       projects = excluded.projects,
       version = excluded.version,
       protocol_version = excluded.protocol_version,
       last_heartbeat_at = excluded.last_heartbeat_at,
       updated_at = excluded.updated_at`,
  ).run(
    id,
    input.name || id,
    input.status || "online",
    Math.max(1, Number(input.capacity) || 1),
    Math.max(0, Number(input.running) || 0),
    input.projects ? JSON.stringify(input.projects) : null,
    input.version || null,
    Number(input.protocolVersion) || null,
    ts,
    ts,
    ts,
  );
  return getWorker(db, id);
}

export function getWorker(db, id) {
  return db.prepare("SELECT * FROM workers WHERE id = ?").get(String(id)) ?? null;
}

export function listWorkers(db) {
  return db.prepare("SELECT * FROM workers ORDER BY id").all();
}

export function touchWorker(db, id, patch = {}) {
  const current = getWorker(db, id);
  if (!current) return null;
  const ts = now();
  const status = patch.status || current.status;
  const capacity = Math.max(1, Number(patch.capacity ?? current.capacity) || 1);
  const running = Math.max(0, Number(patch.running ?? current.running) || 0);
  const projects =
    patch.projects === undefined
      ? current.projects
      : JSON.stringify(patch.projects);
  db.prepare(
    `UPDATE workers SET status = ?, capacity = ?, running = ?, projects = ?,
       last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
  ).run(status, capacity, running, projects, ts, ts, id);
  return getWorker(db, id);
}

export function setWorkerStatus(db, id, status) {
  const worker = getWorker(db, id);
  if (!worker) return null;
  const value = ["online", "draining", "offline"].includes(status)
    ? status
    : "offline";
  db.prepare(
    "UPDATE workers SET status = ?, updated_at = ? WHERE id = ?",
  ).run(value, now(), id);
  return getWorker(db, id);
}

export function setWorkerToken(db, id, { hash, hint } = {}) {
  const worker = getWorker(db, id);
  if (!worker) return null;
  db.prepare(
    "UPDATE workers SET token_hash = ?, token_hint = ?, token_created_at = ?, updated_at = ? WHERE id = ?",
  ).run(hash, hint, now(), now(), id);
  return getWorker(db, id);
}

export function revokeWorkerToken(db, id) {
  const worker = getWorker(db, id);
  if (!worker) return null;
  db.prepare(
    "UPDATE workers SET token_hash = NULL, token_hint = NULL, token_created_at = NULL, updated_at = ? WHERE id = ?",
  ).run(now(), id);
  return getWorker(db, id);
}

export function getWorkerByTokenHash(db, hash) {
  const key = String(hash || "");
  if (!key) return null;
  return (
    db
      .prepare("SELECT * FROM workers WHERE token_hash = ? LIMIT 1")
      .get(key) ?? null
  );
}

export function runningTasks(db) {
  return db
    .prepare("SELECT * FROM tasks WHERE status = 'running' ORDER BY started_at ASC")
    .all();
}

export function queuedTasks(db, limit, at = Date.now()) {
  return db
    .prepare(
      "SELECT * FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?) ORDER BY priority DESC, created_at ASC LIMIT ?",
    )
    .all(at, limit);
}

export function addTask(db, input) {
  const title = String(input.title ?? "").trim().slice(0, 200);
  if (!title) throw new Error("title is required");
  const brief = String(input.brief ?? title).slice(0, 20000);
  const completionToken = input.completionToken
    ? String(input.completionToken).trim().slice(0, 200)
    : null;
  const artifactPath = input.artifactPath
    ? String(input.artifactPath).trim().slice(0, 500)
    : null;
  const artifactContains = input.artifactContains
    ? String(input.artifactContains).slice(0, 4000)
    : null;
  const provider = input.provider
    ? String(input.provider).trim().slice(0, 120)
    : null;
  const masterThreadId = input.masterThreadId
    ? String(input.masterThreadId).trim().slice(0, 300)
    : null;
  const watchId = input.watchId
    ? String(input.watchId).trim().slice(0, 120)
    : null;
  const watchRun = Math.max(0, Number(input.watchRun) || 0);
  const projectPath = String(input.projectPath || process.cwd());
  let projectKey = input.projectKey
    ? String(input.projectKey).trim().slice(0, 500)
    : input.projectId
      ? `project:${input.projectId}`
      : null;
  if (!projectKey) {
    try {
      projectKey = `path:${fs.realpathSync(projectPath)}`;
    } catch {
      projectKey = `path:${path.resolve(projectPath)}`;
    }
  }
  const idempotencyKey = input.idempotencyKey
    ? String(input.idempotencyKey).trim().slice(0, 200)
    : null;
  const model = input.model ? String(input.model).trim().slice(0, 200) : null;
  const effort = input.effort ? String(input.effort).trim().slice(0, 40) : null;
  const targetPlan =
    input.target && typeof input.target === "object"
      ? input.target
      : input.targetPlan && typeof input.targetPlan === "object"
        ? input.targetPlan
        : null;
  let targetJson = null;
  if (targetPlan) {
    targetJson = JSON.stringify(targetPlan).slice(0, 20000);
  } else if (input.targetJson) {
    targetJson = String(input.targetJson).slice(0, 20000);
  }
  const catalogRevision = input.catalogRevision || targetPlan?.catalogRevision || null;
  const targetSource = input.targetSource || targetPlan?.source || null;
  const reasoningOption =
    input.reasoningOption || targetPlan?.reasoning?.optionId || null;
  const reasoningValue =
    input.reasoningValue ||
    targetPlan?.reasoning?.value ||
    null;
  const acceptance = input.acceptance
    ? String(input.acceptance).slice(0, 10000)
    : null;
  const reviewMode = ["on", "off", "auto"].includes(
    String(input.reviewMode || "").toLowerCase(),
  )
    ? String(input.reviewMode).toLowerCase()
    : null;
  const reviewOf = input.reviewOf
    ? String(input.reviewOf).trim().slice(0, 120)
    : null;
  const reviewState = input.reviewState
    ? String(input.reviewState).trim().slice(0, 40)
    : null;
  const reviewVerdict = input.reviewVerdict
    ? String(input.reviewVerdict).trim().slice(0, 40)
    : null;
  const reviewSummary = input.reviewSummary
    ? String(input.reviewSummary).slice(0, 8000)
    : null;
  const reviewResult = input.reviewResult
    ? String(input.reviewResult).slice(0, 64000)
    : null;
  const reviewTaskId = input.reviewTaskId
    ? String(input.reviewTaskId).trim().slice(0, 120)
    : null;
  const reviewThreadId = input.reviewThreadId
    ? String(input.reviewThreadId).trim().slice(0, 300)
    : null;
  const worktreePath = input.worktreePath
    ? String(input.worktreePath).trim().slice(0, 1000)
    : null;
  const worktreeBranch = input.worktreeBranch
    ? String(input.worktreeBranch).trim().slice(0, 300)
    : null;
  const category = input.category
    ? String(input.category).trim().slice(0, 40)
    : null;
  const workspaceMode = input.workspaceMode
    ? String(input.workspaceMode).trim().slice(0, 20)
    : null;
  const workspaceKind = input.workspaceKind
    ? String(input.workspaceKind).trim().slice(0, 40)
    : null;
  const workspacePath = input.workspacePath
    ? String(input.workspacePath).trim().slice(0, 1000)
    : null;
  const workspaceBase = input.workspaceBase
    ? String(input.workspaceBase).trim().slice(0, 500)
    : null;
  const workspaceBranch = input.workspaceBranch
    ? String(input.workspaceBranch).trim().slice(0, 300)
    : null;
  const workspaceDirty = input.workspaceDirty ? 1 : 0;
  const workspaceSnapshot = input.workspaceSnapshot
    ? String(input.workspaceSnapshot).trim().slice(0, 500)
    : null;
  const workspaceNote = input.workspaceNote
    ? String(input.workspaceNote).slice(0, 4000)
    : null;
  if (idempotencyKey) {
    const existing = findTaskByIdempotencyKey(db, projectKey, idempotencyKey);
    if (existing) {
      appendEvent(db, existing.id, "idempotent_replay", {
        projectKey,
        idempotencyKey,
      });
      return existing;
    }
  }
  const id = input.id || newId("tsk");
  const ts = now();
  const requestedPriority = Number(input.priority);
  const priority = Number.isFinite(requestedPriority)
    ? Math.max(0, Math.min(100, requestedPriority))
    : 50;
  try {
    db.prepare(
      `INSERT INTO tasks
        (id, parent_id, watch_id, watch_run, master_thread_id, idempotency_key, title, brief, status, priority, adapter, project_id,
         project_path, project_key, category, workspace_mode, workspace_kind, workspace_path,
         workspace_base, workspace_branch, workspace_dirty, workspace_snapshot, workspace_note,
         worker_id, permission_mode, provider, model, effort, target_json,
         catalog_revision, target_source, reasoning_option, reasoning_value, completion_token, artifact_path,
         artifact_contains, require_diff, acceptance, review_mode, review_of, review_state,
         review_verdict, review_summary, review_result, review_task_id, review_thread_id,
         worktree_path, worktree_branch, thread_id, attempts, max_attempts,
         lease_until, not_before, heartbeat_at, last_polled_at, result, error,
         created_at, updated_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL, NULL, NULL, NULL, NULL,
               NULL, ?, ?, NULL, NULL)`,
    ).run(
      id,
      input.parentId ?? null,
      watchId,
      watchRun,
      masterThreadId,
      idempotencyKey,
      title,
      brief,
      priority,
      input.adapter || "mock",
      input.projectId ?? null,
      projectPath,
      projectKey,
      category,
      workspaceMode,
      workspaceKind,
      workspacePath,
      workspaceBase,
      workspaceBranch,
      workspaceDirty,
      workspaceSnapshot,
      workspaceNote,
      input.workerId ?? null,
      input.permissionMode ?? null,
      provider,
      model,
      effort,
      targetJson,
      catalogRevision,
      targetSource,
      reasoningOption,
      reasoningValue,
      completionToken,
      artifactPath,
      artifactContains,
      input.requireDiff ? 1 : 0,
      acceptance,
      reviewMode,
      reviewOf,
      reviewState,
      reviewVerdict,
      reviewSummary,
      reviewResult,
      reviewTaskId,
      reviewThreadId,
      worktreePath,
      worktreeBranch,
      Math.max(1, Math.min(10, Number(input.maxAttempts) || 2)),
      ts,
      ts,
    );
  } catch (error) {
    if (
      idempotencyKey &&
      /UNIQUE constraint failed.*(project_key|idempotency_key)/i.test(
        error.message,
      )
    ) {
      const existing = findTaskByIdempotencyKey(db, projectKey, idempotencyKey);
      if (existing) {
        appendEvent(db, existing.id, "idempotent_replay", {
          projectKey,
          idempotencyKey,
        });
        return existing;
      }
    }
    throw error;
  }
  appendEvent(db, id, "queued", {
    title,
    priority,
    adapter: input.adapter || "mock",
    provider,
    model,
    effort,
    targetSource,
    catalogRevision,
  });
  return getTask(db, id);
}

export const WATCH_STATUSES = ["active", "paused", "stopped", "blocked"];

export function addWatch(db, input) {
  const title = String(input.title ?? "").trim().slice(0, 200);
  const brief = String(input.brief ?? "").trim().slice(0, 20000);
  if (!title) throw new Error("watch title is required");
  if (!brief) throw new Error("watch brief is required");
  const projectPath = String(input.projectPath || "").trim();
  if (!projectPath) throw new Error("watch projectPath is required");
  const intervalMs = Math.max(1000, Number(input.intervalMs) || 10 * 60 * 1000);
  const ts = now();
  const expiresAt = Number(input.expiresAt) || ts + 24 * 60 * 60 * 1000;
  if (expiresAt <= ts) throw new Error("watch expiresAt must be in the future");
  const id = input.id || newId("watch");
  const status = WATCH_STATUSES.includes(input.status) ? input.status : "active";
  db.prepare(
    `INSERT INTO watches
      (id, master_thread_id, title, brief, acceptance, project_id, project_path,
       project_key, adapter, category, review_mode, interval_ms, next_run_at,
       expires_at, status, last_task_id, run_count, max_runs, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.masterThreadId ? String(input.masterThreadId).slice(0, 300) : null,
    title,
    brief,
    input.acceptance ? String(input.acceptance).slice(0, 10000) : null,
    input.projectId ?? null,
    projectPath,
    input.projectKey ? String(input.projectKey).slice(0, 500) : null,
    input.adapter || "t3",
    input.category ? String(input.category).slice(0, 40) : null,
    ["on", "off", "auto"].includes(String(input.reviewMode || "").toLowerCase())
      ? String(input.reviewMode).toLowerCase()
      : "off",
    intervalMs,
    Number(input.nextRunAt) || ts + intervalMs,
    expiresAt,
    status,
    null,
    Math.max(0, Number(input.runCount) || 0),
    input.maxRuns ? Math.max(1, Number(input.maxRuns)) : null,
    ts,
    ts,
  );
  return getWatch(db, id);
}

export function getWatch(db, id) {
  return db.prepare("SELECT * FROM watches WHERE id = ?").get(id) ?? null;
}

export function listWatches(db, { status = null, limit = 100 } = {}) {
  if (status) {
    return db
      .prepare(
        "SELECT * FROM watches WHERE status = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(status, limit);
  }
  return db
    .prepare("SELECT * FROM watches ORDER BY created_at DESC LIMIT ?")
    .all(limit);
}

export function latestWatchTask(db, watchId) {
  return (
    db
      .prepare(
        "SELECT * FROM tasks WHERE watch_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(watchId) ?? null
  );
}

export function watchTickInFlight(db, watchId) {
  const task = latestWatchTask(db, watchId);
  return Boolean(task && ["queued", "running"].includes(task.status));
}

export function cancelQueuedWatchTasks(db, watchId, reason = "watch is not active") {
  const rows = db
    .prepare("SELECT * FROM tasks WHERE watch_id = ? AND status = 'queued'")
    .all(watchId);
  for (const task of rows) {
    updateTask(db, task.id, {
      status: "cancelled",
      error: reason,
      lease_until: null,
      not_before: null,
      finished_at: Date.now(),
    });
    appendEvent(db, task.id, "watch_tick_cancelled", {
      watchId,
      reason,
    });
  }
  return rows.length;
}

export function listOpenWatches(db, { limit = 10, masterThreadId = null } = {}) {
  if (masterThreadId) {
    return db
      .prepare(
        "SELECT * FROM watches WHERE status <> 'stopped' AND master_thread_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(String(masterThreadId), limit);
  }
  return db
    .prepare(
      "SELECT * FROM watches WHERE status <> 'stopped' ORDER BY created_at DESC LIMIT ?",
    )
    .all(limit);
}

export function dueWatches(db, at = Date.now(), limit = 50) {
  return db
    .prepare(
      "SELECT * FROM watches WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?",
    )
    .all(at, limit);
}

export function updateWatch(db, id, patch = {}) {
  const allowed = new Set([
    "title",
    "brief",
    "acceptance",
    "project_id",
    "project_path",
    "project_key",
    "adapter",
    "category",
    "review_mode",
    "interval_ms",
    "next_run_at",
    "expires_at",
    "status",
    "last_task_id",
    "run_count",
    "max_runs",
  ]);
  const fields = [];
  const values = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) continue;
    let next = value;
    if (key === "next_run_at" || key === "expires_at") {
      next = value === null || value === undefined || value === "" ? null : Number(value);
    }
    if (key === "interval_ms" || key === "run_count") next = Number(next);
    if (key === "max_runs") next = value ? Math.max(1, Number(value)) : null;
    fields.push(`${key} = ?`);
    values.push(next ?? null);
  }
  if (!fields.length) return getWatch(db, id);
  fields.push("updated_at = ?");
  values.push(now(), id);
  db.prepare(`UPDATE watches SET ${fields.join(", ")} WHERE id = ?`).run(
    ...values,
  );
  return getWatch(db, id);
}

export function importRunningTask(db, input) {
  const threadId = String(input.threadId || "").trim();
  if (!threadId) throw new Error("threadId is required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const task = addTask(db, { ...input, id: input.id });
    const ts = now();
    const leaseMs = Math.max(1000, Number(input.leaseMs) || 600000);
    updateTask(db, task.id, {
      status: "running",
      thread_id: threadId,
      thread_link: input.threadLink ? String(input.threadLink) : null,
      attempts: 1,
      heartbeat_at: ts,
      last_polled_at: ts,
      started_at: ts,
      lease_until: ts + leaseMs,
      error: null,
    });
    appendEvent(db, task.id, "imported_thread", {
      threadId,
      threadLink: input.threadLink ?? null,
      childRunId: input.childRunId ?? null,
    });
    db.exec("COMMIT");
    return getTask(db, task.id);
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw error;
  }
}

function expandTargetFields(input) {
  const patch = { ...input };
  const plan =
    patch.target && typeof patch.target === "object"
      ? patch.target
      : patch.targetPlan && typeof patch.targetPlan === "object"
        ? patch.targetPlan
        : null;
  if (plan) {
    patch.target_json = JSON.stringify(plan).slice(0, 20000);
    patch.catalog_revision = plan.catalogRevision || patch.catalogRevision || null;
    patch.target_source = plan.source || patch.targetSource || null;
    patch.reasoning_option =
      plan.reasoning?.optionId || patch.reasoningOption || null;
    patch.reasoning_value =
      plan.reasoning?.value || patch.reasoningValue || null;
  }
  delete patch.target;
  delete patch.targetPlan;
  delete patch.targetSource;
  delete patch.reasoningOption;
  delete patch.reasoningValue;
  return patch;
}

export function updateTask(db, id, patch) {
  patch = expandTargetFields(patch);
  const keys = Object.keys(patch).filter((key) => TASK_FIELDS.has(key));
  if (keys.length === 0) return getTask(db, id);
  const assignments = keys.map((key) => `${key} = ?`).join(", ");
  const values = keys.map((key) => patch[key] ?? null);
  db.prepare(
    `UPDATE tasks SET ${assignments}, updated_at = ? WHERE id = ?`,
  ).run(...values, now(), id);
  return getTask(db, id);
}

export function counts(db) {
  const out = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const row of db
    .prepare(
      "SELECT status, COUNT(*) AS count FROM tasks WHERE review_of IS NULL GROUP BY status",
    )
    .all()) {
    out[row.status] = Number(row.count);
  }
  const total = db
    .prepare("SELECT COUNT(*) AS count FROM tasks WHERE review_of IS NULL")
    .get()?.count;
  out.total = Number(total) || 0;
  return out;
}

export function appendEvent(db, taskId, type, payload = null) {
  db.prepare(
    "INSERT INTO events (task_id, type, payload, created_at) VALUES (?, ?, ?, ?)",
  ).run(
    taskId ?? null,
    type,
    payload === null ? null : JSON.stringify(payload),
    now(),
  );
}

export function stateVersion(db) {
  const row = db
    .prepare(
      `SELECT
         (SELECT COALESCE(MAX(seq), 0) FROM events) AS events,
         (SELECT COALESCE(MAX(updated_at), 0) FROM tasks) AS tasks,
         (SELECT COALESCE(MAX(id), 0) FROM chat) AS chat,
         (SELECT COALESCE(MAX(updated_at), 0) FROM projects) AS projects,
         (SELECT COUNT(*) FROM projects) AS project_count,
         (SELECT COALESCE(MAX(updated_at), 0) FROM workers) AS workers,
         (SELECT COUNT(*) FROM workers) AS worker_count,
         (SELECT COUNT(*) FROM meta) AS meta_count,
         (SELECT COALESCE(SUM(LENGTH(key) + LENGTH(value)), 0) FROM meta) AS meta_size,
         (SELECT COUNT(*) FROM tasks WHERE status IN ('queued', 'running', 'blocked')) AS active`,
    )
    .get();
  const bucket = Number(row.active) > 0 ? Math.floor(Date.now() / 5000) : 0;
  return `${row.events}-${row.tasks}-${row.chat}-${row.projects}-${row.project_count}-${row.workers}-${row.worker_count}-${row.meta_count}-${row.meta_size}-${bucket}`;
}

export function backupDb(db, targetPath) {
  const target = path.resolve(String(targetPath));
  if (fs.existsSync(target)) {
    throw new Error(`backup target already exists: ${target}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // best effort
  }
  return target;
}

export function compactDb(
  db,
  { keepEvents = 20000, keepChat = 2000, consumedInboxDays = 7 } = {},
) {
  const eventLimit = Math.max(0, Number(keepEvents) || 0);
  const chatLimit = Math.max(0, Number(keepChat) || 0);
  const days = Math.max(0, Number(consumedInboxDays) || 0);
  const cutoff = now() - days * 24 * 60 * 60 * 1000;
  const result = { events: 0, chat: 0, inbox: 0 };
  db.exec("BEGIN");
  try {
    result.events = Number(
      db
        .prepare(
          "DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?)",
        )
        .run(eventLimit).changes,
    );
    result.chat = Number(
      db
        .prepare(
          "DELETE FROM chat WHERE id <= (SELECT id FROM chat ORDER BY id DESC LIMIT 1 OFFSET ?)",
        )
        .run(chatLimit).changes,
    );
    result.inbox = Number(
      db
        .prepare(
          "DELETE FROM inbox WHERE consumed_at IS NOT NULL AND consumed_at < ?",
        )
        .run(cutoff).changes,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");
  return result;
}

const PRUNABLE_TASK_STATUSES = new Set(["done", "failed", "cancelled", "lost"]);

export function pruneTasks(
  db,
  { statuses = [], olderThanMs = 30 * 24 * 60 * 60 * 1000, apply = false } = {},
) {
  const selected = [...new Set(statuses.map((status) => String(status)))];
  const invalid = selected.filter((status) => !PRUNABLE_TASK_STATUSES.has(status));
  if (invalid.length) {
    throw new Error(
      `task prune only supports terminal statuses (done, failed, cancelled, lost); refused: ${invalid.join(", ")}`,
    );
  }
  if (selected.length === 0) {
    throw new Error("task prune requires at least one terminal status");
  }
  const age = Number(olderThanMs);
  if (!Number.isFinite(age) || age < 0) {
    throw new Error("olderThanMs must be a non-negative number");
  }
  const cutoff = now() - age;
  const marks = selected.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT id, status, title, finished_at, updated_at, created_at,
              COALESCE(finished_at, updated_at, created_at) AS prune_at
       FROM tasks
       WHERE status IN (${marks})
         AND COALESCE(finished_at, updated_at, created_at) < ?
       ORDER BY prune_at ASC`,
    )
    .all(...selected, cutoff);

  if (!apply || rows.length === 0) {
    return { candidates: rows, deleted: 0, events: 0, inbox: 0, cutoff };
  }

  const ids = rows.map((row) => row.id);
  const idMarks = ids.map(() => "?").join(", ");
  let events = 0;
  let inbox = 0;
  db.exec("BEGIN");
  try {
    events = Number(
      db
        .prepare(`DELETE FROM events WHERE task_id IN (${idMarks})`)
        .run(...ids).changes,
    );
    inbox = Number(
      db
        .prepare(`DELETE FROM inbox WHERE task_id IN (${idMarks})`)
        .run(...ids).changes,
    );
    const deleted = Number(
      db
        .prepare(`DELETE FROM tasks WHERE id IN (${idMarks})`)
        .run(...ids).changes,
    );
    db.exec("COMMIT");
    return { candidates: rows, deleted, events, inbox, cutoff };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recentEvents(db, limit = 50) {
  return db
    .prepare("SELECT * FROM events ORDER BY seq DESC LIMIT ?")
    .all(limit)
    .map((row) => ({
      ...row,
      payload: row.payload ? safeJson(row.payload) : null,
    }));
}

export function taskEvents(db, taskId, limit = 20) {
  return db
    .prepare(
      "SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT ?",
    )
    .all(taskId, limit)
    .map((row) => ({
      ...row,
      payload: row.payload ? safeJson(row.payload) : null,
    }))
    .reverse();
}

function searchTerms(query) {
  const text = String(query ?? "").trim().slice(0, 500);
  if (!text) return [];
  const terms = [];
  for (const word of text.match(/[A-Za-z0-9][A-Za-z0-9_.-]{1,}/g) || []) {
    terms.push(word);
  }
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) || []) {
    terms.push(run);
    for (let i = 0; i + 1 < run.length && terms.length < 16; i += 2) {
      terms.push(run.slice(i, i + 2));
    }
  }
  if (terms.length === 0) terms.push(text);
  return [...new Set(terms)].slice(0, 16);
}

export function searchTasks(db, query, limit = 8) {
  const text = String(query ?? "").trim().slice(0, 500);
  const unique = searchTerms(text);
  if (!unique.length) return [];
  const fields = ["id", "title", "brief", "result", "error"];
  const clauses = [];
  const values = [];
  for (const term of unique) {
    for (const field of fields) {
      clauses.push(`${field} LIKE ?`);
      values.push(`%${term}%`);
    }
  }
  return db
    .prepare(
      `SELECT * FROM tasks WHERE ${clauses.join(" OR ")}
       ORDER BY COALESCE(finished_at, updated_at, created_at) DESC LIMIT ?`,
    )
    .all(...values, limit);
}

export function searchChat(db, query, limit = 12) {
  const unique = searchTerms(query);
  if (!unique.length) return [];
  const clauses = unique.map(() => "content LIKE ?");
  const values = unique.map((term) => `%${term}%`);
  return db
    .prepare(
      `SELECT * FROM chat WHERE ${clauses.join(" OR ")}
       ORDER BY id DESC LIMIT ?`,
    )
    .all(...values, limit)
    .reverse();
}

export function appendInbox(db, kind, taskId = null, payload = null) {
  db.prepare(
    "INSERT INTO inbox (kind, task_id, payload, created_at) VALUES (?, ?, ?, ?)",
  ).run(
    kind,
    taskId,
    payload === null ? null : JSON.stringify(payload),
    now(),
  );
}

export function unconsumedInbox(db, limit = 100) {
  return db
    .prepare(
      "SELECT * FROM inbox WHERE consumed_at IS NULL ORDER BY seq ASC LIMIT ?",
    )
    .all(limit)
    .map((row) => ({
      ...row,
      payload: row.payload ? safeJson(row.payload) : null,
    }));
}

export function consumeInbox(db, seqs) {
  if (!seqs || seqs.length === 0) return 0;
  const ts = now();
  const stmt = db.prepare(
    "UPDATE inbox SET consumed_at = ? WHERE seq = ? AND consumed_at IS NULL",
  );
  let changed = 0;
  for (const seq of seqs) changed += Number(stmt.run(ts, seq).changes);
  return changed;
}

export function addChat(db, role, content) {
  const ts = now();
  db.prepare(
    "INSERT INTO chat (role, content, created_at) VALUES (?, ?, ?)",
  ).run(role, content, ts);
  return { role, content, created_at: ts };
}

export function recentChat(db, limit = 50) {
  return db
    .prepare(
      "SELECT * FROM (SELECT * FROM chat ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
    )
    .all(limit);
}

export function getMeta(db, key) {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function deleteMeta(db, key) {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key);
}

function workerRoutesKey(threadId) {
  return `worker_model_routes:${threadId || "global"}`;
}

export function setWorkerModelRoutes(db, threadId, routes) {
  const key = workerRoutesKey(threadId);
  if (!routes || Object.keys(routes).length === 0) {
    deleteMeta(db, key);
    return;
  }
  setMeta(db, key, JSON.stringify(routes));
}

export function getWorkerModelRoutes(db, threadId) {
  const raw = getMeta(db, workerRoutesKey(threadId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function setMasterFc(db, threadId, fc) {
  if (!threadId || !fc) return;
  setMeta(
    db,
    `master_fc:${threadId}`,
    JSON.stringify({
      provider: String(fc.provider || ""),
      model: String(fc.model || ""),
      effort: String(fc.effort || "auto"),
      label: fc.label ? String(fc.label) : undefined,
      updated_at: Date.now(),
    }),
  );
}

export function getMasterFc(db, threadId) {
  if (!threadId) return null;
  const raw = getMeta(db, `master_fc:${threadId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function setMasterProject(db, threadId, project) {
  if (!threadId || !project) return;
  setMeta(db, `master_project:${threadId}`, String(project));
}

export function getMasterProject(db, threadId) {
  if (!threadId) return null;
  return getMeta(db, `master_project:${threadId}`);
}

export function listMasterFcs(db) {
  return db
    .prepare("SELECT key, value FROM meta WHERE key LIKE 'master_fc:%' ORDER BY key")
    .all()
    .map((row) => {
      let value = null;
      try {
        value = JSON.parse(row.value);
      } catch {
        // ignore malformed optional metadata
      }
      return { threadId: row.key.slice("master_fc:".length), ...(value || {}) };
    })
    .filter((row) => row.provider && row.model);
}

export function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
