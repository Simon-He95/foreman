#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdapterRegistry } from "../src/adapters/index.mjs";
import { loadConfig } from "../src/config.mjs";
import { addTask, counts, getTask, openDb } from "../src/db.mjs";
import { Daemon } from "../src/daemon.mjs";
import { ensureDefaultProject } from "../src/registry.mjs";
import { buildStateCard } from "../src/state.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-resilience-"));
const keep = process.argv.includes("--keep");
const logger = {
  info() {},
  warn() {},
  error(...args) {
    console.error(...args);
  },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function configFor() {
  return loadConfig({
    cwd: dir,
    adapter: "mock",
    executionMode: "local",
    dataDir: "./data",
    projectPath: ".",
    port: 0,
    host: "127.0.0.1",
    tickMs: 50,
    concurrency: 2,
    leaderMode: "rule",
  });
}

function daemonFor(config, db) {
  return new Daemon({
    db,
    config,
    adapters: createAdapterRegistry(config),
    logger,
  });
}

try {
  const config = configFor();
  const configPath = path.join(dir, "data", "foreman.db");
  let db = openDb(configPath);
  ensureDefaultProject(db, config);

  const first = addTask(db, {
    title: "idempotent intake",
    brief: "duration=80ms demo duplicate guard",
    adapter: "mock",
    projectPath: dir,
    idempotencyKey: "resilience-demo-key",
  });
  const duplicate = addTask(db, {
    title: "idempotent intake",
    brief: "duration=80ms demo duplicate guard",
    adapter: "mock",
    projectPath: dir,
    idempotencyKey: "resilience-demo-key",
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(counts(db).total, 1);
  console.log(`✓ idempotent intake: ${first.id} (one task after duplicate submit)`);

  const contract = addTask(db, {
    title: "contract gate",
    brief: "duration=80ms return without the completion token",
    adapter: "mock",
    projectPath: dir,
    completionToken: "DONE",
  });
  const crash = addTask(db, {
    title: "restart recovery",
    brief: "duration=500ms survive a control-plane restart",
    adapter: "mock",
    projectPath: dir,
  });

  let daemon = daemonFor(config, db);
  await daemon.start();
  await waitFor(
    "running task before restart",
    () => getTask(db, crash.id)?.status === "running",
  );
  await waitFor(
    "contract rejection",
    () => getTask(db, contract.id)?.status === "blocked",
  );
  await daemon.stop();
  db.close();
  console.log("↻ simulated control-plane restart (ledger and mock worker state preserved)");

  db = openDb(configPath);
  daemon = daemonFor(configFor(), db);
  await daemon.start();
  await waitFor(
    "task completion after restart",
    () => getTask(db, crash.id)?.status === "done",
  );
  await daemon.stop();

  const contractAfter = getTask(db, contract.id);
  const crashAfter = getTask(db, crash.id);
  assert.equal(contractAfter.status, "blocked");
  assert.match(contractAfter.error, /completion contract failed/);
  assert.equal(crashAfter.status, "done");
  assert.equal(counts(db).total, 3);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM events WHERE task_id = ? AND type = 'reattached'").get(crash.id).count,
    1,
  );
  console.log("✓ completion contract: agent result was not accepted as done");
  console.log(`✓ restart recovery: ${crash.id} completed exactly once after restart`);
  console.log(`✓ ledger: ${counts(db).total} tasks, no duplicate intake`);
  console.log("");
  console.log(buildStateCard(db, config));
  console.log("");
  console.log("RESILIENCE DEMO PASS");
} catch (error) {
  console.error(`RESILIENCE DEMO FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  else console.log(`\nkept demo data: ${dir}`);
}
