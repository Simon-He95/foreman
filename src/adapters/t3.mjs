import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeEffort } from "../model-policy.mjs";
import { workspaceManifest } from "../workspace.mjs";
import {
  parseTargetJson,
  reasoningPlanForTarget,
  resolveModelTarget,
} from "../model-catalog.mjs";

function startError(message, code, retryable = true) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function classifyStartFailure(output, code) {
  const text = String(output || "");
  if (
    /(authentication is required|not authenticated|unauthorized|invalid api key|login required|auth(?:entication)? failed|status.?401|status.?403)/i.test(
      text,
    )
  ) {
    return startError(text, "auth", false);
  }
  if (
    /(no default model|modelselection|unknown model|model not found|invalid model|not advertised)/i.test(
      text,
    )
  ) {
    return startError(text, "invalid-target", false);
  }
  return startError(`t3 thread start exited ${code}: ${text.trim()}`, "start", true);
}

function run(bin, args, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.FOREMAN_TOKEN;
    const child = spawn(bin, args, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(
        new Error(
          `${bin} ${args.join(" ")} timed out after ${timeoutMs}ms\n${stderr.slice(-2000)}`,
        ),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function tryJson(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // find the last JSON object/array in the output
    const start = Math.min(
      ...["{", "["]
        .map((char) => trimmed.indexOf(char))
        .filter((index) => index >= 0),
    );
    if (!Number.isFinite(start)) return null;
    const candidate = trimmed.slice(start);
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  }
}

function pick(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function deepFindThread(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.thread && typeof payload.thread === "object") return payload.thread;
  if (payload.data && typeof payload.data === "object") {
    if (payload.data.thread) return payload.data.thread;
    if (payload.data.id && !payload.data.messages) return payload.data;
  }
  if (payload.id && (payload.messages || payload.status || payload.state)) {
    return payload;
  }
  return payload;
}

function parseThreadId(text) {
  const json = tryJson(text);
  if (json) {
    const thread = deepFindThread(json);
    const id = pick(thread, ["id", "threadId", "thread_id"]);
    if (id) return String(id);
    const nested = pick(json, ["threadId", "thread_id", "id"]);
    if (nested) return String(nested);
  }
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const match = line.match(
      /\b((?:mcp|thr|thread|t3)_[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
    );
    if (match) return match[1];
  }
  return null;
}

function classify(payload, text) {
  const thread = deepFindThread(payload);
  const status = String(
    pick(thread, [
      "status",
      "state",
      "turnStatus",
      "lastTurnStatus",
      "runState",
      "phase",
      "activity",
    ]) ?? "",
  ).toLowerCase();
  const messages = Array.isArray(payload?.messages)
    ? payload.messages
    : Array.isArray(thread?.messages)
      ? thread.messages
      : [];
  const lastAssistant = [...messages]
    .reverse()
    .find(
      (message) =>
        (message.role === "assistant" || message.role === "agent") &&
        (message.text || message.content),
    );
  const result =
    lastAssistant?.text ??
    lastAssistant?.content ??
    pick(thread, ["result", "lastResult", "summary"]);
  const error = pick(thread, ["error", "lastError", "failure"]);

  if (thread?.blockedOnThreadWait === true) {
    return {
      state: "blocked",
      error: "thread is waiting on another thread",
      raw: thread,
    };
  }
  if (Number(thread?.pendingRequestCount || 0) > 0) {
    return {
      state: "blocked",
      error: `thread has ${thread.pendingRequestCount} pending request(s)`,
      raw: thread,
    };
  }
  if (error) {
    return { state: "failed", error: String(error), raw: thread };
  }
  if (/(interrupt|stopped|aborted)/.test(status)) {
    return {
      state: "cancelled",
      reason: `thread was ${status}`,
      raw: thread,
    };
  }
  if (/(fail|error|cancel|abort|crash)/.test(status)) {
    return { state: "failed", error: `thread status: ${status}`, raw: thread };
  }
  if (/(blocked|await|approval|permission|input|question)/.test(status)) {
    return {
      state: "blocked",
      error: `thread is waiting: ${status}`,
      raw: thread,
    };
  }
  if (/(done|complete|completed|idle|finished|ended|success)/.test(status)) {
    return {
      state: "done",
      result: result ? String(result) : `thread finished (${status})`,
      raw: thread,
    };
  }
  if (
    /(prepar|wait|run|active|stream|busy|working|progress|pending|queued|starting)/.test(
      status,
    )
  ) {
    return { state: "running", raw: thread };
  }

  const running = pick(thread, ["isRunning", "running", "busy", "streaming"]);
  if (running === true) return { state: "running", raw: thread };

  const flat = String(text ?? "").toLowerCase();
  if (/(waiting for (approval|permission|input)|needs? (you|input|approval))/.test(flat)) {
    return { state: "blocked", error: "thread is waiting for a human", raw: null };
  }
  if (
    /(not found|no such thread|unknown thread|no longer available|not available|has been (?:deleted|removed)|thread is gone)/.test(
      flat,
    )
  ) {
    return { state: "unknown", error: "thread not found" };
  }
  if (/(\bidle\b|\bcompleted\b|\bfinished\b)/.test(flat)) {
    return { state: "done", result: "thread is idle", raw: null };
  }
  if (/(\brunning\b|\bstreaming\b|\bworking\b|\bpreparing\b)/.test(flat)) {
    return { state: "running", raw: null };
  }
  return { state: "running", raw: null };
}

function resolveT3Home(t3Home) {
  return t3Home || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
}

function readT3ServerUrl(t3Home, configured) {
  if (configured) return String(configured).replace(/\/+$/, "");
  try {
    const file = path.join(resolveT3Home(t3Home), "userdata", "server-runtime.json");
    const runtime = JSON.parse(fs.readFileSync(file, "utf8"));
    const port = Number(runtime.port);
    if (Number.isInteger(port) && port > 0) {
      const host =
        runtime.host === "0.0.0.0" || runtime.host === "::"
          ? "127.0.0.1"
          : runtime.host || "127.0.0.1";
      return `http://${host}:${port}`.replace(/\/+$/, "");
    }
  } catch {
    // fall back to the default desktop server
  }
  return "http://127.0.0.1:3773";
}

function rpcSocket(url, payload, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("this Node.js runtime has no WebSocket support"));
      return;
    }
    const socket = new WebSocket(url);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error(`T3 RPC stopped responding after ${timeoutMs}ms`)),
      timeoutMs,
    );
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify(payload));
    });
    socket.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message?._tag !== "Exit") return;
      if (message.exit?._tag === "Success") {
        finish(null, message.exit.value);
      } else {
        const detail =
          message.exit?.cause?.message ||
          message.exit?.message ||
          JSON.stringify(message.exit || message);
        finish(new Error(`T3 RPC failed: ${detail}`));
      }
    });
    socket.addEventListener("error", () => {
      finish(new Error("T3 RPC WebSocket failed"));
    });
  });
}

export class T3Adapter {
  name = "t3";

  constructor({
    t3Bin,
    t3Home,
    t3Url,
    projectPath,
    worktree,
    worktreeBase,
    provider,
    model,
    reasoningOption,
    leaseMs,
    config = null,
  }) {
    this.t3Bin = t3Bin;
    this.t3Home = t3Home || process.env.T3CODE_HOME || null;
    this.t3Url = t3Url || null;
    this.projectPath = projectPath;
    this.worktree = worktree;
    this.worktreeBase = worktreeBase || "HEAD";
    this.provider = provider;
    this.model = model;
    this.reasoningOption = reasoningOption || "effort";
    this.leaseMs = leaseMs;
    this.config = config;
  }

  async call(args, options = {}) {
    return run(this.t3Bin, args, {
      cwd: options.cwd || this.projectPath,
      timeoutMs: options.timeoutMs ?? 60000,
    });
  }

  async start(task) {
    const project = task.project_path || this.projectPath;
    const needsMainTree = Boolean(
      task.review_of ||
        (!task.workspace_kind &&
          (task.artifact_path || Number(task.require_diff || 0) === 1)),
    );
    const useWorktree =
      task.workspace_kind === "worktree" ||
      (!task.workspace_kind && this.worktree && !needsMainTree);
    const buildArgs = () => {
      const args = ["thread", "start"];
      if (useWorktree) {
        args.push(
          "--worktree",
          task.workspace_base || this.worktreeBase,
        );
      }
      const target =
        task.target && typeof task.target === "object"
          ? task.target
          : parseTargetJson(task.target_json);
      const requestedModel = target?.model || (task.model
        ? String(task.model).trim()
        : this.model);
      const requestedProvider = target?.provider || task.provider || this.provider;
      const effort = normalizeEffort(target?.effort || task.effort);
      let resolution = null;
      if (!target && this.config) {
        resolution = resolveModelTarget(
          this.config,
          {
            provider: requestedProvider,
            model: requestedModel,
            effort,
          },
          { preferredProviders: [requestedProvider, this.config.t3Provider] },
        );
        if (requestedModel && !resolution.validation.ok) {
          throw new Error(
            `model target rejected by T3 catalog: ${resolution.validation.errors.join("; ")}`,
          );
        }
      }
      const effectiveModel = resolution?.model || requestedModel;
      const provider = resolution?.provider || requestedProvider;
      if (provider && effectiveModel) {
        args.push("--provider", provider, "--model", effectiveModel);
        const reasoning =
          target?.reasoning?.optionId
            ? target.reasoning
            : reasoningPlanForTarget(
                this.config,
                { provider, model: effectiveModel, effort },
                task.reasoningOption || this.reasoningOption,
              );
        if (reasoning.optionId && reasoning.value) {
          args.push(
            "--option",
            `${reasoning.optionId}=${reasoning.value}`,
          );
        }
      }
      if (task.title) args.push("--title", String(task.title).slice(0, 160));
      let brief = String(task.brief || task.title);
      const manifest = workspaceManifest(task);
      if (manifest) brief = `${manifest}\n\n${brief}`;
      if (
        task.completion_token &&
        !brief.includes(String(task.completion_token))
      ) {
        brief += `\n\n完成后最后单独一行输出：${task.completion_token}`;
      }
      args.push(project, brief, "--json");
      return args;
    };

    let { code, stdout, stderr } = await this.call(buildArgs(), {
      cwd: project,
      timeoutMs: 120000,
    });
    let output = `${stdout}\n${stderr}`;

    if (code !== 0 && /No T3 Code project matches/i.test(output)) {
      const added = await this.call(["project", "add", project], {
        cwd: project,
        timeoutMs: 60000,
      });
      if (added.code !== 0) {
        throw startError(
          `t3 project add failed: ${added.stderr.trim() || added.stdout.trim()}`,
          "project",
          false,
        );
      }
      ({ code, stdout, stderr } = await this.call(buildArgs(), {
        cwd: project,
        timeoutMs: 120000,
      }));
      output = `${stdout}\n${stderr}`;
    }

    if (code !== 0) {
      if (/no default model|modelselection/i.test(output)) {
        throw startError(
          `t3 thread start needs a provider/model. Set FOREMAN_T3_PROVIDER and FOREMAN_T3_MODEL (for example codex + gpt-6-astra). ${stderr.trim() || stdout.trim()}`,
          "invalid-target",
          false,
        );
      }
      throw classifyStartFailure(output, code);
    }
    const threadId = parseThreadId(stdout) || parseThreadId(stderr);
    if (!threadId) {
      throw new Error(
        `t3 thread start did not return a thread id.\nstdout: ${stdout.slice(-2000)}\nstderr: ${stderr.slice(-2000)}`,
      );
    }
    let link =
      tryJson(stdout)?.thread?.link ||
      tryJson(stdout)?.link ||
      null;
    if (!link) {
      try {
        const shown = await this.show({ ...task, thread_id: threadId });
        link = shown.link || null;
      } catch {
        // Link is best-effort; polling will retry.
      }
    }
    return { threadId, link, raw: { stdout, stderr } };
  }

  async show(task) {
    const { code, stdout, stderr } = await this.call(
      ["thread", "show", task.thread_id, "--json", "--messages", "5"],
      { timeoutMs: 30000 },
    );
    const output = `${stdout}\n${stderr}`;
    if (code !== 0) {
      const classified = classify(null, output);
      if (classified.state === "unknown") return classified;
      throw new Error(
        `t3 thread show exited ${code}: ${stderr.trim() || stdout.trim()}`,
      );
    }
    const payload = tryJson(stdout);
    const classified = classify(payload, output);
    const link =
      payload?.thread?.link ||
      payload?.link ||
      deepFindThread(payload)?.link ||
      null;
    return { ...classified, link: link ? String(link) : null };
  }

  async poll(task) {
    if (!task.thread_id) return { state: "unknown", error: "no thread id" };
    return this.show(task);
  }

  async attach(task) {
    return this.poll(task);
  }

  async stop(task) {
    if (!task.thread_id) return { stopped: true, missing: true };

    // The T3 thread CLI (0.1.x) exposes start/send/show/list, not
    // stop/interrupt. A deleted thread or a terminal thread cannot have a live
    // worker, so those are safe to retry. A running/blocked thread is not.
    const outcome = await this.show(task);
    if (outcome.state === "unknown") {
      return {
        stopped: true,
        missing: true,
        reason: outcome.error || "thread no longer exists",
      };
    }
    if (["done", "failed", "cancelled"].includes(outcome.state)) {
      return {
        stopped: true,
        reason: `thread is already ${outcome.state}`,
      };
    }
    try {
      const result = await this.forceStopThread(task.thread_id);
      return {
        stopped: true,
        method: "t3-rpc",
        outcome: result?.outcome || "released",
        sharedWithThreadIds: result?.sharedWithThreadIds || [],
        reason: "t3 forceStopThread accepted",
      };
    } catch (error) {
      return {
        stopped: false,
        method: "t3-rpc",
        reason: `T3 programmatic stop failed: ${error.message}`,
      };
    }
  }

  async controlCall(args) {
    const candidates = [
      this.t3Bin,
      process.env.T3CODE_CLI_PATH,
      path.join(os.homedir(), ".t3", "bin", "t3"),
      "t3",
    ].filter(Boolean);
    let lastError = null;
    for (const bin of [...new Set(candidates)]) {
      try {
        return await run(bin, args, {
          cwd: this.projectPath,
          timeoutMs: 30000,
          env: { T3CODE_HOME: resolveT3Home(this.t3Home) },
        });
      } catch (error) {
        lastError = error;
        if (error.code !== "ENOENT") break;
      }
    }
    throw lastError || new Error("no T3 CLI available for control RPC");
  }

  async issueControlToken() {
    const { code, stdout, stderr } = await this.controlCall([
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:operate",
      "--ttl",
      "2m",
      "--label",
      "foreman-stop",
      "--json",
    ]);
    if (code !== 0) {
      throw new Error(
        `t3 auth session issue failed: ${stderr.trim() || stdout.trim()}`,
      );
    }
    const data = JSON.parse(stdout);
    if (!data?.token) throw new Error("t3 auth session issue returned no token");
    return data;
  }

  async forceStopThread(threadId) {
    const session = await this.issueControlToken();
    try {
      const base = readT3ServerUrl(this.t3Home, this.t3Url);
      const ticketResponse = await fetch(
        `${base}/api/auth/websocket-ticket/rpc`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${session.token}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      if (!ticketResponse.ok) {
        throw new Error(
          `websocket ticket request failed (${ticketResponse.status})`,
        );
      }
      const ticketData = await ticketResponse.json();
      if (!ticketData?.ticket) throw new Error("websocket ticket missing");
      const url = new URL(`${base.replace(/^http/, "ws")}/ws`);
      url.searchParams.set("orchestrationProtocol", "2");
      url.searchParams.set("wsTicket", ticketData.ticket);
      return await rpcSocket(
        url.toString(),
        {
          _tag: "Request",
          id: 1,
          tag: "orchestration.forceStopThread",
          payload: { threadId },
          headers: [],
        },
        12000,
      );
    } finally {
      if (session.sessionId) {
        await this.controlCall([
          "auth",
          "session",
          "revoke",
          String(session.sessionId),
        ]).catch(() => {});
      }
    }
  }

  async workflows() {
    const { code, stdout, stderr } = await this.call(
      ["workflow", "list", "--json"],
      { timeoutMs: 15000 },
    );
    const output = `${stdout}
${stderr}`
      .replace(/\x1b\[[0-9;]*m/g, "")
      .trim();
    if (code !== 0) {
      if (/workflows? (?:are|is) off|workflowsEnabled/i.test(output)) {
        return {
          ok: false,
          enabled: false,
          runs: [],
          counts: {},
          error: output,
        };
      }
      if (/unrecognized flag|unknown command|subcommands[\s\S]*thread/i.test(output)) {
        return {
          ok: false,
          enabled: null,
          unsupported: true,
          runs: [],
          counts: {},
          error:
            "The configured t3 CLI does not expose workflow commands. Update T3 Code or check native Workflows in the desktop app.",
        };
      }
      return { ok: false, enabled: null, runs: [], counts: {}, error: output };
    }
    const payload = tryJson(stdout);
    const runs = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.runs)
        ? payload.runs
        : [];
    const counts = {};
    for (const run of runs) {
      const status = String(run?.status || run?.state || "unknown");
      counts[status] = (counts[status] || 0) + 1;
    }
    return { ok: true, enabled: true, runs, counts, error: null };
  }

  async health() {
    try {
      const { code, stdout, stderr } = await this.call(
        ["thread", "list", "--project", this.projectPath, "--json"],
        { timeoutMs: 15000 },
      );
      return {
        ok: code === 0,
        bin: this.t3Bin,
        detail: code === 0 ? "t3 CLI reachable" : stderr.trim(),
        sample: code === 0 ? stdout.slice(0, 300) : null,
      };
    } catch (error) {
      return { ok: false, bin: this.t3Bin, detail: error.message };
    }
  }
}
