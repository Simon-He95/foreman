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
const REVIEW_RISK_PATTERN =
  /(merge|deploy|release|migrat|security|auth|delete|destructive|production|force.?push|approve|payment|credential|permission)/i;
const EXTERNAL_ACTION_PATTERN =
  /(issue|ticket|pull request|merge request|message|email|comment|reply|send|slack|discord|notify|webhook|工单|消息|邮件|评论|回复|发送|通知)/i;
const CODE_CHANGE_PATTERN =
  /(code|source|repository|repo|file|test|diff|commit|branch|patch|fix|implement|refactor|write|edit|modify|delete|remove|rename|move|migrate|代码|源码|仓库|文件|测试|修复|实现|重构|写入|修改|删除|移除|重命名|移动|迁移)/i;

function externalOnly(task) {
  const text = `${task.title || ""} ${task.brief || ""}`;
  return EXTERNAL_ACTION_PATTERN.test(text) && !CODE_CHANGE_PATTERN.test(text);
}

/**
 * Explain whether a task gets a second model pass.
 *
 * `auto` is intentionally risk-scoped. A one-shot issue creation or a read-only
 * lookup is already evidenced by the worker thread and any completion contract;
 * spending another thread on semantic review only makes simple work slower.
 * Code changes, artifact/diff work, and high-risk operations keep the
 * independent reviewer; acceptance alone does not.
 */
export function reviewDecision(task, config = {}) {
  if (!task || task.review_of) {
    return { review: false, reason: "not a user task" };
  }
  if (task.review_mode === "off") {
    return { review: false, reason: "review disabled by task" };
  }
  if (task.review_mode === "on") {
    return { review: true, reason: "review forced by task" };
  }
  const mode = normalizeReviewMode(
    task.review_mode === "auto" ? "auto" : config.reviewMode,
  );
  if (mode === "off") return { review: false, reason: "review mode is off" };
  if (mode === "always") {
    return { review: true, reason: "review mode is always" };
  }
  if (task.adapter !== "t3") {
    return { review: false, reason: "auto review is for T3 tasks" };
  }
  if (task.category === "coding") {
    return { review: true, reason: "code change" };
  }
  const text = `${task.title || ""} ${task.brief || ""}`;
  if (
    task.workspace_kind === "worktree" &&
    !externalOnly(task) &&
    CODE_CHANGE_PATTERN.test(text)
  ) {
    return { review: true, reason: "isolated worktree change" };
  }
  if (Number(task.require_diff || 0) === 1) {
    return { review: true, reason: "diff contract" };
  }
  if (task.artifact_path) {
    return { review: true, reason: "artifact contract" };
  }
  // Acceptance is a contract for the result, not a reason to spend another
  // model/thread on a read-only answer. Mutating work is already covered by
  // category/worktree/diff/artifact checks above.
  if (REVIEW_RISK_PATTERN.test(`${task.title || ""} ${task.brief || ""}`)) {
    return { review: true, reason: "high-risk operation" };
  }
  return { review: false, reason: "simple T3 task; worker/contract evidence is enough" };
}

export function shouldReviewTask(task, config = {}) {
  return reviewDecision(task, config).review;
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
    "Not separately specified; infer only the minimum expected behavior from the original brief.";
  const worktree = task.worktree_path
    ? `Worker worktree: ${task.worktree_path}\nBranch: ${task.worktree_branch || "(unknown)"}\nInspect this worktree when present; the main project may not contain the worker changes.`
    : task.workspace_path
      ? `Workspace: ${task.workspace_path} (${task.workspace_kind || "workspace"})\nBase: ${task.workspace_base || "unknown"}\nDirty snapshot: ${task.workspace_snapshot || "none"}`
      : "Worker worktree: none; inspect the project working tree.";
  const findings = String(task.result || "").trim().slice(0, 8000) || "(worker returned no text result)";
  const originalBrief = String(task.brief || "").trim().slice(0, 6000);
  const contract = [
    task.completion_token ? "completion token: required (already checked; value omitted)" : null,
    task.artifact_path
      ? `artifact: ${task.artifact_path}${task.artifact_contains ? ` (marker: ${task.artifact_contains})` : ""}`
      : null,
    task.require_diff ? "git diff: required (already checked)" : null,
  ].filter(Boolean).join("\n") || "(no completion contract)";

  return `You are the independent acceptance reviewer for a completed Foreman task.

Do not modify files, do not change the ledger, and do not start another worker.
Judge only this task's delivery. Do not assume another task, thread, or review
already checked it: no cross-task conversation is available to you.

ACCEPTANCE PRECEDENCE
1. The task's explicit acceptance criteria are the contract for what "done" means.
2. AGENTS.md / CLAUDE.md / CONTRIBUTING / test docs are project policy and a
   source of checks. Follow them, but do not turn every rule into a new
   product requirement.
3. Tests, builds, contracts, and existing checks are evidence, not extra
   acceptance criteria. A green suite proves only what the suite covers.
4. If acceptance is absent, infer the minimum behavior from the brief and mark it
   as inferred. Do not add nice-to-have scope.
5. If user acceptance conflicts with project policy or safety, report the
   conflict; use "needs_human" when the conflict cannot be resolved mechanically.

DEDUPLICATION PROTOCOL
- Build one criterion map: normalize overlapping user acceptance, AGENTS.md
  requirements, and test gates into one entry per distinct outcome. Do not
  restate the same check under several criteria.
- For each criterion, first look for existing evidence. Reuse a check only when
  it names the command/result, applies to the current tree, and actually covers
  the criterion. A claim such as "tests pass" without a command or result is
  not reusable evidence.
- Reuse the worker's relevant test/build evidence when it is specific and the
  tree has not changed after it. Run only the smallest missing check needed to
  close a gap.
- Do not rerun the entire suite by default. A full suite is justified only when
  acceptance or project policy requires it, the change is broad or touches
  shared infrastructure, the worker evidence is missing/stale, or the work is
  high-risk.
- High-risk work (security/auth, data migration/destructive operations,
  payments, release/deploy, or a flaky critical path) must be independently
  checked; do not pass it from worker claims alone.
- If a required check is unavailable or too expensive to run here, mark that
  criterion "unknown" and return "needs_human" rather than guessing.
- Stop once every criterion has adequate evidence. Do not run more checks just
  to increase confidence.
- Put reused checks, newly run checks, and deliberately skipped checks in the
  "checks" object so the next reader can see why work was not duplicated.

EVIDENCE ALREADY AVAILABLE (do not repeat deterministic contract checks)
${contract}
${worktree}

ORIGINAL TASK
Title: ${oneLine(task.title, 200)}
Brief:
${originalBrief}

ACCEPTANCE CRITERIA
${acceptance}

WORKER RESULT (a claim, not proof)
${findings}

Return ONE JSON object only, with this shape:
{
  "verdict": "pass" | "fail" | "needs_human",
  "summary": "one short paragraph for the user",
  "criteria": [
    {
      "criterion": "...",
      "status": "pass" | "fail" | "unknown",
      "evidence": "...",
      "source": "worker" | "reviewer" | "contract" | "project_policy" | "none",
      "reused": true
    }
  ],
  "checks": {
    "reused": ["command or evidence reused and why it is fresh"],
    "run": ["check you actually ran"],
    "skipped": ["check deliberately not run and why"]
  },
  "findings": [
    { "severity": "blocker" | "major" | "minor", "issue": "...", "evidence": "..." }
  ]
}

Use "pass" only when every required criterion is supported by adequate evidence
and there is no blocker/major finding. Use "needs_human" for subjective,
visual, ambiguous, conflicting, or unverifiable outcomes. Never pass just
because the worker says it is done. Do not include markdown fences or prose
outside the JSON object.`;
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
  const source = String(item.source || "").toLowerCase().replace(/-/g, "_");
  return {
    criterion: criterion.slice(0, 1000),
    status: ["pass", "fail", "unknown"].includes(
      String(item.status || "").toLowerCase(),
    )
      ? String(item.status).toLowerCase()
      : "unknown",
    evidence: item.evidence ? String(item.evidence).slice(0, 4000) : null,
    source: [
      "worker",
      "reviewer",
      "contract",
      "project_policy",
      "none",
    ].includes(source)
      ? source
      : "none",
    reused: Boolean(item.reused),
  };
}

function normalizeChecks(checks) {
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) {
    return { reused: [], run: [], skipped: [] };
  }
  const normalizeList = (value) =>
    Array.isArray(value)
      ? value.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
      : [];
  return {
    reused: normalizeList(checks.reused),
    run: normalizeList(checks.run),
    skipped: normalizeList(checks.skipped),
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
      checks: { reused: [], run: [], skipped: [] },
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
      checks: { reused: [], run: [], skipped: [] },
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
  const checks = normalizeChecks(parsed.checks);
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
    checks,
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
