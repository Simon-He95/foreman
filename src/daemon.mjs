import {
  addTask,
  appendEvent,
  appendInbox,
  cancelQueuedWatchTasks,
  dueWatches,
  getMasterFc,
  getMeta,
  getTask,
  getWatch,
  getWorkerModelRoutes,
  latestWatchTask,
  queuedTasks,
  runningTasks,
  updateTask,
  updateWatch,
  watchTickInFlight,
} from "./db.mjs";
import { hasContract, verifyContract } from "./contract.mjs";
import {
  buildReviewBrief,
  parseReviewResult,
  reviewDecision,
} from "./review.mjs";
import { prepareWorkspace, workspaceTaskPatch } from "./workspace.mjs";
import {
  assertT3ProviderId,
  mergeModelRoutes,
  planTaskModel,
} from "./model-policy.mjs";
import {
  resolveTargetPlan,
  targetPlanFromResolution,
} from "./model-catalog.mjs";
import { notifyMaster } from "./notifier.mjs";
import { reconcileT3Threads } from "./reconcile.mjs";
import { checkForUpdate } from "./update.mjs";
import { formatDuration } from "./state.mjs";

function asText(value, max = 64000) {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;
}

const THREAD_RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
const THREAD_RECONCILE_BOOT_DELAY_MS = 8000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_CHECK_BOOT_DELAY_MS = 6000;

function isDeliveryTask(db, config, task) {
  return Boolean(
    config.deliveryReport !== false &&
      task?.master_thread_id &&
      task.master_thread_id === getMeta(db, "master_thread_id") &&
      !task.watch_id,
  );
}

function isAwaitingReview(task) {
  return Boolean(
    task &&
      !task.review_of &&
      task.review_task_id &&
      ["pending", "running"].includes(task.review_state),
  );
}

function shortText(value, max = 600) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function workspaceReceipt(task) {
  if (!task?.workspace_kind) return "主 checkout";
  if (task.workspace_kind === "worktree") {
    return task.workspace_snapshot
      ? "隔离 worktree（dirty snapshot；主 checkout 未动）"
      : "隔离 worktree（HEAD；主 checkout 未动）";
  }
  return `主 checkout${Number(task.workspace_dirty || 0) === 1 ? "（dirty，只读）" : "（clean）"}`;
}

function watchTaskBrief(watch, runCount) {
  return [
    `WATCH ID: ${watch.id}`,
    `WATCH RUN: ${runCount}`,
    "This is one scheduled tick. Do not wait, sleep, poll, or create another schedule.",
    watch.brief,
    "When the watch terminal condition is reached (merged/closed/cancelled or the watch deadline), print exactly WATCH_STOP on its own final line, with no punctuation or other text. Otherwise print WATCH_CONTINUE.",
  ].join("\n\n");
}

function isWatchStopResult(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^[*_`~#>\s-]+/, "")
      .replace(/[*_`~\s.!。;；:：-]+$/, "");
    if (cleaned === "WATCH_STOP") return true;
  }
  return false;
}

function threadReceipt(task, label = "执行线程") {
  const link = task?.thread_link || task?.thread_id;
  return link ? `${label}：${link}` : null;
}

function reviewChecksReceipt(parsed) {
  const checks = parsed?.checks || {};
  const parts = [
    checks.reused?.length ? `复用 ${checks.reused.length} 项` : null,
    checks.run?.length ? `新跑 ${checks.run.length} 项` : null,
    checks.skipped?.length ? `跳过 ${checks.skipped.length} 项` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "未记录检查明细";
}

function reviewDisplayResult(reviewStatus, parsed, error) {
  if (reviewStatus !== "done") {
    return `验收未完成（${reviewStatus}）\n${shortText(error || "review worker did not finish", 1200)}`;
  }
  const lines = [
    `验收：${parsed.verdict || "unknown"}`,
    `摘要：${shortText(parsed.summary || "未提供摘要", 1200)}`,
  ];
  const criteria = Array.isArray(parsed.criteria) ? parsed.criteria : [];
  if (criteria.length) {
    lines.push("判定依据：");
    for (const item of criteria.slice(0, 8)) {
      const evidence = item.evidence
        ? ` — ${shortText(item.evidence, 260)}`
        : "";
      lines.push(
        `- [${item.status || "unknown"}] ${shortText(item.criterion, 240)}${evidence}`,
      );
    }
  }
  lines.push(`检查：${reviewChecksReceipt(parsed)}`);
  const blockers = reviewBlockers(parsed, 5);
  if (blockers) {
    lines.push("需要处理：");
    lines.push(blockers);
  }
  return lines.join("\n");
}

function reviewBlockers(parsed, max = 3) {
  return (parsed?.findings || [])
    .filter((finding) => finding.severity === "blocker" || finding.severity === "major")
    .slice(0, max)
    .map((finding) => `- ${finding.severity}: ${shortText(finding.issue, 240)}`)
    .join("\n");
}

function isStopUnconfirmed(task) {
  return Boolean(
    task &&
      task.status === "blocked" &&
      /cannot confirm the old worker stopped|worker may still be live/i.test(
        task.error || "",
      ),
  );
}

function reviewWorktree(outcome) {
  const raw = outcome?.raw;
  const thread = raw?.thread && typeof raw.thread === "object" ? raw.thread : raw;
  return {
    worktreePath: thread?.worktreePath ? String(thread.worktreePath) : null,
    worktreeBranch: thread?.branch ? String(thread.branch) : null,
  };
}

export class Daemon {
  constructor({ db, config, adapters, logger = console }) {
    this.db = db;
    this.config = config;
    this.adapters = adapters;
    this.logger = logger;
    this.timer = null;
    this.ticking = false;
    this.stopping = false;
    this.threadReconcileTimer = null;
    this.threadReconcileRunning = false;
    this.updateTimer = null;
    this.updateCheckRunning = false;
    this.startedAt = Date.now();
    this.lastErrorLog = new Map();
    this.lastEventLog = new Map();
    this.stats = {
      ticks: 0,
      starts: 0,
      done: 0,
      failed: 0,
      retries: 0,
      lost: 0,
      cancelled: 0,
    };
  }

  adapterFor(task) {
    const adapter =
      this.adapters[task.adapter] || this.adapters[this.config.adapter];
    if (!adapter) throw new Error(`no adapter registered: ${task.adapter}`);
    return adapter;
  }

  leaseFor(task) {
    return this.adapterFor(task).leaseMs || this.config.leaseMs;
  }

  resolveTaskTarget(task) {
    if (task.adapter !== "t3") {
      return targetPlanFromResolution(
        {
          provider: task.provider || null,
          model: task.model || null,
          effort: task.effort || null,
          validation: { ok: true, errors: [], warnings: [], suggestions: [] },
        },
        { source: task.target_source || "tier" },
      );
    }
    const masterFc = task.master_thread_id
      ? getMasterFc(this.db, task.master_thread_id)
      : null;
    return resolveTargetPlan(
      this.config,
      {
        provider:
          task.provider ||
          this.config.forceProvider ||
          this.config.t3Provider,
        model: task.model || this.config.t3Model,
        effort: task.effort,
      },
      {
        source: task.target_source || "claim",
        preferredProviders: [
          task.provider,
          this.config.forceProvider,
          masterFc?.provider,
          this.config.t3Provider,
        ],
      },
    );
  }

  preflightFailure(task, validation) {
    const reason = `model target rejected before start: ${validation.errors.join("; ")}`;
    const updated = updateTask(this.db, task.id, {
      status: "blocked",
      lease_until: null,
      not_before: null,
      error: reason,
      finished_at: null,
    });
    appendEvent(this.db, task.id, "preflight_failed", {
      errors: validation.errors,
      warnings: validation.warnings,
      suggestions: validation.suggestions,
    });
    this.logger.warn(`[daemon] blocked ${task.id} before start: ${reason}`);
    notifyMaster(
      this.db,
      this.config,
      `⛔ 启动前路由校验失败：${task.title}（${task.id}）\n${reason}`,
      task.master_thread_id,
    );
    this.finishWatchTask(updated, "blocked");
    return updated;
  }

  async blockBeforeStart(task, reason) {
    const updated = updateTask(this.db, task.id, {
      status: "blocked",
      lease_until: null,
      not_before: null,
      error: reason,
      finished_at: null,
    });
    appendEvent(this.db, task.id, "workspace_blocked", { reason });
    appendInbox(this.db, "needs_human", task.id, {
      title: task.title,
      error: reason,
    });
    notifyMaster(
      this.db,
      this.config,
      `⛔ 工作区准备失败：${task.title}（${task.id}）\n${reason}`,
      task.master_thread_id,
    );
    this.logger.warn(`[daemon] workspace blocked ${task.id}: ${reason}`);
    this.finishWatchTask(updated, "blocked");
    return updated;
  }

  async start() {
    this.stopping = false;
    await this.reconcile("boot");
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.logger.error("[daemon] tick failed", error));
    }, this.config.tickMs);
    this.scheduleThreadReconcile("boot", THREAD_RECONCILE_BOOT_DELAY_MS);
    this.scheduleUpdateCheck("boot", UPDATE_CHECK_BOOT_DELAY_MS);
    this.logger.info(
      `[daemon] started tick=${this.config.tickMs}ms concurrency=${this.config.concurrency} adapters=${Object.keys(this.adapters).join(",")}`,
    );
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.threadReconcileTimer) clearTimeout(this.threadReconcileTimer);
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.timer = null;
    this.threadReconcileTimer = null;
    this.updateTimer = null;
    const deadline = Date.now() + 5000;
    while ((this.ticking || this.threadReconcileRunning) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Running workers are intentionally left alive. On the next boot they are
    // re-attached by thread id, or blocked if the thread id was never recorded.
  }

  scheduleThreadReconcile(reason = "interval", delay = THREAD_RECONCILE_INTERVAL_MS) {
    if (this.stopping) return;
    if (this.threadReconcileTimer) clearTimeout(this.threadReconcileTimer);
    this.threadReconcileTimer = setTimeout(async () => {
      await this.reconcileThreads(reason);
      this.scheduleThreadReconcile("interval");
    }, delay);
    this.threadReconcileTimer.unref?.();
  }

  async reconcileThreads(reason = "interval") {
    if (this.stopping || this.threadReconcileRunning) return;
    const adapter = this.adapters.t3;
    if (!adapter) return;
    this.threadReconcileRunning = true;
    try {
      const result = await reconcileT3Threads(this.db, {
        adapter,
        apply: true,
      });
      if (result.missing.length) {
        const active = result.missing.filter((item) =>
          ["queued", "running", "blocked"].includes(item.status),
        );
        this.logger.warn(
          `[daemon] thread reconcile (${reason}): ${result.missing.length} missing, ${result.updated} updated`,
        );
        if (active.length) {
          notifyMaster(
            this.db,
            this.config,
            `⚠️ 自动对账发现 ${active.length} 个活跃任务的 T3 thread 已消失，已标记为失联，不会自动重开：${active.map((item) => item.taskId).join(", ")}`,
            null,
          );
        }
      }
    } catch (error) {
      this.logger.warn(`[daemon] thread reconcile failed: ${error.message}`);
    } finally {
      this.threadReconcileRunning = false;
    }
  }

  scheduleUpdateCheck(reason = "interval", delay = UPDATE_CHECK_INTERVAL_MS) {
    if (this.stopping) return;
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(async () => {
      await this.checkUpdates(reason);
      this.scheduleUpdateCheck("interval");
    }, delay);
    this.updateTimer.unref?.();
  }

  async checkUpdates(reason = "interval") {
    if (this.stopping || this.updateCheckRunning) return;
    this.updateCheckRunning = true;
    try {
      const update = await checkForUpdate(this.db, { force: true });
      if (update.updateAvailable) {
        this.logger.info(
          `[daemon] update available (${reason}): ${update.current} -> ${update.latest}`,
        );
      } else if (update.error) {
        this.logger.warn(`[daemon] update check failed: ${update.error}`);
      }
    } catch (error) {
      this.logger.warn(`[daemon] update check failed: ${error.message}`);
    } finally {
      this.updateCheckRunning = false;
    }
  }

  async tick() {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      this.stats.ticks += 1;
      await this.pollRunning();
      await this.recoverExpired();
      this.repairWatches();
      this.expireWatches();
      await this.runDueWatches();
      await this.claimQueued();
    } finally {
      this.ticking = false;
    }
  }

  repairWatches() {
    // A crash between clearing next_run_at and recording the tick must not
    // strand an active watch forever. Prefer the latest task linked to the
    // watch; if none exists, schedule the next interval instead of double-run.
    const active = this.db
      .prepare(
        "SELECT * FROM watches WHERE status = 'active' AND next_run_at IS NULL",
      )
      .all();
    for (const watch of active) {
      const ts = Date.now();
      if (watch.expires_at && watch.expires_at <= ts) {
        cancelQueuedWatchTasks(this.db, watch.id, "watch expired during recovery");
        updateWatch(this.db, watch.id, {
          status: "stopped",
          next_run_at: null,
        });
        appendInbox(this.db, "watch_stopped", null, {
          watchId: watch.id,
          title: watch.title,
          reason: "expired",
        });
        notifyMaster(
          this.db,
          this.config,
          `⏹ 定时任务到期：${watch.title}（${watch.id}）\n恢复时发现已过期，未再创建新的 tick。`,
          watch.master_thread_id,
        );
        continue;
      }
      if (watch.max_runs && watch.run_count >= watch.max_runs) {
        cancelQueuedWatchTasks(this.db, watch.id, "watch reached max_runs during recovery");
        updateWatch(this.db, watch.id, {
          status: "stopped",
          next_run_at: null,
        });
        appendInbox(this.db, "watch_stopped", null, {
          watchId: watch.id,
          title: watch.title,
          reason: "max_runs",
        });
        notifyMaster(
          this.db,
          this.config,
          `⏹ 定时任务达到次数上限：${watch.title}（${watch.id}）`,
          watch.master_thread_id,
        );
        continue;
      }
      const task = latestWatchTask(this.db, watch.id);
      if (!task) {
        updateWatch(this.db, watch.id, {
          next_run_at:
            ts + Math.max(60000, Number(watch.interval_ms) || 600000),
        });
        continue;
      }
      if (["queued", "running"].includes(task.status) || isAwaitingReview(task)) {
        continue;
      }
      // The tick is already terminal; apply its outcome exactly once.
      this.finishWatchTask(task, task.status);
    }
  }

  expireWatches() {
    const now = Date.now();
    const expired = this.db
      .prepare(
        "SELECT * FROM watches WHERE status = 'active' AND expires_at <= ?",
      )
      .all(now);
    for (const watch of expired) {
      cancelQueuedWatchTasks(this.db, watch.id, "watch expired before tick");
      updateWatch(this.db, watch.id, {
        status: "stopped",
        next_run_at: null,
      });
      appendInbox(this.db, "watch_stopped", null, {
        watchId: watch.id,
        title: watch.title,
        reason: "expired",
      });
      notifyMaster(
        this.db,
        this.config,
        `⏹ 定时任务到期：${watch.title}（${watch.id}）\n未再创建新的 tick。`,
        watch.master_thread_id,
      );
    }
  }

  async runDueWatches() {
    const due = dueWatches(this.db);
    for (const watch of due) {
      const current = getWatch(this.db, watch.id);
      if (!current || current.status !== "active") continue;
      if (watchTickInFlight(this.db, current.id)) {
        updateWatch(this.db, current.id, { next_run_at: null });
        continue;
      }
      const ts = Date.now();
      if (current.expires_at && current.expires_at <= ts) {
        cancelQueuedWatchTasks(this.db, current.id, "watch expired before tick");
        updateWatch(this.db, current.id, {
          status: "stopped",
          next_run_at: null,
        });
        appendInbox(this.db, "watch_stopped", null, {
          watchId: current.id,
          title: current.title,
          reason: "expired",
        });
        notifyMaster(
          this.db,
          this.config,
          `⏹ 定时任务到期：${current.title}（${current.id}）\n未再创建新的 tick。`,
          current.master_thread_id,
        );
        continue;
      }
      if (current.max_runs && current.run_count >= current.max_runs) {
        cancelQueuedWatchTasks(this.db, current.id, "watch reached max_runs");
        updateWatch(this.db, current.id, {
          status: "stopped",
          next_run_at: null,
        });
        appendInbox(this.db, "watch_stopped", null, {
          watchId: current.id,
          title: current.title,
          reason: "max_runs",
        });
        notifyMaster(
          this.db,
          this.config,
          `⏹ 定时任务达到次数上限：${current.title}（${current.id}）`,
          current.master_thread_id,
        );
        continue;
      }
      const runCount = Number(current.run_count || 0) + 1;
      const scheduledAt = current.next_run_at;
      // No overlapping ticks: clear the due slot while the one-shot task runs.
      updateWatch(this.db, current.id, { next_run_at: null });
      try {
        const task = addTask(this.db, {
          title: `[Watch] ${current.title} · #${runCount}`,
          brief: watchTaskBrief(current, runCount),
          acceptance: current.acceptance,
          adapter: current.adapter || "t3",
          projectId: current.project_id,
          projectPath: current.project_path,
          projectKey: current.project_key,
          masterThreadId: current.master_thread_id,
          category: current.category || "standard",
          reviewMode: current.review_mode || "off",
          watchId: current.id,
          watchRun: runCount,
          maxAttempts: 1,
          idempotencyKey: `watch:${current.id}:${scheduledAt}`,
        });
        updateWatch(this.db, current.id, {
          last_task_id: task.id,
          run_count: Number(task.watch_run) || runCount,
        });
        appendEvent(this.db, task.id, "watch_queued", {
          watchId: current.id,
          run: runCount,
          scheduledAt,
        });
      } catch (error) {
        updateWatch(this.db, current.id, {
          next_run_at: Date.now() + Math.max(1000, Number(current.interval_ms) || 600000),
        });
        appendInbox(this.db, "watch_trigger_failed", null, {
          watchId: current.id,
          title: current.title,
          error: error.message,
        });
        notifyMaster(
          this.db,
          this.config,
          `⛔ 定时任务触发失败：${current.title}（${current.id}）\n${error.message}`,
          current.master_thread_id,
        );
      }
    }
  }

  finishWatchTask(task, status) {
    if (!task?.watch_id) return;
    const watch = getWatch(this.db, task.watch_id);
    if (!watch) return;
    const runCount = Math.max(
      Number(watch.run_count) || 0,
      Number(task.watch_run) || 0,
    );
    // A user pause/cancel (or a prior failure) wins over a late terminal
    // event from a tick that was already in flight. Never resurrect a watch
    // just because its old task completed.
    if (["stopped", "paused", "blocked"].includes(watch.status)) {
      updateWatch(this.db, watch.id, {
        last_task_id: task.id,
        run_count: runCount,
      });
      return;
    }
    if (watch.expires_at && watch.expires_at <= Date.now()) {
      updateWatch(this.db, watch.id, {
        status: "stopped",
        next_run_at: null,
        last_task_id: task.id,
        run_count: runCount,
      });
      cancelQueuedWatchTasks(this.db, watch.id, "watch expired before queued tick");
      appendInbox(this.db, "watch_stopped", task.id, {
        watchId: watch.id,
        title: watch.title,
        reason: "expired",
      });
      notifyMaster(
        this.db,
        this.config,
        `⏹ 定时任务到期：${watch.title}（${watch.id}）\n${threadReceipt(task) || ""}`,
        watch.master_thread_id,
      );
      return;
    }
    if (watch.max_runs && runCount >= watch.max_runs) {
      updateWatch(this.db, watch.id, {
        status: "stopped",
        next_run_at: null,
        last_task_id: task.id,
        run_count: runCount,
      });
      cancelQueuedWatchTasks(this.db, watch.id, "watch reached max_runs before queued tick");
      appendInbox(this.db, "watch_stopped", task.id, {
        watchId: watch.id,
        title: watch.title,
        reason: "max_runs",
      });
      notifyMaster(
        this.db,
        this.config,
        `⏹ 定时任务达到次数上限：${watch.title}（${watch.id}）\n${threadReceipt(task) || ""}`,
        watch.master_thread_id,
      );
      return;
    }
    if (status === "done" && isWatchStopResult(task.result)) {
      updateWatch(this.db, watch.id, {
        status: "stopped",
        next_run_at: null,
        last_task_id: task.id,
        run_count: runCount,
      });
      cancelQueuedWatchTasks(this.db, watch.id, "watch stopped before queued tick");
      appendInbox(this.db, "watch_stopped", task.id, {
        watchId: watch.id,
        title: watch.title,
        reason: "WATCH_STOP",
      });
      notifyMaster(
        this.db,
        this.config,
        `⏹ 定时任务停止：${watch.title}（${watch.id}）\n${threadReceipt(task) || ""}`,
        watch.master_thread_id,
      );
      return;
    }
    if (status === "done") {
      updateWatch(this.db, watch.id, {
        status: "active",
        next_run_at: Date.now() + Math.max(1000, Number(watch.interval_ms) || 600000),
        last_task_id: task.id,
        run_count: runCount,
      });
      return;
    }
    updateWatch(this.db, watch.id, {
      status: "blocked",
      next_run_at: null,
      last_task_id: task.id,
      run_count: runCount,
    });
    cancelQueuedWatchTasks(this.db, watch.id, "watch tick entered a terminal failure");
    appendInbox(this.db, "watch_paused", task.id, {
      watchId: watch.id,
      title: watch.title,
      status,
    });
    notifyMaster(
      this.db,
      this.config,
      `⏸ 定时任务暂停：${watch.title}（${watch.id}）\n本次任务状态：${status}\n${threadReceipt(task) || ""}`,
      watch.master_thread_id,
    );
  }

  async reconcile(reason = "boot") {
    const running = runningTasks(this.db);
    if (running.length === 0) return;
    this.logger.info(`[daemon] reconcile ${running.length} running task(s) (${reason})`);
    for (const task of running) {
      if (isAwaitingReview(task)) continue;
      if (!task.thread_id) {
        await this.finalizeBlocked(
          task,
          "control plane restarted before a thread id was recorded; verify the worker manually",
        );
        continue;
      }
      try {
        const outcome = await this.adapterFor(task).poll(task);
        if (outcome.state === "running") {
          this.touch(task, "running", outcome.link);
          appendEvent(this.db, task.id, "reattached", {
            threadId: task.thread_id,
            reason,
          });
          this.logger.info(
            `[daemon] reattached ${task.id} -> ${task.thread_id}`,
          );
        } else if (
          ["done", "failed", "blocked", "cancelled"].includes(outcome.state)
        ) {
          await this.finalize(task, outcome);
        } else if (outcome.state === "unknown") {
          await this.markThreadLost(
            task,
            outcome.error || "T3 thread no longer exists",
          );
        } else {
          await this.requeueOnlyIfStopped(task, outcome.error || "thread not found");
        }
      } catch (error) {
        // Keep ownership while the adapter is unreachable. The lease still
        // expires eventually, but a short outage must not duplicate work.
        const lease = this.leaseFor(task);
        updateTask(this.db, task.id, {
          lease_until: Date.now() + lease,
          error: `reattach failed: ${error.message}`,
        });
        appendEvent(this.db, task.id, "reattach_error", {
          error: error.message,
        });
        this.logError(task.id, "reattach", error);
      }
    }
  }

  touch(task, state = "running", link = null) {
    const lease = this.leaseFor(task);
    updateTask(this.db, task.id, {
      lease_until: Date.now() + lease,
      heartbeat_at: Date.now(),
      last_polled_at: Date.now(),
      error: state === "running" ? task.error : null,
      ...(link && link !== task.thread_link ? { thread_link: link } : {}),
    });
  }

  async pollRunning() {
    for (const task of runningTasks(this.db)) {
      if (isAwaitingReview(task)) continue;
      if (this.config.executionMode === "worker" && task.worker_id) {
        continue;
      }
      if (!task.thread_id) {
        await this.finalizeBlocked(
          task,
          "control plane restarted before a thread id was recorded; verify the worker manually",
        );
        continue;
      }
      let outcome;
      try {
        outcome = await this.adapterFor(task).poll(task);
      } catch (error) {
        // Do not extend the lease on a failed poll: if the adapter keeps
        // failing, the lease must eventually expire.
        updateTask(this.db, task.id, {
          last_polled_at: Date.now(),
          error: `poll failed: ${error.message}`,
        });
        if (this.shouldEvent(task.id, "poll_error")) {
          appendEvent(this.db, task.id, "poll_error", { error: error.message });
        }
        this.logError(task.id, "poll", error);
        continue;
      }

      if (outcome.state === "running") {
        this.touch(task, "running", outcome.link);
        continue;
      }
      if (["done", "failed", "blocked", "cancelled"].includes(outcome.state)) {
        await this.finalize(task, outcome);
        continue;
      }
      if (outcome.state === "unknown") {
        await this.markThreadLost(
          task,
          outcome.error || "T3 thread no longer exists",
        );
        continue;
      }
      await this.requeueOnlyIfStopped(task, outcome.error || "thread unknown");
    }
  }

  async recoverExpired() {
    const expired = runningTasks(this.db).filter(
      (task) => task.lease_until && task.lease_until < Date.now(),
    );
    for (const task of expired) {
      // pollRunning already gave live threads a fresh lease. Anything still
      // expired is unreachable or gone. Only requeue if the adapter can prove
      // the old worker is stopped; otherwise a second start could duplicate it.
      const reason = `lease expired after ${formatDuration(Date.now() - (task.heartbeat_at || task.started_at || Date.now()))} without a heartbeat`;
      if (this.config.executionMode === "worker" && task.worker_id) {
        await this.finalizeBlocked(
          task,
          `${reason}; worker ${task.worker_id} stopped reporting; verify it before retrying`,
        );
        continue;
      }
      await this.requeueOnlyIfStopped(task, reason);
    }
  }

  async claimQueued() {
    if (this.config.executionMode === "worker") return;
    const running = runningTasks(this.db).filter(
      (task) => !isAwaitingReview(task),
    ).length;
    const slots = Math.max(0, this.config.concurrency - running);
    if (slots === 0) return;
    const queued = queuedTasks(this.db, slots);
    for (const task of queued) {
      if (task.watch_id) {
        const watch = getWatch(this.db, task.watch_id);
        const expired = watch?.expires_at && watch.expires_at <= Date.now();
        const maxed = watch?.max_runs && watch.run_count >= watch.max_runs;
        if (!watch || watch.status !== "active" || expired || maxed) {
          const reason = !watch
            ? "watch row is missing"
            : `watch is ${watch.status}${expired ? " and expired" : ""}${maxed ? " and at max_runs" : ""}`;
          updateTask(this.db, task.id, {
            status: "cancelled",
            error: `watch tick not started: ${reason}`,
            lease_until: null,
            not_before: null,
            finished_at: Date.now(),
          });
          appendEvent(this.db, task.id, "watch_tick_cancelled", {
            watchId: task.watch_id,
            reason,
          });
          continue;
        }
      }
      let workspace;
      try {
        workspace = prepareWorkspace(task, this.config);
      } catch (error) {
        await this.blockBeforeStart(task, `workspace preparation failed: ${error.message}`);
        continue;
      }
      const target = this.resolveTaskTarget(task);
      if (task.adapter === "t3" && target.model && !target.validation.ok) {
        this.preflightFailure(task, target.validation);
        continue;
      }
      const adapter = this.adapterFor(task);
      const lease = adapter.leaseMs || this.config.leaseMs;
      const ts = Date.now();
      const updated = updateTask(this.db, task.id, {
        status: "running",
        provider: target.provider || task.provider,
        model: target.model || task.model,
        effort: task.effort,
        ...workspaceTaskPatch(workspace),
        target,
        attempts: task.attempts + 1,
        started_at: ts,
        heartbeat_at: ts,
        last_polled_at: ts,
        lease_until: ts + lease,
        not_before: null,
        worker_id: null,
        attempt_id: null,
        thread_id: null,
        thread_link: null,
        error: null,
        result: null,
        finished_at: null,
      });
      appendEvent(this.db, task.id, "started", {
        adapter: task.adapter,
        attempt: updated.attempts,
      });
      try {
        const started = await adapter.start(updated);
        updateTask(this.db, task.id, {
          thread_id: started.threadId,
          thread_link: started.link || task.thread_link || null,
          heartbeat_at: Date.now(),
          lease_until: Date.now() + lease,
        });
        appendEvent(this.db, task.id, "thread_started", {
          threadId: started.threadId,
          threadLink: started.link || null,
          adapter: task.adapter,
        });
        if (task.review_of) {
          const parent = getTask(this.db, task.review_of);
          if (parent) {
            updateTask(this.db, parent.id, {
              review_state: "running",
              review_thread_id: started.threadId,
              heartbeat_at: Date.now(),
            });
            appendEvent(this.db, parent.id, "review_started", {
              reviewTaskId: task.id,
              threadId: started.threadId,
            });
          }
        }
        if (!task.review_of && (started.link || started.threadId)) {
          const model = task.model ? String(task.model) : null;
          notifyMaster(
            this.db,
            this.config,
            [
              `▶️ 开始：${task.title}（${task.id}）${model ? ` · ${model}` : ""}${task.effort ? ` / ${task.effort}` : ""}`,
              `工作区：${workspaceReceipt(updated)}`,
              threadReceipt({
                thread_link: started.link,
                thread_id: started.threadId,
              }),
              isDeliveryTask(this.db, this.config, task)
                ? "完成后我会直接给出结论报告。"
                : null,
            ]
              .filter(Boolean)
              .join("\n"),
            task.master_thread_id,
          );
        }
        this.stats.starts += 1;
        this.logger.info(
          `[daemon] started ${task.id} "${task.title}" -> ${started.threadId}`,
        );
      } catch (error) {
        appendEvent(this.db, task.id, "start_error", {
          error: error.message,
          code: error.code || "start",
          retryable: error.retryable !== false,
        });
        this.logError(task.id, "start", error);
        if (error.retryable === false) {
          const errorClass = error.code || "start";
          await this.finalize(updated, {
            state: "blocked",
            error: `${errorClass}: ${error.message}`,
          });
          continue;
        }
        await this.requeueOrFail(updated, `start failed: ${error.message}`);
      }
    }
  }

  async requeueOrFail(task, reason) {
    const fresh = getTask(this.db, task.id);
    if (!fresh || fresh.status !== "running") return;
    const canRetry = fresh.attempts < fresh.max_attempts;
    if (canRetry) {
      updateTask(this.db, fresh.id, {
        status: "queued",
        thread_id: null,
        thread_link: null,
        worker_id: null,
        attempt_id: null,
        lease_until: null,
        not_before: Date.now() + Math.max(0, this.config.retryDelayMs || 0),
        heartbeat_at: null,
        last_polled_at: null,
        error: reason,
        started_at: null,
      });
      appendEvent(this.db, fresh.id, "retry", {
        reason,
        attempt: fresh.attempts,
        maxAttempts: fresh.max_attempts,
      });
      this.stats.retries += 1;
      this.logger.warn(
        `[daemon] requeue ${fresh.id} (attempt ${fresh.attempts}/${fresh.max_attempts}): ${reason}`,
      );
      return;
    }
    await this.finalize(fresh, { state: "failed", error: reason });
  }

  async requeueOnlyIfStopped(task, reason, { assumeStopped = false } = {}) {
    let canRequeue = assumeStopped || !task.thread_id;
    let stopError = null;
    let missing = false;
    if (task.thread_id && !canRequeue) {
      try {
        const stopped = await this.adapterFor(task).stop(task);
        missing = stopped?.missing === true;
        canRequeue = Boolean(
          stopped && (stopped.stopped === true || missing),
        );
      } catch (error) {
        stopError = error.message;
      }
    }
    if (missing) {
      await this.markThreadLost(
        task,
        `${reason}; T3 thread no longer exists`,
      );
      return;
    }
    if (!canRequeue) {
      await this.finalizeBlocked(
        task,
        `${reason}; cannot confirm the old worker stopped${stopError ? ` (${stopError})` : ""}; verify thread ${task.thread_id || "-"} manually`,
      );
      return;
    }
    await this.requeueOrFail(task, reason);
  }

  async markThreadLost(task, reason) {
    const fresh = getTask(this.db, task.id) || task;
    if (fresh.status !== "running") return fresh;
    const threadId = fresh.thread_id || null;
    const why = `T3 thread disappeared while running; marked lost, not restarted automatically${threadId ? ` (${threadId})` : ""}${reason ? `: ${reason}` : ""}`;
    const updated = updateTask(this.db, fresh.id, {
      status: "lost",
      thread_id: null,
      thread_link: null,
      lease_until: null,
      heartbeat_at: null,
      last_polled_at: null,
      error: why,
      finished_at: Date.now(),
    });
    appendEvent(this.db, fresh.id, "thread_missing", {
      threadId,
      reason,
      action: "marked_lost",
    });
    this.stats.lost += 1;
    appendInbox(this.db, "task_failed", fresh.id, {
      title: fresh.title,
      error: why,
      threadId,
      adapter: fresh.adapter,
      status: "lost",
    });
    this.logger.warn(`[daemon] lost ${fresh.id}: ${why}`);
    const lostDelivery = isDeliveryTask(this.db, this.config, fresh);
    if (!lostDelivery) {
      notifyMaster(
        this.db,
        this.config,
        `⚠️ 任务「${fresh.title}」的 T3 thread 已消失，已标记为失联；未自动重开。`,
        fresh.master_thread_id,
      );
    }
    if (fresh.review_of) {
      const parent = getTask(this.db, fresh.review_of);
      if (parent && !["done", "failed", "cancelled"].includes(parent.status)) {
        const reasonText = `review worker lost: ${why}`;
        updateTask(this.db, parent.id, {
          status: "blocked",
          error: reasonText,
          review_state: "needs_human",
          review_summary: reasonText,
          review_task_id: fresh.id,
          review_thread_id: fresh.thread_id || null,
          lease_until: null,
          not_before: null,
          heartbeat_at: Date.now(),
          last_polled_at: Date.now(),
          finished_at: null,
        });
        appendEvent(this.db, parent.id, "review_blocked", {
          reviewTaskId: fresh.id,
          reason: reasonText,
        });
        appendInbox(this.db, "needs_human", parent.id, {
          title: parent.title,
          error: reasonText,
          review: { state: "needs_human", summary: reasonText },
          status: "blocked",
        });
        if (!isDeliveryTask(this.db, this.config, parent)) {
          notifyMaster(
            this.db,
            this.config,
            `⛔ 验收线程失联：${parent.title}（${parent.id}）\n${reasonText}\n${threadReceipt(fresh, "验收线程") || `验收线程：${fresh.id}`}`,
            parent.master_thread_id,
          );
        }
      }
    }
    return updated;
  }

  async finalizeBlocked(task, reason) {
    await this.finalize(task, { state: "blocked", error: reason });
  }

  async queueReview(fresh, outcome) {
    const ts = Date.now();
    const worktree = reviewWorktree(outcome);
    const reviewed = {
      ...fresh,
      result: asText(outcome.result),
      workspace_path: worktree.worktreePath || fresh.workspace_path,
      worktree_path: worktree.worktreePath,
      worktree_branch: worktree.worktreeBranch,
    };
    let review;
    try {
      review = addTask(this.db, {
        title: `内审（内部）：${fresh.title}`.slice(0, 200),
        brief: buildReviewBrief(reviewed),
        adapter: fresh.adapter,
        projectPath: fresh.project_path,
        projectKey: fresh.project_key,
        projectId: fresh.project_id,
        masterThreadId: fresh.master_thread_id,
        parentId: fresh.id,
        reviewOf: fresh.id,
        reviewMode: "off",
        reviewState: "queued",
        provider: this.config.reviewProvider || fresh.provider,
        model: this.config.reviewModel || fresh.model,
        effort: this.config.reviewEffort || fresh.effort,
        maxAttempts: 1,
        idempotencyKey: `review:${fresh.id}:${fresh.attempts || 1}:${fresh.updated_at || fresh.created_at}`,
      });
    } catch (err) {
      const reason = `review could not be queued: ${err.message}`;
      updateTask(this.db, fresh.id, {
        status: "blocked",
        error: reason,
        review_state: "needs_human",
        review_summary: reason,
        lease_until: null,
        not_before: null,
        heartbeat_at: ts,
        last_polled_at: ts,
        finished_at: null,
      });
      appendEvent(this.db, fresh.id, "review_queue_failed", {
        error: err.message,
      });
      appendInbox(this.db, "needs_human", fresh.id, {
        title: fresh.title,
        error: reason,
        review: { state: "needs_human" },
      });
      if (!isDeliveryTask(this.db, this.config, fresh)) {
        notifyMaster(
          this.db,
          this.config,
          `⛔ 验收无法启动：${fresh.title}（${fresh.id}）\n${reason}`,
          fresh.master_thread_id,
        );
      }
      this.finishWatchTask(getTask(this.db, fresh.id) || fresh, "blocked");
      return getTask(this.db, fresh.id);
    }

    const updated = updateTask(this.db, fresh.id, {
      status: "running",
      result: asText(outcome.result),
      error: null,
      review_state: "pending",
      review_task_id: review.id,
      review_thread_id: null,
      review_verdict: null,
      review_summary: null,
      review_result: null,
      ...(worktree.worktreePath
        ? { workspace_path: worktree.worktreePath, worktree_path: worktree.worktreePath }
        : {}),
      ...(worktree.worktreeBranch
        ? { workspace_branch: worktree.worktreeBranch, worktree_branch: worktree.worktreeBranch }
        : {}),
      lease_until: null,
      not_before: null,
      heartbeat_at: ts,
      last_polled_at: ts,
      finished_at: null,
    });
    appendEvent(this.db, fresh.id, "review_queued", {
      reviewTaskId: review.id,
      worktreePath: worktree.worktreePath,
      branch: worktree.worktreeBranch,
    });
    this.logger.info(
      `[daemon] review queued for ${fresh.id} -> ${review.id}`,
    );
    return updated;
  }

  async finalizeReviewTask(review, outcome) {
    const parent = getTask(this.db, review.review_of);
    const ts = Date.now();
    const reviewStatus =
      outcome.state === "done"
        ? "done"
        : outcome.state === "failed"
          ? "failed"
          : outcome.state === "blocked"
            ? "blocked"
            : "cancelled";
    let parsed = parseReviewResult(outcome.result);
    if (reviewStatus !== "done") {
      parsed = {
        ...parsed,
        ok: false,
        verdict: "needs_human",
        state: "needs_human",
        summary:
          asText(outcome.error) ||
          `review worker ended as ${reviewStatus}; a human must inspect it`,
      };
    }
    const error = reviewStatus === "done" ? null : asText(outcome.error);
    updateTask(this.db, review.id, {
      status: reviewStatus,
      result: reviewDisplayResult(reviewStatus, parsed, error),
      error,
      review_state: parsed.state,
      review_verdict: parsed.verdict,
      review_summary: parsed.summary,
      review_result: asText(outcome.result),
      lease_until: null,
      not_before: null,
      heartbeat_at: ts,
      last_polled_at: ts,
      finished_at: reviewStatus === "blocked" ? null : ts,
    });
    appendEvent(this.db, review.id, "review_result", {
      verdict: parsed.verdict,
      state: parsed.state,
      summary: parsed.summary,
      criteria: parsed.criteria,
      checks: parsed.checks,
      findings: parsed.findings,
    });

    if (!parent) {
      this.logger.warn(
        `[daemon] review ${review.id} finished but parent is missing`,
      );
      return getTask(this.db, review.id);
    }
    if (parent.status === "cancelled") {
      this.logger.info(
        `[daemon] review ${review.id} ignored; parent ${parent.id} is cancelled`,
      );
      return parent;
    }

    const passed = parsed.verdict === "pass";
    const parentStatus = passed ? "done" : "blocked";
    const parentError = passed
      ? null
      : parsed.verdict === "fail"
        ? `review failed: ${parsed.summary}`
        : `review needs human: ${parsed.summary}`;
    const parentUpdated = updateTask(this.db, parent.id, {
      status: parentStatus,
      error: parentError,
      review_state: parsed.state,
      review_verdict: parsed.verdict,
      review_summary: parsed.summary,
      review_result: asText(outcome.result),
      review_task_id: review.id,
      review_thread_id: review.thread_id || null,
      lease_until: null,
      not_before: null,
      heartbeat_at: ts,
      last_polled_at: ts,
      finished_at: passed ? ts : null,
    });
    const parentEvent = passed ? "review_passed" : "review_blocked";
    appendEvent(this.db, parent.id, parentEvent, {
      reviewTaskId: review.id,
      verdict: parsed.verdict,
      summary: parsed.summary,
      findings: parsed.findings,
    });

    const fullDetail = this.config.notifyDetail === "full";
    const blockers = reviewBlockers(parsed, fullDetail ? 3 : 2);
    const resultLimit = fullDetail ? 700 : 180;
    const summaryLimit = fullDetail ? 900 : 320;
    const deliveryMode = isDeliveryTask(this.db, this.config, parent);
    const passReceipt = deliveryMode
      ? [
          `✅ 验收通过：${parent.title}（${parent.id}）`,
          `验收：pass · ${reviewChecksReceipt(parsed)}`,
          `工作区：${workspaceReceipt(parent)}`,
          threadReceipt(parent),
          "结论报告正在生成，将发送到主会话。",
        ].filter(Boolean)
      : [
          `✅ 验收通过：${parent.title}（${parent.id}）`,
          `结果：${shortText(parent.result || parsed.summary, resultLimit)}`,
          `验收摘要：${shortText(parsed.summary, summaryLimit)}`,
          `验收：pass · ${reviewChecksReceipt(parsed)}`,
          `工作区：${workspaceReceipt(parent)}`,
          threadReceipt(parent),
          fullDetail
            ? `耗时：${formatDuration(ts - (parent.started_at || parent.created_at))}`
            : null,
          "需要完整过程或细节，直接在主会话里问 Foreman。",
        ].filter(Boolean);
    const blockedReceipt = [
      parsed.verdict === "fail"
        ? `⛔ 验收未通过：${parent.title}（${parent.id}）`
        : `⛔ 验收需要人工判断：${parent.title}（${parent.id}）`,
      `结论：${shortText(parsed.summary, summaryLimit)}`,
      blockers ? `问题：\n${blockers}` : null,
      `验收：${parsed.verdict} · ${reviewChecksReceipt(parsed)}`,
      `工作区：${workspaceReceipt(parent)}`,
      threadReceipt(parent),
      "需要完整过程或细节，直接在主会话里问 Foreman。",
    ].filter(Boolean);
    const notification = (passed ? passReceipt : blockedReceipt).join("\n");
    if (passed) {
      this.stats.done += 1;
      appendInbox(this.db, "task_completed", parent.id, {
        title: parent.title,
        result: asText(parent.result),
        review: {
          taskId: review.id,
          verdict: parsed.verdict,
          summary: parsed.summary,
          checks: parsed.checks,
          criteria: parsed.criteria,
          findings: parsed.findings,
        },
        threadId: parent.thread_id,
        adapter: parent.adapter,
        durationMs: ts - (parent.started_at || parent.created_at),
        model: parent.model,
        effort: parent.effort,
      });
    } else {
      appendInbox(this.db, "needs_human", parent.id, {
        title: parent.title,
        error: parentError,
        review: {
          taskId: review.id,
          verdict: parsed.verdict,
          summary: parsed.summary,
          checks: parsed.checks,
          criteria: parsed.criteria,
          findings: parsed.findings,
        },
        threadId: parent.thread_id,
        adapter: parent.adapter,
      });
    }
    this.logger.info(
      `[daemon] review ${passed ? "passed" : "blocked"} ${parent.id} via ${review.id}`,
    );
    if (deliveryMode) {
      this.logger.info(
        `[daemon] delivery report queued for ${parent.id}; terminal receipt suppressed`,
      );
    } else {
      notifyMaster(
        this.db,
        this.config,
        notification,
        parent.master_thread_id,
      );
    }
    this.finishWatchTask(parentUpdated, parentStatus);
    return parentUpdated;
  }

  async finalize(task, outcome) {
    const fresh = getTask(this.db, task.id) || task;
    if (!["running", "blocked"].includes(fresh.status)) return;
    if (fresh.review_of) {
      return this.finalizeReviewTask(fresh, outcome);
    }
    const deliveryMode = isDeliveryTask(this.db, this.config, fresh);
    const state = outcome.state;
    let status =
      state === "done"
        ? "done"
        : state === "failed"
          ? "failed"
          : state === "blocked"
            ? "blocked"
            : "cancelled";
    let error = asText(outcome.error);
    let contract = null;

    if (status === "done") {
      if (fresh.worker_id && this.config.executionMode === "worker") {
        if (outcome.contract && typeof outcome.contract.ok === "boolean") {
          contract = outcome.contract;
        } else if (hasContract(fresh)) {
          contract = {
            ok: false,
            reason: "worker did not provide completion-contract evidence",
            checks: [],
          };
        } else {
          contract = { ok: true, checks: [] };
        }
      } else {
        try {
          const outcomeWorktree = reviewWorktree(outcome);
          contract = verifyContract(
            {
              ...fresh,
              workspace_path:
                outcomeWorktree.worktreePath || fresh.workspace_path,
            },
            outcome,
          );
        } catch (err) {
          contract = {
            ok: false,
            reason: `contract check errored: ${err.message}`,
            checks: [],
          };
        }
      }
      if (!contract.ok) {
        status = "blocked";
        error = `completion contract failed: ${contract.reason}`;
        appendEvent(this.db, fresh.id, "contract_failed", {
          reason: contract.reason,
          checks: contract.checks,
          result: asText(outcome.result),
        });
      }
    }

    if (status === "done" && !fresh.review_task_id) {
      const decision = reviewDecision(fresh, this.config);
      if (decision.review) return this.queueReview(fresh, outcome);
      if (fresh.adapter === "t3") {
        appendEvent(this.db, fresh.id, "review_skipped", {
          reason: decision.reason,
        });
      }
    }

    const ts = Date.now();
    const worktree = reviewWorktree(outcome);
    updateTask(this.db, fresh.id, {
      status,
      result: asText(outcome.result),
      error,
      ...(worktree.worktreePath
        ? { workspace_path: worktree.worktreePath, worktree_path: worktree.worktreePath }
        : {}),
      ...(worktree.worktreeBranch
        ? { workspace_branch: worktree.worktreeBranch, worktree_branch: worktree.worktreeBranch }
        : {}),
      lease_until: null,
      not_before: null,
      heartbeat_at: ts,
      last_polled_at: ts,
      finished_at: status === "blocked" ? null : ts,
    });
    appendEvent(this.db, fresh.id, status, {
      result: asText(outcome.result),
      error,
      threadId: fresh.thread_id,
      contract,
    });

    if (status === "done") {
      this.stats.done += 1;
      appendInbox(this.db, "task_completed", fresh.id, {
        title: fresh.title,
        result: asText(outcome.result),
        threadId: fresh.thread_id,
        adapter: fresh.adapter,
        durationMs: ts - (fresh.started_at || fresh.created_at),
        model: fresh.model,
        effort: fresh.effort,
      });
      this.logger.info(`[daemon] done ${fresh.id} "${fresh.title}"`);
      const doneNotice = deliveryMode
        ? [
            `${fresh.adapter === "mock" ? "🧪 MOCK " : ""}✅ 完成：${fresh.title}（${fresh.id}）· ${formatDuration(ts - (fresh.started_at || fresh.created_at))}`,
            `工作区：${workspaceReceipt(fresh)}`,
            threadReceipt(fresh) || "执行线程：-",
            "结论报告正在生成，将发送到主会话。",
          ].filter(Boolean).join("\n")
        : `${
            fresh.adapter === "mock" ? "🧪 MOCK " : ""
          }✅ 完成：${fresh.title}（${fresh.id}）· ${formatDuration(ts - (fresh.started_at || fresh.created_at))}\n${shortText(asText(outcome.result) || "", this.config.notifyDetail === "full" ? 1200 : 220)}\n工作区：${workspaceReceipt(fresh)}\n${threadReceipt(fresh) || "执行线程：-"}\n\n${
            fresh.adapter === "mock"
              ? "这是演练结果，不是真实执行。需要真实数据请在 foreman.config.json 设置 adapter=t3，并把 default project adapter 切到 t3。"
              : "需要完整过程或细节，直接在主会话里问 Foreman。"
          }`;
      if (!deliveryMode) {
        notifyMaster(
          this.db,
          this.config,
          doneNotice,
          fresh.master_thread_id,
        );
      }
    } else if (status === "failed") {
      this.stats.failed += 1;
      appendInbox(this.db, "task_failed", fresh.id, {
        title: fresh.title,
        error,
        threadId: fresh.thread_id,
        adapter: fresh.adapter,
        attempts: fresh.attempts,
        model: fresh.model,
        effort: fresh.effort,
      });
      this.logger.warn(`[daemon] failed ${fresh.id} "${fresh.title}": ${error}`);
      if (!deliveryMode) {
        notifyMaster(
          this.db,
          this.config,
          `❌ 失败：${fresh.title}（${fresh.id}）\n${String(error || "").slice(0, 1200)}\n${threadReceipt(fresh) || "执行线程：-"}\n\n需要完整过程或细节，直接在主会话里问 Foreman。`,
          fresh.master_thread_id,
        );
      }
    } else if (status === "blocked") {
      appendInbox(this.db, "needs_human", fresh.id, {
        title: fresh.title,
        error,
        threadId: fresh.thread_id,
        adapter: fresh.adapter,
        model: fresh.model,
        effort: fresh.effort,
      });
      this.logger.warn(`[daemon] blocked ${fresh.id} "${fresh.title}": ${error}`);
      if (!deliveryMode) {
        notifyMaster(
          this.db,
          this.config,
          `⛔ 等待人工：${fresh.title}（${fresh.id}）\n${String(error || "").slice(0, 1200)}\n${threadReceipt(fresh) || "执行线程：-"}\n\n需要完整过程或细节，直接在主会话里问 Foreman。`,
          fresh.master_thread_id,
        );
      }
    } else {
      this.stats.cancelled += 1;
    }
    this.finishWatchTask(getTask(this.db, fresh.id) || fresh, status);
  }

  async cancel(taskId, reason = "cancelled by user") {
    const task = getTask(this.db, taskId);
    if (!task) {
      const error = new Error(`task not found: ${taskId}`);
      error.status = 404;
      throw error;
    }
    if (["done", "failed", "cancelled"].includes(task.status)) {
      return task;
    }
    if (!task.review_of && task.review_task_id) {
      const review = getTask(this.db, task.review_task_id);
      if (review && !["done", "failed", "cancelled"].includes(review.status)) {
        await this.cancel(review.id, `${reason}; parent task cancelled`);
      }
    }
    if (task.thread_id) {
      let stopped = null;
      let stopError = null;
      try {
        stopped = await this.adapterFor(task).stop(task);
      } catch (error) {
        stopError = error.message;
        this.logError(task.id, "stop", error);
      }
      const confirmed = Boolean(
        stopped?.stopped === true || stopped?.missing === true,
      );
      if (!confirmed) {
        const error = `cancel requested but cannot confirm the old worker stopped: the worker may still be live: ${stopped?.reason || stopError || "adapter did not confirm stop"} (thread ${task.thread_id}). Use Stop in T3, then retry or cancel again.`;
        const blocked = updateTask(this.db, task.id, {
          status: "blocked",
          lease_until: null,
          not_before: null,
          error,
          heartbeat_at: Date.now(),
          finished_at: null,
        });
        appendEvent(this.db, task.id, "cancel_unconfirmed", {
          reason,
          threadId: task.thread_id,
          adapterResult: stopped,
          error: stopError,
        });
        appendInbox(this.db, "needs_human", task.id, {
          title: task.title,
          error,
          threadId: task.thread_id,
          adapter: task.adapter,
        });
        notifyMaster(
          this.db,
          this.config,
          `⛔ 取消未确认：${task.title}（${task.id}）\nT3 thread 可能仍在运行：${threadReceipt(task) || task.thread_id}\n请在 T3 里点 Stop 后再重试或取消。`,
          task.master_thread_id,
        );
        this.logger.warn(
          `[daemon] cancel unconfirmed for ${task.id}: ${error}`,
        );
        return blocked;
      }
    }
    const current = getTask(this.db, task.id);
    if (!current || ["done", "failed", "cancelled"].includes(current.status)) {
      return current;
    }
    const updated = updateTask(this.db, task.id, {
      status: "cancelled",
      lease_until: null,
      not_before: null,
      error: reason,
      finished_at: Date.now(),
    });
    appendEvent(this.db, task.id, "cancelled", { reason });
    this.stats.cancelled += 1;
    this.finishWatchTask(updated, "cancelled");
    return updated;
  }

  async retryVerified(taskId) {
    const task = getTask(this.db, taskId);
    if (!task) {
      const error = new Error(`task not found: ${taskId}`);
      error.status = 404;
      throw error;
    }
    if (isStopUnconfirmed(task)) {
      let stopped = null;
      let stopError = null;
      try {
        stopped = await this.adapterFor(task).stop(task);
      } catch (error) {
        stopError = error.message;
      }
      if (!(stopped?.stopped === true || stopped?.missing === true)) {
        const error = new Error(
          `blocked task may still have a live worker${stopError ? ` (${stopError})` : stopped?.reason ? ` (${stopped.reason})` : ""}`,
        );
        error.status = 409;
        throw error;
      }
      // The adapter proved the old thread is missing or terminal. Remember why
      // in the event log, then let the normal retry path clear thread_id.
      appendEvent(this.db, task.id, "retry_verified", {
        threadId: task.thread_id || null,
        missing: stopped?.missing === true,
        reason: stopped?.reason || null,
      });
      return this.retry(taskId, { verified: true });
    }
    return this.retry(taskId);
  }

  retry(taskId, { verified = false } = {}) {
    const task = getTask(this.db, taskId);
    if (!task) {
      const error = new Error(`task not found: ${taskId}`);
      error.status = 404;
      throw error;
    }
    if (["running", "queued"].includes(task.status)) {
      const error = new Error(
        `cannot retry a ${task.status} task; cancel it first`,
      );
      error.status = 409;
      throw error;
    }
    if (
      !verified &&
      isStopUnconfirmed(task)
    ) {
      const error = new Error(
        "blocked task may still have a live worker; verify it in the adapter before retrying",
      );
      error.status = 409;
      throw error;
    }
    let retryTarget = {};
    let target = null;
    if (task.adapter === "t3") {
      const masterFc = task.master_thread_id
        ? getMasterFc(this.db, task.master_thread_id)
        : null;
      const routes = mergeModelRoutes(
        this.config.workerModelRoutes,
        getWorkerModelRoutes(this.db, null),
        getWorkerModelRoutes(this.db, task.master_thread_id),
      );
      // A task that failed before a thread existed has no useful model lock to
      // preserve. Re-plan it against the current routes so changing a model
      // does not leave a permanently poisoned retry button. A task that did
      // start keeps its original target unless the target is itself now
      // invalid; in that case retrying would only reproduce the failure.
      if (["failed", "lost"].includes(task.status) && !task.thread_id) {
        const plan = planTaskModel(this.config, {
          title: task.title,
          brief: task.brief,
          adapter: task.adapter,
          provider: task.provider,
          model: task.model,
          effort: task.effort,
          routes,
          masterFc,
        });
        target = resolveTargetPlan(
          this.config,
          {
            provider:
              plan.provider ||
              this.config.forceProvider ||
              task.provider ||
              null,
            model: plan.model,
            effort: plan.effort,
          },
          {
            source: plan.source || "retry",
            preferredProviders: [
              plan.provider,
              this.config.forceProvider,
              task.provider,
              masterFc?.provider,
              this.config.t3Provider,
            ],
          },
        );
        retryTarget = {
          provider: target.provider
            ? assertT3ProviderId(target.provider)
            : null,
          model: target.model || plan.model,
          effort: plan.effort,
          target,
        };
      } else {
        target = resolveTargetPlan(
          this.config,
          {
            provider: task.provider || this.config.forceProvider || null,
            model: task.model,
            effort: task.effort,
          },
          {
            source: task.target_source || "retry",
            preferredProviders: [
              task.provider,
              this.config.forceProvider,
              masterFc?.provider,
              this.config.t3Provider,
            ],
          },
        );
      }
      if (target.model && !target.validation.ok) {
        const error = new Error(
          `model target rejected before retry: ${target.validation.errors.join("; ")}`,
        );
        error.status = 409;
        error.suggestions = target.validation.suggestions;
        throw error;
      }
    }
    const updated = updateTask(this.db, task.id, {
      status: "queued",
      ...(target ? { target } : {}),
      attempts: 0,
      thread_id: null,
      thread_link: null,
      worker_id: null,
      attempt_id: null,
      lease_until: null,
      not_before: null,
      heartbeat_at: null,
      last_polled_at: null,
      started_at: null,
      finished_at: null,
      result: null,
      error: null,
      review_state: null,
      review_verdict: null,
      review_summary: null,
      review_result: null,
      review_task_id: null,
      review_thread_id: null,
      worktree_path: null,
      worktree_branch: null,
      ...retryTarget,
    });
    appendEvent(this.db, task.id, "manual_retry", {});
    return updated;
  }

  resume(taskId) {
    const task = getTask(this.db, taskId);
    if (!task) {
      const error = new Error(`task not found: ${taskId}`);
      error.status = 404;
      throw error;
    }
    if (task.status !== "blocked") {
      const error = new Error(`cannot resume a ${task.status} task`);
      error.status = 409;
      throw error;
    }
    if (
      task.review_task_id ||
      ["failed", "needs_human"].includes(task.review_state)
    ) {
      const error = new Error(
        "review-blocked task cannot resume the old thread; retry to create a new reviewed attempt",
      );
      error.status = 409;
      throw error;
    }
    if (task.worker_id) {
      const error = new Error(
        "worker tasks cannot resume the old thread; retry to create a new attempt",
      );
      error.status = 409;
      throw error;
    }
    if (!task.thread_id) {
      const error = new Error("blocked task has no thread id to resume");
      error.status = 409;
      throw error;
    }
    const ts = Date.now();
    const updated = updateTask(this.db, task.id, {
      status: "running",
      lease_until: ts + this.leaseFor(task),
      not_before: null,
      heartbeat_at: ts,
      last_polled_at: ts,
      error: null,
      finished_at: null,
    });
    appendEvent(this.db, task.id, "resumed", {
      threadId: task.thread_id,
    });
    return updated;
  }

  shouldEvent(taskId, kind) {
    const key = `${taskId}:${kind}`;
    const last = this.lastEventLog.get(key) || 0;
    if (Date.now() - last < 60000) return false;
    this.lastEventLog.set(key, Date.now());
    return true;
  }

  logError(taskId, phase, error) {
    const last = this.lastErrorLog.get(`${taskId}:${phase}`) || 0;
    if (Date.now() - last < 60000) return;
    this.lastErrorLog.set(`${taskId}:${phase}`, Date.now());
    this.logger.error(`[daemon] ${phase} ${taskId}: ${error.message}`);
  }

  snapshot() {
    return {
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      ticking: this.ticking,
      ...this.stats,
    };
  }
}
