import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn, execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

const DATA_DIR = path.resolve(
  parseArg("--data-dir") ||
  process.env.PLUGIN_DATA ||
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", path.basename(PLUGIN_ROOT))
);

const SIGNALS_DIR = path.join(DATA_DIR, "signals");
fs.mkdirSync(SIGNALS_DIR, { recursive: true });
const HEARTBEATS_DIR = path.join(DATA_DIR, "heartbeats");
fs.mkdirSync(HEARTBEATS_DIR, { recursive: true });
const HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_WAITER_TIMEOUT_SECONDS = 1800;
const MAX_WAITER_TIMEOUT_SECONDS = 86_400;

const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const SETTINGS_LOCK = path.join(DATA_DIR, "settings.lock");
const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
const JOBS_LOCK = path.join(DATA_DIR, "jobs.lock");
const APP_URI = "ui://codex-overseer/monitor.html";
const MAX_HISTORY_JOBS = 50;
const MAX_EVENTS_PER_JOB = 200;
const MAX_EVENTS_PER_TURN = 150;
const MAX_PROMPTS_PER_JOB = 20;
const MAX_TURNS_PER_JOB = 20;
const MAX_DIFF_CHARS = 40_000;
const MAX_STORED_PROMPT_CHARS = 32_000;
const MAX_STORED_RESPONSE_CHARS = 120_000;
const MAX_MODEL_RESPONSE_CHARS = 16_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;

const DEFAULT_SETTINGS = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  sandbox: "workspace-write",
  approvalPolicy: "never",
  maxWaitSeconds: 25,
  waiterTimeoutSeconds: DEFAULT_WAITER_TIMEOUT_SECONDS,
  waiterStallSeconds: 0,
  revision: 0,
};

const EFFORT_SCHEMA = z.string().trim().regex(/^[a-z0-9_-]{1,32}$/);
const REQUIRED_SESSION_ID = z.string().refine((value) => Boolean(value.trim()), "session_id is required");
const SESSION_ID_SCHEMA = REQUIRED_SESSION_ID.optional();
const AGENT_NAME = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const VALID_STATUSES = new Set(["running", "completed", "failed", "aborted"]);
const SANDBOX_RANK = {
  "read-only": 0,
  "workspace-write": 1,
  "danger-full-access": 2,
};
const TURN_EVENT_METHODS = new Set([
  "item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/summaryTextDelta",
  "turn/diff/updated", "turn/completed", "error",
]);

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // Ignore corrupt state file
  }
  return fallback;
}

function saveJson(filePath, value) {
  const tmp = `${filePath}.${INSTANCE_ID}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function sanitizeSettings(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : DEFAULT_SETTINGS.model;
  const effortRes = EFFORT_SCHEMA.safeParse(obj.reasoningEffort);
  const sandboxRes = SANDBOX_ENUM.safeParse(obj.sandbox);
  const maxWait =
    typeof obj.maxWaitSeconds === "number" && obj.maxWaitSeconds >= 5 && obj.maxWaitSeconds <= 50
      ? obj.maxWaitSeconds
      : DEFAULT_SETTINGS.maxWaitSeconds;
  const waiterTimeoutSeconds =
    Number.isSafeInteger(obj.waiterTimeoutSeconds) &&
    (obj.waiterTimeoutSeconds === 0 ||
      (obj.waiterTimeoutSeconds >= 60 && obj.waiterTimeoutSeconds <= MAX_WAITER_TIMEOUT_SECONDS))
      ? obj.waiterTimeoutSeconds
      : DEFAULT_SETTINGS.waiterTimeoutSeconds;
  const waiterStallSeconds =
    Number.isSafeInteger(obj.waiterStallSeconds) &&
    (obj.waiterStallSeconds === 0 ||
      (obj.waiterStallSeconds >= 60 && obj.waiterStallSeconds <= MAX_WAITER_TIMEOUT_SECONDS))
      ? obj.waiterStallSeconds
      : DEFAULT_SETTINGS.waiterStallSeconds;
  return {
    model,
    reasoningEffort: effortRes.success ? effortRes.data : DEFAULT_SETTINGS.reasoningEffort,
    sandbox: sandboxRes.success ? sandboxRes.data : DEFAULT_SETTINGS.sandbox,
    approvalPolicy: "never", // Only non-interactive mode supported until approval UI exists
    maxWaitSeconds: maxWait,
    waiterTimeoutSeconds,
    waiterStallSeconds,
    revision: Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 0,
  };
}

function isWhipCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function retainJobEvents(events, turns, whipCount) {
  const retainedRounds = new Set(turns.map((turn) => turn.whipCount));
  retainedRounds.add(whipCount);
  const counts = new Map();
  const retained = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event || typeof event !== "object") continue;
    const round = isWhipCount(event.whipCount) ? event.whipCount : undefined;
    if (round !== undefined && !retainedRounds.has(round)) continue;
    const count = counts.get(round) ?? 0;
    const limit = round === undefined ? MAX_EVENTS_PER_JOB : MAX_EVENTS_PER_TURN;
    if (count >= limit) continue;
    retained.push(event);
    counts.set(round, count + 1);
  }
  return retained.reverse();
}

function sanitizeDiff(raw) {
  return {
    diffStat: boundedText(raw.diffStat, MAX_DIFF_CHARS),
    diffText: boundedText(raw.diffText, MAX_DIFF_CHARS),
    changedFiles: Array.isArray(raw.changedFiles)
      ? raw.changedFiles.filter((file) => typeof file?.path === "string" && typeof file.status === "string")
          .slice(0, 80).map(({ path, status, fileUri }) => ({
            path: path.slice(0, 4096),
            status: status.slice(0, 8),
            fileUri: typeof fileUri === "string" ? fileUri.slice(0, 16_384) : undefined,
          }))
      : [],
  };
}

function sanitizeJob(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.jobId !== "string") return null;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "failed";
  const whipCount = isWhipCount(raw.whipCount) ? raw.whipCount : 0;
  const prompts = Array.isArray(raw.prompts)
    ? raw.prompts
        .filter((prompt) => prompt && isWhipCount(prompt.whipCount) &&
          typeof prompt.text === "string" && typeof prompt.ts === "string" && prompt.ts.length <= 32 &&
          Number.isFinite(Date.parse(prompt.ts)))
        .slice(-MAX_PROMPTS_PER_JOB)
        .map(({ whipCount, text, ts }) => ({ whipCount, text: text.slice(0, MAX_STORED_PROMPT_CHARS), ts }))
    : [];
  const turns = Array.isArray(raw.turns)
    ? raw.turns.filter((turn) => isWhipCount(turn?.whipCount) && VALID_STATUSES.has(turn.status))
        .slice(-MAX_TURNS_PER_JOB).map((turn) => ({
          whipCount: turn.whipCount,
          startedAt: boundedText(turn.startedAt, 32) || boundedText(raw.startedAt, 32) || new Date().toISOString(),
          finishedAt: boundedText(turn.finishedAt, 32) || undefined,
          status: turn.status,
          response: boundedText(turn.response, MAX_STORED_RESPONSE_CHARS),
          error: boundedText(turn.error, 1200) || undefined,
          ...sanitizeDiff(turn),
        }))
    : [];
  const events = Array.isArray(raw.events)
    ? retainJobEvents(raw.events, turns, whipCount).map((e) => ({
        ts: typeof e.ts === "string" ? e.ts : new Date().toISOString(),
        type: typeof e.type === "string" ? e.type : "log",
        text: boundedText(e.text, 1200),
        ...(isWhipCount(e.whipCount) ? { whipCount: e.whipCount } : {}),
      }))
    : [];
  return {
    jobId: raw.jobId,
    sessionId: typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId : undefined,
    agentName: AGENT_NAME.safeParse(raw.agentName).data ?? defaultAgentName(raw.jobId),
    developerInstructions: typeof raw.developerInstructions === "string" ? raw.developerInstructions : undefined,
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    originRepoRoot: typeof raw.originRepoRoot === "string" ? raw.originRepoRoot : undefined,
    worktreeBase: typeof raw.worktreeBase === "string" ? raw.worktreeBase : undefined,
    worktreePreparing: raw.worktreePreparing === true,
    worktreeCleanupOwner: typeof raw.worktreeCleanupOwner === "string" ? raw.worktreeCleanupOwner : undefined,
    ownerInstanceId: typeof raw.ownerInstanceId === "string" ? raw.ownerInstanceId : undefined,
    threadId: typeof raw.threadId === "string" ? raw.threadId : undefined,
    activeTurnId: undefined,
    title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "Codex 任务",
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
    status,
    whipCount,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_SETTINGS.model,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort,
    sandbox: Object.hasOwn(SANDBOX_RANK, raw.sandbox) ? raw.sandbox : "workspace-write",
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    events,
    prompts,
    turns,
    lastResponse: boundedText(raw.lastResponse, MAX_STORED_RESPONSE_CHARS),
    error: boundedText(raw.error, 1200) || undefined,
    ...sanitizeDiff(raw),
  };
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function ownerPid(instanceId) {
  return Number(instanceId?.match(/^inst_(\d+)_/)?.[1]) || 0;
}

function isLiveForeignJob(job) {
  return job.ownerInstanceId !== INSTANCE_ID && isPidAlive(ownerPid(job.ownerInstanceId));
}

let settings = sanitizeSettings(loadJson(SETTINGS_FILE, {}));
/** @type {Array<any>} */
let jobs = [];
/** @type {Map<string, any>} */
const activeJobs = new Map();
/** @type {Map<string, number>} */
const jobHeartbeatMs = new Map();
let availableModels = [];
let rateLimits = { primary: null, secondary: null, error: null };

function parseRateWindow(window) {
  if (!Number.isFinite(window?.usedPercent)) return null;
  const { usedPercent, resetsAt, windowDurationMins } = window;
  return {
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, Math.round(100 - usedPercent))),
    windowDurationMins,
    resetsAt: Number.isFinite(resetsAt) && resetsAt > 0
      ? resetsAt * (resetsAt < 1e12 ? 1000 : 1) : null,
  };
}

function updateRateLimits(data, error) {
  const primary = parseRateWindow(data?.primary);
  const secondary = parseRateWindow(data?.secondary);
  rateLimits = { primary, secondary, error: error || (primary || secondary ? null : "暂无额度数据") };
}

function refreshSettings() {
  settings = sanitizeSettings(loadJson(SETTINGS_FILE, settings));
  return settings;
}

function loadSettingsStrict() {
  try {
    return sanitizeSettings(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return sanitizeSettings({});
    throw error;
  }
}

function persistSettings(nextSettings) {
  saveJson(SETTINGS_FILE, nextSettings);
  settings = nextSettings;
}

function updateSettingsLocked(mutator) {
  return withFileLock(SETTINGS_LOCK, () => {
    const next = loadSettingsStrict();
    mutator(next);
    if (next.revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached");
    next.revision = (next.revision || 0) + 1;
    persistSettings(next);
    return next;
  });
}

function refreshJobs() {
  const records = loadJson(JOBS_FILE, []);
  jobs = (Array.isArray(records) ? records : []).map(sanitizeJob).filter(Boolean).map((job) => {
    return job.ownerInstanceId === INSTANCE_ID ? activeJobs.get(job.jobId) || job : job;
  });
}

function withFileLock(lockPath, update) {
  // Publish the owner and acquire the lock in one filesystem operation.
  const candidate = `${lockPath}.${INSTANCE_ID}`;
  fs.writeFileSync(candidate, INSTANCE_ID);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  try {
    while (true) {
      try {
        fs.linkSync(candidate, lockPath);
        break;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const owner = loadLockOwner(lockPath);
        if (owner && !isPidAlive(ownerPid(owner))) {
          reclaimLock(lockPath, candidate, owner, `${lockPath}.${owner}.reclaim`);
        }
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring ${path.basename(lockPath)}`);
        Atomics.wait(wait, 0, 0, 15);
      }
    }
    try {
      return update();
    } finally {
      fs.rmSync(lockPath);
    }
  } finally {
    fs.rmSync(candidate);
  }
}

function loadLockOwner(lockPath) {
  try {
    const owner = fs.readFileSync(lockPath, "utf8");
    return /^inst_\d+_[a-f0-9]+$/.test(owner) ? owner : undefined;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  }
}

function loadStaleReclaimOwner(reclaimPath) {
  let owner;
  try {
    owner = loadLockOwner(reclaimPath);
  } catch {
    // Use the age threshold for unreadable claims as well as legacy empty claims.
  }
  if (owner) return isPidAlive(ownerPid(owner)) ? undefined : owner;
  const stat = fs.statSync(reclaimPath, { throwIfNoEntry: false });
  if (stat && Date.now() - stat.mtimeMs >= 2000) {
    return `unreadable:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`;
  }
}

function reclaimLock(lockPath, candidate, owner, reclaimPath, readOwner = loadLockOwner) {
  try {
    fs.linkSync(candidate, reclaimPath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const staleOwner = loadStaleReclaimOwner(reclaimPath);
    if (staleOwner) {
      // Serialize removal of an abandoned claim too, so a contender cannot remove its replacement.
      const key = crypto.createHash("sha256")
        .update(path.basename(reclaimPath)).update("\0").update(staleOwner).digest("hex");
      const recoveryPath = path.join(path.dirname(reclaimPath), `${key}.reclaim`);
      reclaimLock(reclaimPath, candidate, staleOwner, recoveryPath, loadStaleReclaimOwner);
    }
    return;
  }
  try {
    if (readOwner(lockPath) === owner) fs.rmSync(lockPath, { force: true });
  } finally {
    if (loadLockOwner(reclaimPath) === INSTANCE_ID) fs.rmSync(reclaimPath, { force: true });
  }
}

function signalName(job) {
  return /^[a-zA-Z0-9_-]+$/.test(job.jobId) && Number.isSafeInteger(job.whipCount)
    ? `${job.jobId}.w${job.whipCount}.json`
    : null;
}

function writeJobHeartbeat(job, force = false) {
  if (!job || job.status !== "running") return;
  const name = signalName(job);
  if (!name) return;
  const nowMs = Date.now();
  const prevMs = jobHeartbeatMs.get(name) || 0;
  if (!force && nowMs - prevMs < HEARTBEAT_INTERVAL_MS) return;
  jobHeartbeatMs.set(name, nowMs);
  try {
    const lastEvent = job.events[job.events.length - 1];
    saveJson(path.join(HEARTBEATS_DIR, name), {
      jobId: job.jobId,
      whipCount: job.whipCount,
      ownerInstanceId: job.ownerInstanceId ?? INSTANCE_ID,
      pid: process.pid,
      updatedAt: job.updatedAt || new Date(nowMs).toISOString(),
      eventCount: job.events.length,
      lastEventType: lastEvent?.type ?? null,
    });
  } catch {
    // Heartbeat writes are best-effort and must never disrupt a running job.
  }
}

function removeJobHeartbeat(job) {
  const name = signalName(job);
  if (!name) return;
  jobHeartbeatMs.delete(name);
  try {
    fs.rmSync(path.join(HEARTBEATS_DIR, name), { force: true });
  } catch {
    // Best-effort cleanup
  }
}

function writeCompletionSignal(job) {
  const name = signalName(job);
  if (!name) return;
  saveJson(path.join(SIGNALS_DIR, name), {
    jobId: job.jobId,
    whipCount: job.whipCount,
    status: job.status,
    threadId: job.threadId ?? null,
    finishedAt: job.finishedAt,
    error: job.error?.slice(0, 1200) ?? null,
    diffStat: job.diffStat.slice(0, 4000),
    eventCount: job.events.length,
  });
}

function updateJobs(change, { prune = true } = {}) {
  return withFileLock(JOBS_LOCK, () => {
    refreshJobs();
    const previousIds = new Set(jobs.map((j) => j.jobId));
    const signals = change();
    if (!signals) return;
    if (prune) {
      const finishing = new Set(signals);
      let terminalCount = 0;
      jobs = jobs.filter((j) => j.status === "running" || j.worktreePath || isLiveForeignJob(j) ||
        terminalCount++ < MAX_HISTORY_JOBS || finishing.has(j));
    }
    saveJson(JOBS_FILE, jobs);
    for (const job of jobs) previousIds.delete(job.jobId);
    if (previousIds.size > 0) {
      for (const dir of [SIGNALS_DIR, HEARTBEATS_DIR]) {
        for (const file of fs.readdirSync(dir)) {
          const match = /^([\w-]+)\.w\d+\.json$/.exec(file);
          if (match && previousIds.has(match[1])) {
            fs.rmSync(path.join(dir, file), { force: true });
            if (dir === HEARTBEATS_DIR) jobHeartbeatMs.delete(file);
          }
        }
      }
    }
    for (const job of signals) {
      writeCompletionSignal(job);
      removeJobHeartbeat(job);
    }
  });
}

function persistJob(job, signal = false) {
  updateJobs(() => {
    const index = jobs.findIndex((j) => j.jobId === job.jobId);
    if (index < 0) {
      if (job.status !== "running") return;
      jobs.unshift(job);
    } else if (jobs[index].ownerInstanceId !== job.ownerInstanceId || jobs[index].whipCount !== job.whipCount) {
      return;
    } else if (signal) {
      jobs.splice(index, 1);
      jobs.unshift(job);
    } else {
      jobs[index] = job;
    }
    return signal ? [job] : [];
  });
}

function findJob(jobId, sessionId) {
  refreshJobs();
  return findScopedJob(jobId, sessionId);
}

function findScopedJob(jobId, sessionId) {
  return jobs.find((j) => j.jobId === jobId && (!sessionId || j.sessionId === sessionId));
}

function jobNotFound(jobId) {
  return { isError: true, content: [{ type: "text", text: `未找到任务 job_id=${jobId}` }] };
}

function findJobByThreadTurn(threadId, turnId) {
  // Exact match when turnId is supplied; never fall back to a different active turn on the same thread
  if (turnId) {
    for (const j of activeJobs.values()) {
      if (j.activeTurnId === turnId && (!threadId || j.threadId === threadId)) return j;
    }
    return null;
  }
  if (threadId) {
    for (const j of activeJobs.values()) {
      if (j.threadId === threadId && j.activeTurnId) return j;
    }
  }
  return null;
}

function startJobTurn(whipCount, startedAt) {
  return { whipCount, startedAt, status: "running", response: "", diffStat: "", diffText: "", changedFiles: [] };
}

function appendJobTurn(job, turn) {
  job.turns = [...job.turns, turn].slice(-MAX_TURNS_PER_JOB);
  if (job.turns.length === MAX_TURNS_PER_JOB) {
    job.events = retainJobEvents(job.events, job.turns, job.whipCount);
  }
}

function syncCurrentTurn(job) {
  let turn = job.turns.find((entry) => entry.whipCount === job.whipCount);
  if (!turn) {
    const prompt = job.prompts.find((entry) => entry.whipCount === job.whipCount);
    turn = startJobTurn(job.whipCount, prompt?.ts ?? job.startedAt);
    appendJobTurn(job, turn);
  }
  Object.assign(turn, {
    status: job.status,
    finishedAt: job.finishedAt,
    error: job.error,
    response: job.lastResponse,
    diffStat: job.diffStat,
    diffText: job.diffText,
    changedFiles: job.changedFiles,
  });
}

function addJobEvent(job, type, text) {
  if (!job) return;
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return;
  const now = new Date().toISOString();
  const prev = job.events[job.events.length - 1];
  if (prev && prev.whipCount === job.whipCount && prev.type === type && (type === "delta" || type === "think") && prev.text.length < 500) {
    prev.text = (prev.text + (type === "delta" ? String(text) : cleaned)).slice(0, 1200);
    prev.ts = now;
  } else {
    job.events.push({ ts: now, type, text: cleaned.slice(0, 1200), whipCount: job.whipCount });
    if (job.events.length > MAX_EVENTS_PER_TURN) {
      job.events = retainJobEvents(job.events, job.turns, job.whipCount);
    }
  }
  job.updatedAt = now;
  if (job.status === "running" && activeJobs.get(job.jobId) === job) {
    writeJobHeartbeat(job);
  }
}

function finishJob(job, status, error, eventType, eventText) {
  job.status = status;
  job.error = error;
  job.finishedAt = new Date().toISOString();
  syncCurrentTurn(job);
  job.activeTurnId = undefined;
  job.cancelRequested = false;
  delete job._turnStreamText;
  delete job._finalAgentMessages;
  delete job._turnError;
  activeJobs.delete(job.jobId);
  if (upstream.state === "ready" && upstream.conn && !upstream.conn.closed) {
    void upstream.refreshRateLimitsOn(upstream.conn);
  }
  addJobEvent(job, eventType, eventText);
  persistJob(job, true);
}

updateJobs(() => {
  const recovered = [];
  for (const job of jobs) {
    if (job.status !== "running" || isLiveForeignJob(job)) continue;
    job.status = "aborted";
    job.finishedAt ||= new Date().toISOString();
    job.error = "上次 Proxy 进程已退出，运行中的任务已标记为中断";
    syncCurrentTurn(job);
    addJobEvent(job, "abort", job.error);
    recovered.push(job);
  }
  return recovered.length ? recovered : undefined;
});

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return env;
}

function runGit(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", ...args],
      {
        cwd,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
      },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout ?? ""));
      }
    );
  });
}

const execFileAsync = promisify(execFile);
const WORKTREES_DIR = path.join(DATA_DIR, "worktrees");

async function worktreeGit(repoRoot, args) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], {
    env: gitEnvironment(),
    timeout: 60_000,
    windowsHide: true,
  });
  return stdout;
}

async function prepareWorktree(job) {
  const skip = (reason) => {
    addJobEvent(job, "worktree", reason);
    persistJob(job);
  };
  if (job.sandbox === "read-only") return skip("已跳过独立 worktree（只读沙箱）");
  const top = await runGit(job.cwd, ["rev-parse", "--show-toplevel"]);
  if (job.status !== "running" || job.cancelRequested) return;
  if (!top) return skip("已跳过独立 worktree（当前目录不是 Git 工作区）");

  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  job.originRepoRoot = path.resolve(top.trim());
  job.worktreePath = path.join(WORKTREES_DIR, job.jobId);
  job.worktreePreparing = true;
  // Record the path before Git runs so a partial checkout can be cleaned up.
  persistJob(job);
  try {
    await worktreeGit(job.originRepoRoot, ["worktree", "add", "--detach", job.worktreePath, "HEAD"]);
    job.cwd = job.worktreePath;
    job.worktreeBase = (await runGit(job.cwd, ["rev-parse", "HEAD"]))?.trim();
    addJobEvent(job, "worktree", `已创建独立 worktree · ${job.worktreePath}`);
  } finally {
    job.worktreePreparing = false;
    persistJob(job);
  }
}

function parsePorcelainZ(raw, repoRoot) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2).trim() || "M";
    const relPath = entry.slice(3);
    // In porcelain=v1 -z, renames/copies include a second NUL-terminated original path token
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
    const absPath = path.resolve(repoRoot, relPath);
    files.push({
      status,
      path: relPath,
      fileUri: pathToFileURL(absPath).href,
    });
  }
  return files.slice(0, 80);
}

async function collectGitInfo(cwd, base) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const repoRoot = top.trim();

  // Check whether HEAD exists so diff includes both staged & unstaged changes cleanly
  const hasHead = Boolean(await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]));
  const diffBase = hasHead ? [base || "HEAD"] : [];

  const [statusOut, statOut, diffOut] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain=v1", "-z"]),
    runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--stat", ...diffBase]),
    runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", ...diffBase]),
  ]);

  if (statusOut === null && statOut === null && diffOut === null) return null;

  const changedFiles = parsePorcelainZ(statusOut || "", repoRoot);
  let diffText = (diffOut || "").trim();
  if (diffText.length > MAX_DIFF_CHARS) {
    const notice = `\n\n... [diff 已截断，超过 ${MAX_DIFF_CHARS} 字符]`;
    diffText = diffText.slice(0, MAX_DIFF_CHARS - notice.length) + notice;
  }

  return {
    diffStat: (statOut || "").trim().slice(0, MAX_DIFF_CHARS),
    diffText,
    changedFiles,
  };
}

const WINDOWS_APP_CACHE_TTL_MS = 60_000;
let windowsAppCodexCache = { checkedAt: 0, value: null, hasValue: false };
let windowsAppCodexInFlight = null;

function parseAppxVersion(dir) {
  const match = path.basename(dir).match(/^OpenAI\.Codex_(\d+(?:\.\d+){0,3})_/i);
  if (!match) return null;
  const parts = match[1].split(".").map((n) => Number(n));
  return parts.every((n) => Number.isSafeInteger(n)) ? parts : null;
}

function compareAppxVersions(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isRegularFile(filePath) {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function pickNewestCodexBinary(packageDirs) {
  const candidates = [];
  for (const dir of packageDirs) {
    if (!dir) continue;
    const bin = path.join(dir, "app", "resources", "codex.exe");
    try {
      const stat = await fs.promises.stat(bin);
      if (!stat.isFile()) continue;
      candidates.push({ p: bin, version: parseAppxVersion(dir), mtime: stat.mtimeMs });
    } catch {
      // Skip vanished or inaccessible package directories individually.
    }
  }
  candidates.sort((a, b) => compareAppxVersions(b.version, a.version) || b.mtime - a.mtime);
  return candidates[0]?.p || null;
}

async function queryRegisteredWindowsAppCodex() {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return null;
  const psExe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!(await isRegularFile(psExe))) return null;
  try {
    const { stdout } = await execFileAsync(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation",
      ],
      { windowsHide: true, encoding: "utf8", timeout: 5000 }
    );
    const locations = String(stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return await pickNewestCodexBinary(locations);
  } catch {
    return null;
  }
}

async function scanWindowsAppsDirectoryCodex() {
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles;
  if (!programFiles) return null;
  const base = path.join(programFiles, "WindowsApps");
  try {
    const entries = await fs.promises.readdir(base);
    const dirs = entries
      .filter((d) => d.startsWith("OpenAI.Codex_"))
      .map((d) => path.join(base, d));
    return await pickNewestCodexBinary(dirs);
  } catch {
    // Standard Windows users typically lack ListDirectory permission on WindowsApps (EPERM).
    return null;
  }
}

async function findLatestWindowsAppCodex() {
  if (process.platform !== "win32") return null;
  const now = Date.now();
  if (windowsAppCodexCache.hasValue && now - windowsAppCodexCache.checkedAt < WINDOWS_APP_CACHE_TTL_MS) {
    if (!windowsAppCodexCache.value || (await isRegularFile(windowsAppCodexCache.value))) {
      return windowsAppCodexCache.value;
    }
  }
  if (windowsAppCodexInFlight) return windowsAppCodexInFlight;
  const probe = (async () => {
    const found = (await queryRegisteredWindowsAppCodex()) || (await scanWindowsAppsDirectoryCodex());
    windowsAppCodexCache = { checkedAt: Date.now(), value: found, hasValue: true };
    return found;
  })();
  windowsAppCodexInFlight = probe;
  try {
    return await probe;
  } finally {
    if (windowsAppCodexInFlight === probe) windowsAppCodexInFlight = null;
  }
}

function killProcessTree(child, onDone) {
  if (!child?.pid) {
    onDone();
    return;
  }
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (err) => {
      try {
        if (err && !child.killed) child.kill();
      } catch {
        // Ignore
      } finally {
        onDone();
      }
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore
    } finally {
      onDone();
    }
  }
}

function killProcessTreeSync(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try { child.kill(); } catch { /* The child may already have exited. */ }
  }
}

function describeThreadItem(item, phase) {
  if (!item || typeof item !== "object") return null;
  const t = item.type || "item";
  if (t === "agentMessage") {
    const txt = item.text || "";
    return phase === "completed" && txt ? { type: "agent", text: txt.slice(0, 300) } : null;
  }
  if (t === "reasoning") {
    const summary = Array.isArray(item.summary) ? item.summary.join(" ") : item.summary || "";
    return summary ? { type: "think", text: summary.slice(0, 300) } : null;
  }
  if (t === "commandExecution") {
    const cmd = Array.isArray(item.command) ? item.command.join(" ") : item.command || "";
    if (phase === "started") return { type: "cmd", text: `$ ${cmd.slice(0, 950)}${item.cwd ? ` (cwd: ${item.cwd})` : ""}` };
    const code = item.exitCode ?? item.exit_code;
    const outcome = code == null ? item.status || phase : `exit=${code}`;
    return { type: "cmd", text: `[${outcome}] $ ${cmd}` };
  }
  if (t === "fileChange") {
    const changes = Array.isArray(item.changes)
      ? item.changes.map((c) => {
          const file = c.path || c.file;
          const kind = c.kind?.type;
          const movePath = c.kind?.movePath;
          return file && `${kind ? `${kind} ` : ""}${file}${movePath ? ` → ${movePath}` : ""}`;
        }).filter(Boolean).join(", ")
      : "";
    return { type: "patch", text: `${item.status || phase}: ${changes || "file changes"}` };
  }
  if (t === "mcpToolCall" || t === "dynamicToolCall" || t === "collabAgentToolCall") {
    const name = [item.server || item.namespace, item.tool].filter(Boolean).join("/") || t;
    const duration = Number.isFinite(item.durationMs) ? ` (${item.durationMs} ms)` : "";
    const keys = item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
      ? Object.keys(item.arguments).slice(0, 12).join(", ")
      : "";
    const detail = item.error?.message || (item.success === false ? "failed" : "");
    return {
      type: "tool",
      text: `${item.status || phase}: ${name}${duration}${keys ? ` [args: ${keys}]` : ""}${detail ? ` — ${detail}` : ""}`,
    };
  }
  if (t === "webSearch") {
    return { type: "search", text: item.query || "web search" };
  }
  if (t === "plan") {
    return { type: "plan", text: item.text || "updating plan" };
  }
  if (t === "userMessage") return null;
  return { type: t, text: `${phase} ${t}` };
}

class CodexAppServerClient {
  constructor() {
    this.conn = null; // Active connection object (isolated per generation)
    this.generation = 0;
    this.state = "idle"; // idle | starting | ready | error
    this.userAgent = undefined;
    this.lastError = undefined;
    this.connectPromise = null;
    this.terminatingChildren = new Set();
  }

  async resolveLaunchSpec() {
    if (process.env.CODEX_BINARY_PATH && (await isRegularFile(process.env.CODEX_BINARY_PATH))) {
      return { command: process.env.CODEX_BINARY_PATH, args: ["app-server", "--stdio"] };
    }
    const winApp = await findLatestWindowsAppCodex();
    if (winApp) {
      return { command: winApp, args: ["app-server", "--stdio"] };
    }
    if (process.platform === "win32") {
      const appData = process.env.APPDATA || "";
      const codexJs = path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
      if (appData && (await isRegularFile(codexJs))) {
        return { command: process.execPath, args: [codexJs, "app-server", "--stdio"] };
      }
      return { command: "cmd.exe", args: ["/d", "/s", "/c", "codex app-server --stdio"] };
    }
    return { command: "codex", args: ["app-server", "--stdio"] };
  }

  async ensureConnected() {
    if (this.state === "ready" && this.conn && !this.conn.closed) {
      return this.conn;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const gen = ++this.generation;
    const promise = (async () => {
      this.state = "starting";
      this.lastError = undefined;

      const spec = await this.resolveLaunchSpec();
      if (this.generation !== gen) {
        throw new Error("连接在启动期间已被替换或停止");
      }
      const child = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const conn = {
        gen,
        child,
        closed: false,
        nextId: 1,
        pending: new Map(), // rpcId -> { resolve, reject, timer, onResult }
        turnWaiters: new Map(), // `${threadId}:${turnId}` -> { resolve, job }
        startingTurns: new Map(),
        resumedThreads: new Set(),
        stdoutBuf: "",
        stderrTail: [],
      };
      this.conn = conn;

      // Proper streaming UTF-8 decoding prevents multibyte CJK corruption across chunks
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdin.on("error", (err) => {
        if (this.conn !== conn || conn.closed) return;
        this.failProcess(conn, new Error(`codex app-server stdin 错误: ${err.message}`));
      });
      child.stdin.on("close", () => {
        if (this.conn !== conn || conn.closed || child.exitCode !== null || child.signalCode !== null) return;
        this.failProcess(conn, new Error("codex app-server stdin 已关闭"));
      });

      child.stdout.on("data", (chunk) => {
        if (this.conn !== conn || conn.closed) return;
        this.handleStdout(conn, chunk);
      });

      child.stderr.on("data", (chunk) => {
        for (const line of chunk.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          conn.stderrTail.push(trimmed);
          if (conn.stderrTail.length > 40) conn.stderrTail.shift();
        }
      });

      child.on("error", (err) => {
        const msg = `启动 codex app-server 失败: ${err.message}`;
        this.failConnection(conn, new Error(msg), true);
      });

      child.on("exit", (code, signal) => {
        const reason = `codex app-server 已退出 (code=${code}, signal=${signal})${
          conn.stderrTail.length ? ` | ${conn.stderrTail.slice(-3).join(" ; ")}` : ""
        }`;
        this.failConnection(conn, new Error(reason), code !== 0 && !conn.closed);
      });

      const initRes = await this.sendRequestOn(
        conn,
        "initialize",
        {
          clientInfo: { name: "codex-overseer", version: "1.0.0" },
          capabilities: {},
        },
        15_000
      );

      if (this.conn !== conn || conn.closed) {
        throw new Error("连接在初始化期间已被替换或停止");
      }

      this.userAgent = initRes?.userAgent;
      this.sendNotificationOn(conn, "initialized", {});
      this.state = "ready";

      this.refreshModelsOn(conn).catch(() => {});
      conn.initialRateRead = this.refreshRateLimitsOn(conn);
      return conn;
    })();
    this.connectPromise = promise;

    try {
      return await promise;
    } catch (err) {
      if (this.connectPromise === promise && this.generation === gen) {
        const failure = err instanceof Error ? err : new Error(String(err));
        if (this.conn?.gen === gen) this.failProcess(this.conn, failure);
        this.state = "error";
        this.lastError = failure.message;
      }
      throw err;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
    }
  }

  async refreshRateLimitsOn(conn) {
    const request = Symbol();
    conn.latestRateRequest = request;
    const current = () => this.conn === conn && !conn.closed && conn.latestRateRequest === request;
    try {
      const result = await this.sendRequestOn(conn, "account/rateLimits/read", {}, 15_000);
      if (current()) updateRateLimits(result?.rateLimits);
    } catch (error) {
      if (current()) updateRateLimits(null, error.message);
    }
  }

  async refreshModelsOn(conn) {
    const res = await this.sendRequestOn(conn, "model/list", {}, 15_000);
    if (this.conn !== conn || conn.closed) return availableModels;
    const list = res?.data || res?.models || (Array.isArray(res) ? res : []);
    if (Array.isArray(list) && list.length > 0) {
      availableModels = list
        .map((m) => ({
          id: String(m.id || m.slug || m.model || ""),
          displayName: String(m.displayName || m.display_name || m.id || ""),
          defaultEffort: m.defaultReasoningEffort || m.default_reasoning_level,
          efforts: (m.supportedReasoningEfforts || m.supported_reasoning_levels || [])
            .map((e) => typeof e === "string" ? e : String(e?.reasoningEffort || e?.effort || ""))
            .filter(Boolean),
        }))
        .filter((m) => m.id);
    }
    return availableModels;
  }

  failConnection(conn, err, isErrorState) {
    if (conn.closed) return;
    const wasCurrent = this.conn === conn;
    conn.closed = true;
    conn.resumedThreads.clear();
    conn.startingTurns.clear();

    for (const [id, entry] of conn.pending.entries()) {
      clearTimeout(entry.timer);
      conn.pending.delete(id);
      entry.reject(err);
    }
    for (const [key, waiter] of conn.turnWaiters.entries()) {
      conn.turnWaiters.delete(key);
      const job = waiter.job;
      if (job && job.status === "running") {
        finishJob(job, "failed", err.message, "error", err.message);
      }
      waiter.resolve();
    }

    if (wasCurrent) {
      updateRateLimits(null, err.message);
      this.conn = null;
      if (isErrorState) {
        this.state = "error";
        this.lastError = err.message;
      } else if (this.state !== "idle") {
        this.state = "idle";
      }
    }
  }

  failProcess(conn, err) {
    try {
      this.failConnection(conn, err, true);
    } finally {
      this.terminateChild(conn.child);
    }
  }

  terminateChild(child) {
    if (this.terminatingChildren.has(child)) return;
    this.terminatingChildren.add(child);
    killProcessTree(child, () => this.terminatingChildren.delete(child));
  }

  handleStdout(conn, chunk) {
    conn.stdoutBuf += chunk;
    const lines = conn.stdoutBuf.split(/\r?\n/);
    conn.stdoutBuf = lines.pop() ?? "";
    if (Buffer.byteLength(conn.stdoutBuf, "utf8") > MAX_LINE_BYTES ||
        lines.some((line) => Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES)) {
      this.failProcess(conn, new Error("codex app-server 输出单行超过 4 MiB 上限"));
      return;
    }
    for (const line of lines) {
      if (conn.closed) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (msg.id !== undefined && !msg.method) {
        const entry = conn.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          conn.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            try {
              entry.resolve(entry.onResult ? entry.onResult(msg.result) : msg.result);
            } catch (err) {
              entry.reject(err);
            }
          }
        }
        continue;
      }

      if (msg.id !== undefined && msg.method) {
        this.handleServerRequest(conn, msg);
        continue;
      }

      if (msg.method) {
        this.handleNotification(conn, msg.method, msg.params || {}, Buffer.byteLength(line, "utf8"));
      }
    }
  }

  handleServerRequest(conn, msg) {
    try {
      if (msg.method === "item/permissions/requestApproval" || msg.method.toLowerCase().includes("permissions")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { permissions: {} } });
      } else if (msg.method.toLowerCase().includes("approval")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { decision: "decline" } });
      } else {
        this.sendRawOn(conn, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    } catch {
      // Ignore write failures
    }
  }

  handleNotification(conn, method, params, bytes = 0) {
    if (method === "account/rateLimits/updated") {
      conn.latestRateRequest = null;
      updateRateLimits(params.rateLimits);
      return;
    }
    if (!TURN_EVENT_METHODS.has(method)) return;
    const threadId = params.threadId || params.thread?.id;
    const turnId = params.turnId || params.turn?.id;
    const job = findJobByThreadTurn(threadId, turnId);
    if (!job) {
      const starting = conn.startingTurns.get(threadId);
      if (starting) {
        if (method === "turn/completed") {
          if (turnId && starting.completions.size < 4) starting.completions.set(turnId, params);
        } else if (starting.bytes + bytes <= MAX_LINE_BYTES && starting.events.length < MAX_EVENTS_PER_JOB) {
          starting.events.push({ method, params });
          starting.bytes += bytes;
        }
      }
      return;
    }
    if (job.status !== "running") return;

    if (method === "item/agentMessage/delta") {
      const delta = params.delta || "";
      if (delta) {
        job._turnStreamText = ((job._turnStreamText || "") + delta).slice(-MAX_STORED_RESPONSE_CHARS);
        job.lastResponse = job._turnStreamText;
        syncCurrentTurn(job);
        addJobEvent(job, "delta", delta);
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      if (params.delta) addJobEvent(job, "think", params.delta);
      return;
    }

    if (method === "item/started") {
      const desc = describeThreadItem(params.item, "started");
      if (desc) addJobEvent(job, desc.type, desc.text);
      return;
    }

    if (method === "item/completed") {
      const item = params.item;
      const hasReply = item?.type === "agentMessage" && typeof item.text === "string" && Boolean(item.text.trim());
      if (hasReply) {
        job._finalAgentMessages = job._finalAgentMessages || [];
        job._finalAgentMessages.push(item.text);
        job.lastResponse = job._finalAgentMessages.join("\n\n").slice(-MAX_STORED_RESPONSE_CHARS);
        syncCurrentTurn(job);
      }
      const desc = describeThreadItem(item, "completed");
      if (desc) addJobEvent(job, desc.type, desc.text);
      if (hasReply) {
        try {
          persistJob(job);
        } catch (error) {
          console.error(`Could not checkpoint reply for ${job.jobId}: ${error.message}`);
        }
      }
      return;
    }

    if (method === "turn/diff/updated") {
      if (typeof params.diff === "string") {
        job.diffText = params.diff.trim().slice(0, MAX_DIFF_CHARS);
        syncCurrentTurn(job);
        addJobEvent(job, "patch", "工作区 diff 已更新");
      }
      return;
    }

    if (method === "error") {
      const errMsg = params.error?.message || JSON.stringify(params.error || params);
      if (params.willRetry) {
        addJobEvent(job, "retry", `重试中: ${errMsg}`);
      } else {
        job._turnError = errMsg;
        addJobEvent(job, "error", errMsg);
      }
      return;
    }

    if (method === "turn/completed") {
      void this.completeTurn(conn, job, params.turn);
    }
  }

  async completeTurn(conn, job, turn) {
    const turnId = turn?.id;
    const isCurrentTurn = () =>
      this.conn === conn && !conn.closed && job.status === "running" && job.activeTurnId === turnId;
    if (!turnId || !isCurrentTurn()) return;

    const key = `${job.threadId}:${turnId}`;
    const status = turn.status;

    // Freeze git snapshot before publishing terminal status so follow-up turns cannot race
    const git = await collectGitInfo(job.cwd, job.worktreeBase);
    if (!isCurrentTurn()) return;
    if (git) {
      job.diffStat = git.diffStat;
      job.diffText = git.diffText;
      job.changedFiles = git.changedFiles;
    }

    const texts = (turn.items || [])
      .filter((it) => it?.type === "agentMessage" && typeof it.text === "string" && it.text.trim())
      .map((it) => it.text);
    if (texts.length > 0) {
      job.lastResponse = texts.join("\n\n").slice(-MAX_STORED_RESPONSE_CHARS);
    }

    if (status === "completed") {
      if (job.cancelRequested) {
        addJobEvent(job, "abort", "中止请求未能在本轮完成前生效");
      }
      const text = job.whipCount > 0 ? `第 ${job.whipCount} 鞭返工完成，等待复查` : "任务执行完成，等待验收";
      finishJob(job, "completed", undefined, "done", text);
    } else if (status === "interrupted") {
      const error = job.cancelReason || turn.error?.message || "任务已被中止";
      finishJob(job, "aborted", error, "abort", error);
    } else {
      const error = turn.error?.message || (turn.error && JSON.stringify(turn.error)) ||
        job._turnError || `Turn ended with status=${status}`;
      finishJob(job, "failed", error, "error", error);
    }

    const waiter = conn.turnWaiters.get(key);
    if (waiter) {
      conn.turnWaiters.delete(key);
      waiter.resolve();
    }
  }

  sendRawOn(conn, obj) {
    if (!conn || conn.closed || !conn.child || conn.child.killed || !conn.child.stdin.writable) {
      throw new Error("codex app-server 进程未运行");
    }
    conn.child.stdin.write(`${JSON.stringify(obj)}\n`, (err) => {
      if (err && this.conn === conn && !conn.closed) {
        this.failProcess(conn, new Error(`写入 codex app-server 失败: ${err.message}`));
      }
    });
  }

  sendNotificationOn(conn, method, params) {
    try {
      this.sendRawOn(conn, { jsonrpc: "2.0", method, params });
    } catch {
      // Ignore
    }
  }

  sendRequestOn(conn, method, params, timeoutMs = 30_000, onResult) {
    const id = conn.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (conn.pending.has(id)) {
          conn.pending.delete(id);
          reject(new Error(`RPC ${method} 超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      conn.pending.set(id, { resolve, reject, timer, onResult });
      try {
        this.sendRawOn(conn, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(err);
      }
    });
  }

  async startThreadAndTurn(job, prompt) {
    if (job.status !== "running") return;
    const conn = await this.ensureConnected();
    if (job.status !== "running") return;
    if (job.cancelRequested) {
      this.markAbortedBeforeStart(job);
      return;
    }

    const threadParams = {
      model: job.model,
      cwd: job.cwd,
      sandbox: job.sandbox,
      approvalPolicy: "never",
      config: threadConfig(job),
      developerInstructions: threadDeveloperInstructions(job),
    };

    const tRes = await this.sendRequestOn(conn, "thread/start", threadParams, 30_000);
    if (job.status !== "running") return;
    const threadId = tRes?.thread?.id;
    if (!threadId) throw new Error("codex app-server 未返回 thread.id");
    job.threadId = threadId;
    conn.resumedThreads.add(threadId);
    persistJob(job);

    if (job.cancelRequested) {
      this.markAbortedBeforeStart(job);
      return;
    }

    await this.startTurnOnThread(job, prompt);
  }

  async startTurnOnThread(job, prompt) {
    const conn = await this.ensureConnected();
    if (job.status !== "running") return;
    if (job.cancelRequested) {
      this.markAbortedBeforeStart(job);
      return;
    }

    if (!conn.resumedThreads.has(job.threadId)) {
      await this.sendRequestOn(
        conn,
        "thread/resume",
        {
          threadId: job.threadId,
          cwd: job.cwd,
          model: job.model,
          sandbox: job.sandbox,
          approvalPolicy: "never",
          config: threadConfig(job),
          developerInstructions: threadDeveloperInstructions(job),
        },
        30_000
      );
      conn.resumedThreads.add(job.threadId);
    }

    if (job.status !== "running") return;
    if (job.cancelRequested) {
      this.markAbortedBeforeStart(job);
      return;
    }

    job._turnStreamText = "";
    job._finalAgentMessages = [];
    job._turnError = undefined;

    const sandbox = enforceSandbox(job.sandbox).sandbox;
    if (sandbox !== job.sandbox) {
      job.sandbox = sandbox;
      addJobEvent(job, "sandbox", `侧边栏安全锁已降级为 ${sandbox}`);
      persistJob(job);
    }
    const starting = { events: [], bytes: 0, completions: new Map() };
    conn.startingTurns.set(job.threadId, starting);
    try {
      const { turnId, turnDone } = await this.sendRequestOn(
        conn,
        "turn/start",
        {
          threadId: job.threadId,
          input: [{ type: "text", text: prompt, text_elements: [] }],
          model: job.model,
          effort: job.reasoningEffort,
          cwd: job.cwd,
          approvalPolicy: "never",
          sandboxPolicy: buildSandboxPolicy(job),
        },
        30_000,
        (result) => {
          const turnId = result?.turn?.id;
          if (!turnId) throw new Error("codex app-server 未返回 turn.id");
          job.activeTurnId = turnId;
          const key = `${job.threadId}:${turnId}`;
          const turnDone = new Promise((resolve) => {
            conn.turnWaiters.set(key, { resolve, job });
          });
          conn.startingTurns.delete(job.threadId);
          for (const { method, params } of starting.events) {
            this.handleNotification(conn, method, params);
          }
          const completed = starting.completions.get(turnId);
          if (completed) this.handleNotification(conn, "turn/completed", completed);
          return { turnId, turnDone };
        }
      );

      if (job.cancelRequested && job.activeTurnId === turnId) {
        void this.requestInterrupt(conn, job);
      }
      await turnDone;
    } finally {
      if (conn.startingTurns.get(job.threadId) === starting) conn.startingTurns.delete(job.threadId);
    }
  }

  markAbortedBeforeStart(job) {
    if (job.status !== "running") return;
    const error = job.cancelReason || "任务在启动前已被中止";
    finishJob(job, "aborted", error, "abort", error);
  }

  async sendInterruptOn(conn, job) {
    if (!conn || conn.closed || !job.threadId || !job.activeTurnId) return false;
    await this.sendRequestOn(
      conn,
      "turn/interrupt",
      { threadId: job.threadId, turnId: job.activeTurnId },
      10_000
    );
    return true;
  }

  async requestInterrupt(conn, job) {
    const whipCount = job.whipCount;
    try {
      await this.sendInterruptOn(conn, job);
      return { ok: true, message: `已向 Codex 发送中断指令 (${job.jobId})，等待当前轮次收尾` };
    } catch (err) {
      const message = `中断请求失败: ${err instanceof Error ? err.message : String(err)}`;
      updateJobs(() => {
        const current = jobs.find((j) => j.jobId === job.jobId);
        if (!current) return;
        const text = current.whipCount === whipCount ? message : `w${whipCount}: ${message}`;
        addJobEvent(current, "error", text);
        if (current !== job && current.whipCount === whipCount) addJobEvent(job, "error", text);
        return [];
      });
      return { ok: false, message };
    }
  }

  async interruptJob(job, reason = "Cancelled by user") {
    if (!job || job.status !== "running") {
      return { ok: true, message: `任务 ${job?.jobId || ""} 当前未在运行` };
    }
    if (activeJobs.get(job.jobId) !== job) {
      return { ok: false, message: `任务 ${job.jobId} 由另一 Codex Proxy 运行` };
    }
    job.cancelRequested = true;
    job.cancelReason = reason;
    addJobEvent(job, "abort", `正在请求中止: ${reason}`);
    persistJob(job);

    const conn = this.conn;
    if (conn && !conn.closed && job.threadId && job.activeTurnId) {
      return this.requestInterrupt(conn, job);
    }
    return { ok: true, message: `已标记取消意图 (${job.jobId})，将在启动阶段或拿到 turnId 后立即中止` };
  }

  stop(reason = "Stopped by user", synchronous = false) {
    const conn = this.conn;
    this.conn = null;
    this.connectPromise = null;
    this.generation += 1;
    this.state = "idle";
    this.lastError = undefined;
    try {
      if (conn) this.failConnection(conn, new Error(reason), false);
      for (const job of activeJobs.values()) {
        finishJob(job, "failed", reason, "error", reason);
      }
    } finally {
      if (synchronous) {
        if (conn) this.terminatingChildren.add(conn.child);
        for (const child of this.terminatingChildren) killProcessTreeSync(child);
        this.terminatingChildren.clear();
      } else if (conn) {
        this.terminateChild(conn.child);
      }
    }
  }
}

const upstream = new CodexAppServerClient();
/** @type {Map<string, Promise<void>>} */
const activeJobPromises = new Map();

function defaultAgentName(jobId) {
  return `codex-${jobId.slice(-4)}`;
}

function threadConfig(job) {
  return { model_reasoning_effort: job.reasoningEffort };
}

function threadDeveloperInstructions(job) {
  return job.developerInstructions;
}

function enforceSandbox(requested) {
  const maxAllowed = refreshSettings().sandbox;
  if (!requested || !Object.hasOwn(SANDBOX_RANK, requested)) {
    return { sandbox: maxAllowed, downgraded: false };
  }
  if (SANDBOX_RANK[requested] > SANDBOX_RANK[maxAllowed]) {
    return { sandbox: maxAllowed, downgraded: true };
  }
  return { sandbox: requested, downgraded: false };
}

function buildSandboxPolicy(job) {
  if (job.sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (job.sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [path.resolve(job.cwd || process.cwd())], networkAccess: false };
}

function summarizeJob(j, includeProgress = true) {
  const lastEv = j.events[j.events.length - 1];
  return {
    jobId: j.jobId,
    sessionId: j.sessionId,
    agentName: j.agentName,
    worktreePath: j.worktreePath,
    originRepoRoot: j.originRepoRoot,
    threadId: j.threadId,
    title: j.title,
    cwd: j.cwd,
    status: j.status,
    whipCount: j.whipCount,
    model: j.model,
    reasoningEffort: j.reasoningEffort,
    sandbox: j.sandbox,
    startedAt: j.startedAt,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt,
    error: j.error,
    eventCount: j.events.length,
    lastEventText: includeProgress && lastEv ? `[${lastEv.type}] ${lastEv.text.slice(0, 140)}` : undefined,
  };
}

function extractSessionId(explicitSessionId, extra) {
  if (typeof explicitSessionId === "string" && explicitSessionId.trim()) {
    return explicitSessionId;
  }
  const meta = extra?._meta;
  const candidate =
    meta?.conversationId ||
    meta?.sessionId ||
    meta?.["com.google.antigravity/conversationId"] ||
    extra?.sessionId;
  return typeof candidate === "string" && candidate.trim() ? candidate : undefined;
}

function appSessionId(args, extra) {
  const sessionId = args.session_id ?? extractSessionId(undefined, extra);
  assertConversationScope(sessionId, extra);
  return sessionId;
}

function assertConversationScope(sessionId, extra) {
  if (sessionId === undefined) return;
  const meta = extra?._meta;
  const conversationIds = [meta?.["com.google.antigravity/conversationId"], meta?.conversationId];
  if (conversationIds.some((id) => typeof id === "string" && id.trim() && id !== sessionId)) {
    throw new Error("session_id does not match the current conversation");
  }
}

// Compact snapshot for model-facing tools.
function buildCompactSnapshot(selectedJobId, sessionId) {
  refreshJobs();
  const runningJobs = jobs.filter((j) => j.status === "running").length;
  const sessionJobs = sessionId ? jobs.filter((j) => j.sessionId === sessionId) : [];
  const target = sessionJobs.find((j) => j.jobId === selectedJobId) || sessionJobs[0];
  return {
    engine: {
      state: upstream.state,
      pid: upstream.conn?.child?.pid,
      userAgent: upstream.userAgent,
      runningJobs,
      lastError: upstream.lastError,
    },
    activeSessionId: sessionId,
    counts: {
      session: sessionJobs.length,
      all: jobs.length,
    },
    models: availableModels,
    rateLimits,
    settings: { ...settings },
    jobs: sessionJobs.slice(0, 20).map((j) => summarizeJob(j, false)),
    selectedJob: target ? { ...summarizeJob(target, false), events: [] } : null,
  };
}

function compareActivity(a, b) {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

function buildSessionDirectory(allJobs) {
  const sessions = new Map();
  for (const job of [...allJobs].sort(compareActivity)) {
    const { sessionId } = job;
    if (!sessionId) continue;
    let session = sessions.get(sessionId);
    if (!session) {
      session = { sessionId, label: "", jobCount: 0, runningCount: 0, updatedAt: job.updatedAt };
      sessions.set(sessionId, session);
    }
    if (!session.jobCount && job.title.trim()) session.label = job.title;
    session.jobCount += 1;
    if (job.status === "running") session.runningCount += 1;
  }

  return [...sessions.values()].sort(compareActivity).slice(0, 30).map((session) => ({
    ...session,
    label: session.label || session.sessionId.slice(0, 12),
  }));
}

// Full snapshot for sidebar polling with optional live Git refresh.
async function buildAppSnapshot(selectedJobId, refreshGit, sessionId) {
  refreshJobs();
  refreshSettings();
  const allJobs = jobs;
  const sessionJobs = sessionId ? allJobs.filter((j) => j.sessionId === sessionId) : [];
  const runningJobs = allJobs.filter((j) => j.status === "running").length;
  const target = sessionJobs.find((j) => j.jobId === selectedJobId) || sessionJobs[0];
  let selectedJob = null;

  if (target) {
    let liveWorktreeDiff = null;
    if (refreshGit && target.cwd && (!target.originRepoRoot || target.worktreePath)) {
      liveWorktreeDiff = await collectGitInfo(target.cwd, target.worktreeBase);
    }
    selectedJob = {
      ...summarizeJob(target),
      events: target.events,
      prompts: target.prompts,
      turns: target.turns.map((turn) => ({ ...turn, response: turn.response.slice(0, 60_000) })),
      lastResponse: (target.lastResponse || "").slice(0, 60_000),
      diffStat: liveWorktreeDiff ? liveWorktreeDiff.diffStat : target.diffStat,
      diffText: liveWorktreeDiff ? liveWorktreeDiff.diffText : target.diffText,
      changedFiles: liveWorktreeDiff ? liveWorktreeDiff.changedFiles : target.changedFiles || [],
      isLiveWorktreeDiff: Boolean(liveWorktreeDiff),
    };
  }

  return {
    engine: {
      state: upstream.state,
      pid: upstream.conn?.child?.pid,
      userAgent: upstream.userAgent,
      runningJobs,
      lastError: upstream.lastError,
    },
    activeSessionId: sessionId,
    counts: {
      session: sessionJobs.length,
      all: allJobs.length,
    },
    sessions: buildSessionDirectory(allJobs),
    models: availableModels,
    rateLimits,
    settings: { ...settings },
    jobs: sessionJobs.map((j) => summarizeJob(j)),
    selectedJob,
  };
}

async function waitUpTo(promise, seconds) {
  const ms = Math.max(0, Math.min(50, Number(seconds) || 0)) * 1000;
  if (ms === 0) return false;
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readMonitorHtml() {
  const custom = process.env.CODEX_OVERSEER_UI_HTML;
  const htmlPath = custom || path.join(PLUGIN_ROOT, "dist", "monitor.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body><h3>Monitor UI not built yet. Run npm run build:ui</h3></body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function quoteWaitArg(value) {
  return process.platform === "win32"
    ? `'${String(value).replaceAll("'", "''")}'`
    : `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatJobReplyForModel(job, extraNote = "") {
  const lines = [
    `job_id: ${job.jobId}`,
    `agent_name: ${job.agentName}`,
    `status: ${job.status}`,
    `model: ${job.model} (reasoning_effort=${job.reasoningEffort})`,
    `sandbox: ${job.sandbox}`,
    `whip_count: ${job.whipCount}`,
  ];
  if (job.threadId) lines.push(`thread_id: ${job.threadId}`);
  if (job.cwd) lines.push(`cwd: ${job.cwd}`);
  if (job.worktreePath) lines.push(`worktree: ${job.worktreePath}`);
  if (extraNote) lines.push(`note: ${extraNote}`);
  const response = job.lastResponse.length > MAX_MODEL_RESPONSE_CHARS
    ? `${job.lastResponse.slice(0, MAX_MODEL_RESPONSE_CHARS)}\n（回复已截断，可在侧边栏查看更多）`
    : job.lastResponse;

  if (job.status === "running") {
    const script = path.join(PLUGIN_ROOT, "scripts", "wait-job.mjs");
    const waiterArgs = [
      `node ${quoteWaitArg(script)}`,
      `--data-dir ${quoteWaitArg(DATA_DIR)}`,
      `--job ${quoteWaitArg(job.jobId)}`,
      `--whip ${job.whipCount}`,
    ];
    if (settings.waiterTimeoutSeconds !== DEFAULT_WAITER_TIMEOUT_SECONDS) {
      waiterArgs.push(`--timeout ${settings.waiterTimeoutSeconds}`);
    }
    if (settings.waiterStallSeconds > 0) {
      waiterArgs.push(`--stall-timeout ${settings.waiterStallSeconds}`);
    }
    const timeoutLabel = settings.waiterTimeoutSeconds === 0
      ? "不限时"
      : `${settings.waiterTimeoutSeconds}s`;
    lines.push(
      `\n任务仍在后台执行。请用 run_command 异步运行以下命令（等待超时 ${timeoutLabel}，正常退出返回 JSON），收到通知后调用一次 codex_status。`,
      waiterArgs.join(" ")
    );
  } else if (job.status === "completed") {
    if (job.diffStat) lines.push(`\ngit diff --stat:\n${job.diffStat.slice(0, 4000)}`);
    lines.push(`\n=== Codex 回复 ===\n${response || "(无文本输出)"}`);
  } else {
    lines.push(`\nerror: ${job.error?.slice(0, 1200) || "任务未完成"}`);
    if (response) lines.push(`\n部分输出:\n${response}`);
  }
  return lines.join("\n");
}

function trackJob(job, run) {
  const tracked = (async () => {
    try {
      await run();
    } catch (err) {
      if (job.status === "running") {
        const error = err instanceof Error ? err.message : String(err);
        finishJob(job, "failed", error, "error", error);
      }
    } finally {
      if (activeJobPromises.get(job.jobId) === tracked) activeJobPromises.delete(job.jobId);
    }
  })();
  activeJobPromises.set(job.jobId, tracked);
  return tracked;
}

const server = new McpServer({
  name: "codex-overseer",
  version: "1.0.0",
});

server.registerResource(
  "codex-monitor-ui",
  APP_URI,
  {
    title: "Codex CLI 控制台",
    description: "Minimalist light sidebar monitor and settings panel for official Codex app-server",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readMonitorHtml(),
      },
    ],
  })
);

server.registerTool(
  "open_codex_monitor",
  {
    title: "Codex CLI",
    description:
      "Open or refresh the Codex CLI monitor panel in the Antigravity side pane or sidebar, scoped to the current Antigravity conversation when session_id is provided.",
    inputSchema: {
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID so the side pane displays only this session's jobs by default."),
      job_id: z.string().optional().describe("Optional job_id to focus in the monitor UI"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex CLI" },
          { type: "global", title: "Codex CLI" },
        ],
      },
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    refreshSettings();
    const snap = buildCompactSnapshot(args.job_id, sid);
    const summary = `Codex CLI 面板已刷新 | 默认配置: ${snap.settings.model} (${snap.settings.reasoningEffort}, ${snap.settings.sandbox}) | 引擎状态: ${snap.engine.state} | 本会话任务: ${snap.counts.session} / 全部: ${snap.counts.all} (施工中: ${snap.engine.runningJobs})`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "codex_dispatch",
  {
    title: "派活给 Codex",
    description:
      "Dispatch a new task to the official native Codex runtime (`codex app-server`). Pass session_id (the current Antigravity Conversation ID) so the task stays scoped to this session in the sidebar monitor.",
    inputSchema: {
      prompt: z.string().min(1).describe("Detailed, structured task specification for Codex."),
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID to isolate this job to the active session."),
      title: z.string().optional().describe("Short human-readable title shown in the sidebar monitor."),
      agent_name: AGENT_NAME.optional().describe("Role name for this worker in the monitor."),
      worktree: z.boolean().optional().describe("Run writable jobs in a detached Git worktree created from HEAD."),
      cwd: z.string().optional().describe("Absolute working directory path for Codex."),
      sandbox: SANDBOX_ENUM.optional().describe(
        "Requested sandbox level (capped by the user's sidebar sandbox lock)."
      ),
      model: z
        .string()
        .optional()
        .describe("Optional one-off model override; omit to use the user's saved default model."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe(
        "Optional one-off reasoning effort override; omit to use the user's saved default."
      ),
      developer_instructions: z
        .string()
        .optional()
        .describe("Optional developer role instructions passed to Codex."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("Max seconds to wait synchronously before returning an async running handle (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const { sandbox: effectiveSandbox, downgraded } = enforceSandbox(args.sandbox);

    const effectiveModel = (args.model || settings.model || DEFAULT_SETTINGS.model).trim();
    const effectiveEffort =
      args.reasoning_effort || settings.reasoningEffort || DEFAULT_SETTINGS.reasoningEffort;
    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;

    const jobId = `cx_${crypto.randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    const job = {
      jobId,
      sessionId: sid,
      agentName: args.agent_name ?? defaultAgentName(jobId),
      developerInstructions: args.developer_instructions,
      ownerInstanceId: INSTANCE_ID,
      threadId: undefined,
      activeTurnId: undefined,
      cancelRequested: false,
      cancelReason: undefined,
      title: (args.title || args.prompt.split(/\r?\n/)[0] || "Codex 任务").slice(0, 60),
      cwd: path.resolve(args.cwd || process.cwd()),
      status: "running",
      whipCount: 0,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      sandbox: effectiveSandbox,
      startedAt: now,
      updatedAt: now,
      finishedAt: undefined,
      events: [],
      turns: [startJobTurn(0, now)],
      prompts: [{ whipCount: 0, text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS), ts: now }],
      lastResponse: "",
      error: undefined,
      diffStat: "",
      diffText: "",
      changedFiles: [],
    };
    addJobEvent(
      job,
      "dispatch",
      `agent=${job.agentName} · model=${effectiveModel} · effort=${effectiveEffort} · sandbox=${effectiveSandbox}${
        downgraded ? " (已按安全锁降级)" : ""
      }`
    );
    activeJobs.set(jobId, job);
    try {
      persistJob(job);
    } catch (error) {
      activeJobs.delete(jobId);
      throw error;
    }
    writeJobHeartbeat(job, true);

    const tracked = trackJob(job, async () => {
      if (args.worktree) await prepareWorktree(job);
      await upstream.startThreadAndTurn(job, args.prompt);
    });
    await waitUpTo(tracked, waitSec);

    const extraNote = downgraded
      ? `注意：请求的 sandbox=${args.sandbox} 超出侧边栏安全锁上限，已强制降级为 ${effectiveSandbox}`
      : "";
    refreshSettings();
    return textResult(formatJobReplyForModel(job, extraNote));
  }
);

server.registerTool(
  "codex_whip",
  {
    title: "抽鞭子返工",
    description:
      "Send follow-up review feedback or rework instructions on an existing Codex thread. Reapplies the current sandbox ceiling, increments the whip counter, and supports async anti-timeout waiting.",
    inputSchema: {
      job_id: z.string().describe("The job_id previously returned by codex_dispatch."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the job lookup."),
      prompt: z.string().min(1).describe("Specific bugs, failing tests, diff issues, and required fixes."),
      model: z.string().optional().describe("Optional model override for this rework turn."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe("Optional effort override for this rework turn."),
      wait_seconds: z.number().min(0).max(50).optional().describe("Max seconds to wait synchronously (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    refreshSettings();

    let job;
    let rejection = jobNotFound(args.job_id);
    let downgraded = false;
    updateJobs(() => {
      const target = findScopedJob(args.job_id, sid);
      if (!target) return;
      let message;
      if (!target.threadId) {
        message = `任务 ${args.job_id} 尚无 threadId，无法续接返工。`;
      } else if (target.status === "running" || activeJobPromises.has(target.jobId)) {
        message = `任务 ${args.job_id} 仍在运行中，请先等待完成或中止后再返工。`;
      } else if (target.originRepoRoot && (!target.worktreePath || target.worktreeCleanupOwner ||
          target.cwd !== target.worktreePath || !fs.existsSync(target.worktreePath))) {
        message = `任务 ${args.job_id} 的独立 worktree 不可用，无法续接返工。`;
      }
      if (message) {
        rejection = { isError: true, content: [{ type: "text", text: message }] };
        return;
      }

      job = target;
      const policy = enforceSandbox(job.sandbox);
      job.sandbox = policy.sandbox;
      downgraded = policy.downgraded;
      if (args.model) job.model = args.model.trim();
      if (args.reasoning_effort) job.reasoningEffort = args.reasoning_effort;
      // Preserve the latest saved reply of a legacy job before resetting its current fields.
      if (!job.turns.some((turn) => turn.whipCount === job.whipCount)) syncCurrentTurn(job);
      const now = new Date().toISOString();
      job.whipCount += 1;
      appendJobTurn(job, startJobTurn(job.whipCount, now));
      job.status = "running";
      job.ownerInstanceId = INSTANCE_ID;
      job.error = undefined;
      job.finishedAt = undefined;
      job.lastResponse = "";
      job.diffStat = "";
      job.diffText = "";
      job.changedFiles = [];
      addJobEvent(job, "whip", `第 ${job.whipCount} 鞭返工：${args.prompt.slice(0, 220)}`);
      job.prompts = [...job.prompts, {
        whipCount: job.whipCount,
        text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS),
        ts: now,
      }].slice(-MAX_PROMPTS_PER_JOB);
      return [];
    });
    if (!job) return rejection;
    activeJobs.set(job.jobId, job);
    writeJobHeartbeat(job, true);

    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;
    const tracked = trackJob(job, () => upstream.startTurnOnThread(job, args.prompt));
    await waitUpTo(tracked, waitSec);

    const extraNote = downgraded ? `注意：该任务的沙箱上限已按侧边栏安全锁降级为 ${job.sandbox}` : "";
    refreshSettings();
    return textResult(formatJobReplyForModel(job, extraNote));
  }
);

server.registerTool(
  "codex_status",
  {
    title: "查询 Codex 任务状态",
    description:
      "Check job status and read the final response and git diff summary. Omit job_id to list recent jobs. Use codex_trace to inspect execution events.",
    inputSchema: {
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup or list."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("If the job is still running, wait up to this many seconds before returning."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    if (!args.job_id) {
      refreshJobs();
      const list = sid ? jobs.filter((j) => j.sessionId === sid) : jobs;
      const listText =
        list.length === 0
          ? sid
            ? "当前会话没有 Codex 任务记录。"
            : "当前没有 Codex 任务记录。"
          : list
              .slice(0, 15)
              .map(
                (j) =>
                  `- ${j.jobId} [${j.status}] ${j.agentName} · ${j.title} (${j.model}/${j.reasoningEffort}, whip=${j.whipCount})`
              )
              .join("\n");
      refreshSettings();
      return textResult(listText);
    }

    const job = findJob(args.job_id, sid);
    if (!job) return jobNotFound(args.job_id);

    const runningPromise = activeJobPromises.get(job.jobId);
    if (runningPromise && (args.wait_seconds ?? 0) > 0) {
      await waitUpTo(runningPromise, args.wait_seconds);
    }

    refreshSettings();
    return textResult(formatJobReplyForModel(job));
  }
);

server.registerTool(
  "codex_trace",
  {
    title: "查看 Codex 执行轨迹",
    description: "Read retained execution events for a job in chronological order. Filter by event types and paginate with next_offset.",
    inputSchema: {
      job_id: z.string().trim().min(1).describe("The job_id to inspect."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      types: z.array(z.string().trim().min(1)).optional()
        .describe("Include only these types, e.g. cmd, patch, tool, search, think, error, agent, delta, dispatch, whip, done, abort."),
      offset: z.number().int().min(0).optional().describe("Number of matching events to skip (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum events to return (default 30)."),
    },
  },
  async (args, extra) => {
    const { job_id, types, offset = 0, limit = 30 } = args;
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const job = findJob(job_id, sid);
    if (!job) return jobNotFound(job_id);
    const typeFilter = types ? new Set(types) : null;
    const matches = typeFilter ? job.events.filter((event) => typeFilter.has(event.type)) : job.events;
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const lines = [
      `job_id: ${job_id} | total_matching: ${matches.length} | offset: ${offset} | returned: ${page.length}`,
      ...page.map((event) => `${event.ts} [${event.type}] ${event.text}`),
      nextOffset < matches.length ? `next_offset: ${nextOffset}` : "next_offset: none",
    ];
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

server.registerTool(
  "codex_abort",
  {
    title: "中止 Codex 任务",
    description: "Abort a running Codex task via native turn/interrupt.",
    inputSchema: {
      job_id: z.string().describe("Running job_id to abort."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      reason: z.string().optional().describe("Reason for aborting."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const job = findJob(args.job_id, sid);
    if (!job) return jobNotFound(args.job_id);
    const res = await upstream.interruptJob(job, args.reason || "Cancelled by overseer");
    return { isError: !res.ok, content: [{ type: "text", text: res.message }] };
  }
);

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

server.registerTool("codex_worktree_cleanup", {
  description: "Remove a terminal job's detached Git worktree after integrating its changes.",
  inputSchema: {
    job_id: z.string().min(1),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional().describe("Allow Git to discard uncommitted worktree changes."),
  },
}, async ({ job_id, session_id, force }, extra) => {
  const sid = extractSessionId(session_id, extra);
  assertConversationScope(sid, extra);
  let job;
  let rejection = jobNotFound(job_id);
  updateJobs(() => {
    const target = findScopedJob(job_id, sid);
    if (!target) return;
    if (target.status === "running" || activeJobPromises.has(job_id) ||
        (target.worktreePreparing && isPidAlive(ownerPid(target.ownerInstanceId))) ||
        isPidAlive(ownerPid(target.worktreeCleanupOwner))) {
      rejection = textResult("The job or its worktree is busy.", true);
      return;
    }
    if (!target.worktreePath) {
      rejection = textResult("No job worktree to remove.");
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(job_id) ||
        target.worktreePath !== path.join(WORKTREES_DIR, job_id) || !target.originRepoRoot) {
      rejection = textResult("Invalid job worktree location.", true);
      return;
    }
    job = target;
    job.worktreeCleanupOwner = INSTANCE_ID;
    return [];
  });
  if (!job) return rejection;

  let removed = false;
  try {
    try {
      await worktreeGit(job.originRepoRoot, ["worktree", "remove", ...(force ? ["--force"] : []), job.worktreePath]);
    } catch (error) {
      // A previous cleanup may have removed the worktree before recording success.
      if (fs.existsSync(job.worktreePath)) throw error;
      const registered = await worktreeGit(job.originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
      if (registered.split("\0").some((field) =>
        field.startsWith("worktree ") && path.normalize(field.slice(9)) === path.normalize(job.worktreePath))) {
        throw error;
      }
    }
    removed = true;
    return textResult("Job worktree removed.");
  } catch (error) {
    return textResult((error.stderr?.trim() || error.message).slice(0, 1200), true);
  } finally {
    updateJobs(() => {
      const target = findScopedJob(job_id, sid);
      if (target?.worktreeCleanupOwner !== INSTANCE_ID) return;
      delete target.worktreeCleanupOwner;
      if (removed) {
        delete target.worktreePath;
        addJobEvent(target, "worktree", "已清理独立 worktree");
      }
      return [];
    });
  }
});

// ================= App-only hidden tools =================
const APP_ONLY_META = { ui: { visibility: ["app"] } };
server.registerTool(
  "app_get_snapshot",
  {
    title: "App Snapshot",
    description: "Internal UI polling endpoint.",
    inputSchema: {
      job_id: z.string().optional(),
      refresh_git: z.boolean().optional(),
      refresh_rate_limits: z.boolean().optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    if (args.refresh_rate_limits) {
      try {
        const ready = upstream.state === "ready";
        const conn = await upstream.ensureConnected();
        await (ready ? upstream.refreshRateLimitsOn(conn) : conn.initialRateRead);
      } catch (error) {
        if (!upstream.conn) updateRateLimits(null, error.message);
      }
    }
    const snap = await buildAppSnapshot(args.job_id, Boolean(args.refresh_git), sid);
    return { content: [{ type: "text", text: "ok" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_update_settings",
  {
    title: "App Update Settings",
    description: "Persist user-selected Codex defaults.",
    inputSchema: {
      model: z.string().min(1).optional(),
      reasoning_effort: EFFORT_SCHEMA.optional(),
      sandbox: SANDBOX_ENUM.optional(),
      max_wait_seconds: z.number().min(5).max(50).optional(),
      waiter_timeout_seconds: z
        .number()
        .int()
        .refine((v) => v === 0 || (v >= 60 && v <= MAX_WAITER_TIMEOUT_SECONDS), "Must be 0 or 60-86400")
        .optional(),
      waiter_stall_seconds: z
        .number()
        .int()
        .refine((v) => v === 0 || (v >= 60 && v <= MAX_WAITER_TIMEOUT_SECONDS), "Must be 0 or 60-86400")
        .optional(),
      selected_job_id: z.string().optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    try {
      updateSettingsLocked((next) => {
        if (args.model) next.model = args.model.trim();
        if (args.reasoning_effort) next.reasoningEffort = args.reasoning_effort;
        if (args.sandbox) next.sandbox = args.sandbox;
        if (args.max_wait_seconds !== undefined) next.maxWaitSeconds = args.max_wait_seconds;
        if (args.waiter_timeout_seconds !== undefined) next.waiterTimeoutSeconds = args.waiter_timeout_seconds;
        if (args.waiter_stall_seconds !== undefined) next.waiterStallSeconds = args.waiter_stall_seconds;
      });
    } catch (error) {
      return textResult(`保存设置失败: ${error.message}`, true);
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, sid);
    return { content: [{ type: "text", text: "saved" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_control_engine",
  {
    title: "App Control Engine",
    description: "Start, stop, or restart the underlying official Codex app-server process.",
    inputSchema: {
      action: z.enum(["start", "stop", "restart"]),
      selected_job_id: z.string().optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    if (args.action === "stop") {
      upstream.stop("已在侧边栏手动停止 Codex 引擎");
    } else if (args.action === "restart") {
      upstream.stop("正在重启 Codex 引擎");
      await upstream.ensureConnected();
    } else if (args.action === "start") {
      await upstream.ensureConnected();
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, sid);
    return { content: [{ type: "text", text: "ok" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_abort_job",
  {
    title: "App Abort Job",
    description: "Abort a running job from the sidebar UI.",
    inputSchema: {
      job_id: z.string(),
      session_id: REQUIRED_SESSION_ID,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const job = sid ? findJob(args.job_id, sid) : undefined;
    if (!job) return jobNotFound(args.job_id);
    const res = await upstream.interruptJob(job, "用户在侧边栏一键急停");
    const snap = await buildAppSnapshot(args.job_id, false, sid);
    return { isError: !res.ok, content: [{ type: "text", text: res.message }], structuredContent: snap };
  }
);

server.registerTool(
  "app_delete_job",
  {
    title: "App Delete Job",
    description: "Delete a terminal job record from history.",
    inputSchema: {
      job_id: z.string(),
      session_id: REQUIRED_SESSION_ID,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    let job;
    updateJobs(() => {
      if (!sid) return;
      job = findScopedJob(args.job_id, sid);
      if (!job || job.status === "running" || job.worktreePath) return;
      jobs = jobs.filter((j) => j !== job);
      return [];
    }, { prune: false });
    if (!job) return jobNotFound(args.job_id);
    if (job.status === "running" || job.worktreePath) {
      const snap = await buildAppSnapshot(args.job_id, false, sid);
      return {
        isError: true,
        content: [{ type: "text", text: job.status === "running"
          ? "请先中止运行中的任务，再删除记录"
          : "请先合并改动并清理独立 worktree，再删除记录" }],
        structuredContent: snap,
      };
    }
    const snap = await buildAppSnapshot(undefined, false, sid);
    return { content: [{ type: "text", text: "deleted" }], structuredContent: snap };
  }
);

const shutdown = (reason) => {
  try {
    upstream.stop(reason, true);
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", () => shutdown("Proxy SIGINT"));
process.on("SIGTERM", () => shutdown("Proxy SIGTERM"));
process.stdin.on("end", () => shutdown("MCP stdin EOF"));
process.stdin.on("close", () => shutdown("MCP stdin closed"));

const transport = new StdioServerTransport();
await server.connect(transport);
