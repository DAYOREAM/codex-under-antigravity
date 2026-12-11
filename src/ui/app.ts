import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

interface Settings {
  model: string;
  reasoningEffort: string;
  sandbox: string;
  approvalPolicy: string;
  maxWaitSeconds: number;
  revision?: number;
}

interface ModelPreset {
  id: string;
  displayName: string;
  efforts: string[];
  defaultEffort?: string;
}

interface JobEvent {
  whipCount?: number;
  ts: string;
  type: string;
  text: string;
}

interface JobPrompt {
  whipCount: number;
  text: string;
  ts: string;
}

interface ChangedFile {
  status: string;
  path: string;
  fileUri?: string;
}

type JobStatus = "running" | "completed" | "failed" | "aborted";

interface JobSummary {
  jobId: string;
  sessionId?: string;
  agentName: string;
  worktreePath?: string;
  threadId?: string;
  title: string;
  cwd?: string;
  status: JobStatus;
  whipCount: number;
  model: string;
  reasoningEffort: string;
  sandbox: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  eventCount: number;
  lastEventText?: string;
}

interface JobTurn {
  whipCount: number;
  startedAt: string;
  finishedAt?: string;
  status: JobStatus;
  response: string;
  error?: string;
  diffStat: string;
  diffText: string;
  changedFiles: ChangedFile[];
}

interface JobDetail extends JobSummary {
  turns: JobTurn[];
  events: JobEvent[];
  prompts: JobPrompt[];
  lastResponse?: string;
  diffStat?: string;
  diffText?: string;
  changedFiles?: ChangedFile[];
  isLiveWorktreeDiff?: boolean;
}

interface SessionSummary {
  sessionId: string;
  label: string;
  jobCount: number;
}

interface RateWindow {
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number | null;
}

interface Snapshot {
  rateLimits?: { primary: RateWindow | null; secondary: RateWindow | null; error: string | null };
  engine: {
    state: "idle" | "starting" | "ready" | "error";
    pid?: number;
    userAgent?: string;
    runningJobs: number;
    lastError?: string;
  };
  activeSessionId?: string;
  models?: ModelPreset[];
  settings: Settings;
  jobs: JobSummary[];
  sessions: SessionSummary[];
  selectedJob?: JobDetail | null;
}

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const ALL_EFFORTS = ["none", "persistent", "minimal", ...DEFAULT_EFFORTS];
const ALLOWED_STATUS_CLASS = new Set<JobStatus>(["running", "completed", "failed", "aborted"]);
const UNBOUND_JOBS_NOTICE = "当前面板尚未绑定到具体会话。可在上方下拉框选择会话，或在对话中派发新任务后自动绑定。";

const app = new App({ name: "codex-overseer-monitor", version: "1.0.0" }, {});

let currentHostTheme: "light" | "dark" | null = null;
const appliedHostStyleKeys = new Set<string>();

function clearHostStyleVariables() {
  for (const key of appliedHostStyleKeys) {
    document.documentElement.style.removeProperty(key);
  }
  appliedHostStyleKeys.clear();
}

function applyHostTheme(ctx?: {
  theme?: "light" | "dark";
  styles?: { variables?: Record<string, string | undefined> };
} | null) {
  const nextTheme = ctx?.theme === "light" || ctx?.theme === "dark" ? ctx.theme : null;
  if (nextTheme) {
    if (nextTheme !== currentHostTheme) {
      clearHostStyleVariables();
    }
    currentHostTheme = nextTheme;
    applyDocumentTheme(nextTheme);
  }
  const vars = ctx?.styles?.variables;
  if (vars && typeof vars === "object") {
    applyHostStyleVariables(vars);
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined) appliedHostStyleKeys.add(key);
    }
  }
}

let currentSnapshot: Snapshot | null = null;
let boundSessionId: string | null = null;
let requestedSessionId: string | null = null;
let requestedJobId: string | null = null;
let sessionDirectory: SessionSummary[] = [];
let renderedSessionOptions = "";
let selectedJobId: string | null = null;
let renderedJobId: string | null = null;
let selectedRound = 0;
let latestRound = 0;
let renderedJobOptions = "";
type DetailTab = "events" | "response" | "diff" | "prompts";
let activeTab: DetailTab = "events";
let renderedPrompts: JobPrompt[] | null = null;
let promptScrollTop = 0;
let settingsCollapsed = false;
let settingsRevision = 0;
let savedRevision = 0;
let viewSeq = 0;
let fetchingSeq = 0;
let pendingMutations = 0;
let pollTimer: number | null = null;
let canSendMessage = false;
let initialized = false;
const whipDraftByJob = new Map<string, string>();
const buttonMarkup = new WeakMap<HTMLElement, string>();

let modelPresets: ModelPreset[] = [];
let renderedModelOptions = "";

const el = {
  engineDot: document.getElementById("engine-dot")!,
  engineText: document.getElementById("engine-text")!,
  engineError: document.getElementById("engine-error")!,
  btnRefresh: document.getElementById("btn-refresh") as HTMLButtonElement,
  btnEngine: document.getElementById("btn-engine") as HTMLButtonElement,
  sessionSelect: document.getElementById("session-select") as HTMLSelectElement,
  settingsToggle: document.getElementById("settings-toggle") as HTMLButtonElement,
  settingsSummary: document.getElementById("settings-summary")!,
  settingsBody: document.getElementById("settings-body")!,
  inputModel: document.getElementById("input-model") as HTMLSelectElement,
  effort: document.getElementById("input-effort") as HTMLInputElement,
  effortLabel: document.getElementById("effort-label")!,
  quotaRefresh: document.getElementById("quota-refresh") as HTMLButtonElement,
  sandboxSeg: document.getElementById("sandbox-seg")!,
  btnSaveSettings: document.getElementById("btn-save-settings") as HTMLButtonElement,
  saveToast: document.getElementById("save-toast")!,
  jobsEmpty: document.getElementById("jobs-empty")!,
  jobSelect: document.getElementById("job-select") as HTMLSelectElement,
  roundStrip: document.getElementById("round-strip")!,
  detailCard: document.getElementById("detail-card")!,
  detailTitle: document.getElementById("detail-title")!,
  detailMeta: document.getElementById("detail-meta")!,
  detailThread: document.getElementById("detail-thread")!,
  btnRefreshDiff: document.getElementById("btn-refresh-diff") as HTMLButtonElement,
  tabEvents: document.getElementById("tab-events")!,
  tabResponse: document.getElementById("tab-response")!,
  tabPrompts: document.getElementById("tab-prompts")!,
  tabDiff: document.getElementById("tab-diff")!,
  diffFiles: document.getElementById("diff-files")!,
  diffContent: document.getElementById("diff-content")!,
  btnAbortJob: document.getElementById("btn-abort-job") as HTMLButtonElement,
  btnDeleteJob: document.getElementById("btn-delete-job") as HTMLButtonElement,
  whipBox: document.getElementById("whip-box")!,
  whipNote: document.getElementById("whip-note") as HTMLTextAreaElement,
  whipToast: document.getElementById("whip-toast")!,
  btnSendWhip: document.getElementById("btn-send-whip") as HTMLButtonElement,
};

let draftSettings: Settings = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  sandbox: "workspace-write",
  approvalPolicy: "never",
  maxWaitSeconds: 25,
};

function isSettingsDirty(): boolean {
  return settingsRevision !== savedRevision;
}

function fmtDuration(startIso: string, endIso?: string): string {
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "";
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
}

function safeStatus(status: string): JobStatus {
  return ALLOWED_STATUS_CLASS.has(status as JobStatus) ? (status as JobStatus) : "failed";
}

function statusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "施工中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(node: HTMLElement, msg: string, isErr = false) {
  node.textContent = msg;
  node.classList.toggle("err", isErr);
  if (msg) {
    window.setTimeout(() => {
      if (node.textContent === msg) node.textContent = "";
    }, 3200);
  }
}

function setButtonList(node: HTMLElement, html: string, key: string): boolean {
  if (buttonMarkup.get(node) === html) return false;
  const focused = document.activeElement;
  const focusKey = focused && node.contains(focused) ? focused.getAttribute(key) : null;
  node.innerHTML = html;
  buttonMarkup.set(node, html);
  if (focusKey !== null) {
    Array.from(node.querySelectorAll<HTMLButtonElement>(`button[${key}]`))
      .find((button) => button.getAttribute(key) === focusKey)?.focus({ preventScroll: true });
  }
  return true;
}

function supportedEfforts() {
  const preset = modelPresets.find((model) => model.id === draftSettings.model);
  return preset?.efforts.length ? preset.efforts : [...new Set([...ALL_EFFORTS, draftSettings.reasoningEffort])];
}

function syncSettingsUi() {
  const ids = modelPresets.map((model) => model.id);
  const options = [...new Set([...ids, currentSnapshot?.settings.model, draftSettings.model].filter((id): id is string => Boolean(id)))];
  const signature = JSON.stringify(options);
  if (signature !== renderedModelOptions) {
    el.inputModel.replaceChildren(...options.map((id) => new Option(id, id)));
    renderedModelOptions = signature;
  }
  el.inputModel.value = draftSettings.model;
  const efforts = supportedEfforts();
  if (!efforts.includes(draftSettings.reasoningEffort)) {
    const preferred = modelPresets.find((model) => model.id === draftSettings.model)?.defaultEffort;
    const rank = ALL_EFFORTS.indexOf(draftSettings.reasoningEffort);
    const distance = (value: string) => ALL_EFFORTS.includes(value) && rank >= 0
      ? Math.abs(ALL_EFFORTS.indexOf(value) - rank) : Infinity;
    draftSettings.reasoningEffort = preferred && efforts.includes(preferred) ? preferred :
      efforts.reduce((best, value) => distance(value) < distance(best) ? value : best);
  }
  el.effort.max = String(efforts.length - 1);
  el.effort.value = String(efforts.indexOf(draftSettings.reasoningEffort));
  el.effort.disabled = efforts.length === 1;
  el.effort.setAttribute("aria-valuetext", draftSettings.reasoningEffort);
  el.effortLabel.textContent = draftSettings.reasoningEffort;
  el.settingsSummary.textContent = `${draftSettings.model} · ${draftSettings.reasoningEffort}`;
  el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
    const active = b.dataset.sandbox === draftSettings.sandbox;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
}

function renderRateLimits(limits: Snapshot["rateLimits"]) {
  for (const key of ["primary", "secondary"] as const) {
    const card = document.getElementById(`quota-${key}`)!;
    const window = limits?.[key];
    const percent = window?.remainingPercent;
    card.querySelector("strong")!.textContent = `${percent ?? "--"}%`;
    card.title = limits?.error ?? "";
    const bar = card.querySelector("i")!;
    bar.style.width = `${percent ?? 0}%`;
    bar.style.backgroundColor = percent !== undefined && percent > 50 ? "#299463" :
      percent !== undefined && percent > 20 ? "#c89219" : "#d84f52";
    const minutes = window?.resetsAt ? Math.max(0, Math.ceil((window.resetsAt - Date.now()) / 60000)) : null;
    const hours = minutes === null ? 0 : Math.floor(minutes / 60);
    card.querySelector("small")!.textContent = minutes === null ? "暂无重置时间" :
      `${hours ? hours + "h " : ""}${minutes % 60}m 后重置`;
  }
}

function renderSessionPicker() {
  const options = sessionDirectory.map(({ sessionId, label, jobCount }) => ({
    id: sessionId,
    text: `${label} · ${jobCount}任务`,
  }));
  if (!boundSessionId) {
    options.unshift({ id: "", text: "选择会话（未绑定）..." });
  } else if (!options.some(({ id }) => id === boundSessionId)) {
    options.unshift({ id: boundSessionId, text: boundSessionId.slice(0, 12) });
  }
  const signature = JSON.stringify(options);
  if (renderedSessionOptions !== signature) {
    el.sessionSelect.replaceChildren(...options.map(({ id, text }) => {
      const option = new Option(text, id);
      option.disabled = id === "";
      return option;
    }));
    renderedSessionOptions = signature;
  }
  el.sessionSelect.value = boundSessionId ?? "";
}

function sessionArgs(): Record<string, string> {
  return boundSessionId ? { session_id: boundSessionId } : {};
}

function showJobsEmpty() {
  el.detailCard.hidden = true;
  el.jobsEmpty.hidden = false;
  el.jobsEmpty.textContent = boundSessionId ? "当前会话暂无任务。" : UNBOUND_JOBS_NOTICE;
}

function renderSnapshot(snap: Snapshot) {
  if (boundSessionId && currentSnapshot?.jobs.length && !snap.jobs.length) {
    boundSessionId = null;
  }
  currentSnapshot = snap;
  sessionDirectory = snap.sessions;
  renderSessionPicker();
  modelPresets = snap.models ?? [];
  renderRateLimits(snap.rateLimits);

  el.engineDot.className = "dot";
  if (snap.engine.runningJobs > 0) {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = `施工中 · ${snap.engine.runningJobs}`;
    el.btnEngine.textContent = "重启引擎";
  } else if (snap.engine.state === "ready") {
    el.engineDot.classList.add("ready");
    el.engineText.textContent = "已就绪";
    el.btnEngine.textContent = "停止引擎";
  } else if (snap.engine.state === "starting") {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = "启动中";
    el.btnEngine.textContent = "停止引擎";
  } else if (snap.engine.state === "error") {
    el.engineDot.classList.add("error");
    el.engineText.textContent = "异常";
    el.btnEngine.textContent = "重启引擎";
  } else {
    el.engineText.textContent = "待命";
    el.btnEngine.textContent = "预热引擎";
  }

  if (snap.engine.lastError) {
    el.engineError.style.display = "block";
    el.engineError.textContent = snap.engine.lastError;
  } else {
    el.engineError.style.display = "none";
    el.engineError.textContent = "";
  }

  if (!isSettingsDirty()) draftSettings = { ...snap.settings };
  syncSettingsUi();

  const detail = snap.selectedJob;
  selectedJobId = detail?.jobId ?? null;
  if (!detail) {
    renderedJobId = null;
    showJobsEmpty();
    return;
  }

  const options = snap.jobs.map((job) => [job.jobId, job.title, statusLabel(safeStatus(job.status))]);
  const signature = JSON.stringify(options);
  if (renderedJobOptions !== signature) {
    el.jobSelect.replaceChildren(...options.map(([id, title, status]) => new Option(title + " · " + status, id)));
    renderedJobOptions = signature;
  }
  el.jobSelect.hidden = snap.jobs.length <= 1;
  el.jobSelect.value = detail.jobId;
  el.jobsEmpty.hidden = true;
  el.detailCard.hidden = false;
  const switchedJob = renderedJobId !== detail.jobId;
  renderedJobId = detail.jobId;
  el.btnAbortJob.disabled = false;
  el.btnDeleteJob.disabled = false;

  const detailStatus = safeStatus(detail.status);
  el.detailTitle.textContent = detail.title;
  el.detailMeta.textContent = `${detail.agentName} · ${statusLabel(detailStatus)} · ${fmtDuration(detail.startedAt, detail.finishedAt)}`;
  el.detailThread.textContent = detail.threadId ? detail.threadId.slice(0, 14) : detail.jobId;

  if (switchedJob) {
    el.whipToast.textContent = "";
    el.whipNote.value = whipDraftByJob.get(detail.jobId) || "";
    el.btnSendWhip.disabled = false;
  }

  renderRound(detail, switchedJob);
  el.btnAbortJob.style.display = detailStatus === "running" ? "inline-block" : "none";
  el.btnDeleteJob.style.display = detailStatus === "running" || detail.worktreePath ? "none" : "inline-block";
  el.whipBox.style.display = canSendMessage && detail.threadId ? "flex" : "none";
}

function eventsByRound(events: JobEvent[], prompts: JobPrompt[]) {
  const grouped = new Map<number, JobEvent[]>();
  const promptStarts = prompts.map(({ whipCount, ts }) => ({ whipCount, time: Date.parse(ts) }))
    .sort((a, b) => b.whipCount - a.whipCount);
  let round = 0;
  let sawWhipMarker = false;
  for (const event of events) {
    if (event.whipCount !== undefined) round = event.whipCount;
    else if (event.type === "whip") {
      const marker = /第\s*(\d+)\s*鞭/.exec(event.text);
      const markedRound = Number(marker?.[1]);
      round = Number.isSafeInteger(markedRound) && markedRound > 0 ? markedRound : round + 1;
    }
    if (event.type === "whip") sawWhipMarker = true;
    let eventRound = round;
    if (!sawWhipMarker && event.whipCount === undefined && promptStarts.length) {
      const time = Date.parse(event.ts);
      const prompt = promptStarts.find((start) => start.time <= time);
      eventRound = Math.max(round, prompt?.whipCount ?? 0);
    }
    if (!grouped.has(eventRound)) grouped.set(eventRound, []);
    grouped.get(eventRound)!.push(event);
  }
  return grouped;
}

function renderRound(detail: JobDetail, switchedJob = false, roundChanged = false) {
  const grouped = eventsByRound(detail.events, detail.prompts);
  const turns = new Map(detail.turns.map((turn) => [turn.whipCount, turn]));
  const rounds = new Set([detail.whipCount, ...turns.keys(), ...grouped.keys(), ...detail.prompts.map((p) => p.whipCount)]);
  // Older records may have lost their first events or never stored prompts.
  if (!turns.size) {
    for (let round = Math.max(0, detail.whipCount - 19); round < detail.whipCount; round++) rounds.add(round);
  }
  const roundNumbers = [...rounds].sort((a, b) => a - b);
  const newest = roundNumbers.at(-1)!;
  const followLatest = switchedJob || newest > latestRound || !rounds.has(selectedRound);
  if (followLatest) selectedRound = newest;
  latestRound = newest;

  const markup = roundNumbers.map((round) => {
    const lastEvent = grouped.get(round)?.at(-1)?.type;
    const status = turns.get(round)?.status ?? (round === detail.whipCount ? detail.status :
      lastEvent === "done" ? "completed" : lastEvent === "error" ? "failed" :
      lastEvent === "abort" ? "aborted" : undefined);
    const label = "第 " + (round + 1) + " 轮";
    const description = status ? label + " · " + statusLabel(status) : label;
    const dotClass = status ? safeStatus(status) : "";
    return `<button type="button" class="round-pill" data-round="${round}" aria-pressed="${round === selectedRound}" aria-label="${description}"><span class="round-dot ${dotClass}" aria-hidden="true"></span>${label}</button>`;
  }).join("");
  setButtonList(el.roundStrip, markup, "data-round");
  if (followLatest || roundChanged) {
    const pill = el.roundStrip.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
    const strip = el.roundStrip.getBoundingClientRect();
    if (pill && pill.left < strip.left) el.roundStrip.scrollLeft += pill.left - strip.left;
    else if (pill && pill.right > strip.right) el.roundStrip.scrollLeft += pill.right - strip.right;
  }

  const turn = turns.get(selectedRound);
  const events = grouped.get(selectedRound) ?? [];
  if (events.length === 0) {
    el.tabEvents.innerHTML = '<div style="color:var(--ink-3)">本轮暂无事件</div>';
  } else {
    const nearBottom =
      el.tabEvents.scrollHeight - el.tabEvents.scrollTop - el.tabEvents.clientHeight < 40;
    el.tabEvents.innerHTML = events
      .map(
        (ev) =>
          `<div class="event-line"><span class="event-time">${escapeHtml(fmtTime(ev.ts))}</span><span class="event-type">${escapeHtml(ev.type)}</span><span class="event-msg">${escapeHtml(ev.text)}</span></div>`
      )
      .join("");
    if (nearBottom || followLatest || roundChanged) {
      el.tabEvents.scrollTop = el.tabEvents.scrollHeight;
    }
  }

  const isLatest = selectedRound === detail.whipCount;
  const response = turn?.response ?? (isLatest ? detail.lastResponse : undefined);
  const error = turn?.error ?? (isLatest && !turn ? detail.error : undefined);
  el.tabResponse.textContent = error ? ("错误：" + error + "\n\n" + (response || "")).trim()
    : response || (!turn && !isLatest
      ? "（该历史任务在升级前未分轮保存早期回复）"
      : "（Codex 尚未返回最终回复）");

  const prompt = detail.prompts.find((entry) => entry.whipCount === selectedRound);
  renderPrompts(prompt ? [prompt] : [], followLatest || roundChanged);

  const liveDiff = isLatest && detail.isLiveWorktreeDiff;
  const diff = isLatest && (liveDiff || !turn) ? detail : turn;
  const files = diff?.changedFiles ?? [];
  const filesHtml = files.map((f) =>
    `<button type="button" class="file-pill" data-uri="${escapeHtml(f.fileUri || "")}" title="点击打开文件">${escapeHtml(f.status)} ${escapeHtml(f.path)}</button>`
  ).join("");
  if (setButtonList(el.diffFiles, filesHtml, "data-uri")) {
    el.diffFiles.querySelectorAll<HTMLButtonElement>(".file-pill").forEach((pill) => {
      pill.addEventListener("click", async () => {
        const uri = pill.dataset.uri;
        if (!uri) return;
        try {
          const res = await app.request(
            {
              method: "com.google.antigravity/toggle-aux-pane",
              params: { tabType: "fileView", uri },
            },
            z.object({ isError: z.boolean().optional() }).passthrough()
          );
          if (res?.isError) {
            showToast(el.whipToast, "当前视图不支持直接打开文件标签页", true);
          }
        } catch {
          showToast(el.whipToast, "当前视图不支持直接打开文件标签页", true);
        }
      });
    });
  }
  const diffPrefix = liveDiff ? "[当前工作区实时 Diff]\n" : "";
  const text = diff?.diffText || diff?.diffStat;
  el.diffContent.textContent = text ? diffPrefix + text : "（本轮暂无 git diff）";
  el.btnRefreshDiff.title = isLatest ? "刷新当前工作区 Diff" : "刷新当前工作区 Diff 并切换到最新一轮";
  if (followLatest || roundChanged) {
    el.tabResponse.scrollTop = 0;
    el.diffContent.scrollTop = 0;
  }
}

function renderPrompts(prompts: JobPrompt[], switchedJob: boolean) {
  const previous = renderedPrompts;
  if (!switchedJob && previous && previous.length === prompts.length && prompts.every((prompt, index) => {
    const prev = previous[index];
    return prompt.whipCount === prev.whipCount && prompt.text === prev.text && prompt.ts === prev.ts;
  })) return;

  if (switchedJob) promptScrollTop = 0;
  else if (!el.tabPrompts.hidden) promptScrollTop = el.tabPrompts.scrollTop;

  const content = document.createDocumentFragment();
  if (!prompts.length) {
    const hint = document.createElement("p");
    hint.className = "empty";
    hint.textContent = "（本轮暂无已保存的派活指令）";
    content.append(hint);
  }
  for (const prompt of prompts) {
    const entry = document.createElement("article");
    entry.className = "prompt-entry";
    const header = document.createElement("header");
    header.className = "prompt-header";
    const label = document.createElement("strong");
    label.textContent = prompt.whipCount === 0 ? "初始派活" : `第 ${prompt.whipCount} 鞭返工`;
    const time = document.createElement("time");
    time.dateTime = prompt.ts;
    time.textContent = new Date(prompt.ts).toLocaleString();
    header.append(label, time);
    const body = document.createElement("p");
    body.className = "prompt-text";
    body.textContent = prompt.text;
    entry.append(header, body);
    content.append(entry);
  }
  el.tabPrompts.replaceChildren(content);
  if (!el.tabPrompts.hidden) el.tabPrompts.scrollTop = promptScrollTop;
  renderedPrompts = prompts;
}

function updateActiveTab() {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === activeTab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.tabEvents.hidden = activeTab !== "events";
  el.tabResponse.hidden = activeTab !== "response";
  const promptsHidden = activeTab !== "prompts";
  if (el.tabPrompts.hidden !== promptsHidden) {
    if (promptsHidden) promptScrollTop = el.tabPrompts.scrollTop;
    el.tabPrompts.hidden = promptsHidden;
    if (!promptsHidden) el.tabPrompts.scrollTop = promptScrollTop;
  }
  el.tabDiff.hidden = activeTab !== "diff";
  el.btnRefreshDiff.style.display = activeTab === "diff" ? "inline-block" : "none";
}

function scheduleNextPoll(ms: number) {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!pendingMutations) void fetchSnapshot(false);
  }, ms);
}

function beginViewRequest(): number {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
  return ++viewSeq;
}

type SnapshotResult = {
  isError?: boolean;
  structuredContent?: Snapshot;
  content?: Array<{ text?: string }>;
};

function applySnapshot(seq: number, snap?: Snapshot) {
  if (seq !== viewSeq || !snap) return;
  if ((snap.activeSessionId ?? null) !== boundSessionId && (boundSessionId || snap.jobs.length)) return;
  renderSnapshot(snap);
}

function resetSessionBinding(sessionId: string | null, jobId: string | null = null) {
  beginViewRequest();
  boundSessionId = sessionId;
  currentSnapshot = null;
  renderedJobId = null;
  setButtonList(el.roundStrip, "", "data-round");
  el.jobSelect.hidden = true;
  renderedJobOptions = "";
  el.detailCard.hidden = true;
  el.jobsEmpty.hidden = Boolean(sessionId);
  if (!sessionId) showJobsEmpty();
  selectedJobId = jobId;
  activeTab = "events";
  updateActiveTab();
  el.tabEvents.replaceChildren();
  el.tabResponse.replaceChildren();
  el.tabPrompts.replaceChildren();
  renderedPrompts = null;
  promptScrollTop = 0;
  el.diffContent.replaceChildren();
  setButtonList(el.diffFiles, "", "data-uri");
  el.whipNote.value = "";
  el.whipToast.textContent = "";
  el.btnSendWhip.disabled = false;
  renderSessionPicker();
}

function selectJob(jobId: string) {
  selectedJobId = jobId;
  if (initialized) void fetchSnapshot(false);
}

async function mutateSnapshot(
  name: string,
  args: Record<string, string>,
  onResult?: (res: SnapshotResult, current: boolean) => void
) {
  const seq = beginViewRequest();
  pendingMutations += 1;
  try {
    const res = await app.callServerTool({ name, arguments: args }) as SnapshotResult;
    onResult?.(res, seq === viewSeq);
    applySnapshot(seq, res.structuredContent);
    return seq === viewSeq ? res : undefined;
  } catch (error) {
    if (seq === viewSeq) throw error;
  } finally {
    pendingMutations -= 1;
    if (!pendingMutations && fetchingSeq !== viewSeq) scheduleNextPoll(seq === viewSeq ? 1500 : 0);
  }
}

async function fetchSnapshot(refreshGit = false, refreshRateLimits = false) {
  const reqSeq = beginViewRequest();
  fetchingSeq = reqSeq;
  const requestedJobId = selectedJobId;
  let nextMs = 4500;
  try {
    const res = (await app.callServerTool({
      name: "app_get_snapshot",
      arguments: {
        ...sessionArgs(),
        ...(requestedJobId ? { job_id: requestedJobId } : {}),
        ...(refreshRateLimits ? { refresh_rate_limits: true } : {}),
        ...(refreshGit ? { refresh_git: true } : {}),
      },
    })) as SnapshotResult;

    // Discard stale responses from earlier polls or old selections
    if (reqSeq !== viewSeq) return;

    if (res?.isError || !res?.structuredContent) {
      el.engineDot.className = "dot error";
      el.engineText.textContent = "拉取失败";
      return;
    }

    const snap = res.structuredContent;
    // An unbound request can resolve to a session when the host supplies conversation metadata.
    if (!boundSessionId && snap.activeSessionId && snap.jobs.length &&
        (!requestedSessionId || snap.activeSessionId === requestedSessionId)) {
      resetSessionBinding(snap.activeSessionId);
      void fetchSnapshot(false);
      return;
    }
    applySnapshot(reqSeq, snap);
    nextMs = snap.engine.runningJobs > 0 ? 1500 : 4500;
  } catch {
    if (reqSeq !== viewSeq) return;
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接断开";
  } finally {
    if (fetchingSeq === reqSeq) fetchingSeq = 0;
    if (reqSeq === viewSeq) {
      scheduleNextPoll(nextMs);
    }
  }
}

el.sessionSelect.addEventListener("change", () => {
  const sessionId = el.sessionSelect.value;
  if (!sessionId || sessionId === boundSessionId) return;
  resetSessionBinding(sessionId);
  void fetchSnapshot(false);
});
el.settingsToggle.addEventListener("click", () => {
  settingsCollapsed = !settingsCollapsed;
  el.settingsBody.classList.toggle("collapsed", settingsCollapsed);
  el.settingsToggle.setAttribute("aria-expanded", String(!settingsCollapsed));
});

el.effort.addEventListener("input", () => {
  draftSettings.reasoningEffort = supportedEfforts()[el.effort.valueAsNumber];
  settingsRevision += 1;
  syncSettingsUi();
});

el.inputModel.addEventListener("change", () => {
  draftSettings.model = el.inputModel.value;
  settingsRevision += 1;
  syncSettingsUi();
});

el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    draftSettings.sandbox = btn.dataset.sandbox || "workspace-write";
    settingsRevision += 1;
    syncSettingsUi();
  });
});

el.btnSaveSettings.addEventListener("click", async () => {
  const model = el.inputModel.value.trim();
  if (!model) {
    showToast(el.saveToast, "模型名不能为空", true);
    return;
  }
  const savingRevision = settingsRevision;
  el.btnSaveSettings.disabled = true;
  try {
    const res = await mutateSnapshot("app_update_settings", {
      ...sessionArgs(),
      model,
      reasoning_effort: draftSettings.reasoningEffort,
      sandbox: draftSettings.sandbox,
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    }, (result) => {
      if (!result.isError && settingsRevision === savingRevision) savedRevision = savingRevision;
    });

    if (!res) return;
    if (res.isError) {
      showToast(el.saveToast, "保存失败", true);
      return;
    }
    showToast(el.saveToast, "已保存，下一单生效");
  } catch (e) {
    showToast(el.saveToast, `保存失败: ${String(e)}`, true);
  } finally {
    el.btnSaveSettings.disabled = false;
  }
});

el.quotaRefresh.addEventListener("click", async () => {
  el.quotaRefresh.disabled = true;
  el.quotaRefresh.textContent = "刷新中…";
  try {
    await fetchSnapshot(false, true);
  } finally {
    el.quotaRefresh.disabled = false;
    el.quotaRefresh.textContent = "刷新";
  }
});

el.btnRefresh.addEventListener("click", () => void fetchSnapshot(false));
el.btnRefreshDiff.addEventListener("click", () => {
  const detail = currentSnapshot?.selectedJob;
  if (!detail || detail.jobId !== selectedJobId) return;
  selectedRound = latestRound;
  renderRound(detail, false, true);
  void fetchSnapshot(true);
});

el.jobSelect.addEventListener("change", () => selectJob(el.jobSelect.value));
el.roundStrip.addEventListener("click", (event) => {
  const pill = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-round]");
  const detail = currentSnapshot?.selectedJob;
  if (!pill || !detail) return;
  selectedRound = Number(pill.dataset.round);
  renderRound(detail, false, true);
});

el.btnEngine.addEventListener("click", async () => {
  el.btnEngine.disabled = true;
  try {
    const state = currentSnapshot?.engine.state;
    const action =
      state === "idle"
        ? "start"
        : state === "ready" && (currentSnapshot?.engine.runningJobs ?? 0) === 0
          ? "stop"
          : "restart";
    const res = await mutateSnapshot("app_control_engine", {
      ...sessionArgs(),
      action,
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    });
    if (res?.isError) showToast(el.saveToast, res.content?.[0]?.text || "引擎操作失败", true);
  } catch (error) {
    showToast(el.saveToast, String(error), true);
  } finally {
    el.btnEngine.disabled = false;
  }
});

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeTab = (btn.dataset.tab as DetailTab) || "events";
    updateActiveTab();
  });
});

el.btnAbortJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!boundSessionId || !targetId || targetId !== selectedJobId) return;
  el.btnAbortJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_abort_job", { ...sessionArgs(), job_id: targetId });
    if (res?.isError) {
      showToast(el.whipToast, res.content?.[0]?.text || "急停失败", true);
    }
  } catch (error) {
    showToast(el.whipToast, String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnAbortJob.disabled = false;
  }
});

el.btnDeleteJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!boundSessionId || !targetId || targetId !== selectedJobId) return;
  el.btnDeleteJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_delete_job", { ...sessionArgs(), job_id: targetId });
    if (res?.isError) {
      showToast(el.whipToast, res.content?.[0]?.text || "无法删除", true);
      return;
    }
    if (!res) return;
    whipDraftByJob.delete(targetId);
  } catch (error) {
    showToast(el.whipToast, String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnDeleteJob.disabled = false;
  }
});

el.whipNote.addEventListener("input", () => {
  if (renderedJobId) whipDraftByJob.set(renderedJobId, el.whipNote.value);
});

el.btnSendWhip.addEventListener("click", async () => {
  const note = el.whipNote.value.trim();
  const targetId = renderedJobId;
  if (!note || !targetId || targetId !== selectedJobId) {
    showToast(el.whipToast, "请先输入整改意见", true);
    return;
  }
  el.btnSendWhip.disabled = true;
  try {
    const res = (await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `请调用 Codex CLI 的 codex_whip 工具对任务 ${targetId} 抽鞭子返工，具体要求：${note}`,
        },
      ],
    })) as { isError?: boolean } | undefined;
    if (renderedJobId !== targetId) return;
    if (res?.isError) {
      showToast(el.whipToast, "发送被宿主拒绝，内容已保留", true);
      return;
    }
    el.whipNote.value = "";
    whipDraftByJob.delete(targetId);
    showToast(el.whipToast, "已发回对话");
  } catch (e) {
    if (renderedJobId === targetId) showToast(el.whipToast, `发送失败: ${String(e)}`, true);
  } finally {
    if (renderedJobId === targetId) el.btnSendWhip.disabled = false;
  }
});

app.ontoolinput = ({ arguments: args }) => {
  requestedSessionId = typeof args?.session_id === "string" && args.session_id.trim() ? args.session_id : null;
  requestedJobId = typeof args?.job_id === "string" ? args.job_id : null;
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as Pick<Snapshot, "engine" | "settings" | "activeSessionId" | "selectedJob"> | undefined;
  if (result.isError || !sc?.engine || !sc.settings) {
    requestedSessionId = null;
    requestedJobId = null;
    return;
  }

  const sid = sc.activeSessionId;
  if (requestedSessionId && sid !== requestedSessionId) return;
  const focusJobId = requestedJobId;
  requestedSessionId = null;
  requestedJobId = null;

  const bindsSession = sid && sid !== boundSessionId;
  const focusesJob = sid === boundSessionId && focusJobId &&
    sc.selectedJob?.jobId === focusJobId && focusJobId !== selectedJobId;
  if (bindsSession) {
    resetSessionBinding(sid, sc.selectedJob?.jobId ?? null);
  } else if (focusesJob) {
    selectedJobId = focusJobId;
  }
  if (initialized && (!pendingMutations || bindsSession || focusesJob)) void fetchSnapshot(false);
};

app.onhostcontextchanged = (ctx) => {
  applyHostTheme(ctx);
};

async function init() {
  await app.connect();
  applyHostTheme(app.getHostContext());
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps && (caps.message || caps.sendMessage));
  updateActiveTab();
  renderSessionPicker();
  showJobsEmpty();
  syncSettingsUi();
  initialized = true;
  await fetchSnapshot(false);
}

void init();
