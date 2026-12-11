import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const DEFAULT_TIMEOUT_SEC = 1800;
const LIVENESS_GRACE_MS = 15_000;
const POLL_INTERVAL_MS = 5000;
const MAX_TIMER_MS = 2_147_483_647;
const terminalStatuses = new Set(["completed", "failed", "aborted"]);
const transientErrors = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);

function parseCounter(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Expected a nonnegative integer counter.");
  }
  return Number(value);
}

function parseOptionalSeconds(value, flagName) {
  const sec = Number(value);
  const ms = sec * 1000;
  if (!Number.isFinite(sec) || sec < 0 || ms > MAX_TIMER_MS) {
    throw new Error(`Invalid ${flagName} value.`);
  }
  return { sec, ms };
}

function jobSpec(jobId, whip) {
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId ?? "")) throw new Error("Invalid job ID.");
  const whipCount = parseCounter(whip);
  return { jobId, whipCount, name: `${jobId}.w${whipCount}.json` };
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      job: { type: "string" },
      whip: { type: "string" },
      jobs: { type: "string" },
      mode: { type: "string", default: "all" },
      timeout: { type: "string", default: String(DEFAULT_TIMEOUT_SEC) },
      "stall-timeout": { type: "string", default: "0" },
    },
  });
  const {
    "data-dir": dataDir,
    job,
    jobs,
    whip,
    mode,
    timeout,
    "stall-timeout": stallTimeout,
  } = values;
  const parsedTimeout = parseOptionalSeconds(timeout, "--timeout");
  const parsedStall = parseOptionalSeconds(stallTimeout, "--stall-timeout");
  if (!dataDir?.trim() || (job === undefined) === (jobs === undefined) ||
      (jobs !== undefined && whip !== undefined) || !["any", "all"].includes(mode)) {
    throw new Error("Invalid waiter arguments.");
  }
  const specs = job !== undefined ? [jobSpec(job, whip ?? "0")] : jobs.split(",").map((entry) => {
    const [id, count, ...extra] = entry.split(":");
    if (count === undefined || extra.length) throw new Error("Expected jobId:whip entries.");
    return jobSpec(id, count);
  });
  if (new Set(specs.map(({ name }) => name)).size !== specs.length) {
    throw new Error("Duplicate job and whip entry.");
  }
  return {
    dataDir,
    specs,
    single: job !== undefined,
    mode,
    timeoutSec: parsedTimeout.sec,
    timeoutMs: parsedTimeout.ms,
    stallTimeoutSec: parsedStall.sec,
    stallTimeoutMs: parsedStall.ms,
  };
}

function readJsonFile(file) {
  try {
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && !transientErrors.has(error.code)) throw error;
  }
  return undefined;
}

function readSignal(dir, name) {
  return readJsonFile(path.join(dir, name));
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function ownerPid(instanceId) {
  return Number(String(instanceId || "").match(/^inst_(\d+)_/)?.[1]) || 0;
}

function parseIsoMs(value) {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function inspectJobsFile(dataDir) {
  const raw = readJsonFile(path.join(dataDir, "jobs.json"));
  if (!Array.isArray(raw)) return null;
  const map = new Map();
  for (const job of raw) {
    if (job && typeof job.jobId === "string") map.set(job.jobId, job);
  }
  return map;
}

function inspectPendingHealth({ dataDir, signalsDir, heartbeatsDir, pending, completed, waitStartMs, stallTimeoutSec, stallTimeoutMs }) {
  if (!pending.length) return null;
  const jobsMap = inspectJobsFile(dataDir);
  const now = Date.now();
  const elapsedMs = now - waitStartMs;
  const deadJobs = [];
  const supersededJobs = [];
  const stalledJobs = [];
  const recoveredTerminal = [];

  for (const spec of pending) {
    const { jobId, whipCount, name } = spec;
    const heartbeat = readJsonFile(path.join(heartbeatsDir, name));
    const jobRecord = jobsMap ? jobsMap.get(jobId) : undefined;

    if (jobRecord) {
      if (jobRecord.whipCount === whipCount && terminalStatuses.has(jobRecord.status)) {
        const latestSignal = readSignal(signalsDir, name);
        if (latestSignal?.jobId === jobId && latestSignal.whipCount === whipCount && terminalStatuses.has(latestSignal.status)) {
          recoveredTerminal.push(latestSignal);
        } else {
          recoveredTerminal.push({
            jobId,
            whipCount,
            status: jobRecord.status,
            threadId: jobRecord.threadId ?? null,
            finishedAt: jobRecord.finishedAt ?? null,
            error: typeof jobRecord.error === "string" ? jobRecord.error.slice(0, 1200) : null,
            source: "jobs.json",
          });
        }
        continue;
      }

      if (typeof jobRecord.whipCount === "number" && jobRecord.whipCount > whipCount) {
        const latestSignal = readSignal(signalsDir, name);
        if (latestSignal?.jobId === jobId && latestSignal.whipCount === whipCount && terminalStatuses.has(latestSignal.status)) {
          recoveredTerminal.push(latestSignal);
        } else {
          supersededJobs.push({
            jobId,
            whipCount,
            currentWhipCount: jobRecord.whipCount,
            currentStatus: jobRecord.status,
          });
        }
        continue;
      }

      const pid = (heartbeat?.jobId === jobId && heartbeat.whipCount === whipCount && Number.isSafeInteger(heartbeat.pid))
        ? heartbeat.pid
        : ownerPid(jobRecord.ownerInstanceId);
      if (pid > 0 && !isPidAlive(pid)) {
        // Re-check signal once before concluding owner exit to avoid exit-after-signal races.
        const latestSignal = readSignal(signalsDir, name);
        if (latestSignal?.jobId === jobId && latestSignal.whipCount === whipCount && terminalStatuses.has(latestSignal.status)) {
          recoveredTerminal.push(latestSignal);
        } else {
          deadJobs.push({ jobId, whipCount, pid, reason: "owner_pid_dead" });
        }
        continue;
      }
    } else if (jobsMap !== null && elapsedMs >= LIVENESS_GRACE_MS) {
      const latestSignal = readSignal(signalsDir, name);
      if (latestSignal?.jobId === jobId && latestSignal.whipCount === whipCount && terminalStatuses.has(latestSignal.status)) {
        recoveredTerminal.push(latestSignal);
      } else {
        deadJobs.push({ jobId, whipCount, reason: "job_not_found" });
      }
      continue;
    }

    if (stallTimeoutMs > 0 && elapsedMs >= Math.min(stallTimeoutMs, LIVENESS_GRACE_MS)) {
      const hbMs = (heartbeat?.jobId === jobId && heartbeat.whipCount === whipCount)
        ? parseIsoMs(heartbeat.updatedAt)
        : 0;
      const recMs = (jobRecord && jobRecord.whipCount === whipCount)
        ? Math.max(parseIsoMs(jobRecord.updatedAt), parseIsoMs(jobRecord.startedAt))
        : 0;
      const lastActivityMs = Math.max(hbMs, recMs);
      if (lastActivityMs > 0 && now - lastActivityMs >= stallTimeoutMs) {
        stalledJobs.push({
          jobId,
          whipCount,
          lastActivityAt: new Date(lastActivityMs).toISOString(),
          idleSec: Math.floor((now - lastActivityMs) / 1000),
          lastEventType: heartbeat?.lastEventType ?? null,
        });
      }
    }
  }

  return { recoveredTerminal, deadJobs, supersededJobs, stalledJobs };
}

async function waitForSignal({ dataDir, specs, single, mode, timeoutSec, timeoutMs, stallTimeoutSec, stallTimeoutMs }) {
  const signalsDir = path.join(dataDir, "signals");
  const heartbeatsDir = path.join(dataDir, "heartbeats");
  const names = new Set(specs.map(({ name }) => name));
  const waitStartMs = Date.now();

  function collectSignals() {
    const completed = [];
    const pending = [];
    for (const spec of specs) {
      const signal = readSignal(signalsDir, spec.name);
      if (signal?.jobId === spec.jobId && signal.whipCount === spec.whipCount && terminalStatuses.has(signal.status)) {
        completed.push(signal);
      } else {
        pending.push(spec);
      }
    }
    return { completed, pending };
  }

  function matchCompletion(completed, pending) {
    if (single && completed.length) return completed[0];
    if (!single && mode === "all" && !pending.length) return { mode, completed };
    if (!single && mode === "any" && completed.length) {
      return {
        mode,
        completed,
        pending: pending.map(({ jobId, whipCount }) => ({ jobId, whipCount })),
      };
    }
    return undefined;
  }

  function evaluateState(checkHealth = false) {
    const { completed, pending } = collectSignals();
    const done = matchCompletion(completed, pending);
    if (done) return { result: done, completed, pending };
    if (!checkHealth || !pending.length) {
      return { result: undefined, completed, pending };
    }

    const health = inspectPendingHealth({
      dataDir,
      signalsDir,
      heartbeatsDir,
      pending,
      completed,
      waitStartMs,
      stallTimeoutSec,
      stallTimeoutMs,
    });
    if (!health) return { result: undefined, completed, pending };

    const mergedCompleted = health.recoveredTerminal.length
      ? [...completed, ...health.recoveredTerminal]
      : completed;
    const recoveredIds = new Set(health.recoveredTerminal.map((item) => `${item.jobId}:${item.whipCount}`));
    const remainingPending = health.recoveredTerminal.length
      ? pending.filter((spec) => !recoveredIds.has(`${spec.jobId}:${spec.whipCount}`))
      : pending;

    const recoveredDone = matchCompletion(mergedCompleted, remainingPending);
    if (recoveredDone) return { result: recoveredDone, completed: mergedCompleted, pending: remainingPending };

    const pendingSummary = remainingPending.map(({ jobId, whipCount }) => ({ jobId, whipCount }));
    if (health.deadJobs.length) {
      return {
        result: {
          trigger: "owner_exited",
          stillRunning: remainingPending.length > health.deadJobs.length,
          deadJobs: health.deadJobs,
          completed: mergedCompleted,
          pending: pendingSummary,
        },
        completed: mergedCompleted,
        pending: remainingPending,
      };
    }
    if (health.supersededJobs.length) {
      return {
        result: {
          trigger: "superseded",
          stillRunning: remainingPending.length > health.supersededJobs.length,
          supersededJobs: health.supersededJobs,
          completed: mergedCompleted,
          pending: pendingSummary,
        },
        completed: mergedCompleted,
        pending: remainingPending,
      };
    }
    if (health.stalledJobs.length) {
      return {
        result: {
          trigger: "stalled",
          stallTimeoutSec,
          stillRunning: true,
          stalledJobs: health.stalledJobs,
          completed: mergedCompleted,
          pending: pendingSummary,
        },
        completed: mergedCompleted,
        pending: remainingPending,
      };
    }
    return { result: undefined, completed: mergedCompleted, pending: remainingPending };
  }

  const existing = evaluateState(true);
  if (existing.result) return existing.result;

  fs.mkdirSync(signalsDir, { recursive: true });
  return new Promise((resolve, reject) => {
    let watcher;
    let fallback;
    let timeout;

    function finish(result, error) {
      watcher?.close();
      clearInterval(fallback);
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    }

    function check({ deadline = false, health = false } = {}) {
      try {
        const state = evaluateState(health || deadline);
        if (state.result) {
          finish(state.result);
          return;
        }
        if (deadline) {
          finish({
            trigger: "timeout",
            timeoutSec,
            stillRunning: state.pending.length > 0,
            completed: state.completed,
            pending: state.pending.map(({ jobId, whipCount }) => ({ jobId, whipCount })),
          });
        }
      } catch (error) {
        finish(undefined, error);
      }
    }

    try {
      watcher = fs.watch(signalsDir, (_event, changedFile) => {
        if (!changedFile || names.has(changedFile)) check({ health: false });
      });
      watcher.on("error", () => watcher.close());
    } catch {
      // The periodic read also works when the filesystem cannot be watched.
    }
    fallback = setInterval(() => check({ health: true }), POLL_INTERVAL_MS);
    if (timeoutMs > 0) {
      timeout = setTimeout(() => check({ deadline: true, health: true }), timeoutMs);
    }
    check({ health: false });
  });
}

try {
  const options = readOptions();
  const result = await waitForSignal(options);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  console.error("Usage: node scripts/wait-job.mjs --data-dir <dir> (--job <id> [--whip <n>] | --jobs <id:n,...> [--mode any|all]) [--timeout <sec>] [--stall-timeout <sec>]");
  process.exitCode = 1;
}
