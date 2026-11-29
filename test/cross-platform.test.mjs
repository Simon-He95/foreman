import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { addTask, counts, openDb } from "../src/db.mjs";
import { startServer } from "../src/server.mjs";

// These tests deliberately avoid POSIX shell scripts so the Windows CI smoke
// job can exercise the config, SQLite, idempotency, and HTTP surfaces.

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-cross-platform-"));
}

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
