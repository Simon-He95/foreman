import { spawn } from "node:child_process";
import { getMeta } from "./db.mjs";

function clip(text, max = 3000) {
  const value = String(text ?? "").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function resolveThreadId(db, preferredThreadId = null) {
  if (preferredThreadId) return String(preferredThreadId);
  try {
    return getMeta(db, "master_thread_id") || null;
  } catch {
    return null;
  }
}

function childEnv() {
  const env = { ...process.env };
  delete env.FOREMAN_TOKEN;
  return env;
}

function bodyOf(text) {
  return `📣 Foreman：${clip(text, 3000)}`;
}

export function notifyMaster(db, config, text, preferredThreadId = null) {
  const threadId = resolveThreadId(db, preferredThreadId);
  if (!threadId) return false;
  try {
    const child = spawn(
      config.t3Bin,
      ["thread", "send", threadId, bodyOf(text)],
      {
        cwd: config.cwd,
        env: childEnv(),
        stdio: "ignore",
        detached: true,
      },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function notifyMasterAsync(
  db,
  config,
  text,
  preferredThreadId = null,
  { timeoutMs = 15000 } = {},
) {
  const threadId = resolveThreadId(db, preferredThreadId);
  if (!threadId) {
    return Promise.resolve({
      ok: false,
      threadId: null,
      error: "master thread is not set",
    });
  }
  return new Promise((resolve) => {
    const child = spawn(
      config.t3Bin,
      ["thread", "send", threadId, bodyOf(text)],
      {
        cwd: config.cwd,
        env: childEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ threadId, ...result });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ ok: false, error: `t3 thread send timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 2000) stderr += chunk;
    });
    child.on("error", (error) => {
      finish({ ok: false, error: error.message });
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = stderr.trim().slice(-500);
      finish({
        ok: false,
        error: `t3 thread send failed (${signal || `exit ${code}`})${detail ? `: ${detail}` : ""}`,
      });
    });
  });
}
