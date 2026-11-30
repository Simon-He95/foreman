const VERDICTS = new Set(["pass", "fail", "needs_human"]);
const REVIEW_MODES = new Set(["off", "auto", "always"]);

export function normalizeReviewMode(value, fallback = "auto") {
  const mode = String(value ?? "").trim().toLowerCase();
  return REVIEW_MODES.has(mode) ? mode : fallback;
}

/**
 * Decide whether a completed worker task should enter the verification gate.
 * `auto` reviews real T3 work only; mock runs stay cheap unless explicitly
 * requested with `--review` or `reviewMode: always`.
 */
export function shouldReviewTask(task, config = {}) {
  if (!task || task.review_of) return false;
  if (task.review_mode === "off") return false;
  if (task.review_mode === "on") return true;
  const mode = normalizeReviewMode(task.review_mode === "auto" ? "auto" : config.reviewMode);
  if (mode === "off") return false;
  if (mode === "always") return true;
  return task.adapter === "t3";
}

export function reviewModeForRequest({ review, noReview } = {}) {
  if (review) return "on";
  if (noReview) return "off";
  return null;
}

function oneLine(value, max = 500) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildReviewBrief(task) {
  const acceptance =
    String(task.acceptance || "").trim().slice(0, 4000) ||
    "Not separately specified; infer the expected behavior from the original brief.";
  const worktree = task.worktree_path
    ? `Worker worktree: ${task.worktree_path}\nBranch: ${task.worktree_branch || "(unknown)"}\nInspect this worktree when present; the main project may not contain the worker changes.`
    : "Worker worktree: none; inspect the project working tree.";
  const findings = String(task.result || "").trim().slice(0, 8000) || "(worker returned no text result)";
  const originalBrief = String(task.brief || "").trim().slice(0, 6000);

  return `You are the independent acceptance reviewer for a completed Foreman task.

Do not modify files, do not change the ledger, and do not start another worker.
Check the delivered work against the original brief and acceptance criteria.
Prefer executable evidence: inspect the diff, run the relevant tests/build when safe, and check for unrelated or out-of-scope changes.
Do not accept a claim just because the worker says it is done.

ORIGINAL TASK
Title: ${oneLine(task.title, 200)}
Brief:
${originalBrief}

ACCEPTANCE CRITERIA
${acceptance}

WORKER RESULT
${findings}

WORKTREE
${worktree}

Return ONE JSON object only, with this shape:
{
  "verdict": "pass" | "fail" | "needs_human",
  "summary": "one short paragraph for the user",
  "criteria": [
    { "criterion": "...", "status": "pass" | "fail" | "unknown", "evidence": "..." }
  ],
  "findings": [
    { "severity": "blocker" | "major" | "minor", "issue": "...", "evidence": "..." }
  ]
}

Use "pass" only when the evidence supports the acceptance criteria. Use
"needs_human" for subjective, visual, or unverifiable outcomes. Do not include
markdown fences or prose outside the JSON object.`;
}

function parseObject(text) {
  const source = String(text ?? "").trim();
  if (!source) return null;
  const candidates = [];
  const fences = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const match of fences) candidates.push(match[1].trim());
  candidates.push(source);
  for (let index = source.lastIndexOf("{"); index >= 0; index = source.lastIndexOf("{", index - 1)) {
    candidates.push(source.slice(index));
    if (index === 0) break;
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function normalizeFinding(item) {
  if (!item || typeof item !== "object") return null;
  const issue = String(item.issue || item.message || "").trim();
  if (!issue) return null;
  return {
    severity: ["blocker", "major", "minor"].includes(
      String(item.severity || "").toLowerCase(),
    )
      ? String(item.severity).toLowerCase()
      : "minor",
    issue: issue.slice(0, 4000),
    evidence: item.evidence ? String(item.evidence).slice(0, 4000) : null,
  };
}

function normalizeCriterion(item) {
  if (!item || typeof item !== "object") return null;
  const criterion = String(item.criterion || item.id || item.name || "").trim();
  if (!criterion) return null;
  return {
    criterion: criterion.slice(0, 1000),
    status: ["pass", "fail", "unknown"].includes(
      String(item.status || "").toLowerCase(),
    )
      ? String(item.status).toLowerCase()
      : "unknown",
    evidence: item.evidence ? String(item.evidence).slice(0, 4000) : null,
  };
}

export function parseReviewResult(text) {
  const raw = String(text ?? "");
  const parsed = parseObject(raw);
  if (!parsed) {
    return {
      ok: false,
      verdict: "needs_human",
      state: "needs_human",
      summary: "reviewer did not return a valid JSON verdict",
      criteria: [],
      findings: [],
      raw,
    };
  }
  let verdict = String(parsed.verdict || "").trim().toLowerCase().replace("-", "_");
  if (verdict === "needs-human" || verdict === "human") verdict = "needs_human";
  if (!VERDICTS.has(verdict)) {
    return {
      ok: false,
      verdict: "needs_human",
      state: "needs_human",
      summary:
        String(parsed.summary || "").trim() ||
        "reviewer returned an unknown verdict",
      criteria: [],
      findings: [],
      raw,
    };
  }
  const findings = Array.isArray(parsed.findings)
    ? parsed.findings.map(normalizeFinding).filter(Boolean).slice(0, 50)
    : [];
  const criteria = Array.isArray(parsed.criteria)
    ? parsed.criteria.map(normalizeCriterion).filter(Boolean).slice(0, 30)
    : [];
  const blockers = findings.filter(
    (finding) => finding.severity === "blocker" || finding.severity === "major",
  );
  if (verdict === "pass" && blockers.length) {
    verdict = "needs_human";
  }
  return {
    ok: true,
    verdict,
    state:
      verdict === "pass" ? "passed" : verdict === "fail" ? "failed" : "needs_human",
    summary:
      String(parsed.summary || "").trim().slice(0, 8000) ||
      (verdict === "pass" ? "独立验收通过。" : "独立验收需要人工确认。"),
    criteria,
    findings,
    raw,
  };
}

export function reviewStatusText(task) {
  if (!task?.review_state) return "";
  const state = String(task.review_state);
  if (state === "passed") return "验收通过";
  if (state === "failed") return "验收未通过";
  if (state === "needs_human") return "等待人工验收";
  if (state === "running") return "验收中";
  if (state === "pending" || state === "queued") return "等待验收";
  return `验收 ${state}`;
}
