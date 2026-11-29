#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const version = String(pkg.version || "");
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`release: package.json version is not semver: ${version}`);
  process.exit(1);
}

const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
if (!changelog.includes(`## [${version}]`)) {
  console.error(
    `release: CHANGELOG.md has no "## [${version}]" section for package.json ${version}`,
  );
  process.exit(1);
}

const expectedTag = `v${version}`;
if (process.argv.includes("--tag")) {
  const { spawnSync } = await import("node:child_process");
  const tag = spawnSync("git", ["describe", "--exact-match", "--tags", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (tag.status !== 0 || String(tag.stdout).trim() !== expectedTag) {
    console.error(
      `release: HEAD must be tagged ${expectedTag} (found ${String(tag.stdout || tag.stderr || "no tag").trim()})`,
    );
    process.exit(1);
  }
}

console.log(`release: ${pkg.name}@${version} metadata is consistent`);
