import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReviewBrief,
  parseReviewResult,
  reviewDecision,
} from "../src/review.mjs";

test("review brief defines acceptance precedence and a deduplication budget", () => {
  const brief = buildReviewBrief({
    title: "fix login",
    brief: "Make the login form work for expired sessions.",
    acceptance: "expired sessions return to login; happy path still works",
    result:
      "Changed src/login.js. Ran `node --test test/login.test.mjs` on this worktree; 4 passing, 0 failing.",
    workspace_kind: "worktree",
    workspace_path: "/tmp/foreman/wt-1",
    workspace_base: "refs/foreman/workspaces/tsk_1",
    workspace_snapshot: "refs/foreman/workspaces/tsk_1",
    artifact_path: "reports/login.txt",
    artifact_contains: "LOGIN_OK",
  });

  assert.match(brief, /independent acceptance reviewer/);
  assert.match(brief, /ACCEPTANCE PRECEDENCE/);
  assert.match(brief, /DEDUPLICATION PROTOCOL/);
  assert.match(brief, /one entry per distinct outcome/);
  assert.match(brief, /Do not rerun the entire suite by default/);
  assert.match(brief, /no cross-task conversation is available/);
  assert.match(brief, /AGENTS\.md/);
  assert.match(brief, /artifact: reports\/login\.txt/);
  assert.match(brief, /Workspace: \/tmp\/foreman\/wt-1/);
  assert.match(brief, /"checks"/);
  assert.match(brief, /"skipped"/);
});

test("review brief infers a minimal scope when acceptance is absent", () => {
  const brief = buildReviewBrief({
    title: "rename label",
    brief: "Rename the welcome label.",
    result: "Renamed the label.",
  });
  assert.match(brief, /infer only the minimum expected behavior/);
  assert.match(brief, /full suite is justified only when/i);
});

test("review result preserves evidence provenance and skipped checks", () => {
  const parsed = parseReviewResult(
    JSON.stringify({
      verdict: "pass",
      summary: "login behavior is covered",
      criteria: [
        {
          criterion: "expired session redirects",
          status: "pass",
          evidence: "worker ran node --test test/login.test.mjs; 4 passing",
          source: "worker",
          reused: true,
        },
        {
          criterion: "happy path",
          status: "pass",
          evidence: "reviewer read the diff",
          source: "reviewer",
          reused: false,
        },
      ],
      checks: {
        reused: ["worker's targeted login test on the unchanged worktree"],
        run: ["diff review"],
        skipped: ["full npm test: not required by acceptance or AGENTS.md"],
      },
      findings: [],
    }),
  );

  assert.equal(parsed.verdict, "pass");
  assert.equal(parsed.criteria[0].source, "worker");
  assert.equal(parsed.criteria[0].reused, true);
  assert.deepEqual(parsed.checks, {
    reused: ["worker's targeted login test on the unchanged worktree"],
    run: ["diff review"],
    skipped: ["full npm test: not required by acceptance or AGENTS.md"],
  });
});

test("review result downgrades a pass with a blocker and normalizes missing checks", () => {
  const parsed = parseReviewResult(
    JSON.stringify({
      verdict: "pass",
      summary: "looks fine",
      criteria: [{ criterion: "x", status: "pass", source: "not-a-source" }],
      findings: [{ severity: "blocker", issue: "data loss" }],
    }),
  );
  assert.equal(parsed.verdict, "needs_human");
  assert.equal(parsed.criteria[0].source, "none");
  assert.deepEqual(parsed.checks, { reused: [], run: [], skipped: [] });
});

test("auto review skips simple T3 work but reviews mutating worktrees", () => {
  const simple = reviewDecision(
    {
      adapter: "t3",
      title: "lookup issue",
      brief: "Read the issue and return its URL",
      category: "light",
      workspace_kind: "main",
    },
    { reviewMode: "auto" },
  );
  assert.equal(simple.review, false);
  assert.match(simple.reason, /simple T3 task/);

  const acceptedLookup = reviewDecision(
    {
      adapter: "t3",
      title: "查仓库创建日期",
      brief: "查到日期并给出依据",
      acceptance: "给出可核实的日期",
      category: "deep",
      workspace_kind: "main",
    },
    { reviewMode: "auto" },
  );
  assert.equal(acceptedLookup.review, false);
  assert.match(acceptedLookup.reason, /simple T3 task/);

  const worktree = reviewDecision(
    {
      adapter: "t3",
      title: "rename label",
      brief: "Change the label",
      category: "light",
      workspace_kind: "worktree",
    },
    { reviewMode: "auto" },
  );
  assert.equal(worktree.review, true);
  assert.match(worktree.reason, /worktree/);

  const external = reviewDecision(
    {
      adapter: "t3",
      title: "create one issue",
      brief: "Create the issue and return its URL",
      category: "light",
      workspace_kind: "worktree",
    },
    { reviewMode: "auto" },
  );
  assert.equal(external.review, false);
  assert.match(external.reason, /simple T3 task/);

  const coding = reviewDecision(
    { adapter: "t3", title: "fix", brief: "fix it", category: "coding" },
    { reviewMode: "auto" },
  );
  assert.equal(coding.review, true);
  assert.match(coding.reason, /code change/);
});
