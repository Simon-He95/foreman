#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdapterRegistry } from "../src/adapters/index.mjs";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db.mjs";
import { Leader } from "../src/leader.mjs";
import { ensureDefaultProject } from "../src/registry.mjs";

if (!process.argv.includes("--yes")) {
  console.error(
    "This smoke performs a real DimAgent model call. Re-run with --yes to confirm.",
  );
  process.exit(2);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-real-dim-"));
const logger = {
  info() {},
  warn() {},
  error(...args) {
    console.error(...args);
  },
};
const previousModel = process.env.FOREMAN_REAL_DIM_MODEL;

try {
  const config = loadConfig({
    cwd: dir,
    adapter: "mock",
    executionMode: "local",
    dataDir: "./data",
    projectPath: ".",
    port: 0,
    host: "127.0.0.1",
    leaderMode: "dim",
    leaderModel: process.env.FOREMAN_REAL_DIM_MODEL || "gpt-6.2-astra",
    leaderEffort: "high",
    tickMs: 50,
  });
  const db = openDb(config.dbPath);
  try {
    ensureDefaultProject(db, config);
    const leader = new Leader({
      db,
      config,
      adapters: createAdapterRegistry(config),
      logger,
    });
    const result = await leader.turn({
      message: "Reply with exactly REAL_DIM_OK and do not use tools.",
      trigger: "user",
    });
    assert.equal(result.fallback, false, result.reply);
    assert.doesNotMatch(result.reply, /FC 调用失败|dim exec exited/i);
    assert.match(result.reply, /REAL_DIM_OK/);
    console.log(`real dim smoke passed: ${result.reply.trim()}`);
    console.log(`dim: ${config.dimBin}`);
    console.log(`model: ${config.leaderModel}`);
  } finally {
    db.close();
  }
} catch (error) {
  console.error(`real dim smoke failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (previousModel === undefined) delete process.env.FOREMAN_REAL_DIM_MODEL;
  else process.env.FOREMAN_REAL_DIM_MODEL = previousModel;
  fs.rmSync(dir, { recursive: true, force: true });
}
