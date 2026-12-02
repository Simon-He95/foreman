import { getTask } from "./db.mjs";
import { parseReviewResult } from "./review.mjs";

export const DELIVERY_REPORT_MARKER = "📋 交付报告";
export const DELIVERY_REPORT_MAX_CHARS = 2400;

const REPORT_KINDS = new Set([
  "task_completed",
  "task_failed",
  "needs_human",
]);

function flat(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clip(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function deliveryItems(items) {
  return (Array.isArray(items) ? items : []).filter(
    (item) => item?.task_id && REPORT_KINDS.has(item.kind),
  );
}

function taskConclusion(task) {
  const result = String(task.result || "").trim();
  const error = String(task.error || "").trim();
  const review = String(task.review_summary || "").trim();
  // A terminal failure/block must lead with why it was not delivered, even if
  // the worker also produced a partial result.
  if (task.status !== "done") {
    if (error) return error;
    if (review) return review;
  }
  if (result) return result;
  if (review) return review;
  if (error) return error;
  return "任务已结束，但 worker 没有返回可读结论。";
}

function taskNextStep(task) {
  if (task.status === "done") {
    if (task.review_verdict === "pass") return "无需额外动作。";
    if (task.error) return "按验收摘要检查是否需要人工处理。";
    return "结果已交付，可按需查看任务详情。";
  }
  if (task.status === "blocked") {
    return "需要人工处理后重试；当前结果不应视为已交付。";
  }
  if (task.status === "failed" || task.status === "lost") {
    return "任务未交付；检查错误后重试或调整任务。";
  }
  return "检查任务详情后再决定下一步。";
}

function taskReviewLine(task, db) {
  if (!task.review_verdict && !task.review_summary) return null;
  const verdict = task.review_verdict || task.review_state || "unknown";
  const summary = task.review_summary
    ? `：${clip(flat(task.review_summary), 320)}`
    : "";
  const checks = reviewChecksLine(task, db);
  return [`验收：${verdict}${summary}`, checks].filter(Boolean).join("\n");
}

function reviewChecksLine(task, db) {
  if (!task.review_task_id) return null;
  const review = getTask(db, task.review_task_id);
  if (!review?.review_result) return null;
  const parsed = parseReviewResult(review.review_result);
  const checks = parsed?.checks || {};
  const parts = [
    checks.reused?.length ? `复用 ${checks.reused.length} 项` : null,
    checks.run?.length ? `新跑 ${checks.run.length} 项` : null,
    checks.skipped?.length ? `跳过 ${checks.skipped.length} 项` : null,
  ].filter(Boolean);
  return parts.length ? `验收检查：${parts.join(" · ")}` : null;
}

export function buildFallbackDeliveryReport(db, items, { maxChars = DELIVERY_REPORT_MAX_CHARS } = {}) {
  const tasks = [];
  const seen = new Set();
  for (const item of deliveryItems(items)) {
    if (seen.has(item.task_id)) continue;
    seen.add(item.task_id);
    const task = getTask(db, item.task_id);
    if (task) tasks.push(task);
  }
  if (!tasks.length) return null;

  const lines = [DELIVERY_REPORT_MARKER];
  for (const task of tasks) {
    lines.push("");
    lines.push(`## ${flat(task.title)}（${task.id}）`);
    if (task.status === "done") {
      lines.push(`结论：${clip(taskConclusion(task), 1500)}`);
    } else if (task.status === "blocked") {
      lines.push(`未交付：${clip(taskConclusion(task), 1200)}`);
    } else {
      lines.push(`未交付（${task.status}）：${clip(taskConclusion(task), 1200)}`);
    }
    const review = taskReviewLine(task, db);
    if (review) lines.push(review);
    if (task.artifact_path) lines.push(`产物：${clip(task.artifact_path, 300)}`);
    lines.push(`下一步：${taskNextStep(task)}`);
  }
  const report = lines.join("\n");
  return report.length > maxChars
    ? `${report.slice(0, maxChars - 1)}…`
    : report;
}


export function buildDeliveryContext(db, items, { maxChars = 9000 } = {}) {
  const tasks = [];
  const seen = new Set();
  for (const item of deliveryItems(items)) {
    if (seen.has(item.task_id)) continue;
    seen.add(item.task_id);
    const task = getTask(db, item.task_id);
    if (task) tasks.push(task);
  }
  const blocks = tasks.map((task) => {
    const lines = [
      `TASK ${task.id}`,
      `TITLE: ${flat(task.title)}`,
      `STATUS: ${task.status}`,
      `BRIEF: ${clip(flat(task.brief), 700)}`,
      `RESULT: ${clip(task.result || "-", 1600)}`,
      `ERROR: ${clip(task.error || "-", 600)}`,
      `REVIEW: ${task.review_verdict || task.review_state || "-"} ${clip(flat(task.review_summary || ""), 500)}`,
    ];
    const checks = reviewChecksLine(task, db);
    if (checks) lines.push(`${checks.replace("验收检查：", "REVIEW_CHECKS: ")}`);
    if (task.artifact_path) lines.push(`ARTIFACT: ${clip(task.artifact_path, 300)}`);
    if (task.thread_link) lines.push(`THREAD: ${clip(task.thread_link, 500)}`);
    return lines.join("\n");
  });
  const text = blocks.join("\n\n---\n\n");
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export function isStatusOnlyReply(reply) {
  const text = String(reply || "").trim();
  return (
    !text ||
    /^(任务)?(已)?完成[。.!！]?$/i.test(text) ||
    /^(done|completed)[.!]?$/i.test(text)
  );
}
