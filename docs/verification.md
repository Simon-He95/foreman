# Verification and release evidence

This page records what is covered by automated tests, what is covered by the
CI matrix, and what was exercised against a real T3 Code server. It is the
source of truth when a release note says "covered" or "verified".

## Automated coverage

Run from a source checkout:

```bash
npm test
npm run test:cross-platform
npm run demo:resilience
npm run verify-release
npm pack --dry-run
npm audit --omit=dev
```

`npm test` currently covers 80 tests, including:

| Area | Representative coverage |
| --- | --- |
| Ledger and schema | additive migrations, migration backup, newer-schema refusal, idempotency unique index |
| Task lifecycle | enqueue, claim, lease/heartbeat, retry, cancel, resume, completion contracts, lost-thread reconciliation |
| Cancellation truthfulness | live-thread cancel is blocked until T3 confirms stop; queued cancel still completes |
| Verified delivery | automatic T3 review, explicit mock review, pass/fail verdicts, worktree context |
| HTTP API | auth, Host/Origin checks, body limits, project roots, task actions, `/api/state`, `/api/setup` |
| Idempotency | DB-level duplicate, HTTP first/duplicate response, CLI `add --idempotency-key`, dashboard-generated key |
| Observability | `/api/health` readiness, `/api/metrics` counters/latencies, `doctor --json` shape and optional checks |
| Master behavior | cross-master concurrent turns, stale-FC handling under `leaderMode: rule`, no-catalog rejection, T3 session reuse |
| Notifications | synchronous delivery success/failure and fire-and-forget routing |
| Workers | same-host claim/complete, restart reattach, worker project filters, contract evidence |
| Safety | config rejection, artifact path escape, stale attempt fencing, migration backup, unconfigured `status` refusal, dim leader argv compatibility |
| Config discovery | global config default from any cwd, local config precedence, config-relative data/project paths |

On a machine with DimAgent authenticated, the real leader smoke is required
before release:

```bash
npm run smoke:real-dim -- --yes
```

It invokes actual `dim exec` in a temporary project and fails on the
`--effort`/fallback regression. `npm run demo:resilience` is the deterministic
90-second proof of the operator promises: duplicate intake, contract rejection, and control-plane
restart recovery. It uses the mock adapter, so it is safe in CI and does not
need T3 or credentials.

`test/cross-platform.test.mjs` deliberately avoids POSIX shell scripts. It
covers config loading, SQLite, idempotency, server startup, health, metrics, and
setup on any Node platform and is what the Windows smoke job runs.

## CI matrix

| Runner | Node | Command |
| --- | --- | --- |
| Ubuntu | 22.13.0 | `npm test`, release check, pack |
| Ubuntu | 24 | `npm test`, release check, pack |
| macOS | 24 | `npm test`, release check, pack |
| Windows | 22.13.0 | `test:cross-platform`, release check, pack |

Observed on PR #3: Ubuntu 22.13/24, macOS, Windows, and GitGuardian checks all
passed. Windows coverage is intentionally a backend/CLI smoke, not a claim that
the POSIX-shell worker fixtures are portable; a full Windows worker matrix
requires replacing those fixtures and is not claimed by this release.

## Dashboard double-submit smoke

A mock control plane was started with `startServer`, the dashboard was opened in
the shared browser, and the add form was submitted twice in the same tick. The
form uses one generated `idempotencyKey` per open/draft; `/api/state` showed
exactly one `queued` task with one id. This is the browser-level counterpart to
the HTTP/DB idempotency tests.

## Real T3 smoke

Environment used for this verification: macOS, T3 Code `0.1.11`, a running T3
server, and the configured `dim` provider. No credentials are committed.

### Worker thread

```bash
T3="$HOME/.t3/runtime/versions/0.1.11/t3"
cd /tmp/foreman-real-t3/project
"$T3" thread start --base-dir "$HOME/.t3" \
  --provider dim \
  --model dimcode-api-oauth/vokie-dp-v4-flash \
  --title "Foreman GA smoke" --wait --json . \
  'Reply with exactly OK and do not use tools.'
```

Observed: `status: "completed"`, `reply: "OK"`.

### Master and ACP round trip

1. Create a temporary project and a T3 project entry.
2. Run `foreman init --yes --adapter t3 --no-register ...` in that project.
3. Start the control plane with `foreman up --no-leader-loop`.
4. Start T3 with the ACP provider's config path, so the provider addresses the
   same project/data directory:

   ```bash
   FOREMAN_CONFIG=/tmp/foreman-real-t3/project/foreman.config.json \
     "$T3" serve --base-dir "$HOME/.t3" --port 3773 --no-browser
   ```

5. Create and test the master:

   ```bash
   foreman master create --title "Foreman GA smoke"
   foreman master show
   foreman master test
   ```

Observed:

- Before adding the temp project to T3, `/api/health` returned `503` with
  `adapterHealth.ok:false` and the project-mismatch detail; after adding it,
  the same endpoint returned `200`/`ok:true`.
- `master create` returned a real `mcp:...` thread id.
- T3 showed the `foreman` provider and `dim::...` model.
- The first prompt (`现在什么情况？`) was answered by the rule leader with
  "现在没有任何任务…".
- `master test` printed `notification delivered`.
- `master show` reported the bound FC and project.
- The temporary T3 project, master binding, and data directory were removed
  after the run.

This validates the real T3 server, provider registration, ACP bridge,
`/api/ask`, rule-leader fallback, and notification delivery. It does not claim
that every provider (Codex/Claude/dima) is authenticated and configured on every
machine; those are provider-specific setups.

### Verified delivery gate

A real T3 read-only task was run through the review gate on 2026-11-30:

- worker reply: `OK`;
- review verdict: `pass`;
- reviewer verified `git status --porcelain` was empty;
- the parent became `done` and the review task stayed out of the user task list.

This validates the separate review thread, worktree context, JSON verdict, and
parent completion path against a real T3 server.

## Mock and release smoke

```bash
foreman init --yes --adapter mock --project . --data-dir data
foreman doctor --json
```

Observed: exit 0, `ok:true`; absent T3 is reported as an optional `WARN`, not a
required failure. In an unconfigured directory, `foreman status` exits 1 without
creating `.foreman` and points at `init`/`--cwd`.

Release metadata is checked by `scripts/verify-release.mjs`; tagged builds also
require `HEAD` to be exactly `v<package-version>`. The release script runs the
same check after bumping the version, before publishing.

## What is not covered

- Full Windows worker/process/launchd behavior.
- Real remote-worker transport over a network with TLS.
- Every provider authentication path (Codex, Claude, dima, and third-party ACP).
- T3 desktop UI behavior beyond the CLI/HTTP surface exercised above.

These are explicit limits, not implied passes. Keep the PR description and
release notes in sync when this table changes.
