#!/usr/bin/env node
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readlinePromises from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createAdapter, createAdapterRegistry } from "./adapters/index.mjs";
import { accessUrls, hashToken, isLoopbackHost } from "./auth.mjs";
import { globalConfigPath, loadConfig, publicConfig, resolveConfigPath } from "./config.mjs";
import { Daemon } from "./daemon.mjs";
import {
  addProject,
  addTask,
  addWatch,
  backupDb,
  cancelQueuedWatchTasks,
  compactDb,
  counts,
  dashboardTasks,
  getProject,
  getMasterFc,
  getMeta,
  getTask,
  getWatch,
  getWorkerModelRoutes,
  latestWatchTask,
  listWatches,
  watchTickInFlight,
  openDb,
  pruneTasks,
  recentChat,
  revokeWorkerToken,
  SCHEMA_VERSION,
  schemaVersion,
  setMeta,
  setWorkerStatus,
  setWorkerToken,
  updateProject,
  updateWatch,
  upsertWorker,
} from "./db.mjs";
import { Leader, LeaderLoop } from "./leader.mjs";
import { createMasterSession } from "./master-session.mjs";
import {
  assertT3ProviderId,
  mergeModelRoutes,
  modelCatalog,
  modelRouteText,
  modelTierTargets,
  planTaskModel,
} from "./model-policy.mjs";
import {
  modelCatalogSnapshot,
  resolveTargetPlan,
  validateModelTarget,
} from "./model-catalog.mjs";
import {
  advertisedModelChoices,
  leaderProviderSummary,
  t3CatalogSnapshot,
} from "./leader-options.mjs";
import { notifyMasterAsync } from "./notifier.mjs";
import { checkForUpdate, currentVersion, updateSummary } from "./update.mjs";
import { validateArtifactPath } from "./projects.mjs";
import {
  ensureDefaultProject,
  listProjectSummaries,
  projectSummary,
  resolveTaskProject,
} from "./registry.mjs";
import { reconcileT3Threads } from "./reconcile.mjs";
import { reviewModeForRequest } from "./review.mjs";
import { startServer } from "./server.mjs";
import { buildStateCard, contractLabel, ruleReply, workspaceLabel } from "./state.mjs";
import { WorkerRunner } from "./worker-runner.mjs";
import { workerSnapshot } from "./worker-broker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

function parseAgeMs(value, fallback = "30d") {
  const raw = String(value ?? fallback).trim();
  const match = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(raw);
  if (!match) {
    throw new Error(
      `invalid --older-than value "${raw}"; use a duration such as 30d, 24h, or 90m`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const factor = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  }[unit];
  return Math.round(amount * factor);
}

function overridesFromFlags(flags) {
  const overrides = {};
  const map = {
    adapter: "adapter",
    concurrency: "concurrency",
    "data-dir": "dataDir",
    cwd: "cwd",
    leader: "leaderMode",
    "leader-provider": "leaderProvider",
    "leader-model": "leaderModel",
    "leader-effort": "leaderEffort",
    "dima-bin": "dimaBin",
    "codex-bin": "codexBin",
    "codex-model": "codexModel",
    "dim-bin": "dimBin",
    project: "projectPath",
    "t3-project": "t3Project",
    "t3-bin": "t3Bin",
    "t3-provider": "t3Provider",
    "t3-model": "t3Model",
    "model-fast": "modelFast",
    "model-strong": "modelStrong",
    "model-coding": "modelCoding",
    "t3-reasoning-option": "t3ReasoningOption",
    "t3-worktree-base": "t3WorktreeBase",
    port: "port",
    host: "host",
    token: "authToken",
    "allowed-roots": "allowedProjectRoots",
    "allow-insecure": "allowInsecure",
    execution: "executionMode",
    "worker-id": "workerId",
    "worker-capacity": "workerCapacity",
    "worker-projects": "workerProjects",
    "worker-project-map": "workerProjectMap",
    "worker-token": "workerToken",
    "worker-token-file": "workerTokenFile",
    "worker-poll-ms": "workerPollMs",
    control: "controlUrl",
    goal: "goal",
    "leader-tick": "leaderTickMs",
    "tick-ms": "tickMs",
  };
  for (const [flag, key] of Object.entries(map)) {
    if (flags[flag] !== undefined) overrides[key] = flags[flag];
  }
  if (flags["no-worktree"]) overrides.t3Worktree = false;
  return overrides;
}

function open(options = {}) {
  const config = loadConfig({ ...options, requireConfig: options.requireConfig });
  const db = openDb(config.dbPath);
  ensureDefaultProject(db, config);
  return { config, db };
}

function close(db) {
  try {
    db.close();
  } catch {
    // ignore
  }
}

function readPid(config) {
  try {
    return Number(fs.readFileSync(config.pidPath, "utf8").trim()) || null;
  } catch {
    return null;
  }
}

function removePid(config) {
  try {
    fs.unlinkSync(config.pidPath);
  } catch {
    // ignore
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquirePid(config) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(config.pidPath, `${process.pid}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const pid = readPid(config);
      if (pid && pid !== process.pid && pidAlive(pid)) {
        throw new Error(
          `foreman is already running (pid ${pid}); stop it before starting another control plane`,
        );
      }
      try {
        fs.unlinkSync(config.pidPath);
      } catch {
        // retry once
      }
    }
  }
  throw new Error(`cannot acquire ${config.pidPath}`);
}

function makeLogger(prefix = "") {
  const stamp = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });
  return {
    info: (...args) => console.log(`${stamp()} ${prefix}`, ...args),
    warn: (...args) => console.warn(`${stamp()} ${prefix}`, ...args),
    error: (...args) => console.error(`${stamp()} ${prefix}`, ...args),
  };
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function printTask(task) {
  console.log(`${task.id}  ${task.status.padEnd(9)}  ${task.title}`);
  console.log(`  adapter=${task.adapter} project=${task.project_path}`);
  if (task.model || task.effort) {
    console.log(
      `  model=${task.model || "(default)"} effort=${task.effort || "(default)"}`,
    );
  }
  if (task.thread_id) console.log(`  thread=${task.thread_id}`);
  if (task.result) console.log(`  result=${task.result}`);
  if (task.error) console.log(`  error=${task.error}`);
  const contract = contractLabel(task);
  if (contract) console.log(`  contract=${contract}`);
  if (task.acceptance && task.review_mode) {
    console.log(`  review=${task.review_mode} acceptance=${task.acceptance}`);
  } else if (task.review_mode) {
    console.log(`  review=${task.review_mode}`);
  }
  if (task.review_state) {
    console.log(
      `  review_state=${task.review_state}${task.review_verdict ? ` verdict=${task.review_verdict}` : ""}`,
    );
  }
  if (task.review_task_id) console.log(`  review_task=${task.review_task_id}`);
  if (workspaceLabel(task)) console.log(`  ${workspaceLabel(task)}`);
}

function configPathFor(cwd) {
  return path.join(cwd, "foreman.config.json");
}

function initConfigPath(cwd, flags) {
  return flags.local ? configPathFor(cwd) : globalConfigPath();
}

const T3_LEADER_MODE_BY_PROVIDER = {
  dim: "dim",
  dima: "dima",
  codex: "codex",
  claudeAgent: "claude",
};
const T3_LEADER_PROVIDER_BY_MODE = {
  dim: "dim",
  dima: "dima",
  codex: "codex",
  claude: "claudeAgent",
  t3: null,
};
const DEFAULT_T3_PROVIDER = "dim";
const DEFAULT_T3_MODEL = "dimcode-api-oauth/deepseek-v4.1-flash";
const DEFAULT_LEADER_MODEL = {
  dim: "gpt-6.2-astra",
  dima: "deepseek-v4.1-flash",
};

function initT3Catalog() {
  const snapshot = t3CatalogSnapshot();
  const choices = (snapshot.choices || []).filter(
    (choice) =>
      choice.provider &&
      choice.model &&
      choice.providerStatus !== "error",
  );
  const providers = (snapshot.providers || []).filter(
    (provider) => provider && provider.enabled !== false,
  );
  return { snapshot, choices, providers };
}

function initDefaultT3Choice(choices) {
  return (
    choices.find(
      (choice) =>
        choice.provider === DEFAULT_T3_PROVIDER &&
        choice.model === DEFAULT_T3_MODEL,
    ) ||
    choices.find((choice) => choice.provider === DEFAULT_T3_PROVIDER) ||
    choices[0] ||
    null
  );
}

function initEffortForChoice(choice, wanted) {
  const supported = Array.isArray(choice?.efforts) ? choice.efforts : [];
  if (!supported.length || supported.includes(wanted)) return wanted;
  if (supported.includes("auto")) return "auto";
  return supported[0];
}

function initDefaultWorkerModel(choices, provider) {
  return (
    choices.find(
      (choice) =>
        choice.provider === provider && choice.model === DEFAULT_T3_MODEL,
    ) ||
    choices.find((choice) => choice.provider === provider) ||
    null
  );
}

function initLeaderModeForProvider(provider) {
  return T3_LEADER_MODE_BY_PROVIDER[provider] || "t3";
}

function initProviderForLeaderMode(mode) {
  return T3_LEADER_PROVIDER_BY_MODE[mode] || null;
}

function initDefaultLeaderModel(choices, provider, mode) {
  const preferred = DEFAULT_LEADER_MODEL[mode];
  return (
    (preferred &&
      choices.find(
        (choice) =>
          choice.provider === provider && choice.model === preferred,
      )) ||
    choices.find((choice) => choice.provider === provider) ||
    null
  );
}

function initAvailableChoices(choices, limit = 12) {
  return choices
    .slice(0, limit)
    .map((choice) => `${choice.provider}::${choice.model}`)
    .join(", ");
}

function printInitT3Catalog(catalog, selected = null) {
  if (!catalog.choices.length) return;
  const byProvider = new Map();
  for (const choice of catalog.choices) {
    const models = byProvider.get(choice.provider) || [];
    models.push(choice.model);
    byProvider.set(choice.provider, models);
  }
  const providerMeta = new Map(
    catalog.providers.map((provider) => [provider.id, provider]),
  );
  console.log(
    "T3 worker providers detected (Foreman control-plane providers are excluded):",
  );
  for (const [provider, models] of byProvider) {
    const meta = providerMeta.get(provider);
    const status = meta?.status ? `, ${meta.status}` : "";
    console.log(`  ${provider}${status}`);
    for (const model of models.slice(0, 5)) {
      console.log(`    - ${model}`);
    }
    if (models.length > 5) {
      console.log(`    … ${models.length - 5} more model(s)`);
    }
    console.log(
      `    use: foreman init --force --provider ${provider} --model ${models[0]}`,
    );
  }
  if (selected) {
    console.log(`Using: ${selected.provider} / ${selected.model}`);
  }
}

function resolveInitT3Pair(choices, requestedProvider, requestedModel) {
  const provider = requestedProvider
    ? String(requestedProvider).trim()
    : null;
  const model = requestedModel ? String(requestedModel).trim() : null;
  if (choices.length) {
    let candidates = choices;
    if (provider) {
      candidates = candidates.filter((choice) => choice.provider === provider);
    }
    if (model) {
      candidates = candidates.filter((choice) => choice.model === model);
    }
    if (!candidates.length) {
      throw new Error(
        `no matching T3 provider/model; available: ${initAvailableChoices(choices) || "(none)"}`,
      );
    }
    const chosen = model
      ? candidates[0]
      : provider
        ? initDefaultWorkerModel(choices, provider) || candidates[0]
        : candidates[0];
    return { provider: chosen.provider, model: chosen.model };
  }
  if (provider && model) return { provider, model };
  throw new Error(
    "No usable T3 worker provider/model found. Foreman/foremanMock are control-plane providers and cannot be worker targets. Start T3, enable and authenticate a worker ACP provider, then run `foreman models`; or pass both --provider and --model explicitly. For a no-T3 trial, use `foreman init --adapter mock`.",
  );
}

function displayPath(cwd, target) {
  const rel = path.relative(cwd, target);
  return rel && !rel.startsWith("..") ? `./${rel}` : target;
}

async function commandInit(flags) {
  const cwd = path.resolve(flags.cwd ? String(flags.cwd) : process.cwd());
  const interactive =
    !flags.yes &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true;
  const rl = interactive
    ? readlinePromises.createInterface({
        input: process.stdin,
        output: process.stdout,
      })
    : null;
  const ask = async (label, fallback) => {
    if (!rl) return fallback;
    const suffix = fallback === "" ? "" : ` [${fallback}]`;
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || fallback;
  };
  const askYesNo = async (label, fallback = false) => {
    if (!rl) return fallback;
    const suffix = fallback ? " [Y/n]" : " [y/N]";
    const answer = (await rl.question(`${label}${suffix}: `))
      .trim()
      .toLowerCase();
    if (!answer) return fallback;
    return answer === "y" || answer === "yes";
  };
  const askList = async (label, items, fallback = null, printItems = true) => {
    if (!items.length) return fallback || "";
    if (!rl || items.length === 1) return fallback || items[0].value;
    if (printItems) {
      console.log(`${label}:`);
      items.forEach((item, index) => {
        console.log(`  ${index + 1}. ${item.label || item.value}`);
      });
    }
    while (true) {
      const suffix = fallback ? ` [${fallback}]` : "";
      const answer = (await rl.question(`选择${suffix}: `)).trim();
      if (!answer) return fallback || items[0].value;
      const index = Number(answer);
      if (Number.isInteger(index) && index >= 1 && index <= items.length) {
        return items[index - 1].value;
      }
      const match = items.find(
        (item) => item.value === answer || item.label === answer,
      );
      if (match) return match.value;
      console.log(`请输入 1-${items.length}，或完整名称。`);
    }
  };

  try {
    const output = flags.register ? resolveConfigPath(cwd).path : initConfigPath(cwd, flags);
    if (flags.register) {
      if (!fs.existsSync(output)) {
        throw new Error(
          `${output} does not exist; run foreman init first`,
        );
      }
      const registerScript = path.resolve(
        __dirname,
        "..",
        "scripts",
        "setup-t3-foreman.mjs",
      );
      if (!fs.existsSync(registerScript)) {
        throw new Error("T3 registration helper is missing from this package");
      }
      const result = spawnSync(process.execPath, [registerScript], {
        cwd,
        stdio: "inherit",
      });
      if (result.status !== 0) {
        throw new Error("T3 provider registration failed");
      }
      console.log("Foreman provider registered; restart T3 to load it");
      return;
    }
    const global = !flags.local;
    const defaultProject = path.resolve(
      cwd,
      String(flags.project || "."),
    );
    const projectPath = path.resolve(
      cwd,
      await ask("Project directory", defaultProject),
    );
    const mode = String(
      flags.demo
        ? "mock"
        : flags.adapter ||
            (await ask("Adapter (t3=real workers, mock=trial)", "t3")),
    ).toLowerCase();
    if (!["mock", "t3"].includes(mode)) {
      throw new Error(`unknown adapter: ${mode}`);
    }
    let provider = null;
    let model = null;
    let leaderMode = "rule";
    let leaderProvider = null;
    let leaderModel = null;
    let leaderEffort = null;
    let selectedWorkerChoice = null;
    if (mode === "t3") {
      const catalog = initT3Catalog();
      const choices = catalog.choices;
      printInitT3Catalog(catalog);
      const defaultChoice = initDefaultT3Choice(choices);
      const providerIds = [...new Set(choices.map((choice) => choice.provider))];
      const providerLabels = new Map(
        catalog.providers.map((item) => [item.id, item.displayName || item.id]),
      );
      let requestedProvider = flags.provider
        ? String(flags.provider).trim()
        : null;
      const requestedModel = flags.model ? String(flags.model).trim() : null;
      if (!requestedProvider && requestedModel) {
        const match = choices.find((choice) => choice.model === requestedModel);
        if (match) requestedProvider = match.provider;
      }
      const providerAnswer =
        requestedProvider ||
        (choices.length
          ? await askList(
              "可用 T3 worker provider",
              providerIds.map((id) => ({
                value: id,
                label: `${providerLabels.get(id) || id} (${id})`,
              })),
              defaultChoice?.provider || providerIds[0],
              false,
            )
          : String(
              await ask(
                "T3 worker provider (未检测到 catalog；输入 provider id)",
                "",
              ),
            ).trim());
      const modelItems = choices
        .filter((choice) => choice.provider === providerAnswer)
        .map((choice) => ({
          value: choice.model,
          label: `${choice.model}${choice.label && choice.label !== choice.model ? ` — ${choice.label}` : ""}`,
        }));
      const defaultWorker =
        initDefaultWorkerModel(choices, providerAnswer) || defaultChoice;
      const modelAnswer =
        requestedModel ||
        (modelItems.length
          ? await askList(
              `provider ${providerAnswer} 的模型`,
              modelItems,
              defaultWorker?.model || modelItems[0].value,
            )
          : String(
              await ask("Worker model (未检测到 model；输入 model slug)", ""),
            ).trim());
      const resolved = resolveInitT3Pair(choices, providerAnswer, modelAnswer);
      provider = resolved.provider;
      model = resolved.model;
      console.log(`Using: ${provider} / ${model}`);
      selectedWorkerChoice = choices.find(
        (choice) => choice.provider === provider && choice.model === model,
      );

      const leaderModes = [
        "rule",
        ...new Set(
          choices.map((choice) => initLeaderModeForProvider(choice.provider)),
        ),
      ];
      leaderMode =
        String(
          flags.leader ||
            (await ask(`Leader (${leaderModes.join("/")})`, "rule")),
        ).trim() || "rule";
      if (!["rule", "dim", "dima", "codex", "claude", "t3"].includes(leaderMode)) {
        throw new Error(`unknown leader: ${leaderMode}`);
      }
      if (leaderMode !== "rule") {
        leaderProvider =
          String(
            flags["leader-provider"] ||
              initProviderForLeaderMode(leaderMode) ||
              (leaderMode === "t3" ? provider : "") ||
              "",
          ).trim() || null;
        if (!leaderProvider) {
          throw new Error(
            `--leader ${leaderMode} requires --leader-provider when no standard provider is available`,
          );
        }
        const providerModels = choices.filter(
          (choice) => choice.provider === leaderProvider,
        );
        if (choices.length && !providerModels.length) {
          throw new Error(
            `leader provider ${leaderProvider} is not available in T3; available: ${initAvailableChoices(choices) || "(none)"}`,
          );
        }
        const defaultLeader = initDefaultLeaderModel(
          choices,
          leaderProvider,
          leaderMode,
        );
        leaderModel =
          String(
            flags["leader-model"] ||
              (await ask("Leader model", defaultLeader?.model || "")),
          ).trim() || null;
        if (!leaderModel) {
          throw new Error(
            "a leader model is required; pass --leader-model or use --leader rule",
          );
        }
        if (
          choices.length &&
          !providerModels.some((choice) => choice.model === leaderModel)
        ) {
          throw new Error(
            `leader model ${leaderModel} is not available for provider ${leaderProvider}; available: ${providerModels.map((choice) => choice.model).join(", ") || "(none)"}`,
          );
        }
        leaderEffort =
          String(
            flags["leader-effort"] ||
              (await ask("Leader effort (auto|none|high|max)", "high")),
          ).trim() || null;
        const selectedLeaderChoice = choices.find(
          (choice) =>
            choice.provider === leaderProvider &&
            choice.model === leaderModel,
        );
        if (selectedLeaderChoice) {
          leaderEffort = initEffortForChoice(
            selectedLeaderChoice,
            leaderEffort || "auto",
          );
        }
      }
    }
    const dataDir = path.resolve(
      cwd,
      String(
        flags["data-dir"] ||
          (await ask(
            "Data directory",
            global ? path.join(os.homedir(), ".foreman") : ".foreman",
          )),
      ),
    );
    const port = Number(
      flags.port || (await ask("Dashboard port", "3777")),
    );
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(`invalid port: ${port}`);
    }
    if (fs.existsSync(output) && !flags.force) {
      throw new Error(
        `${output} already exists; re-run with --force to overwrite`,
      );
    }

    // Setup can only prove the worker model the user selected. Do not invent
    // strong/coding slugs for a provider: a renamed or unadvertised model would
    // create an invalid config that only fails at thread start. Users can add
    // per-tier routes later after inspecting the T3 catalog.
    const modelFast = mode === "t3" ? model : null;
    const modelStrong = mode === "t3" ? model : null;
    const modelCoding = mode === "t3" ? model : null;
    const config = {
      dataDir: global ? dataDir : displayPath(cwd, dataDir),
      adapter: mode,
      executionMode: String(flags.execution || "local"),
      projectPath: global ? projectPath : displayPath(cwd, projectPath),
      t3Project: mode === "t3"
        ? global
          ? projectPath
          : displayPath(cwd, projectPath)
        : null,
      t3Provider: mode === "t3" ? provider : null,
      t3Model: mode === "t3" ? model : null,
      modelFast,
      modelStrong,
      modelCoding,
      forceModel: flags["force-model"] ? String(flags["force-model"]).trim() : null,
      forceProvider: flags["force-provider"] ? String(flags["force-provider"]).trim() : null,
      workerModelRoutes: null,
      modelTiers:
        mode === "t3" && selectedWorkerChoice
          ? {
              light: {
                provider,
                model,
                effort: initEffortForChoice(selectedWorkerChoice, "none"),
              },
              standard: {
                provider,
                model,
                effort: initEffortForChoice(selectedWorkerChoice, "auto"),
              },
              deep: {
                provider,
                model,
                effort: initEffortForChoice(selectedWorkerChoice, "max"),
              },
              coding: {
                provider,
                model,
                effort: initEffortForChoice(selectedWorkerChoice, "max"),
              },
            }
          : null,
      t3ReasoningOption: mode === "t3" ? (provider === "dim" ? "thought_level" : "effort") : null,
      t3Worktree: true,
      workspaceMode: "auto",
      workspaceBase: "HEAD",
      notifyDetail: "compact",
      concurrency: Number(flags.concurrency || 2),
      leaderMode,
      leaderProvider,
      leaderModel,
      leaderEffort,
      leaderTickMs: 3000,
      reviewMode: "auto",
      reviewProvider: null,
      reviewModel: null,
      reviewEffort: null,
      port,
      allowedProjectRoots: global
        ? [projectPath]
        : [
            ...new Set([
              displayPath(cwd, cwd),
              displayPath(cwd, projectPath),
            ]),
          ],
      goal: "Dispatch pending work reliably and report exactly what is running, queued, blocked, and done.",
    };
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(output, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
    });
    console.log(`wrote ${output}`);
    console.log(`  adapter   ${mode}`);
    console.log(`  project   ${projectPath}`);
    console.log(`  data      ${dataDir}`);
    console.log(
      `  leader    ${leaderMode}${leaderModel ? ` / ${leaderModel}` : ""}${leaderEffort ? ` / effort ${leaderEffort}` : ""}`,
    );
    if (mode === "t3") {
      console.log(`  provider  ${provider}`);
      console.log(`  model     ${model}`);
      const registerScript = path.resolve(__dirname, "..", "scripts", "setup-t3-foreman.mjs");
      const register =
        !flags["no-register"] &&
        (flags.register || !rl || (await askYesNo("Register the Foreman provider in T3 now?", true)));
      if (register && fs.existsSync(registerScript)) {
        const result = spawnSync(process.execPath, [registerScript], {
          cwd,
          stdio: "inherit",
        });
        if (result.status !== 0) {
          throw new Error("T3 provider registration failed; config was written. Retry after fixing T3 settings.");
        }
        console.log("  register  Foreman provider registered; restart T3 to load it");
      } else if (!flags["no-register"]) {
        console.log("  next      provider not registered; run foreman init --register (or npm run t3:register-foreman), then restart T3");
      }
    }
    if (mode === "mock") {
      console.log("");
      console.log("Trial mode needs no model. Run:");
      console.log("  foreman demo --duration 20");
      console.log("  foreman up");
    }
    console.log("");
    console.log("Next:");
    console.log("  1. foreman doctor");
    console.log("  2. foreman up");
    if (mode === "t3") {
      console.log('  3. foreman master create --title "Foreman"');
      console.log("  4. open the printed T3 thread and ask for a task");
    } else {
      console.log('  3. foreman add "hello" --brief "reply OK" --adapter mock');
    }
  } finally {
    rl?.close();
  }
}

async function commandAdd(flags, positional) {
  const title = positional.join(" ").trim();
  if (!title) {
    console.error("usage: foreman add <title> [--brief text] [--priority 50] [--adapter mock|t3] [--project name|path] [--category light|standard|deep|coding] [--model slug] [--effort auto|none|high|max] [--review|--no-review] [--accept text] [--workspace auto|always|never] [--idempotency-key key] [--done-token DONE] [--artifact path] [--artifact-contains text] [--require-diff]");
    process.exitCode = 2;
    return;
  }
  if (flags.review && flags["no-review"]) {
    throw new Error("use either --review or --no-review, not both");
  }
  const workspaceMode = flags.workspace
    ? String(flags.workspace)
    : flags["no-worktree"]
      ? "never"
      : flags.worktree
        ? "always"
        : null;
  if (workspaceMode && !["auto", "always", "never"].includes(workspaceMode)) {
    throw new Error("--workspace must be auto, always, or never");
  }
  const { config, db } = open(overridesFromFlags(flags));
  const projectFlag = flags.project ? String(flags.project) : null;
  const byName = projectFlag && getProject(db, projectFlag) ? projectFlag : null;
  const resolved = resolveTaskProject(db, config, {
    project: byName,
    projectPath: byName ? null : projectFlag,
  });
  const projectPath = resolved.projectPath;
  const adapter = String(flags.adapter || resolved.adapter || config.adapter);
  createAdapter(adapter, config); // fail fast on an unknown adapter
  const brief = String(flags.brief || title);
  const routes = mergeModelRoutes(config.workerModelRoutes);
  const plan = planTaskModel(config, {
    title,
    brief,
    adapter,
    provider: flags.provider,
    category: flags.category,
    model: flags.model,
    effort: flags.effort || flags["thought-level"] || flags.thinking,
    routes,
    modelOverride: Boolean(flags.model),
  });
  let targetPlan = resolveTargetPlan(
    config,
    {
      provider:
        config.forceProvider ||
        plan.provider ||
        flags.provider ||
        null,
      model: plan.model,
      effort: plan.effort,
    },
    {
      source: plan.source,
      preferredProviders: [
        config.forceProvider,
        plan.provider,
        flags.provider,
        config.t3Provider,
      ],
    },
  );
  if (
    !targetPlan.validation.ok &&
    !flags.effort &&
    !flags.model &&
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
          flags.provider,
          config.t3Provider,
        ],
      },
    );
    if (fallback.validation.ok) targetPlan = fallback;
  }
  const provider = assertT3ProviderId(targetPlan.provider);
  if (adapter === "t3" && plan.model && !targetPlan.validation.ok) {
    throw new Error(targetPlan.validation.errors.join("; "));
  }
  const task = addTask(db, {
    title,
    brief,
    priority: Number(flags.priority) || 50,
    adapter,
    projectPath,
    projectKey: resolved.projectKey,
    projectId: resolved.project?.id ?? null,
    idempotencyKey: flags["idempotency-key"] || null,
    permissionMode: flags.permission || null,
    provider,
    model: targetPlan.model || plan.model,
    effort: targetPlan.effort || plan.effort,
    target: targetPlan,
    category: plan.tier,
    workspaceMode,
    maxAttempts: Number(flags["max-attempts"]) || config.maxAttempts,
    completionToken: flags["done-token"]
      ? String(flags["done-token"]).trim()
      : null,
    artifactPath: validateArtifactPath(
      projectPath,
      flags.artifact ? String(flags.artifact).trim() : null,
    ),
    artifactContains: flags["artifact-contains"]
      ? String(flags["artifact-contains"])
      : null,
    requireDiff: Boolean(flags["require-diff"]),
    acceptance: flags.accept ? String(flags.accept) : null,
    reviewMode: reviewModeForRequest({
      review: flags.review,
      noReview: flags["no-review"],
    }),
  });
  printTask(task);
  close(db);
}

async function commandModels(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  try {
    const catalog = modelCatalog(config);
    const leaderOptions = leaderProviderSummary(config);
    const masterThreadId = getMeta(db, "master_thread_id");
    const workerRoutes = mergeModelRoutes(
      config.workerModelRoutes,
      getWorkerModelRoutes(db, null),
      getWorkerModelRoutes(db, masterThreadId),
    );
    const payload = {
      leader: {
        mode: config.leaderMode,
        provider: config.leaderProvider || leaderOptions.default.provider,
        model: config.leaderModel || leaderOptions.default.model,
        effort: config.leaderEffort || null,
        default: leaderOptions.default,
        choices: leaderOptions.choices,
      },
      provider: config.t3Provider || null,
      reasoningOption: config.t3ReasoningOption || null,
      reasoningOptions: Object.fromEntries(
        leaderOptions.choices
          .filter((choice) => choice.reasoning?.id)
          .map((choice) => [
            `${choice.provider}::${choice.model}`,
            choice.reasoning.id,
          ]),
      ),
      forceProvider: config.forceProvider || null,
      forceModel: config.forceModel || null,
      workerRoutes,
      tierTargets: modelTierTargets(config),
      catalog: modelCatalogSnapshot(config),
      fast: catalog.fast,
      strong: catalog.strong,
      coding: catalog.coding,
      note: "Explicit config; upstream T3 model changes require a config update and restart.",
    };
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(
      `leader            ${payload.leader.mode}${payload.leader.provider && payload.leader.provider !== payload.leader.mode ? ` / ${payload.leader.provider}` : ""}${payload.leader.model ? ` / ${payload.leader.model}` : ""}${payload.leader.effort ? ` / effort ${payload.leader.effort}` : ""}`,
    );
    console.log(`leader choices    ${payload.leader.choices.length}`);
    console.log(`provider          ${payload.provider || "(not set)"}`);
    console.log(`force             ${payload.forceProvider || "-"} / ${payload.forceModel || "-"}`);
    console.log(`worker routes     ${modelRouteText(payload.workerRoutes)}`);
    console.log(
      `catalog           ${payload.catalog.source} · rev ${String(payload.catalog.revision).slice(0, 8)}${payload.catalog.stale ? " · stale" : ""}`,
    );
    console.log(
      `reasoning option  ${payload.reasoningOption || "(catalog-driven when available)"}`,
    );
    console.log(`fast              ${payload.fast || "(provider default)"}`);
    console.log(`strong            ${payload.strong || "(provider default)"}`);
    console.log(`coding            ${payload.coding || "(provider default)"}`);
    console.log("");
    console.log("source: foreman.config.json / environment; not auto-refreshed from T3");
  } finally {
    close(db);
  }
}

async function commandTask(flags, positional) {
  const action = positional[0] || "";
  if (action !== "prune") {
    console.error("usage: foreman task prune --done|--failed|--cancelled|--lost [--older-than 30d] [--yes]");
    process.exitCode = 2;
    return;
  }

  const statuses = [];
  for (const status of ["done", "failed", "cancelled", "lost"]) {
    if (flags[status]) statuses.push(status);
  }
  if (flags.status) {
    statuses.push(
      ...String(flags.status)
        .split(",")
        .map((status) => status.trim())
        .filter(Boolean),
    );
  }
  if (statuses.length === 0) {
    console.error("refusing to prune without an explicit terminal status (--done, --failed, --cancelled, or --lost)");
    process.exitCode = 2;
    return;
  }
  const olderThanMs = parseAgeMs(flags["older-than"], "30d");
  const apply = Boolean(flags.yes);

  const { config, db } = open(overridesFromFlags(flags));
  try {
    const result = pruneTasks(db, {
      statuses,
      olderThanMs,
      apply,
    });
    console.log(
      `cutoff: ${new Date(result.cutoff).toISOString()} (older than ${flags["older-than"] || "30d"})`,
    );
    if (result.candidates.length === 0) {
      console.log("no matching tasks");
      return;
    }
    for (const task of result.candidates) {
      console.log(
        `- ${task.id}  ${task.status.padEnd(9)}  ${new Date(task.prune_at).toISOString()}  ${task.title}`,
      );
    }
    if (!apply) {
      console.log(
        `dry-run: ${result.candidates.length} task(s) would be deleted; rerun with --yes`,
      );
      return;
    }
    console.log(
      `deleted ${result.deleted} task(s), ${result.events} event(s), ${result.inbox} inbox item(s) from ${config.dbPath}`,
    );
  } finally {
    close(db);
  }
}

async function commandStatus(flags) {
  const { config, db } = open({
    ...overridesFromFlags(flags),
    requireConfig: true,
  });
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          config: publicConfig(config),
          projects: listProjectSummaries(db, config),
          counts: counts(db),
          tasks: dashboardTasks(db, { terminalLimit: 200 }),
          chat: recentChat(db, 20),
        },
        null,
        2,
      ),
    );
    close(db);
    return;
  }
  const pid = readPid(config);
  console.log(
    `foreman  ${pidAlive(pid) ? `running (pid ${pid})` : "not running"}  db=${config.dbPath}`,
  );
  console.log("");
  console.log(buildStateCard(db, config));
  close(db);
}

function printProject(project, config) {
  const summary = projectSummary(project, config);
  console.log(
    `${project.id}  ${project.name.padEnd(16)}  ${summary.path}  ${project.default_adapter || "-"}  ${Number(project.enabled) ? "enabled" : "disabled"}`,
  );
}

async function commandProject(flags, positional) {
  const action = positional[0] || "list";
  const { config, db } = open(overridesFromFlags(flags));
  try {
    if (action === "list") {
      const projects = listProjectSummaries(db, config);
      if (projects.length === 0) {
        console.log("no projects");
      }
      for (const project of projects) {
        console.log(
          `${project.id}  ${project.name.padEnd(16)}  ${project.path}  ${project.adapter || "-"}  ${project.enabled ? "enabled" : "disabled"}`,
        );
      }
      return;
    }

    const name = positional[1];
    if (!name) throw new Error("usage: foreman project add|set|enable|disable <name>");
    if (action === "add") {
      const raw = flags.path || positional[2];
      if (!raw) throw new Error("usage: foreman project add <name> --path <dir> [--adapter mock|t3]");
      const localPath = path.resolve(config.cwd, String(raw));
      if (!fs.existsSync(localPath) || !fs.statSync(localPath).isDirectory()) {
        throw new Error(`project path is not a directory: ${localPath}`);
      }
      if (flags.adapter && !["mock", "t3"].includes(flags.adapter)) {
        throw new Error(`unknown adapter: ${flags.adapter}`);
      }
      const project = addProject(db, {
        name,
        path: localPath,
        adapter: flags.adapter || null,
      });
      printProject(project, config);
      return;
    }

    if (action === "set") {
      const patch = {};
      if (flags.path) {
        const localPath = path.resolve(config.cwd, String(flags.path));
        if (!fs.existsSync(localPath) || !fs.statSync(localPath).isDirectory()) {
          throw new Error(`project path is not a directory: ${localPath}`);
        }
        patch.local_path = localPath;
      }
      if (flags.adapter) {
        if (!["mock", "t3"].includes(flags.adapter)) {
          throw new Error(`unknown adapter: ${flags.adapter}`);
        }
        patch.default_adapter = flags.adapter;
      }
      const project = updateProject(db, name, patch);
      if (!project) throw new Error(`project not found: ${name}`);
      printProject(project, config);
      return;
    }

    if (action === "enable" || action === "disable") {
      const project = updateProject(db, name, { enabled: action === "enable" });
      if (!project) throw new Error(`project not found: ${name}`);
      printProject(project, config);
      return;
    }

    throw new Error(`unknown project action: ${action}`);
  } finally {
    close(db);
  }
}

async function commandAsk(flags, positional) {
  const message = positional.join(" ").trim() || "现在什么情况？";
  const { config, db } = open(overridesFromFlags(flags));
  const adapters = createAdapterRegistry(config);
  const daemon = new Daemon({
    db,
    config,
    adapters,
    logger: makeLogger("[ask]"),
  });
  const leader = new Leader({
    db,
    config,
    daemon,
    logger: makeLogger("[leader]"),
  });
  const result = await leader.turn({ message, trigger: "user" });
  console.log(result.reply);
  if (result.applied?.length) {
    console.log("");
    console.log("actions:", JSON.stringify(result.applied));
  }
  if (result.fallback) {
    console.log(
      `\n(note: ${config.leaderMode} failed, used rule fallback)`,
    );
  }
  close(db);
}

async function commandUp(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  const logger = makeLogger("[foreman]");
  if (config.adapter === "mock") {
    logger.warn(
      `[foreman] ADAPTER=mock: tasks are simulated and do not run real commands or read real repositories.${fs.existsSync(config.configPath) ? "" : " No config found; run foreman init for real T3 work."}`,
    );
  }
  const defaultProject = getProject(db, "default");
  if (defaultProject && defaultProject.default_adapter === "mock") {
    logger.warn(
      "[foreman] default project adapter=mock; tasks for this project are simulated. Run: foreman project set default --adapter t3",
    );
  }
  const adapters = createAdapterRegistry(config);
  if (flags["no-leader-loop"]) config.deliveryReport = false;
  const daemon = new Daemon({ db, config, adapters, logger });
  const leader = new Leader({ db, config, daemon, logger });
  const leaderLoop = new LeaderLoop({
    leader,
    db,
    config,
    logger,
  });

  acquirePid(config);
  let server = null;
  try {
    if (!flags["no-server"]) {
      server = await startServer({
        db,
        config,
        daemon,
        leader,
        logger,
      });
    }

    await daemon.start();
    if (flags["no-leader-loop"]) {
      logger.info("[leader] loop disabled");
    } else {
      leaderLoop.start();
    }
    logger.info(`[foreman] data=${config.dbPath}`);
    logger.info(`[foreman] adapter=${config.adapter} leader=${config.leaderMode}`);
    if (config.executionMode === "worker") {
      logger.info(
        `[foreman] execution=worker; start a worker: foreman worker --control http://127.0.0.1:${config.port}`,
      );
    }
    if (server) {
      for (const url of accessUrls(config)) {
        logger.info(`[foreman] dashboard ${url}`);
      }
      if (config.authToken) {
        logger.info(
          `[foreman] access token: ${config.authTokenPath} (append #token=<token> to the URL once)`,
        );
      }
    }
    logger.info(`[foreman] pid ${process.pid}; Ctrl-C to stop (workers keep running)`);
  } catch (error) {
    if (server) {
      try {
        await server.close();
      } catch {
        // best effort; preserve the startup error
      }
    }
    removePid(config);
    close(db);
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[foreman] ${signal}, shutting down control plane`);
    leaderLoop.stop();
    await daemon.stop();
    if (server) await server.close();
    removePid(config);
    close(db);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
}

async function commandDaemon(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  const logger = makeLogger("[daemon]");
  const adapters = createAdapterRegistry(config);
  // This process has no leader loop to compose a delivery report; keep the
  // complete task receipt in the daemon notification.
  config.deliveryReport = false;
  const daemon = new Daemon({ db, config, adapters, logger });
  acquirePid(config);
  try {
    await daemon.start();
  } catch (error) {
    removePid(config);
    close(db);
    throw error;
  }
  logger.info(`[daemon] data=${config.dbPath} adapter=${config.adapter}`);
  const shutdown = async (signal) => {
    logger.info(`[daemon] ${signal}, stopping loop (workers keep running)`);
    await daemon.stop();
    removePid(config);
    close(db);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function commandMaster(flags, positional = []) {
  const action = positional[0] || "show";
  const { config, db } = open(overridesFromFlags(flags));
  try {
    if (action === "show") {
      const threadId = getMeta(db, "master_thread_id");
      console.log(threadId ? `master thread: ${threadId}` : "master thread: (not set)");
      if (threadId) {
        const fc = getMasterFc(db, threadId);
        if (fc) {
          console.log(
            `FC: ${fc.provider || "-"} / ${fc.model || "-"} / effort ${fc.effort || "auto"}`,
          );
          console.log(`project: ${getMeta(db, `master_project:${threadId}`) || "-"}`);
        }
      }
      return;
    }
    if (action === "set") {
      const threadId = positional[1] || flags.thread;
      if (!threadId) throw new Error("usage: foreman master set <thread-id>");
      setMeta(db, "master_thread_id", String(threadId));
      console.log(`master thread set: ${threadId}`);
      return;
    }
    if (action === "clear") {
      setMeta(db, "master_thread_id", "");
      console.log("master thread cleared");
      return;
    }
    if (action === "test") {
      const result = await notifyMasterAsync(
        db,
        config,
        "🔔 Foreman 通知测试：如果你看到这条，主控线程推送已接通。",
      );
      console.log(
        result.ok
          ? "notification delivered"
          : `notification failed: ${result.error}`,
      );
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (action === "create") {
      const leader =
        flags["leader-provider"] ||
        flags["leader-model"] ||
        flags["leader-effort"]
          ? {
              provider: flags["leader-provider"],
              model: flags["leader-model"],
              effort: flags["leader-effort"],
            }
          : null;
      const result = await createMasterSession({
        db,
        config,
        leader,
        project: flags.project || null,
        title: flags.title || "Foreman 主控",
        message: flags.message || "现在什么情况？",
      });
      console.log(`master thread created: ${result.threadId}`);
      return;
    }
    throw new Error(`unknown master action: ${action}`);
  } finally {
    close(db);
  }
}

function parseWatchDuration(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i);
  if (!match) return fallback;
  const unit = (match[2] || "m").toLowerCase();
  return Math.round(
    Number(match[1]) *
      ({ ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit] || 60000),
  );
}

async function commandWatch(flags, positional = []) {
  const action = positional[0] || "list";
  const { config, db } = open(overridesFromFlags(flags));
  try {
    if (action === "create") {
      const title = positional[1];
      if (!title) throw new Error("usage: foreman watch create <title> --brief text");
      if (!flags.brief) throw new Error("watch create needs --brief");
      const resolved = resolveTaskProject(db, config, {
        project: flags.project,
        projectPath: flags.path || flags["project-path"],
      });
      const intervalMs = Math.max(
        60 * 1000,
        parseWatchDuration(flags.interval, 10 * 60 * 1000),
      );
      const expiresMs = Math.max(
        intervalMs,
        parseWatchDuration(flags.expires, 24 * 60 * 60 * 1000),
      );
      const watch = addWatch(db, {
        title,
        brief: flags.brief,
        acceptance: flags.accept,
        projectId: resolved.project?.id ?? null,
        projectPath: resolved.projectPath,
        projectKey: resolved.projectKey,
        adapter: flags.adapter || resolved.adapter || config.adapter,
        category: flags.category,
        reviewMode: flags.review === true ? "on" : "off",
        intervalMs,
        expiresAt: Date.now() + expiresMs,
        masterThreadId: getMeta(db, "master_thread_id") || null,
      });
      console.log(`watch created: ${watch.id}`);
      console.log(`interval: ${Math.round(watch.interval_ms / 60000)}m`);
      console.log(`expires: ${new Date(watch.expires_at).toISOString()}`);
      return;
    }
    if (action === "list") {
      const rows = listWatches(db, { status: flags.status || null });
      if (!rows.length) {
        console.log("no watches");
        return;
      }
      for (const watch of rows) {
        console.log(
          `${watch.id} ${watch.status} every ${Math.round(watch.interval_ms / 60000)}m next=${watch.next_run_at ? new Date(watch.next_run_at).toISOString() : "-"} ${watch.title}`,
        );
      }
      return;
    }
    if (action === "show") {
      const id = positional[1];
      if (!id) throw new Error("usage: foreman watch show <watch-id>");
      const watch = getWatch(db, id);
      if (!watch) throw new Error(`watch not found: ${id}`);
      console.log(`id: ${watch.id}`);
      console.log(`title: ${watch.title}`);
      console.log(`status: ${watch.status}`);
      console.log(`interval: ${Math.round(watch.interval_ms / 60000)}m`);
      console.log(
        `next: ${watch.next_run_at ? new Date(watch.next_run_at).toISOString() : "-"}`,
      );
      console.log(`expires: ${new Date(watch.expires_at).toISOString()}`);
      console.log(`runs: ${watch.run_count}${watch.max_runs ? `/${watch.max_runs}` : ""}`);
      console.log(`last task: ${watch.last_task_id || "-"}`);
      console.log(`project: ${watch.project_path}`);
      console.log(`brief: ${watch.brief}`);
      return;
    }
    if (action === "update") {
      const id = positional[1];
      if (!id) throw new Error("usage: foreman watch update <watch-id> --interval 20m");
      const watch = getWatch(db, id);
      if (!watch) throw new Error(`watch not found: ${id}`);
      if (watch.status === "stopped") {
        throw new Error(
          `watch ${id} is stopped; create a new watch instead of updating it`,
        );
      }
      const patch = {};
      if (flags.interval !== undefined) {
        const intervalMs = parseWatchDuration(flags.interval);
        if (!intervalMs) throw new Error(`invalid interval: ${flags.interval}`);
        patch.interval_ms = Math.max(60 * 1000, intervalMs);
      }
      if (flags.expires !== undefined) {
        const expiresMs = parseWatchDuration(flags.expires);
        if (!expiresMs) throw new Error(`invalid expires: ${flags.expires}`);
        if (expiresMs < 60 * 1000) throw new Error("expires must be at least 1m");
        patch.expires_at = Date.now() + expiresMs;
        if (patch.expires_at < Date.now() + (patch.interval_ms || watch.interval_ms)) {
          throw new Error("expires must be at least one interval");
        }
      }
      if (flags["max-runs"] !== undefined) {
        const maxRuns = Number(flags["max-runs"]);
        if (!Number.isFinite(maxRuns) || maxRuns < 1) {
          throw new Error("max-runs must be a positive integer");
        }
        if (maxRuns <= Number(watch.run_count)) {
          throw new Error(
            `max-runs must be greater than completed runs (${watch.run_count})`,
          );
        }
        patch.max_runs = Math.max(1, Math.floor(maxRuns));
      }
      if (flags.title !== undefined) {
        const title = String(flags.title).trim();
        if (!title) throw new Error("title cannot be empty");
        patch.title = title;
      }
      if (flags.review === true) patch.review_mode = "on";
      if (flags["no-review"] === true) patch.review_mode = "off";
      if (!Object.keys(patch).length) {
        throw new Error("watch update needs --interval/--expires/--max-runs/--title");
      }
      const nextInterval = patch.interval_ms || watch.interval_ms;
      const nextExpiry = patch.expires_at || watch.expires_at;
      if (nextExpiry < Date.now() + nextInterval) {
        throw new Error("watch expiry must be at least one interval away");
      }
      if (
        watch.status === "active" &&
        watch.next_run_at !== null &&
        patch.interval_ms
      ) {
        patch.next_run_at = Date.now() + patch.interval_ms;
      }
      const updated = updateWatch(db, id, patch);
      console.log(`watch updated: ${updated.id}`);
      console.log(`interval: ${Math.round(updated.interval_ms / 60000)}m`);
      console.log(
        `next: ${updated.next_run_at ? new Date(updated.next_run_at).toISOString() : "-"}`,
      );
      return;
    }
    if (["pause", "resume", "cancel"].includes(action)) {
      const id = positional[1];
      if (!id) throw new Error(`usage: foreman watch ${action} <watch-id>`);
      const watch = getWatch(db, id);
      if (!watch) throw new Error(`watch not found: ${id}`);
      if (action === "pause") {
        if (watch.status === "stopped") {
          throw new Error(`watch ${id} is stopped; create a new watch`);
        }
        cancelQueuedWatchTasks(db, id, "watch paused before tick");
        updateWatch(db, id, { status: "paused", next_run_at: null });
        console.log(`watch paused: ${id}`);
      } else if (action === "resume") {
        if (watch.status === "stopped") {
          throw new Error(`watch ${id} is stopped; create a new watch`);
        }
        if (watch.expires_at <= Date.now()) {
          throw new Error(`watch ${id} is expired; create a new watch`);
        }
        const latest = latestWatchTask(db, id);
        if (
          latest?.status === "blocked" &&
          /cannot confirm the old worker stopped|worker may still be live/i.test(
            latest.error || "",
          )
        ) {
          throw new Error(
            `watch ${id} has a tick whose stop is unconfirmed; stop it in T3 and cancel the task before resuming`,
          );
        }
        if (watchTickInFlight(db, id)) {
          updateWatch(db, id, { status: "active", next_run_at: null });
          console.log(`watch resumed; current tick is still in flight: ${id}`);
        } else if (watch.status === "active" && watch.next_run_at !== null) {
          console.log(`watch already active; next unchanged: ${id}`);
        } else {
          updateWatch(db, id, {
            status: "active",
            next_run_at: Date.now() + Math.max(60000, watch.interval_ms),
          });
          console.log(`watch resumed: ${id}`);
        }
      } else {
        cancelQueuedWatchTasks(db, id, "watch cancelled before tick");
        updateWatch(db, id, { status: "stopped", next_run_at: null });
        console.log(`watch cancelled: ${id}`);
      }
      return;
    }
    throw new Error(
      "usage: foreman watch list|show|create|update|pause|resume|cancel ...",
    );
  } finally {
    close(db);
  }
}

async function commandWorker(flags, positional = []) {
  const action = positional[0];
  if (["enroll", "list", "revoke", "drain", "resume", "service"].includes(action)) {
    return commandWorkerAdmin(flags, positional);
  }
  const config = loadConfig(overridesFromFlags(flags));
  const logger = makeLogger("[worker]");
  const runner = new WorkerRunner({ config, logger });
  await runner.start();
  logger.info(
    `[worker] id=${config.workerId} control=${config.controlUrl} capacity=${config.workerCapacity}`,
  );
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[worker] ${signal}, stopping worker loop`);
    await runner.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
}

function workerTokenPath(config, id) {
  const safe = String(id).replace(/[^a-zA-Z0-9_.-]/g, "-");
  return path.join(config.dataDir, `worker-token-${safe}`);
}

function writeTokenFile(file, token) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
  return file;
}

async function commandWorkerAdmin(flags, positional) {
  const action = positional[0];
  const { config, db } = open(overridesFromFlags(flags));
  try {
    if (action === "list") {
      const workers = workerSnapshot(db);
      if (!workers.length) console.log("no workers");
      for (const worker of workers) {
        console.log(
          `${worker.id}  ${worker.status.padEnd(8)}  ${worker.running}/${worker.capacity}  projects=${(worker.projects || []).join(",") || "-"}  token=${worker.tokenHint || "-"}  last=${worker.last_heartbeat_at ? `${Math.round((Date.now() - worker.last_heartbeat_at) / 1000)}s` : "-"}`,
        );
      }
      return;
    }

    const id =
      positional[1] ||
      (flags["worker-id"] ? String(flags["worker-id"]) : null) ||
      config.workerId;
    if (!id) throw new Error(`usage: foreman worker ${action} <worker-id>`);

    if (action === "enroll") {
      const projects = String(flags["worker-projects"] || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const capacity = Math.max(1, Number(flags["worker-capacity"]) || 1);
      const worker = upsertWorker(db, {
        id,
        name: id,
        capacity,
        projects: projects.length ? projects : null,
        status: "offline",
      });
      const token = crypto.randomBytes(32).toString("base64url");
      setWorkerToken(db, id, {
        hash: hashToken(token),
        hint: token.slice(-6),
      });
      const tokenFile = writeTokenFile(
        flags["token-file"]
          ? path.resolve(config.cwd, String(flags["token-file"]))
          : workerTokenPath(config, id),
        token,
      );
      console.log(`worker ${worker.id} enrolled`);
      console.log(`token: ${token}`);
      console.log(`token file: ${tokenFile}`);
      console.log("store this token now; it is only printed once");
      return;
    }

    if (action === "drain" || action === "resume") {
      const worker = setWorkerStatus(
        db,
        id,
        action === "drain" ? "draining" : "online",
      );
      if (!worker) throw new Error(`worker not found: ${id}`);
      console.log(`worker ${id} ${worker.status}`);
      return;
    }

    if (action === "revoke") {
      const worker = revokeWorkerToken(db, id);
      if (!worker) throw new Error(`worker not found: ${id}`);
      try {
        fs.rmSync(
          flags["token-file"]
            ? path.resolve(config.cwd, String(flags["token-file"]))
            : workerTokenPath(config, id),
          { force: true },
        );
      } catch {
        // best effort
      }
      console.log(`worker ${id} token revoked`);
      return;
    }

    if (action === "service") {
      const worker = workerSnapshot(db).find((item) => item.id === id);
      const safe = id.replace(/[^a-zA-Z0-9_.-]/g, "-");
      const tokenFile = flags["worker-token-file"]
        ? path.resolve(config.cwd, String(flags["worker-token-file"]))
        : workerTokenPath(config, id);
      const node = process.execPath;
      const cli = path.join(__dirname, "cli.mjs");
      const projectMap = Object.entries(config.workerProjectMap || {})
        .map(([key, value]) => `${key}=${value}`)
        .join(",");
      const env = {
        FOREMAN_DATA_DIR: config.dataDir,
        FOREMAN_CONTROL_URL: config.controlUrl,
        FOREMAN_WORKER_ID: id,
        FOREMAN_WORKER_CAPACITY: String(
          worker?.capacity || config.workerCapacity || 1,
        ),
        FOREMAN_WORKER_PROJECTS: (worker?.projects || config.workerProjects || []).join(","),
        FOREMAN_WORKER_PROJECT_MAP: projectMap,
        FOREMAN_WORKER_TOKEN_FILE: tokenFile,
        FOREMAN_WORKER_POLL_MS: String(config.workerPollMs),
        FOREMAN_ADAPTER: config.adapter,
        FOREMAN_T3_BIN: config.t3Bin,
        FOREMAN_T3_PROJECT: config.t3Project,
        FOREMAN_T3_WORKTREE: String(config.t3Worktree),
        FOREMAN_T3_PROVIDER: config.t3Provider || "",
        FOREMAN_T3_MODEL: config.t3Model || "",
        FOREMAN_T3_LEASE_MS: String(config.t3LeaseMs),
        PATH: process.env.PATH || "",
      };
      const envXml = Object.entries(env)
        .filter(([, value]) => value !== "")
        .map(
          ([key, value]) =>
            `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`,
        )
        .join("\n");
      const logPath = path.join(config.dataDir, `worker-${safe}.log`);
      console.log(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.foreman.worker.${xmlEscape(safe)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(node)}</string>
    <string>${xmlEscape(cli)}</string>
    <string>worker</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(config.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>`);
      console.error(
        `# install:\n#   foreman worker service ${id} > ~/Library/LaunchAgents/com.foreman.worker.${safe}.plist\n#   launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.foreman.worker.${safe}.plist 2>/dev/null\n#   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.foreman.worker.${safe}.plist\n#   token file: ${tokenFile}\n#   log: ${logPath}`,
      );
      return;
    }
  } finally {
    close(db);
  }
}

async function waitForSettled(db, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const c = counts(db);
    if (c.running === 0 && c.queued === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function commandDemo(flags) {
  const duration = Number(flags.duration) || 25;
  if (flags["data-dir"] && !flags.yes) {
    console.error("refusing to wipe a custom --data-dir without --yes");
    process.exitCode = 2;
    return;
  }
  const dataDir =
    flags["data-dir"] || path.join(process.cwd(), ".foreman-demo");
  fs.rmSync(dataDir, { recursive: true, force: true });
  const { config, db } = open({
    ...overridesFromFlags(flags),
    dataDir,
    adapter: "mock",
    leaderMode: "rule",
    leaderTickMs: 500,
    tickMs: 300,
    concurrency: Number(flags.concurrency) || 3,
    port: 0,
  });
  const logger = makeLogger("[demo]");
  const adapters = createAdapterRegistry(config);
  const daemon = new Daemon({ db, config, adapters, logger });
  const leader = new Leader({ db, config, daemon, logger });
  const leaderLoop = new LeaderLoop({ leader, db, config, logger });

  const tasks = [
    ["整理登录页的失败用例", "duration=1200ms 把 flaky 用例归类并给出根因"],
    ["修复 CI 的缓存失效", "duration=2200ms 定位缓存 key 变化并修复"],
    ["补一页 API 变更说明", "duration=3200ms 从 diff 生成变更说明"],
  ];
  for (const [title, brief] of tasks) {
    addTask(db, {
      title,
      brief,
      adapter: "mock",
      projectPath: config.projectPath,
      priority: 50,
      maxAttempts: config.maxAttempts,
    });
  }

  await daemon.start();
  leaderLoop.start();
  const settled = await waitForSettled(db, duration * 1000);
  await new Promise((resolve) => setTimeout(resolve, 800));
  leaderLoop.stop();
  await daemon.stop();

  console.log("");
  console.log(buildStateCard(db, config));
  console.log("");
  console.log("— leader 自动汇报 —");
  const chat = recentChat(db, 10);
  const auto = chat.filter((message) => message.role === "leader");
  console.log(auto.length ? auto[auto.length - 1].content : "(no leader briefing)");
  console.log("");
  console.log("— 问 leader：现在什么情况？ —");
  console.log(ruleReply(db, config));

  const c = counts(db);
  console.log("");
  console.log(
    `result: ${settled ? "SETTLED" : "TIMEOUT"} total=${c.total} done=${c.done} failed=${c.failed} running=${c.running} queued=${c.queued}`,
  );
  console.log(`data: ${config.dbPath}`);
  close(db);
  if (!settled) process.exitCode = 1;
}

async function commandDoctor(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  const logger = makeLogger("[doctor]");
  const adapters = createAdapterRegistry(config);
  const checks = [];
  checks.push(["node", process.version, true]);
  checks.push(["node:sqlite", "available", true]);
  checks.push([
    "db schema",
    `${schemaVersion(db)} (expected ${SCHEMA_VERSION})`,
    schemaVersion(db) === SCHEMA_VERSION,
  ]);
  checks.push([
    "t3 bin",
    config.t3Bin,
    config.t3Bin !== "t3" && fs.existsSync(config.t3Bin),
  ]);
  checks.push([
    "claude bin",
    config.claudeBin,
    config.claudeBin !== "claude" && fs.existsSync(config.claudeBin),
  ]);

  const claudeAuth = spawnSync(config.claudeBin, ["auth", "status"], {
    encoding: "utf8",
    timeout: 15000,
  });
  checks.push([
    "claude auth",
    (claudeAuth.stdout || claudeAuth.stderr || "").trim().slice(0, 180) ||
      "no output",
    claudeAuth.status === 0,
  ]);

  checks.push([
    "codex bin",
    config.codexBin,
    config.codexBin !== "codex" && fs.existsSync(config.codexBin),
  ]);
  const codexLogin = spawnSync(config.codexBin, ["login", "status"], {
    encoding: "utf8",
    timeout: 15000,
  });
  checks.push([
    "codex login",
    (codexLogin.stdout || codexLogin.stderr || "").trim().slice(0, 180) ||
      "no output",
    codexLogin.status === 0,
  ]);

  checks.push([
    "dim bin",
    config.dimBin,
    config.dimBin !== "dim" && fs.existsSync(config.dimBin),
  ]);
  checks.push([
    "dima bin",
    config.dimaBin,
    config.dimaBin !== "dima" && fs.existsSync(config.dimaBin),
  ]);
  const dimVersion = spawnSync(config.dimBin, ["version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  checks.push([
    "dim version",
    (dimVersion.stdout || dimVersion.stderr || "").trim().slice(0, 180) ||
      "no output",
    dimVersion.status === 0,
  ]);

  const t3 = adapters.t3;
  let t3Health;
  try {
    t3Health = await t3.health();
  } catch (error) {
    t3Health = { ok: false, detail: error.message };
  }
  checks.push(["t3 server", t3Health.detail, t3Health.ok]);

  const portFree = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(config.port, config.host, () => {
      probe.close(() => resolve(true));
    });
  });
  checks.push([
    "dashboard port",
    `${config.host}:${config.port} ${portFree ? "free" : "in use"}`,
    portFree || pidAlive(readPid(config)),
  ]);

  const tokenFile = fs.existsSync(config.authTokenPath);
  const authReady =
    isLoopbackHost(config.host) ||
    Boolean(config.authToken) ||
    tokenFile ||
    config.allowInsecure;
  checks.push([
    "dashboard auth",
    isLoopbackHost(config.host)
      ? "loopback (token optional)"
      : config.authToken
        ? "token configured"
        : tokenFile
          ? `token file ${config.authTokenPath}`
          : config.allowInsecure
            ? "INSECURE (explicit)"
            : "missing token",
    authReady,
  ]);

  checks.push(["database", config.dbPath, fs.existsSync(config.dbPath)]);
  const leaderOptions = leaderProviderSummary(config);
  const advertised = advertisedModelChoices(config);
  const explicitLeader =
    Boolean(config.leaderProvider && config.leaderModel) ||
    Boolean(config.leaderModel) ||
    Boolean(config.leaderChoices?.length);
  checks.push([
    "FC choices",
    `${advertised.length} advertised${explicitLeader ? ", explicit model configured" : ""} (default ${leaderOptions.default.provider} / ${leaderOptions.default.model})`,
    advertised.length > 0 || explicitLeader,
    config.adapter === "t3" || Boolean(getMeta(db, "master_thread_id")),
  ]);
  const masterThreadId = getMeta(db, "master_thread_id");
  const masterFc = masterThreadId ? getMasterFc(db, masterThreadId) : null;
  const masterFcValidation = masterFc
    ? validateModelTarget(config, masterFc)
    : null;
  checks.push([
    "master FC",
    masterFc
      ? `${masterFc.provider} / ${masterFc.model} / ${masterFc.effort || "auto"}${masterFcValidation.ok ? "" : ` (${masterFcValidation.reason || "invalid"})`}`
      : masterThreadId
        ? "master bound; using config default"
        : "no master bound",
    !masterThreadId || Boolean(masterFc && masterFcValidation.ok),
    Boolean(masterThreadId) && config.adapter === "t3",
  ]);
  checks.push(["goal", config.goal, true]);

  let reconcileResult = null;
  if (flags["reconcile-threads"]) {
    reconcileResult = await reconcileT3Threads(db, {
      adapter: t3,
      apply: Boolean(flags.yes),
    });
    checks.push([
      "thread reconcile",
      `${reconcileResult.checked} checked, ${reconcileResult.missing.length} missing, ${reconcileResult.updated} updated${flags.yes ? "" : " (dry-run)"}`,
      reconcileResult.errors.length === 0,
    ]);
  }

  const needsT3 =
    config.adapter === "t3" ||
    config.leaderMode === "t3" ||
    Boolean(getMeta(db, "master_thread_id"));
  const optionalChecks = new Set();
  if (!needsT3) {
    optionalChecks.add("t3 bin");
    optionalChecks.add("t3 server");
  }
  if (config.leaderMode !== "claude") {
    optionalChecks.add("claude bin");
    optionalChecks.add("claude auth");
  }
  if (config.leaderMode !== "codex") {
    optionalChecks.add("codex bin");
    optionalChecks.add("codex login");
  }
  if (config.leaderMode !== "dim") optionalChecks.add("dim version");
  if (config.leaderMode !== "dim" && config.leaderMode !== "t3") {
    optionalChecks.add("dim bin");
  }
  if (config.leaderMode !== "dima") optionalChecks.add("dima bin");
  for (const check of checks) {
    if (optionalChecks.has(check[0])) check[3] = false;
  }
  let ok = true;
  for (const [, , pass, required = true] of checks) {
    if (!pass && required) ok = false;
  }
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          version: currentVersion(),
          config: publicConfig(config),
          checks: checks.map(([name, detail, pass, required = true]) => ({
            name,
            detail,
            ok: pass,
            required,
          })),
          reconcile: reconcileResult,
        },
        null,
        2,
      ),
    );
    close(db);
    if (!ok) process.exitCode = 1;
    return;
  }
  for (const [name, detail, pass, required = true] of checks) {
    const status = pass ? "OK  " : required ? "FAIL" : "WARN";
    console.log(`${status}  ${name.padEnd(16)} ${detail}`);
  }
  if (reconcileResult) {
    console.log("");
    if (reconcileResult.missing.length === 0) {
      console.log("thread reconcile: no missing T3 threads");
    } else {
      for (const item of reconcileResult.missing) {
        console.log(
          `thread missing: ${item.taskId} (${item.status}) ${item.threadId} ${item.title}`,
        );
      }
      if (!flags.yes) {
        console.log("thread reconcile: dry-run; rerun with --yes to apply");
      } else {
        console.log(
          `thread reconcile: applied ${reconcileResult.updated} task update(s)`,
        );
      }
    }
    for (const error of reconcileResult.errors) {
      console.log(
        `thread reconcile error: ${error.taskId} ${error.threadId} ${error.error}`,
      );
    }
  }
  for (const [name, detail, pass] of checks) {
    if (!pass) ok = false;
    console.log(`${pass ? "OK  " : "FAIL"}  ${name.padEnd(16)} ${detail}`);
  }
  console.log("");
  console.log("config:", JSON.stringify(publicConfig(config), null, 2));
  close(db);
  if (!ok) process.exitCode = 1;
}

async function commandBackup(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target =
      flags.out ||
      path.join(config.dataDir, "backups", `foreman-${stamp}.db`);
    const out = backupDb(db, target);
    console.log(`backup ${out}`);
  } finally {
    close(db);
  }
}

async function commandCompact(flags) {
  const { config, db } = open(overridesFromFlags(flags));
  try {
    const result = compactDb(db, {
      keepEvents: flags["keep-events"],
      keepChat: flags["keep-chat"],
      consumedInboxDays: flags["consumed-days"],
    });
    console.log(
      `compacted ${config.dbPath}: events-${result.events} chat-${result.chat} inbox-${result.inbox}`,
    );
  } finally {
    close(db);
  }
}

async function commandVersion() {
  console.log(`foreman-ops ${currentVersion()}`);
}

async function commandUpdate(flags) {
  const apply = Boolean(flags.apply);
  const { config, db } = open(overridesFromFlags(flags));
  try {
    if (apply && !flags.yes) {
      throw new Error("refusing to apply an update without --yes");
    }
    const update = await checkForUpdate(db, { force: true });
    console.log(`current: ${update.current}`);
    console.log(`latest:  ${update.latest || "(unknown)"}`);
    console.log(`status:  ${updateSummary(update)}`);
    if (update.error) process.exitCode = 1;
    if (!apply || !update.updateAvailable) return;

    const active = counts(db);
    if (active.running || active.queued || active.blocked) {
      throw new Error(
        `refusing to update with active tasks (running=${active.running}, queued=${active.queued}, blocked=${active.blocked}); finish/cancel them first`,
      );
    }
    const packageRoot = path.resolve(__dirname, "..");
    if (fs.existsSync(path.join(packageRoot, ".git"))) {
      throw new Error(
        "this is a source checkout; npm global update does not replace it. Pull the source and restart, or install the npm package and use that binary.",
      );
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = backupDb(
      db,
      path.join(config.dataDir, "backups", `pre-update-${stamp}.db`),
    );
    console.log(`backup:  ${backup}`);

    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const installed = spawnSync(
      npm,
      ["install", "-g", `foreman-ops@${update.latest}`],
      { stdio: "inherit", timeout: 180000 },
    );
    if (installed.status !== 0) {
      throw new Error(`npm install failed with exit code ${installed.status}`);
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const serviceLabel = `gui/${uid}/com.foreman.agent`;
    const service = spawnSync("launchctl", ["print", serviceLabel], {
      stdio: "ignore",
    });
    if (service.status === 0) {
      const restarted = spawnSync("launchctl", ["kickstart", "-k", serviceLabel], {
        stdio: "inherit",
      });
      if (restarted.status !== 0) {
        throw new Error("update installed, but launchd restart failed; start it manually");
      }
      console.log("updated and restarted the launchd service");
    } else {
      console.log(
        "updated; no launchd service is installed. Restart with `foreman up` when ready.",
      );
    }
  } finally {
    close(db);
  }
}

async function commandReset(flags) {
  if (!flags.yes) {
    console.error("refusing to reset without --yes");
    process.exitCode = 2;
    return;
  }
  const { config, db } = open(overridesFromFlags(flags));
  const pid = readPid(config);
  if (pidAlive(pid)) {
    close(db);
    throw new Error(`foreman is running (pid ${pid}); stop it before reset`);
  }
  close(db);
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(config.dbPath + suffix);
    } catch {
      // ignore
    }
  }
  console.log(`removed ${config.dbPath}`);
}

async function commandService(flags) {
  if (process.platform !== "darwin") {
    throw new Error("foreman service currently supports macOS launchd only");
  }
  const { config, db } = open(overridesFromFlags(flags));
  close(db);
  const node = process.execPath;
  const cli = path.join(__dirname, "cli.mjs");
  const env = {
    FOREMAN_DATA_DIR: config.dataDir,
    FOREMAN_PROJECT: config.projectPath,
    FOREMAN_ADAPTER: config.adapter,
    FOREMAN_EXECUTION_MODE: config.executionMode,
    FOREMAN_WORKER_ID: config.workerId,
    FOREMAN_WORKER_CAPACITY: String(config.workerCapacity),
    FOREMAN_CONTROL_URL: config.controlUrl,
    FOREMAN_LEADER: config.leaderMode,
    FOREMAN_CONCURRENCY: String(config.concurrency),
    FOREMAN_T3_BIN: config.t3Bin,
    FOREMAN_T3_PROJECT: config.t3Project,
    FOREMAN_T3_WORKTREE: String(config.t3Worktree),
    FOREMAN_CODEX_BIN: config.codexBin,
    FOREMAN_CODEX_MODEL: config.codexModel,
    FOREMAN_DIM_BIN: config.dimBin,
    FOREMAN_CLAUDE_BIN: config.claudeBin,
    FOREMAN_PORT: String(config.port),
    FOREMAN_HOST: config.host,
    FOREMAN_ALLOWED_ROOTS: config.allowedProjectRoots.join(","),
    FOREMAN_ALLOW_INSECURE: String(config.allowInsecure),
    PATH: process.env.PATH || "",
  };
  if (config.authToken) {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(config.authTokenPath, `${config.authToken}\n`, {
      mode: 0o600,
    });
    try {
      fs.chmodSync(config.authTokenPath, 0o600);
    } catch {
      // best effort
    }
  }
  if (config.leaderModel) env.FOREMAN_LEADER_MODEL = config.leaderModel;
  if (config.t3Provider) env.FOREMAN_T3_PROVIDER = config.t3Provider;
  if (config.t3Model) env.FOREMAN_T3_MODEL = config.t3Model;
  const envXml = Object.entries(env)
    .map(
      ([key, value]) =>
        `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`,
    )
    .join("\n");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.foreman.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(node)}</string>
    <string>${xmlEscape(cli)}</string>
    <string>up</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(config.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(config.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(config.logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`;
  console.log(plist);
  console.error(
    `# install:\n#   foreman service > ~/Library/LaunchAgents/com.foreman.agent.plist\n#   launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.foreman.agent.plist 2>/dev/null\n#   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.foreman.agent.plist\n#   log: ${config.logPath}`,
  );
}

function usage() {
  console.log(`foreman — a durable leader for agent fleets

usage:
  foreman init [--cwd dir] [--local] [--yes] [--project path] [--adapter t3|mock] [--provider id] [--model slug] [--leader rule|dim|dima|codex|claude] [--leader-provider id] [--leader-model slug] [--leader-effort auto|none|high|max] [--force-model slug] [--force-provider id] [--data-dir path] [--port 3777] [--register|--no-register] [--force]
  foreman add <title> --brief "..." [--priority 50] [--adapter mock|t3] [--project name|path]
                [--provider id] [--category light|standard|deep|coding] [--model slug] [--effort auto|none|high|max]
                [--review|--no-review] [--accept text]
                [--idempotency-key key] [--done-token DONE] [--artifact path] [--artifact-contains text] [--require-diff]
  foreman project list
  foreman project add <name> --path <dir> [--adapter mock|t3]
  foreman project set <name> [--path <dir>] [--adapter mock|t3]
  foreman project enable|disable <name>
  foreman up [--cwd dir] [--port 3777] [--host 127.0.0.1] [--token secret] [--allowed-roots .] [--execution local|worker] [--adapter mock|t3] [--leader rule|claude|codex|dim|dima] [--concurrency 3]
  foreman daemon [--host 127.0.0.1] [--token secret] [--allowed-roots .]
  foreman master create [--project path] [--title "Foreman 主控"]
  foreman master show|set <thread-id>|test|clear
  foreman worker [--control http://127.0.0.1:3777] [--worker-id local-1] [--worker-capacity 1] [--worker-projects web,api] [--worker-project-map web=/srv/web] [--worker-token token|--worker-token-file path] [--token dashboard-token]
  foreman worker enroll <id> [--worker-capacity 1] [--worker-projects web,api] [--token-file path]
  foreman worker list
  foreman worker drain|resume <id>
  foreman worker revoke <id>
  foreman worker service <id> [--control http://127.0.0.1:3777] [--worker-token-file path]
  foreman status [--json]
  foreman models [--json]
  foreman ask "现在什么情况？"
  foreman demo [--duration 25]
  foreman doctor
  foreman doctor [--json] [--reconcile-threads] [--yes]
  foreman update [--check]
  foreman update --apply --yes
  foreman version
  foreman backup [--out path]
  foreman compact [--keep-events 20000] [--keep-chat 2000] [--consumed-days 7]
  foreman task prune --done|--failed|--cancelled|--lost [--older-than 30d] [--yes]
  foreman watch list|show|create|update|pause|resume|cancel ...
  foreman reset --yes
  foreman service > ~/Library/LaunchAgents/com.foreman.agent.plist

env:
  FOREMAN_DATA_DIR, FOREMAN_PROJECT, FOREMAN_ADAPTER, FOREMAN_LEADER,
  FOREMAN_CONCURRENCY, FOREMAN_TICK_MS, FOREMAN_LEADER_TICK_MS,
  FOREMAN_LEADER_TIMEOUT_MS, FOREMAN_PROMPT_BUDGET_CHARS,
  FOREMAN_RETRY_DELAY_MS, FOREMAN_LEADER_AUTO_DESTRUCTIVE,
  FOREMAN_REVIEW_MODE, FOREMAN_REVIEW_PROVIDER, FOREMAN_REVIEW_MODEL,
  FOREMAN_REVIEW_EFFORT,
  FOREMAN_CODEX_BIN, FOREMAN_CODEX_MODEL, FOREMAN_DIM_BIN,
  FOREMAN_T3_PROVIDER, FOREMAN_T3_MODEL, FOREMAN_T3_BIN,
  FOREMAN_T3_PROJECT, FOREMAN_PORT, FOREMAN_HOST, FOREMAN_GOAL,
  FOREMAN_TOKEN, FOREMAN_ALLOWED_ROOTS, FOREMAN_ALLOW_INSECURE,
  FOREMAN_EXECUTION_MODE, FOREMAN_WORKER_ID, FOREMAN_WORKER_CAPACITY,
  FOREMAN_WORKER_PROJECTS, FOREMAN_WORKER_PROJECT_MAP, FOREMAN_WORKER_TOKEN,
  FOREMAN_WORKER_TOKEN_FILE, FOREMAN_CONTROL_URL
`);
}

const [command = "up", ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);

try {
  if (flags.help) {
    usage();
  } else switch (command) {
    case "init":
      await commandInit(flags);
      break;
    case "add":
      await commandAdd(flags, positional);
      break;
    case "project":
      await commandProject(flags, positional);
      break;
    case "up":
      await commandUp(flags);
      break;
    case "daemon":
      await commandDaemon(flags);
      break;
    case "master":
      await commandMaster(flags, positional);
      break;
    case "worker":
      await commandWorker(flags, positional);
      break;
    case "status":
      await commandStatus(flags);
      break;
    case "models":
      await commandModels(flags);
      break;
    case "ask":
      await commandAsk(flags, positional);
      break;
    case "demo":
      await commandDemo(flags);
      break;
    case "doctor":
      await commandDoctor(flags);
      break;
    case "update":
      await commandUpdate(flags);
      break;
    case "version":
    case "--version":
    case "-v":
      await commandVersion();
      break;
    case "task":
      await commandTask(flags, positional);
      break;
    case "watch":
      await commandWatch(flags, positional);
      break;
    case "backup":
      await commandBackup(flags);
      break;
    case "compact":
      await commandCompact(flags);
      break;
    case "reset":
      await commandReset(flags);
      break;
    case "service":
      await commandService(flags);
      break;
    case "help":
    case "--help":
    case "-h":
      usage();
      break;
    default:
      console.error(`unknown command: ${command}`);
      usage();
      process.exitCode = 2;
  }
} catch (error) {
  console.error(`foreman: ${error.message}`);
  if (process.env.FOREMAN_DEBUG) console.error(error.stack);
  process.exitCode = 1;
}
