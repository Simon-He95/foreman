# Maintainers

## GitHub repository metadata

Use these values for the repository settings; they are the canonical copy:

- **Description**: `One long-lived session for coding-agent fleets on T3 Code: ask, dispatch, and get one verified delivery report from a durable SQLite ledger.`
- **Homepage**: `https://github.com/Simon-He95/foreman#readme`
- **Topics**: `ai-agents`, `agent-orchestration`, `coding-agents`, `control-plane`,
  `one-session`, `delivery-report`, `verified-delivery`, `t3-code`, `task-queue`,
  `sqlite`, `acp`, `claude`, `codex`, `dimagent`
- **Social preview**: [`assets/social-preview.png`](assets/social-preview.png)
  (GitHub → Settings → General → Social preview; the API has no upload endpoint)
- **Issues**: on; **Discussions**: on; **Wiki**: off; **Projects**: off
- **Merge policy**: squash merge; delete branch on merge
- **Branch protection**: `main` requires `test (22.13.0)`, `test (24)`, and
  `windows-smoke`; linear history; no force pushes or deletions; conversation
  resolution on

## Release checklist

Before a release on a machine with DimAgent authenticated, run the real CLI
smoke (it performs one model call):

```bash
npm run smoke:real-dim -- --yes
```

This catches CLI-argv regressions that a fake adapter cannot catch.

The normal release is one command:

```bash
npm run release
```

The prepared 1.9.0 source already has `package.json` / `package-lock.json` at
`1.9.0` and a `[1.9.0]` CHANGELOG section, so do **not** run the bumping release
script against it. From a clean `main`, verify, publish, tag, and push:

```bash
npm run verify-release
npm publish --registry https://registry.npmjs.org/ --access public
git tag -a v1.9.0 -m "foreman-ops 1.9.0"
git push origin v1.9.0
```

For the next release from an older source version, use the normal one-command
path; `bumpp` asks whether it is patch / minor / major / custom, then the script
bumps the package versions, verifies the matching CHANGELOG section, publishes,
and creates the release commit/tag:

```bash
npm run release
# or: npm run release -- --release 1.9.0
```

By default the script uses npm's **web/security-key 2FA** flow. npm opens its
browser authorization URL; the script does not prompt for an OTP. This requires
an interactive TTY. For non-interactive or authenticator fallback use:

```bash
npm run release -- --auth otp --otp 123456
# or
NPM_OTP=123456 npm run release -- --auth otp
```

The release script publishes to `https://registry.npmjs.org/` even if your
default npm registry is a mirror. Authenticate against npmjs explicitly:

```bash
npm login --auth-type=web --registry https://registry.npmjs.org/
```

npm may return a staged release instead of publishing immediately; the script
then calls `npm stage approve` with the same authentication mode.

Non-mutating check:

```bash
npm run release:dry
```

For CI/automation, use the manual `publish` GitHub Actions workflow with an
`NPM_TOKEN` secret; npm may still require a maintainer approval for staged
releases. The local release script defaults to browser/security-key auth, so
non-interactive CI should use the explicit OTP or token path.

The package is `foreman-ops` (public, `publishConfig.access=public`), and the
binary remains `foreman`.

## Security and secrets

- Never commit `foreman.config.json`, `.foreman*/`, tokens, data directories,
  worker state, or dashboard access tokens.
- Use GitHub private security advisories for vulnerabilities.
- Rotate T3/worker tokens after any accidental exposure.

## Repository setup

```bash
gh repo edit Simon-He95/foreman \
  --description "Always-on control plane for coding-agent fleets on T3 Code. A durable SQLite task ledger, leased worker threads, retries, and accurate status from one leader." \
  --add-topic ai-agents --add-topic agent-orchestration --add-topic coding-agents \
  --add-topic control-plane --add-topic t3-code --add-topic task-queue \
  --add-topic sqlite --add-topic acp --add-topic claude --add-topic codex \
  --add-topic dimagent \
  --enable-issues --enable-discussions --enable-wiki=false --enable-projects=false
```
