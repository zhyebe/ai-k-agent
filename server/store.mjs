import crypto from "node:crypto";
import { indexSkill, sortSkillsForConsideration } from "./rag.mjs";
import { entryQuantityForTask } from "./order-quantity.mjs";
import { DEFAULT_SESSION_CLOSE, parseSessionClose } from "./exit-policy.mjs";
import { effectiveTradingSession } from "./trading-session.mjs";
import { publicProvider as formatPublicProvider, providerIdentityKey } from "./provider.mjs";

const isoNow = () => new Date().toISOString();
const maxAgentRuns = 100;
const maxAgentOutputLines = 1200;
const stateSubscribers = new Set();

function notifyState(message) {
  for (const subscriber of stateSubscribers) {
    try { subscriber(message); } catch {}
  }
}

function safeOutputValue(value, depth = 0) {
  if (depth > 3) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value
      .replace(/(password|passwd|token|secret|api[_-]?key|session(?:str)?|authorization)\s*[=:：]\s*[^\s,;]+/gi, "$1=[redacted]")
      .slice(0, 1200);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.slice(0, 30).map((item) => safeOutputValue(item, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => {
      if (/password|passwd|token|secret|api[_-]?key|cookie|authorization/i.test(key)) return [key, "[redacted]"];
      return [key, safeOutputValue(item, depth + 1)];
    }));
  }
  return String(value).slice(0, 1200);
}

function normalizedTaskIds(taskIds) {
  return Array.isArray(taskIds) ? new Set(taskIds.map((value) => String(value))) : null;
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function publicOrderBook(book) {
  const source = asRecord(book);
  if (!source) return null;
  return {
    ...source,
    asks: Array.isArray(source.asks) ? source.asks : [],
    bids: Array.isArray(source.bids) ? source.bids : [],
  };
}

function publicMarketBook(book) {
  const source = asRecord(book);
  if (!source) return null;
  return {
    ...source,
    latest: asRecord(source.latest) || asRecord(source.quote) || {},
    ticks: Array.isArray(source.ticks) ? source.ticks : [],
    history: Array.isArray(source.history) ? source.history : [],
    orderBook: publicOrderBook(source.orderBook),
  };
}

// Workflow concurrency is a positive integer (the workflow controller caps
// lanes at 20); legacy tasks run one lane.
export const MAX_CONCURRENCY = 20;
export function parseConcurrency(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1 && number <= MAX_CONCURRENCY ? number : null;
}

export function concurrencyForTask(task) {
  return parseConcurrency(task?.concurrency) || 1;
}

const TERMINAL_INTENT = new Set(["CANCELLED", "REJECTED", "FILLED", "NOT_SUBMITTED"]);
function publicIntent(intent) {
  const source = asRecord(intent);
  if (!source || TERMINAL_INTENT.has(String(source.status || ""))) return null;
  return { kind: source.kind, status: String(source.status || "UNKNOWN"), side: source.side, price: source.price ?? null,
    quantity: source.quantity ?? null, filledQuantity: Number(source.filledQuantity || 0) };
}

// Only the documented lane fields leave the process; private reconciliation
// evidence stays in memory and in the local snapshot. The workflow keeps the
// entry fill in position.quantity and cumulative exits in exitFilled, so the
// public quantity is what is still held.
export function publicWorkflowLane(lane) {
  const source = asRecord(lane);
  if (!source) return null;
  const plan = asRecord(source.plan);
  const position = asRecord(source.position);
  const entryQuantity = Number(position?.quantity) || 0;
  const exitedQuantity = Math.min(entryQuantity, Math.max(0, Number(source.exitFilled) || 0));
  const entry = publicIntent(source.entryIntent);
  const exit = publicIntent(source.exitIntent);
  return {
    lane: Number(source.lane) || 0,
    roundId: String(source.roundId || ""),
    phase: String(source.phase || ""),
    running: source.running === true,
    stopRequested: source.stopRequested === true,
    exitOnly: source.exitOnly === true,
    plan: plan ? {
      action: plan.action, entryMin: plan.entryMin, entryMax: plan.entryMax, target: plan.target, stop: plan.stop,
      hardStop: plan.hardStop, invalidBelow: plan.invalidBelow, invalidAbove: plan.invalidAbove, ttlSec: plan.ttlSec,
      expires: plan.expires, reason: typeof plan.reason === "string" ? plan.reason.slice(0, 400) : plan.reason,
    } : null,
    position: position ? { side: position.side, quantity: entryQuantity - exitedQuantity, entryQuantity, exitedQuantity,
      entryPrice: position.entryPrice, positionOrderId: position.positionOrderId } : null,
    pending: entry || exit ? { entry, exit } : null,
    exitReason: source.exitReason ? String(source.exitReason) : null,
    grossPnl: source.grossPnl ?? null,
    exitRetryCount: Number(source.exitRetryCount || 0),
    lastError: source.lastError ? safeOutputValue(source.lastError) : null,
    updatedAt: source.updatedAt || null,
  };
}

function publicMarket(market) {
  const source = publicMarketBook(market);
  if (!source) return null;
  return {
    ...source,
    books: Array.isArray(market.books) ? market.books.map(publicMarketBook).filter(Boolean) : [],
  };
}

export function publicTask(task) {
  if (!task) return task;
  const { ownerUserId, automationTestMode, providerId, tradingCosts, ...safeTask } = task;
  const target = task.target ? { ...task.target, credentialRef: "" } : task.target;
  if (target?.marketAnalysis) target.marketAnalysis = { ...target.marketAnalysis, credentialRef: "" };
  if (target) {
    delete target.credentialOwnerUserId;
    delete target.browserSessionId;
  }
  const decision = asRecord(task.decision) || {};
  const metrics = asRecord(task.metrics) || {};
  return {
    ...safeTask,
    automationAuthorized: false,
    decisionSource: task.decisionSource === "ALGORITHM" ? "ALGORITHM" : "AI",
    providerSelectionRequired: task.decisionSource !== "ALGORITHM" && !String(providerId || "").trim(),
    autoDecisionEnabled: task.autoDecisionEnabled === true,
    entryQuantity: entryQuantityForTask(task),
    concurrency: concurrencyForTask(task),
    workflowLanes: Array.isArray(task.workflowLanes) ? task.workflowLanes.map(publicWorkflowLane).filter(Boolean) : [],
    retiredGrossPnl: Number(task.retiredGrossPnl) || 0,
    sessionClose: parseSessionClose(task.sessionClose) || DEFAULT_SESSION_CLOSE,
    tradingSession: effectiveTradingSession(task.tradingSession),
    autoDecisionCountdownSec: Number(task.autoDecisionCountdownSec || 30),
    monitorAllBoards: task.monitorAllBoards === true,
    pendingAction: task.pendingAction || null,
    target,
    workflow: Array.isArray(task.workflow) ? task.workflow : [],
    rules: Array.isArray(task.rules) ? task.rules : [],
    metrics: {
      equity: Number(metrics.equity || 0),
      dayPnl: Number(metrics.dayPnl || 0),
      dayPnlPct: Number(metrics.dayPnlPct || 0),
      exposurePct: Number(metrics.exposurePct || 0),
      riskBudgetPct: Number(metrics.riskBudgetPct ?? 100),
    },
    decision: {
      ...decision,
      action: decision.action === "BUY" || decision.action === "SELL" ? decision.action : "HOLD",
      riskFlags: Array.isArray(decision.riskFlags) ? decision.riskFlags : [],
      evidenceIds: Array.isArray(decision.evidenceIds) ? decision.evidenceIds : [],
      reasonCodes: Array.isArray(decision.reasonCodes) ? decision.reasonCodes : [],
    },
    market: publicMarket(task.market),
  };
}

export function publicConnector(connector) {
  if (!connector) return connector;
  const { ownerUserId, ownerUserIds, ...safeConnector } = connector;
  return safeConnector;
}

export function publicSkill(skill, userId = "") {
  if (!skill) return skill;
  const { ownerUserId, ...safeSkill } = skill;
  return { ...safeSkill, owned: Boolean(userId && String(ownerUserId || "") === String(userId)) };
}

export function publicProvider(provider, userId = "") {
  if (!provider) return provider;
  return formatPublicProvider(provider, userId);
}

export function publicProviderList(userId = "") {
  const normalizedUserId = String(userId || "");
  if (!normalizedUserId) return [];
  // Provider configuration is shared; ownership controls management only.
  return state.providers.map((provider) => publicProvider(provider, normalizedUserId));
}

export function findProviderForUser(providerId = "", userId = "") {
  const requestedId = String(providerId || "");
  const normalizedUserId = String(userId || "");
  if (!normalizedUserId) return null;
  if (!requestedId) {
    return state.providers.find(providerIsReady) || null;
  }
  return state.providers.find((provider) => String(provider.id) === requestedId || String(provider.providerKey || "") === requestedId) || null;
}

function providerIsReady(provider) {
  return Boolean(provider?.encryptedKey && provider?.baseUrl);
}

export function resolveDefaultProviderId(userId = "", preferredId = "") {
  const preferred = String(preferredId || "").trim();
  const normalizedUserId = String(userId || "");
  if (!normalizedUserId) return "";
  if (preferred) {
    const found = findProviderForUser(preferred, userId);
    return found?.id || preferred;
  }
  const shared = state.providers.find(providerIsReady);
  if (shared) return shared.id;
  return preferred;
}

export const state = {
  tasks: [],
  skills: [],
  providers: [],
  events: [],
  runs: [],
  analyses: [],
  agentRuns: [],
  agentOutput: [],
  connectors: [],
  orders: [],
};

for (const skill of state.skills) if (skill.status === "APPROVED") skill.chunks = indexSkill(skill);

let persistence = null;

function persistValue(method, value) {
  if (!persistence?.[method]) return Promise.resolve();
  const operation = Promise.resolve().then(() => persistence[method](value));
  operation.catch((error) => {
    notifyState({ type: "persistence.error", payload: { method, message: String(error?.message || error).slice(0, 240) } });
  });
  return operation;
}

export function setPersistence(adapter) {
  persistence = adapter;
}

export function subscribeState(listener) {
  if (typeof listener !== "function") return () => {};
  stateSubscribers.add(listener);
  return () => stateSubscribers.delete(listener);
}

function sanitizeHydratedTask(task) {
  if (!task) return task;
  const { automationTestMode, ...runtimeTask } = task;
  const safeTask = {
    ...runtimeTask,
    automationAuthorized: false,
    decisionSource: task.decisionSource === "ALGORITHM" ? "ALGORITHM" : "AI",
    autoDecisionEnabled: task.autoDecisionEnabled === true,
    entryQuantity: entryQuantityForTask(task),
    concurrency: concurrencyForTask(task),
    workflowLanes: Array.isArray(task.workflowLanes) ? task.workflowLanes.filter(lane => lane && typeof lane === "object") : [],
    sessionClose: parseSessionClose(task.sessionClose) || DEFAULT_SESSION_CLOSE,
    autoDecisionCountdownSec: Number(task.autoDecisionCountdownSec || 30),
    providerId: "",
    pendingAction: task.pendingAction || null,
    monitoringEnabled: task.monitoringEnabled === undefined ? task.status === "MONITORING" : Boolean(task.monitoringEnabled),
    monitorAllBoards: task.monitorAllBoards === true,
    monitorGeneration: Number(task.monitorGeneration || 0),
    monitoringRound: Number(task.monitoringRound || 0),
    monitorFailureCount: Number(task.monitorFailureCount || 0),
    lastObservedFingerprint: String(task.lastObservedFingerprint || ""),
    lastAnalyzedFingerprint: String(task.lastAnalyzedFingerprint || ""),
    lastAnalysisSucceeded: task.lastAnalysisSucceeded === undefined ? false : Boolean(task.lastAnalysisSucceeded),
    target: task.target ? { ...task.target } : task.target,
  };
  return safeTask;
}

export function hydrateState(snapshot) {
  if (!snapshot) return;
  if (Array.isArray(snapshot.tasks)) state.tasks = snapshot.tasks.map(sanitizeHydratedTask);
  if (Array.isArray(snapshot.skills)) state.skills = snapshot.skills;
  if (Array.isArray(snapshot.providers)) state.providers = snapshot.providers;
  if (Array.isArray(snapshot.connectors)) state.connectors = snapshot.connectors;
  if (Array.isArray(snapshot.orders)) state.orders = snapshot.orders;
  if (Array.isArray(snapshot.events)) state.events = snapshot.events;
  if (Array.isArray(snapshot.runs) && snapshot.runs.length) state.runs = snapshot.runs;
  if (Array.isArray(snapshot.analyses)) state.analyses = snapshot.analyses;
  if (Array.isArray(snapshot.agentRuns)) state.agentRuns = snapshot.agentRuns;
  if (Array.isArray(snapshot.agentOutput)) state.agentOutput = snapshot.agentOutput;
  for (const skill of state.skills) if (skill.status === "APPROVED") skill.chunks = indexSkill(skill);
}

export function getTask(taskId) {
  return state.tasks.find((task) => task.id === taskId);
}

export function getConnector(connectorId) {
  return state.connectors.find((connector) => connector.connectorId === connectorId);
}

export function persistTask(task) {
  const { providerId, ...persistentTask } = task;
  return persistValue("saveTask", persistentTask);
}

export function persistDeletedTask(payload) {
  return persistValue("deleteTaskData", payload);
}

export function persistSkill(skill) {
  return persistValue("saveSkill", skill);
}

export function persistDeletedSkill(skillId) {
  return persistValue("deleteSkill", skillId);
}

export function persistProvider(provider) {
  return persistValue("saveProvider", provider);
}

export function persistDeletedProvider(providerId) {
  return persistValue("deleteProvider", providerId);
}

export function findOwnedProviderMatch(userId, payload) {
  const needle = providerIdentityKey({ ...payload, ownerUserId: userId });
  return state.providers.find((item) => String(item.ownerUserId || "") === String(userId || "") && providerIdentityKey(item) === needle) || null;
}

export function collapseDuplicateProviders(userId = "") {
  const ownerUserId = String(userId || "");
  if (!ownerUserId) return 0;
  const referenced = new Set(state.tasks.map((task) => String(task.providerId || "")).filter(Boolean));
  const keptByKey = new Map();
  const removed = [];
  for (const provider of state.providers) {
    if (String(provider.ownerUserId || "") !== ownerUserId) continue;
    const key = providerIdentityKey(provider);
    const current = keptByKey.get(key);
    if (!current) {
      keptByKey.set(key, provider);
      continue;
    }
    const keepCurrent = referenced.has(String(current.id)) || (!referenced.has(String(provider.id)) && String(current.id) <= String(provider.id));
    if (keepCurrent) removed.push(provider);
    else {
      removed.push(current);
      keptByKey.set(key, provider);
    }
  }
  if (!removed.length) return 0;
  const removeIds = new Set(removed.map((item) => item.id));
  const replacement = new Map();
  for (const provider of removed) {
    const kept = keptByKey.get(providerIdentityKey(provider));
    if (kept) replacement.set(provider.id, kept.id);
  }
  state.providers = state.providers.filter((item) => !removeIds.has(item.id));
  for (const task of state.tasks) {
    if (!removeIds.has(task.providerId)) continue;
    task.providerId = replacement.get(task.providerId) || "";
    persistTask(task);
  }
  for (const id of removeIds) persistDeletedProvider(id);
  return removed.length;
}

export function persistConnector(connector) {
  return persistValue("saveConnector", connector);
}

export function persistDeletedConnector(connectorId) {
  return persistValue("deleteConnector", connectorId);
}

export function persistOrder(order) {
  return persistValue("saveOrder", order);
}

export function persistAnalysis() {
  return Promise.resolve();
}

export function persistAgentRun() {
  return Promise.resolve();
}

export function persistAgentOutput() {
  return Promise.resolve();
}

export function startAgentRun(taskId, { trigger = "manual" } = {}) {
  const run = {
    id: `agent_run_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
    taskId: String(taskId),
    status: "running",
    trigger: String(trigger || "manual"),
    startedAt: isoNow(),
    completedAt: null,
    currentStage: "connect",
    lineCount: 0,
    finalAction: null,
    route: null,
  };
  state.agentRuns.unshift(run);
  if (state.agentRuns.length > maxAgentRuns) state.agentRuns.length = maxAgentRuns;
  const task = getTask(taskId);
  if (task) task.activeRunId = run.id;
  persistAgentRun(run);
  appendAgentOutput({ taskId, runId: run.id, stage: "connect", kind: "run", message: "开始本轮工作流：连接目标并准备只读分析" });
  return run;
}

export function appendAgentOutput({ taskId, runId, stage = "system", kind = "text", level = "info", message, data = null } = {}) {
  const normalizedMessage = String(message || "").trim();
  if (!normalizedMessage) return null;
  const run = state.agentRuns.find((item) => item.id === runId && item.taskId === String(taskId));
  if (run) {
    run.currentStage = String(stage || "system");
    run.lineCount += 1;
  }
  const line = {
    id: `agent_line_${Date.now()}_${crypto.randomUUID().slice(0, 7)}`,
    taskId: String(taskId),
    runId: String(runId || ""),
    sequence: run?.lineCount || 1,
    stage: String(stage || "system"),
    kind: String(kind || "text"),
    level: String(level || "info"),
    message: normalizedMessage.slice(0, 2000),
    data: data === null ? null : safeOutputValue(data),
    createdAt: isoNow(),
  };
  state.agentOutput.unshift(line);
  if (state.agentOutput.length > maxAgentOutputLines) state.agentOutput.length = maxAgentOutputLines;
  persistAgentOutput(line);
  if (run) persistAgentRun(run);
  notifyState({ type: "agent.output", payload: line });
  return line;
}

export function finishAgentRun(runId, { status = "completed", action = null, route = null, code = null } = {}) {
  const run = state.agentRuns.find((item) => item.id === runId);
  if (!run) return null;
  run.status = String(status);
  run.completedAt = isoNow();
  run.finalAction = action ? String(action) : null;
  run.route = route ? String(route) : null;
  if (code) run.code = String(code);
  persistAgentRun(run);
  notifyState({ type: "agent.run.completed", payload: run });
  return run;
}

export function getAgentRun(runId) {
  return state.agentRuns.find((run) => run.id === String(runId || "")) || null;
}

export function getAgentRuns(taskId) {
  return state.agentRuns.filter((run) => run.taskId === String(taskId)).slice(0, 50);
}

export function getAgentOutput(taskId, runId = "", limit = 500) {
  const normalizedTaskId = String(taskId);
  const normalizedRunId = String(runId || "");
  return state.agentOutput
    .filter((line) => line.taskId === normalizedTaskId && (!normalizedRunId || line.runId === normalizedRunId))
    .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime() || left.sequence - right.sequence)
    .slice(-Math.min(1200, Math.max(1, Number(limit) || 500)));
}

export function addEvent(type, message, metadata = {}) {
  const event = { id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, type, message, metadata: safeOutputValue(metadata), createdAt: isoNow() };
  state.events.unshift(event);
  if (state.events.length > 80) state.events.length = 80;
  if (persistence) persistence.recordAudit(event).catch(() => {});
  notifyState({ type: "workspace.event", payload: event });
  return event;
}

export function publicState({ taskIds = null, userId = null, includeEvents = false } = {}) {
  const normalizedUserId = String(userId || "");
  const requestedTaskIds = normalizedTaskIds(taskIds);
  const tasks = normalizedUserId
    ? state.tasks.filter((task) => String(task.ownerUserId || "") === normalizedUserId)
    : requestedTaskIds
      ? state.tasks.filter((task) => requestedTaskIds.has(String(task.id)))
      : state.tasks;
  const visibleTaskIds = normalizedUserId || requestedTaskIds
    ? new Set(tasks.map((task) => String(task.id)))
    : null;
  const visibleEvents = visibleTaskIds && normalizedUserId
    ? state.events.filter((event) => {
      const eventTaskId = String(event.metadata?.taskId || "");
      const eventUserId = String(event.metadata?.userId || "");
      return (eventTaskId && visibleTaskIds.has(eventTaskId)) || (eventUserId && eventUserId === normalizedUserId);
    })
    : visibleTaskIds
      ? state.events.filter((event) => visibleTaskIds.has(String(event.metadata?.taskId || "")))
      : state.events;
  const visibleConnectors = normalizedUserId
    ? state.connectors.filter((connector) => String(connector.ownerUserId || "") === normalizedUserId)
    : state.connectors;
  return {
    tasks: tasks.map(publicTask),
    skills: sortSkillsForConsideration(state.skills).map((skill) => publicSkill(skill, normalizedUserId)),
    providers: normalizedUserId ? publicProviderList(normalizedUserId) : state.providers.map((provider) => publicProvider(provider)),
    events: includeEvents ? visibleEvents : [],
    runs: visibleTaskIds ? state.runs.filter((run) => visibleTaskIds.has(String(run.taskId || ""))) : state.runs,
    connectors: visibleConnectors.map(publicConnector),
    orders: visibleTaskIds ? state.orders.filter((order) => visibleTaskIds.has(String(order.taskId || ""))) : state.orders,
    analyses: visibleTaskIds ? state.analyses.filter((item) => visibleTaskIds.has(item.taskId)) : state.analyses,
    agentRuns: visibleTaskIds ? state.agentRuns.filter((run) => visibleTaskIds.has(run.taskId)) : state.agentRuns,
    agentOutput: visibleTaskIds ? state.agentOutput.filter((line) => visibleTaskIds.has(line.taskId)) : state.agentOutput,
  };
}
