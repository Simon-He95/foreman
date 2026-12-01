import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAuthToken, hashToken, isLoopbackHost, tokenFromRequest, tokenMatches } from "./auth.mjs";
import {
  addTask,
  appendEvent,
  counts,
  dashboardTasks,
  getMasterFc,
  getMasterProject,
  getMeta,
  getTask,
  getWorkerByTokenHash,
  getWorkerModelRoutes,
  findTaskByIdempotencyKey,
  importRunningTask,
  newId,
  pruneTasks,
  recentChat,
  recentEvents,
  revokeWorkerToken,
  setMasterFc,
  setMasterProject,
  setMeta,
  setWorkerModelRoutes,
  setWorkerStatus,
  schemaVersion,
  stateVersion,
  touchWorker,
} from "./db.mjs";
import {
  claimTasksForWorker,
  registerWorker,
  releaseWorkerTask,
  touchWorkerTask,
  workerAssignments,
  workerSnapshot,
} from "./worker-broker.mjs";
import { resolveProjectPath, validateArtifactPath } from "./projects.mjs";
import {
  assertT3ProviderId,
  mergeModelRoutes,
  normalizeModelRoutes,
  planTaskModel,
} from "./model-policy.mjs";
import {
  availableModelChoices,
  modelCatalogSnapshot,
  parseTargetJson,
  resolveTargetPlan,
  validateModelRoutes,
  validateModelTarget,
} from "./model-catalog.mjs";
import { WORKER_PROTOCOL_VERSION } from "./protocol.mjs";
import {
  ensureDefaultProject,
  listProjectSummaries,
  projectNameMap,
  resolveTaskProject,
} from "./registry.mjs";
import { buildStateCard, contractLabel, formatDuration, shortPath, STATUS_LABEL, workspaceLabel } from "./state.mjs";
import { reviewModeForRequest, reviewStatusText } from "./review.mjs";
import { checkForUpdate, currentVersion, readUpdateCache } from "./update.mjs";
import { advertisedModelChoices } from "./leader-options.mjs";
import { createMasterSession, masterDefaults } from "./master-session.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "..", "public", "index.html");

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function json(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function hostnameFromHeader(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(1, end) : raw;
  }
  return raw.split(":")[0];
}

function hostAllowed(req, config) {
  if (config.authToken) return true;
  if (!isLoopbackHost(config.host)) return true;
  const hostname = hostnameFromHeader(req.headers.host);
  return LOOPBACK_HOSTS.has(hostname);
}

function originAllowed(req, config) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (config.authToken) return true;
  if (!isLoopbackHost(config.host)) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function requireJson(req) {
  const type = String(req.headers["content-type"] || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== "application/json") {
    throw httpError(415, "content-type must be application/json");
  }
}

function requireWorkerMode(config) {
  if (config.executionMode !== "worker") {
    throw httpError(409, "worker mode is disabled; start with --execution worker");
  }
}

function resolveWorkerId(req, body = {}) {
  const authId = req.workerAuth?.id || null;
  const bodyId = String(body.workerId || body.id || "").trim();
  if (authId && bodyId && authId !== bodyId) {
    throw httpError(403, "worker token does not match workerId");
  }
  const id = authId || bodyId;
  if (!id) throw httpError(400, "workerId is required");
  return id;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(httpError(413, "body too large"));
        // Drain the rest instead of resetting the socket so the client can
        // read the explicit 413 response.
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(httpError(400, "invalid JSON"));
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function reviewEvidenceLabel(task) {
  if (!task?.review_result) return null;
  try {
    const parsed = JSON.parse(task.review_result);
    const checks = parsed?.checks;
    if (!checks || typeof checks !== "object") return null;
    const parts = [
      checks.reused?.length ? `复用 ${checks.reused.length}` : null,
      checks.run?.length ? `新跑 ${checks.run.length}` : null,
      checks.skipped?.length ? `跳过 ${checks.skipped.length}` : null,
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : null;
  } catch {
    return null;
  }
}

function decorateTask(task, config, projectNames = null) {
  const ts = Date.now();
  const elapsedMs =
    task.status === "running"
      ? ts - (task.started_at || task.created_at)
      : task.status === "queued"
        ? ts - task.created_at
        : task.status === "blocked"
          ? (task.heartbeat_at || task.updated_at || ts) -
            (task.started_at || task.created_at)
          : (task.finished_at || ts) - (task.started_at || task.created_at);
  return {
    ...task,
    statusLabel:
      task.status === "running" &&
      ["pending", "running"].includes(task.review_state)
        ? "验收中"
        : STATUS_LABEL[task.status] || task.status,
    elapsed: formatDuration(elapsedMs),
    elapsedMs,
    heartbeatAge: task.heartbeat_at
      ? formatDuration(ts - task.heartbeat_at)
      : null,
    projectShort: shortPath(config, task.project_path),
    projectName: projectNames?.get(task.project_id) || null,
    projectKey: task.project_key || null,
    contractLabel: contractLabel(task),
    reviewStatus: reviewStatusText(task),
    reviewEvidenceLabel: reviewEvidenceLabel(task),
    workspaceLabel: workspaceLabel(task),
    reviewSummary: task.review_summary || null,
    reviewTaskId: task.review_task_id || null,
    reviewState: task.review_state || null,
    reviewVerdict: task.review_verdict || null,
    target: parseTargetJson(task.target_json),
    targetSource: task.target_source || null,
    catalogRevision: task.catalog_revision || null,
    reasoningOption: task.reasoning_option || null,
    reasoningValue: task.reasoning_value || null,
  };
}

function buildState({ db, config, daemon, leader }) {
  const names = projectNameMap(db);
  const masterThreadId = getMeta(db, "master_thread_id");
  const masterFc = masterThreadId ? getMasterFc(db, masterThreadId) : null;
  const masterProject = masterThreadId ? getMasterProject(db, masterThreadId) : null;
  const modelRoutes = mergeModelRoutes(
    config.workerModelRoutes,
    getWorkerModelRoutes(db, null),
    getWorkerModelRoutes(db, masterThreadId),
  );
  const routeValidation = validateModelRoutes(config, modelRoutes);
  const catalog = modelCatalogSnapshot(config);
  const fcValidation = masterFc
    ? validateModelTarget(config, masterFc)
    : null;
  return {
    ok: true,
    now: Date.now(),
    goal: config.goal,
    adapter: config.adapter,
    counts: counts(db),
    update: readUpdateCache(db),
    projects: listProjectSummaries(db, config),
    workers: workerSnapshot(db),
    tasks: dashboardTasks(db, { terminalLimit: 180 }).map((task) =>
      decorateTask(task, config, names),
    ),
    events: recentEvents(db, 40),
    chat: recentChat(db, 60),
    leader: {
      mode: config.leaderMode,
      provider: config.leaderProvider || null,
      model: config.leaderModel,
      effort: config.leaderEffort || null,
      masterThreadId: masterThreadId || null,
      masterProject,
      masterFc,
      modelRoutes,
      modelCatalog: availableModelChoices(config),
      catalog,
      modelDiagnostics: {
        routes: routeValidation,
        currentRun: fcValidation,
      },
    },
    daemon: daemon ? daemon.snapshot() : null,
    stateCard: buildStateCard(db, config),
    auth: { required: Boolean(config.authToken) },
    config: {
      adapter: config.adapter,
      executionMode: config.executionMode,
      concurrency: config.concurrency,
      tickMs: config.tickMs,
      leaderMode: config.leaderMode,
      t3Bin: config.t3Bin,
      t3Project: config.t3Project,
      projectPath: config.projectPath,
      allowedProjectRoots: config.allowedProjectRoots,
    },
  };
}

export function startServer({ db, config, daemon, leader, logger = console }) {
  let htmlCache = null;
  let htmlMtime = 0;

  ensureDefaultProject(db, config);
  ensureAuthToken(config, logger);
  if (config.authToken) {
    logger.info(
      `[server] auth enabled (${isLoopbackHost(config.host) ? "token" : `token file ${config.authTokenPath}`})`,
    );
  } else if (!isLoopbackHost(config.host)) {
    logger.warn(
      "[server] auth disabled by FOREMAN_ALLOW_INSECURE; do not expose this port to an untrusted network",
    );
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      if (!hostAllowed(req, config)) {
        json(res, 403, { ok: false, error: "host not allowed" });
        return;
      }
      if (!originAllowed(req, config)) {
        json(res, 403, { ok: false, error: "origin not allowed" });
        return;
      }

      if (pathname.startsWith("/api/") && config.authToken) {
        const provided = tokenFromRequest(req);
        const dashboardAuth = tokenMatches(config.authToken, provided);
        const isWorkerPath = pathname.startsWith("/api/worker/");
        const workerAuth =
          !dashboardAuth && isWorkerPath
            ? getWorkerByTokenHash(db, hashToken(provided))
            : null;
        if (!dashboardAuth && !workerAuth) {
          res.writeHead(401, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "www-authenticate": 'Bearer realm="foreman"',
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: "unauthorized",
              authRequired: true,
            }),
          );
          return;
        }
        if (workerAuth) req.workerAuth = workerAuth;
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const stat = fs.statSync(HTML_PATH);
        if (!htmlCache || stat.mtimeMs !== htmlMtime) {
          htmlCache = fs.readFileSync(HTML_PATH);
          htmlMtime = stat.mtimeMs;
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(htmlCache);
        return;
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const catalogRevision = modelCatalogSnapshot(config).revision || "none";
        const etag = `W/"${stateVersion(db)}-${catalogRevision}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            etag,
            "cache-control": "no-store",
          });
          res.end();
          return;
        }
        json(res, 200, buildState({ db, config, daemon, leader }), { etag });
        return;
      }

      if (pathname === "/api/model-routes") {
        const masterThreadId = getMeta(db, "master_thread_id");
        if (req.method === "GET") {
          const routes = mergeModelRoutes(
            config.workerModelRoutes,
            getWorkerModelRoutes(db, null),
            getWorkerModelRoutes(db, masterThreadId),
          );
          json(res, 200, {
            ok: true,
            masterThreadId: masterThreadId || null,
            masterProject: masterThreadId
              ? getMasterProject(db, masterThreadId)
              : null,
            masterFc: masterThreadId ? getMasterFc(db, masterThreadId) : null,
            routes,
            catalog: availableModelChoices(config),
            catalogMeta: modelCatalogSnapshot(config),
            validation: validateModelRoutes(config, routes),
            currentRun: masterThreadId
              ? validateModelTarget(
                  config,
                  getMasterFc(db, masterThreadId) || {},
                )
              : null,
          });
          return;
        }
        if (req.method === "PUT" || req.method === "POST") {
          if (!masterThreadId) throw httpError(409, "no master thread is bound");
          requireJson(req);
          const body = await readBody(req);
          let incoming;
          try {
            incoming = normalizeModelRoutes({
              ...(body.routes || {}),
              ...(body.all ? { all: body.all } : {}),
            });
          } catch (error) {
            throw httpError(400, error.message);
          }
          const stored = normalizeModelRoutes(
            getWorkerModelRoutes(db, masterThreadId),
          );
          const next = body.reset ? incoming : { ...stored, ...incoming };
          const validation = validateModelRoutes(config, next);
          if (!validation.ok) {
            throw httpError(400, validation.errors.join("; "));
          }
          setWorkerModelRoutes(db, masterThreadId, next);
          json(res, 200, {
            ok: true,
            routes: mergeModelRoutes(
              config.workerModelRoutes,
              getWorkerModelRoutes(db, null),
              next,
            ),
            validation,
            catalogMeta: modelCatalogSnapshot(config),
          });
          return;
        }
        throw httpError(405, "method not allowed");
      }

      if (req.method === "GET" && pathname === "/api/master/fc") {
        const threadId = url.searchParams.get("threadId");
        const masterThreadId = getMeta(db, "master_thread_id");
        const selectedId = threadId || masterThreadId;
        json(res, 200, {
          ok: true,
          threadId: selectedId || null,
          fc: selectedId ? getMasterFc(db, selectedId) : null,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/health") {
        let dbOk = true;
        try {
          db.prepare("SELECT 1").get();
        } catch {
          dbOk = false;
        }
        let adapterOk = null;
        let adapterDetail = null;
        if (config.adapter === "t3") {
          if (!daemon) {
            adapterOk = false;
            adapterDetail = "daemon is not running";
          } else {
            try {
              const health = await daemon.adapterFor({ adapter: "t3" }).health();
              adapterOk = Boolean(health.ok);
              adapterDetail = health.detail || null;
            } catch (error) {
              adapterOk = false;
              adapterDetail = error.message;
            }
          }
        }
        const ok = dbOk && adapterOk !== false;
        json(res, ok ? 200 : 503, {
          ok,
          version: currentVersion(),
          schemaVersion: schemaVersion(db),
          pid: process.pid,
          uptimeMs: daemon ? Date.now() - daemon.startedAt : null,
          counts: counts(db),
          db: config.dbPath,
          database: { ok: dbOk },
          adapter: config.adapter,
          adapterHealth: { ok: adapterOk, detail: adapterDetail },
          executionMode: config.executionMode,
          leaderMode: config.leaderMode,
          masterThreadId: getMeta(db, "master_thread_id") || null,
          workerProtocolVersion: WORKER_PROTOCOL_VERSION,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/metrics") {
        const taskCounts = counts(db);
        const workers = workerSnapshot(db);
        const eventCounts = Object.fromEntries(
          db
            .prepare(
              "SELECT type, COUNT(*) AS count FROM events WHERE type IN ('retry', 'manual_retry', 'contract_failed', 'idempotent_replay', 'thread_missing') GROUP BY type",
            )
            .all()
            .map((row) => [row.type, Number(row.count) || 0]),
        );
        const ages = db
          .prepare(
            `SELECT
               (SELECT MIN(created_at) FROM tasks WHERE status = 'queued') AS oldest_queued,
               (SELECT MIN(COALESCE(started_at, created_at)) FROM tasks WHERE status = 'running') AS oldest_running`,
          )
          .get();
        const nowMs = Date.now();
        const oldestQueuedSeconds = ages?.oldest_queued
          ? Math.max(0, Math.floor((nowMs - ages.oldest_queued) / 1000))
          : 0;
        const oldestRunningSeconds = ages?.oldest_running
          ? Math.max(0, Math.floor((nowMs - ages.oldest_running) / 1000))
          : 0;
        const metricLines = [
          "# HELP foreman_up Foreman control plane liveness.",
          "# TYPE foreman_up gauge",
          "foreman_up 1",
          "# HELP foreman_uptime_seconds Control plane uptime in seconds.",
          "# TYPE foreman_uptime_seconds gauge",
          `foreman_uptime_seconds ${daemon ? (Date.now() - daemon.startedAt) / 1000 : 0}`,
          "# HELP foreman_tasks Current tasks by status.",
          "# TYPE foreman_tasks gauge",
          ...["queued", "running", "blocked", "done", "failed", "lost", "cancelled"].map(
            (status) => `foreman_tasks{status="${status}"} ${taskCounts[status] || 0}`,
          ),
          "# HELP foreman_tasks_total Current tasks across all statuses.",
          "# TYPE foreman_tasks_total gauge",
          `foreman_tasks_total ${taskCounts.total || 0}`,
          "# HELP foreman_retries_total Automatic and manually requested retries.",
          "# TYPE foreman_retries_total counter",
          `foreman_retries_total ${(eventCounts.retry || 0) + (eventCounts.manual_retry || 0)}`,
          "# HELP foreman_contract_failures_total Completion contracts that rejected a worker done.",
          "# TYPE foreman_contract_failures_total counter",
          `foreman_contract_failures_total ${eventCounts.contract_failed || 0}`,
          "# HELP foreman_idempotent_replays_total Duplicate task submissions returned the existing task.",
          "# TYPE foreman_idempotent_replays_total counter",
          `foreman_idempotent_replays_total ${eventCounts.idempotent_replay || 0}`,
          "# HELP foreman_thread_missing_total Worker threads that disappeared and were reconciled.",
          "# TYPE foreman_thread_missing_total counter",
          `foreman_thread_missing_total ${eventCounts.thread_missing || 0}`,
          "# HELP foreman_oldest_queued_seconds Age of the oldest queued task.",
          "# TYPE foreman_oldest_queued_seconds gauge",
          `foreman_oldest_queued_seconds ${oldestQueuedSeconds}`,
          "# HELP foreman_oldest_running_seconds Age of the oldest running task.",
          "# TYPE foreman_oldest_running_seconds gauge",
          `foreman_oldest_running_seconds ${oldestRunningSeconds}`,
          "# HELP foreman_workers Registered workers.",
          "# TYPE foreman_workers gauge",
          `foreman_workers ${workers.length}`,
          `foreman_workers_online ${workers.filter((worker) => worker.online).length}`,
          "# HELP foreman_info Build and configuration identity.",
          "# TYPE foreman_info gauge",
          `foreman_info{version="${String(currentVersion()).replaceAll('"', '\\"')}",adapter="${String(config.adapter).replaceAll('"', '\\"')}",execution_mode="${String(config.executionMode).replaceAll('"', '\\"')}"} 1`,
        ];
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(`${metricLines.join("\n")}\n`);
        return;
      }

      if (req.method === "POST" && pathname === "/api/update/check") {
        requireJson(req);
        await readBody(req);
        const update = await checkForUpdate(db, { force: true });
        json(res, 200, { ok: true, update });
        return;
      }

      if (req.method === "GET" && pathname === "/api/setup") {
        const masterThreadId = getMeta(db, "master_thread_id");
        const masterFc = masterThreadId ? getMasterFc(db, masterThreadId) : null;
        const masterProject = masterThreadId
          ? getMasterProject(db, masterThreadId)
          : null;
        const defaults = masterDefaults(config);
        const advertised = advertisedModelChoices(config);
        const explicitLeader =
          Boolean(config.leaderModel) ||
          Boolean(config.leaderChoices?.length);
        const canCreate =
          Boolean(daemon) &&
          !masterThreadId &&
          config.adapter === "t3" &&
          (advertised.length > 0 || explicitLeader);
        const canCreateReason = masterThreadId
          ? `master thread is already bound: ${masterThreadId}`
          : !daemon
            ? "daemon is not running"
            : config.adapter !== "t3"
              ? "master creation requires the t3 adapter; run foreman init"
              : advertised.length === 0 && !explicitLeader
                ? "T3 advertises no provider/model; start T3 and enable a provider, then run foreman doctor"
                : null;
        let t3 = {
          configured: config.adapter === "t3",
          bin: config.t3Bin || null,
          reachable: null,
          detail: null,
        };
        if (daemon && t3.configured) {
          try {
            const health = await daemon.adapterFor({ adapter: "t3" }).health();
            t3 = {
              ...t3,
              reachable: Boolean(health.ok),
              detail: health.detail || null,
            };
          } catch (error) {
            t3 = { ...t3, reachable: false, detail: error.message };
          }
        }
        json(res, 200, {
          ok: true,
          setup: {
            master: {
              bound: Boolean(masterThreadId),
              threadId: masterThreadId || null,
              fc: masterFc,
              project: masterProject,
            },
            defaults,
            t3,
            canCreate,
            canCreateReason,
          },
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/master/create") {
        requireJson(req);
        const body = await readBody(req);
        if (getMeta(db, "master_thread_id")) {
          throw httpError(409, "master thread is already bound");
        }
        if (config.adapter !== "t3") {
          throw httpError(
            409,
            "creating a master requires the t3 adapter; configure T3 first or run foreman master create from the CLI",
          );
        }
        const result = await createMasterSession({
          db,
          config,
          leader: body.leader && typeof body.leader === "object" ? body.leader : null,
          title: body.title
            ? String(body.title).slice(0, 120)
            : "Foreman",
          message: body.message
            ? String(body.message).slice(0, 500)
            : "现在什么情况？",
        });
        json(res, 201, { ok: true, ...result });
        return;
      }

      if (req.method === "GET" && pathname === "/api/t3/workflows") {
        if (!daemon) throw httpError(503, "daemon is not running");
        try {
          const workflows = await daemon
            .adapterFor({ adapter: "t3" })
            .workflows();
          json(res, 200, { ok: true, workflows });
        } catch (error) {
          throw httpError(502, error.message);
        }
        return;
      }

      if (
        req.method === "POST" &&
        pathname === "/api/maintenance/prune-tasks"
      ) {
        requireJson(req);
        const body = await readBody(req);
        const statuses = Array.isArray(body.statuses) ? body.statuses : [];
        const olderThanDays = Number(body.olderThanDays ?? 30);
        if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
          throw httpError(400, "olderThanDays must be a non-negative number");
        }
        try {
          const result = pruneTasks(db, {
            statuses,
            olderThanMs: olderThanDays * 24 * 60 * 60 * 1000,
            apply: body.apply === true,
          });
          json(res, 200, { ok: true, ...result });
        } catch (error) {
          throw httpError(400, error.message);
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/projects") {
        json(res, 200, {
          ok: true,
          projects: listProjectSummaries(db, config),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/workers") {
        json(res, 200, { ok: true, workers: workerSnapshot(db) });
        return;
      }

      const workerActionMatch = pathname.match(
        /^\/api\/workers\/([^/]+)\/(drain|resume|revoke)$/,
      );
      if (req.method === "POST" && workerActionMatch) {
        const id = decodeURIComponent(workerActionMatch[1]);
        const action = workerActionMatch[2];
        let worker;
        if (action === "drain") {
          worker = setWorkerStatus(db, id, "draining");
        } else if (action === "resume") {
          worker = setWorkerStatus(db, id, "online");
        } else {
          worker = revokeWorkerToken(db, id);
          if (worker) worker = setWorkerStatus(db, id, "offline");
        }
        if (!worker) throw httpError(404, `worker not found: ${id}`);
        const view = workerSnapshot(db).find((item) => item.id === id);
        json(res, 200, { ok: true, worker: view });
        return;
      }

      if (req.method === "POST" && pathname === "/api/worker/register") {
        requireWorkerMode(config);
        requireJson(req);
        const body = await readBody(req);
        const workerId = resolveWorkerId(req, body);
        const worker = registerWorker(db, { ...body, id: workerId });
        const view = workerSnapshot(db).find((item) => item.id === worker.id);
        json(res, 200, { ok: true, worker: view });
        return;
      }

      if (req.method === "POST" && pathname === "/api/worker/heartbeat") {
        requireWorkerMode(config);
        requireJson(req);
        const body = await readBody(req);
        const workerId = resolveWorkerId(req, body);
        const worker = touchWorker(db, workerId, {
          running: Number(body.running) || 0,
        });
        if (!worker) throw httpError(404, `unknown worker: ${workerId}`);
        const view = workerSnapshot(db).find((item) => item.id === worker.id);
        json(res, 200, { ok: true, worker: view });
        return;
      }

      if (req.method === "POST" && pathname === "/api/worker/claim") {
        requireWorkerMode(config);
        requireJson(req);
        const body = await readBody(req);
        const workerId = resolveWorkerId(req, body);
        const tasks = claimTasksForWorker(db, config, {
          workerId,
          limit: Number(body.limit) || undefined,
        });
        json(res, 200, { ok: true, tasks });
        return;
      }

      if (req.method === "POST" && pathname === "/api/worker/assignments") {
        requireWorkerMode(config);
        requireJson(req);
        const body = await readBody(req);
        const workerId = resolveWorkerId(req, body);
        json(res, 200, {
          ok: true,
          tasks: workerAssignments(db, workerId),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/worker/report") {
        requireWorkerMode(config);
        requireJson(req);
        const body = await readBody(req);
        const workerId = resolveWorkerId(req, body);
        const taskId = String(body.taskId || "").trim();
        const state = String(body.state || "").trim();
        const attemptId = body.attemptId
          ? String(body.attemptId).slice(0, 200)
          : null;
        if (!taskId) throw httpError(400, "taskId is required");
        if (state === "running") {
          const task = touchWorkerTask(db, config, {
            workerId,
            taskId,
            attemptId,
            threadId: body.threadId,
          });
          json(res, 200, { ok: true, task });
          return;
        }
        if (!["done", "failed", "blocked", "cancelled"].includes(state)) {
          throw httpError(400, `unknown worker state: ${state}`);
        }
        if (!daemon) throw httpError(503, "daemon is not running");
        const task = getTask(db, taskId);
        if (!task) throw httpError(404, `task not found: ${taskId}`);
        if (task.worker_id !== workerId) {
          throw httpError(409, `task ${taskId} is not assigned to ${workerId}`);
        }
        if (task.attempt_id && task.attempt_id !== attemptId) {
          throw httpError(409, `stale attempt for ${taskId}`);
        }
        if (["done", "failed", "cancelled"].includes(task.status)) {
          json(res, 200, { ok: true, task });
          return;
        }
        await daemon.finalize(task, {
          state,
          result: body.result,
          error: body.error,
          contract: body.contract,
        });
        releaseWorkerTask(db, workerId);
        json(res, 200, { ok: true, task: getTask(db, taskId) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/tasks/import") {
        requireJson(req);
        const body = await readBody(req);
        const input = body.task && typeof body.task === "object"
          ? body.task
          : body;
        const title = String(input.title || "").trim();
        const threadId = String(body.threadId || input.threadId || "").trim();
        if (!title) throw httpError(400, "title is required");
        if (!threadId) throw httpError(400, "threadId is required");
        if (String(input.adapter || "t3") !== "t3") {
          throw httpError(400, "imported tasks must use the t3 adapter");
        }
        const resolved = resolveTaskProject(db, config, {
          project: input.projectId,
          projectPath: input.projectPath,
        });
        const task = importRunningTask(db, {
          ...input,
          title,
          adapter: "t3",
          projectPath: resolved.projectPath,
          projectId: resolved.project?.id ?? null,
          threadId,
          threadLink: body.threadLink || input.threadLink || null,
          childRunId: body.childRunId || input.childRunId || null,
          leaseMs: config.t3LeaseMs,
        });
        json(res, 201, { ok: true, task });
        return;
      }

      if (req.method === "POST" && pathname === "/api/tasks") {
        requireJson(req);
        const body = await readBody(req);
        const title = String(body.title || "").trim();
        if (!title) throw httpError(400, "title is required");
        const resolvedProject = resolveTaskProject(db, config, {
          project: body.projectId || body.project,
          projectPath: body.projectPath,
        });
        const projectPath = resolvedProject.projectPath;
        const idempotencyKey = body.idempotencyKey
          ? String(body.idempotencyKey).trim().slice(0, 200) || null
          : null;
        if (idempotencyKey) {
          const existing = findTaskByIdempotencyKey(
            db,
            resolvedProject.projectKey,
            idempotencyKey,
          );
          if (existing) {
            appendEvent(db, existing.id, "idempotent_replay", {
              projectKey: resolvedProject.projectKey,
              idempotencyKey,
            });
            json(res, 200, { ok: true, task: existing, deduplicated: true });
            return;
          }
        }
        const adapter = String(
          body.adapter || resolvedProject.adapter || config.adapter,
        );
        if (!["mock", "t3"].includes(adapter)) {
          throw httpError(400, `unknown adapter: ${adapter}`);
        }
        const completionToken = body.completionToken
          ? String(body.completionToken).trim().slice(0, 200)
          : null;
        const artifactPath = body.artifactPath
          ? String(body.artifactPath).trim().slice(0, 500)
          : null;
        const safeArtifactPath = validateArtifactPath(projectPath, artifactPath);
        const artifactContains = body.artifactContains
          ? String(body.artifactContains).slice(0, 4000)
          : null;
        const requireDiff = body.requireDiff === true;
        const acceptance = body.acceptance
          ? String(body.acceptance).slice(0, 10000)
          : null;
        const reviewMode = reviewModeForRequest({
          review: body.review === true,
          noReview: body.noReview === true,
        });
        const workspaceMode = body.workspaceMode
          ? String(body.workspaceMode).trim()
          : body.noWorktree === true
            ? "never"
            : body.worktree === true
              ? "always"
              : null;
        if (
          workspaceMode &&
          !["auto", "always", "never"].includes(workspaceMode)
        ) {
          throw httpError(400, "--workspace must be auto, always, or never");
        }
        const workerId = body.workerId
          ? String(body.workerId).trim().slice(0, 200)
          : null;
        const provider = body.provider
          ? String(body.provider).trim().slice(0, 120)
          : null;
        const masterThreadId = body.masterThreadId
          ? String(body.masterThreadId).slice(0, 300)
          : null;
        const masterFc = masterThreadId ? getMasterFc(db, masterThreadId) : null;
        const routes = mergeModelRoutes(
          config.workerModelRoutes,
          getWorkerModelRoutes(db, null),
          getWorkerModelRoutes(db, masterThreadId),
        );
        const brief = String(body.brief || title);
        const plan = planTaskModel(config, {
          title,
          brief,
          adapter,
          provider,
          category: body.category,
          model: body.model,
          effort: body.effort || body.thoughtLevel,
          routes,
          masterFc,
          modelOverride: body.modelOverride === true || Boolean(body.model),
        });
        let targetPlan = resolveTargetPlan(
          config,
          {
            provider:
              config.forceProvider ||
              plan.provider ||
              provider ||
              null,
            model: plan.model,
            effort: plan.effort,
          },
          {
            source: plan.source,
            preferredProviders: [
              config.forceProvider,
              plan.provider,
              provider,
              masterFc?.provider,
              config.t3Provider,
            ],
          },
        );
        // Match CLI/leader dispatch: a tier default such as light=none may be
        // unsupported by a valid model that only advertises auto. If the
        // request did not explicitly choose effort/model, use the model
        // default instead of returning a 400 from the dashboard.
        if (
          !targetPlan.validation.ok &&
          !body.effort &&
          !body.thoughtLevel &&
          !body.model &&
          plan.source === "tier"
        ) {
          const fallback = resolveTargetPlan(
            config,
            {
              provider: targetPlan.provider,
              model: targetPlan.model,
              effort: "auto",
            },
            {
              source: "fallback",
              preferredProviders: [
                config.forceProvider,
                plan.provider,
                provider,
                masterFc?.provider,
                config.t3Provider,
              ],
            },
          );
          if (fallback.validation.ok) targetPlan = fallback;
        }
        let taskProvider;
        try {
          taskProvider = assertT3ProviderId(targetPlan.provider);
        } catch (error) {
          throw httpError(400, error.message);
        }
        if (adapter === "t3" && plan.model && !targetPlan.validation.ok) {
          throw httpError(400, targetPlan.validation.errors.join("; "));
        }
        const draftId = newId("tsk");
        const task = addTask(db, {
          id: draftId,
          title,
          brief,
          priority: Number(body.priority) || 50,
          adapter,
          projectPath,
          projectKey: resolvedProject.projectKey,
          projectId: resolvedProject.project?.id ?? null,
          idempotencyKey,
          workerId,
          masterThreadId,
          provider: taskProvider,
          model: targetPlan.model || plan.model,
          effort: targetPlan.effort || plan.effort,
          target: targetPlan,
          maxAttempts: Number(body.maxAttempts) || config.maxAttempts,
          completionToken,
          artifactPath: safeArtifactPath,
          artifactContains,
          requireDiff,
          acceptance,
          reviewMode,
          category: plan.tier,
          workspaceMode,
        });
        const deduplicated = Boolean(idempotencyKey && task.id !== draftId);
        json(res, deduplicated ? 200 : 201, {
          ok: true,
          task,
          deduplicated,
        });
        return;
      }

      const actionMatch = pathname.match(
        /^\/api\/tasks\/([^/]+)\/(cancel|retry|resume)$/,
      );
      if (req.method === "POST" && actionMatch) {
        if (!daemon) throw httpError(503, "daemon is not running");
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        if (action === "cancel") {
          const task = await daemon.cancel(id, "cancelled from dashboard");
          json(res, 200, { ok: true, task });
        } else if (action === "resume") {
          const task = daemon.resume(id);
          json(res, 200, { ok: true, task });
        } else {
          const task = await daemon.retryVerified(id);
          json(res, 200, { ok: true, task });
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/ask") {
        requireJson(req);
        const body = await readBody(req);
        const message = String(body.message || "").trim().slice(0, 8000);
        if (!message) throw httpError(400, "message is required");
        const masterThreadId = body.masterThreadId
          ? String(body.masterThreadId).slice(0, 300)
          : null;
        let masterProject = null;
        if (body.masterProject) {
          masterProject = resolveProjectPath(
            config,
            String(body.masterProject).slice(0, 1000),
          );
          if (masterThreadId) setMasterProject(db, masterThreadId, masterProject);
        } else if (masterThreadId) {
          // Existing bindings are still untrusted input on every request. An
          // old/deleted checkout must not become a dispatch escape hatch merely
          // because the client omitted masterProject this time.
          const stored = getMasterProject(db, masterThreadId);
          if (stored) masterProject = resolveProjectPath(config, stored);
        }
        let leaderOverride =
          body.leader && typeof body.leader === "object"
            ? {
                provider: body.leader.provider
                  ? String(body.leader.provider).slice(0, 120)
                  : undefined,
                model: body.leader.model
                  ? String(body.leader.model).slice(0, 240)
                  : undefined,
                effort: body.leader.effort
                  ? String(body.leader.effort).slice(0, 40)
                  : undefined,
              }
            : null;
        if (masterThreadId) {
          if (!getMeta(db, "master_thread_id")) {
            setMeta(db, "master_thread_id", masterThreadId);
          }
          if (leaderOverride) {
            setMasterFc(db, masterThreadId, leaderOverride);
            const primary = getMeta(db, "master_thread_id");
            if (!primary || !getMasterFc(db, primary)) {
              setMeta(db, "master_thread_id", masterThreadId);
            }
          } else if (config.leaderMode !== "rule") {
            leaderOverride = getMasterFc(db, masterThreadId);
          }
        }
        const result = await leader.turn({
          message,
          trigger: "user",
          deferAddTasks: body.delegateTasks === true,
          leader: leaderOverride,
          masterThreadId,
        });
        json(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/inbox/consume") {
        // Manual drain is intentionally not exposed. The leader loop owns it.
        throw httpError(404, "not found");
      }

      json(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      const status = error.status || 500;
      if (!res.headersSent) {
        json(res, status, { ok: false, error: error.message });
      } else {
        res.end();
      }
      if (status >= 500) logger.error("[server] request failed", error);
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.keepAliveTimeout = 5000;
    server.maxConnections = 128;
    server.listen(config.port, config.host, () => {
      server.removeListener("error", reject);
      const port = server.address()?.port ?? config.port;
      logger.info(
        `[server] http://${config.host}:${port} (dashboard + JSON API)`,
      );
      resolve({
        server,
        port,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
