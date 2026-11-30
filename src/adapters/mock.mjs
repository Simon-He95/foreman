import fs from "node:fs";
import path from "node:path";

function parseDurationMs(text, fallback = 4000) {
  const match = String(text).match(/duration\s*=\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i);
  if (!match) return fallback;
  const value = Number(match[1]);
  const unit = (match[2] || "ms").toLowerCase();
  const multiplier = unit === "h" ? 3600000 : unit === "m" ? 60000 : unit === "s" ? 1000 : 1;
  return Math.max(50, Math.round(value * multiplier));
}

export class MockAdapter {
  name = "mock";

  constructor({ dataDir, leaseMs = 30000 } = {}) {
    this.dir = path.join(dataDir, "mock");
    fs.mkdirSync(this.dir, { recursive: true });
    this.leaseMs = leaseMs;
  }

  file(taskId) {
    return path.join(this.dir, `${taskId}.json`);
  }

  read(taskId) {
    try {
      return JSON.parse(fs.readFileSync(this.file(taskId), "utf8"));
    } catch {
      return null;
    }
  }

  async start(task) {
    const review = Boolean(task.review_of);
    const payload = {
      taskId: task.id,
      startedAt: Date.now(),
      durationMs: parseDurationMs(task.brief),
      fail: !review && /(^|\s)FAIL(\s|$)/i.test(task.brief),
      review,
      reviewVerdict: /(^|\s)REVIEW_FAIL(\s|$)/i.test(task.brief)
        ? "fail"
        : /(^|\s)REVIEW_HUMAN(\s|$)/i.test(task.brief)
          ? "needs_human"
          : "pass",
      cancelled: false,
      brief: task.brief,
    };
    fs.writeFileSync(this.file(task.id), JSON.stringify(payload, null, 2));
    return { threadId: `mock_${task.id}` };
  }

  async poll(task) {
    const data = this.read(task.id);
    if (!data) return { state: "unknown", error: "mock state file missing" };
    if (data.cancelled) return { state: "cancelled" };
    const elapsed = Date.now() - data.startedAt;
    if (elapsed < data.durationMs) {
      return {
        state: "running",
        progress: { elapsedMs: elapsed, durationMs: data.durationMs },
      };
    }
    if (data.fail) {
      return {
        state: "failed",
        error: `mock failure requested after ${elapsed}ms`,
      };
    }
    if (data.review) {
      const verdict = data.reviewVerdict || "pass";
      return {
        state: "done",
        result: JSON.stringify({
          verdict,
          summary:
            verdict === "pass"
              ? "mock independent review passed"
              : verdict === "fail"
                ? "mock review found a blocking issue"
                : "mock review needs a human decision",
          criteria: [
            {
              criterion: "mock acceptance",
              status: verdict === "pass" ? "pass" : verdict === "fail" ? "fail" : "unknown",
              evidence: "mock adapter",
            },
          ],
          findings:
            verdict === "fail"
              ? [
                  {
                    severity: "major",
                    issue: "mock review failure",
                    evidence: "REVIEW_FAIL",
                  },
                ]
              : [],
        }),
      };
    }
    return {
      state: "done",
      result: `mock worker finished "${task.title}" in ${elapsed}ms`,
    };
  }

  async attach(task) {
    return this.poll(task);
  }

  async stop(task) {
    const data = this.read(task.id);
    if (!data) return { stopped: false, missing: true };
    data.cancelled = true;
    data.cancelledAt = Date.now();
    fs.writeFileSync(this.file(task.id), JSON.stringify(data, null, 2));
    return { stopped: true };
  }
}
