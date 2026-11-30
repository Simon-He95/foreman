import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { addTask, counts, openDb } from "../src/db.mjs";
import { startServer } from "../src/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// These tests deliberately avoid POSIX shell scripts so the Windows CI smoke
// job can exercise the config, SQLite, idempotency, and HTTP surfaces.

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-cross-platform-"));
}

test("cross-platform: global config is the default and local config wins", () => {
  const root = tempDir();
  const project = path.join(root, "project");
  const other = path.join(root, "other");
  const globalPath = path.join(root, "global", ".foreman.config.json");
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  const previousGlobal = process.env.FOREMAN_GLOBAL_CONFIG;
  const previousConfig = process.env.FOREMAN_CONFIG;
  try {
    process.env.FOREMAN_GLOBAL_CONFIG = globalPath;
    delete process.env.FOREMAN_CONFIG;
    execFileSync(
      process.execPath,
      [
        path.join(ROOT, "src", "cli.mjs"),
        "init",
        "--yes",
        "--adapter",
        "mock",
        "--project",
        project,
        "--data-dir",
        path.join(root, "global-data"),
        "--port",
        "3994",
      ],
      { cwd: other, env: { ...process.env }, stdio: "pipe" },
    );
    assert.ok(fs.existsSync(globalPath));
    assert.equal(fs.existsSync(path.join(other, "foreman.config.json")), false);

    const globalConfig = loadConfig({ cwd: other, allowGlobalConfig: true });
    assert.equal(globalConfig.configSource, "global");
    assert.equal(globalConfig.projectPath, project);
    assert.equal(globalConfig.dataDir, path.join(root, "global-data"));

    const localConfigPath = path.join(other, "foreman.config.json");
    fs.writeFileSync(
      localConfigPath,
      JSON.stringify({
        adapter: "mock",
        projectPath: other,
        dataDir: path.join(root, "local-data"),
      }),
    );
    const localConfig = loadConfig({ cwd: other });
    assert.equal(localConfig.configSource, "local");
    assert.equal(localConfig.projectPath, other);
    assert.equal(localConfig.dataDir, path.join(root, "local-data"));
  } finally {
    if (previousGlobal === undefined) delete process.env.FOREMAN_GLOBAL_CONFIG;
    else process.env.FOREMAN_GLOBAL_CONFIG = previousGlobal;
    if (previousConfig === undefined) delete process.env.FOREMAN_CONFIG;
    else process.env.FOREMAN_CONFIG = previousConfig;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cross-platform: config, SQLite, idempotency, and HTTP readiness", async () => {
  const dir = tempDir();
  try {
    const config = loadConfig({
      cwd: dir,
      adapter: "mock",
      executionMode: "local",
      dataDir: "./data",
      projectPath: ".",
      port: 0,
      host: "127.0.0.1",
      authToken: null,
    });
    assert.equal(config.adapter, "mock");
    assert.equal(config.dbPath, path.join(dir, "data", "foreman.db"));

    const db = openDb(config.dbPath);
    try {
      const first = addTask(db, {
        title: "cross-platform task",
        brief: "idempotency",
        adapter: "mock",
        projectPath: dir,
        idempotencyKey: "cross-platform-key",
      });
      const second = addTask(db, {
        title: "cross-platform task",
        brief: "idempotency",
        adapter: "mock",
        projectPath: dir,
        idempotencyKey: "cross-platform-key",
      });
      assert.equal(second.id, first.id);
      assert.equal(counts(db).total, 1);

      const server = await startServer({
        db,
        config,
        daemon: null,
        leader: null,
        logger: { info() {}, warn() {}, error() {} },
      });
      try {
        const base = `http://127.0.0.1:${server.port}`;
        const health = await fetch(`${base}/api/health`);
        assert.equal(health.status, 200);
        const healthBody = await health.json();
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.database.ok, true);
        assert.equal(healthBody.adapterHealth.ok, null);

        const metrics = await fetch(`${base}/api/metrics`);
        assert.equal(metrics.status, 200);
        assert.match(await metrics.text(), /foreman_tasks_total 1/);

        const setup = await fetch(`${base}/api/setup`);
        assert.equal(setup.status, 200);
        const setupBody = await setup.json();
        assert.equal(setupBody.setup.canCreate, false);
        assert.ok(setupBody.setup.canCreateReason);
      } finally {
        await server.close();
      }
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
