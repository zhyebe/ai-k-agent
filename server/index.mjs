import "./runtime-config.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import crypto from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { createPersistence } from "./persistence.mjs";
import { DEFAULT_ENTRY_QUANTITY, parseEntryQuantity } from "./order-quantity.mjs";
import { DEFAULT_SESSION_CLOSE, parseSessionClose } from "./exit-policy.mjs";
import { assertTradingSessionOpen, defaultTradingSession, parseTradingSession, rolledTradingSession, tradingSessionFromEnv } from "./trading-session.mjs";
import { createProvider, publicProvider } from "./provider.mjs";
import { searchKnowledge, getRagStats, indexSkill, removeSkill } from "./rag.mjs";
import { discoverConnector, listConnectorAdapters } from "./connectors.mjs";
import { addEvent, collapseDuplicateProviders, concurrencyForTask, parseConcurrency, resolveDefaultProviderId, findOwnedProviderMatch, findProviderForUser, getAgentOutput, getAgentRuns, getTask, hydrateState, persistConnector, persistDeletedConnector, persistDeletedProvider, persistDeletedSkill, persistDeletedTask, persistProvider, persistSkill, persistTask, publicConnector, publicProviderList, publicSkill, publicState, publicTask, publicWorkflowLane, setPersistence, state, subscribeState } from "./store.mjs";
import { autoJudge, cancelPendingAction, claimManual, confirmPendingAction, runAnalysis, setAutoDecision, setTaskMarketSelection, setTaskMode, setTaskProvider, startController, startTask, stopAllControllers, stopController, stopTask, takeoverPendingAction } from "./engine.mjs";
import { callBrowserMethod } from "./desktop-browser.mjs";
import { hasPersistentSecret } from "./crypto.mjs";
import { credentialExists, findOwnedCredential, initVault, listCredentials, removeOwnedCredentials, setVaultPersistence, storeCredential, vaultStatus } from "./vault.mjs";
import { adminAuthStatus, adminTokenFromRequest, createAdminSession, requireAdmin, revokeAdminSession } from "./auth.mjs";
import { createUser, createUserSession, getUserSession, hydrateUserSessions, hydrateUsers, listUsers, removeTaskAssignmentState, removeUserState, requireUser, revokeUserSession, setUserPersistence, updateUser, userAuthStatus, userIdsForTask, userTokenFromRequest } from "./users.mjs";
import { isAllowedCorsOrigin, parseCsv } from "./cors.mjs";
import { attachDesktopAiSocket, callProviderMethod, disconnectDesktopAiUser } from "./desktop-ai.mjs";
import { createUpdateFeed, proxyUpdateAsset, sanitizeUpdateAssetName } from "./updates.mjs";
import { Readable } from "node:stream";
import { closeAllBrowserSessions } from "./browser.mjs";

const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });
const standalone = process.env.AXIOM_STANDALONE === "1";
// The desktop path drives trading only through the agent workflow controller.
// Isolated API tests may substitute a mock controller; the Electron app never can.
const workflows = standalone
  ? await import(process.env.AXIOM_DESKTOP !== "1" && process.env.AXIOM_STANDALONE_TEST_WORKFLOW
    ? pathToFileURL(path.resolve(process.env.AXIOM_STANDALONE_TEST_WORKFLOW)).href
    : "./agent/workflow.mjs")
  : null;
if (standalone) app.addHook("onRequest", async (request, reply) => {
  const pathname = request.url.split("?")[0];
  if (pathname.startsWith("/api/admin/") || ["/api/user/login", "/api/user/logout"].includes(pathname)) {
    return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  }
  if (request.method === "OPTIONS") return;
  const token = userTokenFromRequest(request) || new URL(request.url, "http://127.0.0.1").searchParams.get("userToken");
  if (!getUserSession(token)) return reply.code(401).send({ error: "LOCAL_RUNTIME_ACCESS_DENIED" });
});
await app.register(cors, {
  origin: (origin, callback) => callback(null, isAllowedCorsOrigin(origin, {
    extraOrigins: parseCsv(process.env.CORS_ALLOWED_ORIGINS),
    extraHosts: parseCsv(process.env.CORS_ALLOWED_HOSTS),
  })),
  allowedHeaders: ["content-type", "x-admin-token", "x-user-token", "authorization"],
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  maxAge: 86400,
});
await app.register(websocket, { options: { maxPayload: 50 * 1024 * 1024 } });
const persistence = await createPersistence();
setPersistence(persistence);
let restoredState = null;
let stateLoadFailed = false;
try {
  restoredState = await persistence.loadState?.() || null;
} catch (error) {
  if (standalone) throw error;
  stateLoadFailed = true;
  console.error("persistence.loadState failed", error);
  restoredState = null;
}
hydrateState(restoredState);
if (standalone) {
  for (const task of state.tasks) {
    // Earlier desktop releases forced the local algorithm; every task now uses AI plans.
    task.decisionSource = "AI";
    task.autoDecisionEnabled = false;
    task.summaryExitReviews = [];
    const pending = task.pendingAction;
    if (pending?.status === "SUBMITTING" || (pending?.status === "WAITING" && (pending.source || pending.entrustedOrderIds?.length))) {
      task.pendingAction = { ...pending, status: "UNVERIFIED", source: pending.source || "restart_reconciliation",
        recoveryObservation: null, message: "提交结果未知，启动后先核实当前委托与持仓" };
    } else if (pending?.status === "WAITING") {
      task.pendingAction = { ...pending, status: "CANCELLED", resolvedAt: new Date().toISOString(),
        message: "任务启动后按最新行情重新判断进出场" };
    }
    // Older releases archived unresolved submissions here; keep every row and
    // its evidence, only marking interrupted or dispatched ones as unverified.
    if (Array.isArray(task.unsettledActions)) {
      task.unsettledActions = task.unsettledActions.map(item => item && (item.status === "SUBMITTING" || legacyDispatchedWaiting(item))
        ? { ...item, status: "UNVERIFIED", source: item.source || "restart_reconciliation", recoveryObservation: null,
          message: "提交结果未知，启动后先核实当前委托与持仓" }
        : item);
    }
    task.nextPollAt = null;
    if (task.target) delete task.target.browserSessionId;
    // Flat lanes restart from a fresh cycle; exposed lanes keep their checkpoint.
    resetIdleLanes(task);
    if (workflows.hasExposure(task)) {
      // Resumed after startup in reconcile/exit-only management, never new entries.
      task.nextTrigger = "应用已重启，正在恢复持仓与未决委托的对账和离场";
      continue;
    }
    task.monitoringEnabled = false;
    task.stopLocked = true;
    task.status = "PAUSED";
    task.nextTrigger = legacyUnresolved(task)
      ? "旧版提交结果未知：请在目标页核对委托与持仓，确认人工接管后再启动"
      : "应用已重启，选择模型后重新启动任务";
  }
}

// Legacy (pre-workflow) submissions live on pendingAction and the archived
// unsettledActions list. Any of them without a terminal outcome blocks new
// entries, deletes and account changes until the user takes them over.
function legacyDispatchedWaiting(item) {
  return item?.status === "WAITING" && Boolean(item.source || item.entrustedOrderIds?.length);
}
function legacyActionOpen(item) {
  return Boolean(item && typeof item === "object"
    && (["UNVERIFIED", "SUBMITTING", "AWAITING_FILL"].includes(item.status) || legacyDispatchedWaiting(item)));
}
// Scope keys match src/App.tsx legacyPendingScope: the action id, or its slot.
function legacyActionKey(item, slot) {
  return String(item?.id || slot);
}
function legacyUnresolvedScope(task) {
  const scope = [];
  if (legacyActionOpen(task?.pendingAction)) scope.push(legacyActionKey(task.pendingAction, "pending"));
  (Array.isArray(task?.unsettledActions) ? task.unsettledActions : []).forEach((item, index) => {
    if (legacyActionOpen(item)) scope.push(legacyActionKey(item, `unsettled:${index}`));
  });
  return [...new Set(scope)];
}
function legacyUnresolved(task) {
  return legacyUnresolvedScope(task).length > 0;
}

function laneExposed(row) {
  return Boolean(standalone && row && workflows.hasExposure({ workflowLanes: [row] }));
}

// A flat lane without a live runtime keeps only history (round count, gross
// PnL, recent outcomes). Stale plans, intents, symbol and mode from a crashed
// or stopped cycle must not skip READ/LOGIN or submit on the next start.
function freshLane(row) {
  return { lane: Number(row.lane), roundId: null, phase: "IDLE", running: false, stopRequested: false, exitOnly: false,
    plan: null, position: null, mode: null, entryIntent: null, exitIntent: null, exitReason: null, exitFilled: 0, exitValue: 0,
    entryLocked: false, pnlUnknown: false, exitRetryCount: 0, lastError: null,
    grossPnl: Number(row.grossPnl) || 0, round: Number(row.round) || 0, recent: Array.isArray(row.recent) ? row.recent : [] };
}

function resetIdleLanes(task) {
  if (!standalone || !task) return;
  const limit = concurrencyForTask(task);
  let retired = Number(task.retiredGrossPnl) || 0;
  const lanes = [];
  for (const row of Array.isArray(task.workflowLanes) ? task.workflowLanes : []) {
    if (laneExposed(row) || workflows.laneRuntime?.(task, Number(row.lane))) { lanes.push(row); continue; }
    // Lanes above a lowered concurrency retire; their realised PnL stays on the task.
    if (Number(row.lane) > limit) { retired += Number(row.grossPnl) || 0; continue; }
    lanes.push(freshLane(row));
  }
  task.workflowLanes = lanes;
  task.retiredGrossPnl = retired;
}

function taskHasExposure(task) {
  return Boolean(standalone && task && (workflows.hasExposure(task) || legacyUnresolved(task)));
}

// Holdings and unresolved writes must stay under workflow management: block
// edits, deletes and mode/target changes until reconciliation finishes.
function managedTaskError(task) {
  if (!standalone || !task) return "";
  if (taskHasExposure(task)) return "TASK_HAS_EXPOSURE";
  if (task.monitoringEnabled === true || (task.workflowLanes || []).some(lane => lane?.running === true)) return "TASK_MUST_BE_STOPPED";
  return "";
}

// A credential reference used by a running or exposed task belongs to that
// task's live trading account until it is flat and stopped.
function credentialProtected(credentialRef, exceptTaskId = "") {
  const ref = String(credentialRef || "");
  if (!ref) return false;
  return state.tasks.some(task => task.id !== exceptTaskId && managedTaskError(task)
    && (String(task.target?.credentialRef || "") === ref || String(task.target?.marketAnalysis?.credentialRef || "") === ref));
}

function ensureTaskProvider(task, providerId, userId) {
  setTaskProvider(task.id, providerId || task.providerId || "", userId);
  return task.providerId;
}
const restoredCredentials = await persistence.loadCredentials?.().catch(() => []);
await initVault({ persistedRecords: restoredCredentials });
setVaultPersistence(persistence);
const restoredUsers = restoredState?.users?.length
  ? restoredState.users
  : await persistence.loadUsers?.().catch((error) => { console.error("loadUsers failed", error); return []; }) || [];
const restoredAssignments = restoredState?.assignments?.length
  ? restoredState.assignments
  : await persistence.loadAssignments?.().catch((error) => { console.error("loadAssignments failed", error); return []; }) || [];
hydrateUsers(restoredUsers, restoredAssignments);
hydrateUserSessions(await persistence.loadUserSessions?.().catch(() => []));
setUserPersistence(persistence);
const streams = new Set();
const sseClients = new Set();
const updateFeed = createUpdateFeed();

const workflowTemplate = [
  ["connect", "连接目标"],
  ["login", "登录验证"],
  ["collect", "数据采集"],
  ["analyze", "趋势分析"],
  ["rules", "规则裁决"],
  ["action", "执行动作"],
];

function createWorkflow() {
  return workflowTemplate.map(([key, label], index) => ({ key, label, status: index === 0 ? "active" : "pending", detail: "等待执行" }));
}

function createDefaultRules() {
  return [
    { id: `rule_${Date.now()}_01`, order: 1, name: "数据新鲜度 < 5 秒", mode: "AUTO", status: "passed", detail: "等待实时数据" },
    { id: `rule_${Date.now()}_02`, order: 2, name: "单品种仓位 ≤ 30%", mode: "AUTO", status: "passed", detail: "等待账户对账" },
    { id: `rule_${Date.now()}_03`, order: 3, name: "高波动信号需人工复核", mode: "REVIEW", status: "standby", detail: "触发时暂停动作" },
    { id: `rule_${Date.now()}_04`, order: 4, name: "异常数据立即停止", mode: "BLOCK", status: "standby", detail: "未触发" },
  ];
}

function applyConnectorToTask(task, profile) {
  if (!profile) return;
  const targetChanged = task.target.connectorId !== profile.connectorId;
  const approved = profile.reviewStatus === "APPROVED";
  const readonly = profile.adapterId === "haohan-readonly";
  task.target = {
    ...task.target,
    type: profile.type,
    name: profile.name,
    url: profile.type === "website" ? profile.target : "",
    installPath: profile.type === "app" ? profile.target : "",
    connectorId: profile.connectorId,
    adapterId: profile.adapterId,
    adapterVersion: profile.adapterVersion,
    discoveryStatus: profile.discoveryStatus,
    adapterStatus: profile.adapterStatus,
    connectionStatus: approved ? (readonly ? "readonly_ready" : "disconnected") : "review_required",
    loginStatus: approved ? "credential_required" : "adapter_review_required",
    executionModes: profile.executionModes,
  };
  if (targetChanged) {
    task.target.credentialRef = "";
    task.target.accountLabel = "未配置";
    task.target.credentialStatus = "未配置";
    task.target.browserSessionId = "";
  }
}

function ownerOptions(auth, taskId = "") {
  if (auth?.type !== "user") return {};
  const task = taskId ? getTask(taskId) : null;
  return { ownerUserId: task?.ownerUserId || auth.user.id };
}

function credentialTargetFromProfile(profile) {
  if (!profile) return { type: "website", url: "", installPath: "", adapterId: "" };
  return {
    type: profile.type === "app" ? "app" : "website",
    url: profile.type === "website" ? String(profile.target || "") : "",
    installPath: profile.type === "app" ? String(profile.target || "") : "",
    adapterId: String(profile.adapterId || ""),
  };
}

function publicOwnedCredentials(auth) {
  return listCredentials(ownerOptions(auth)).map((item) => ({
    accountLabel: item.accountLabel,
    target: item.target,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }));
}

async function resolveOwnedCredential({ auth, task = null, profile, username = "", password = "", targetChanged = false }) {
  const ownerUserId = auth?.type === "user" ? String(auth.user.id) : "";
  const options = ownerOptions(auth, task?.id);
  const usernameValue = String(username || "").trim();
  const passwordValue = String(password || "");
  const target = credentialTargetFromProfile(profile);

  if (passwordValue) {
    if (!usernameValue) throw new Error("CREDENTIALS_REQUIRED");
    const stored = await storeCredential({
      username: usernameValue,
      password: passwordValue,
      label: profile?.name || "",
      ownerUserId,
      target,
      isProtected: ref => credentialProtected(ref),
    });
    return {
      credentialRef: stored.credentialRef,
      accountLabel: stored.accountLabel,
      credentialOwnerUserId: String(stored.ownerUserId || ownerUserId),
      hasCredential: true,
    };
  }

  if (!targetChanged) {
    const existingRef = String(task?.target?.credentialRef || "");
    if (existingRef && existingRef !== "credential:demo" && credentialExists(existingRef, options)) {
      const stored = listCredentials(options).find((item) => item.credentialRef === existingRef);
      return {
        credentialRef: existingRef,
        accountLabel: stored?.accountLabel || task.target.accountLabel || "已托管",
        credentialOwnerUserId: String(stored?.ownerUserId || task.target.credentialOwnerUserId || ownerUserId),
        hasCredential: true,
      };
    }
  }

  if (ownerUserId) {
    const owned = findOwnedCredential({ ownerUserId, target });
    if (owned) {
      return {
        credentialRef: owned.credentialRef,
        accountLabel: owned.accountLabel,
        credentialOwnerUserId: owned.ownerUserId,
        hasCredential: true,
      };
    }
  }

  if (usernameValue) throw new Error("CREDENTIALS_REQUIRED");
  return { credentialRef: "", accountLabel: "未配置", credentialOwnerUserId: "", hasCredential: false };
}

function rememberConnector(profile, auth) {
  if (auth?.type !== "user") return profile;
  const ownerUserId = String(auth.user.id);
  const existing = state.connectors.find((item) =>
    String(item.ownerUserId || "") === ownerUserId
    && String(item.type || "") === String(profile.type || "")
    && String(item.target || "") === String(profile.target || "")
    && String(item.adapterId || "") === String(profile.adapterId || ""),
  );
  const sourceId = String(profile.connectorId || "connector");
  const connectorId = existing?.connectorId || `${sourceId.slice(0, 70)}_${crypto.createHash("sha256").update(`${ownerUserId}:${sourceId}`).digest("hex").slice(0, 16)}`;
  const next = { ...profile, connectorId, ownerUserId };
  delete next.ownerUserIds;
  return next;
}

async function upsertConnector(profile, auth) {
  const next = rememberConnector(profile, auth);
  await persistConnector(next);
  state.connectors = state.connectors.filter((item) => item.connectorId !== next.connectorId);
  state.connectors.unshift(next);
  return next;
}

function tokenFromQuery(request, name) {
  const value = request.query?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function hasConnectorTargetInput(body = {}) {
  const type = body.type === "app" ? "app" : "website";
  return type === "app"
    ? Boolean(String(body.installPath || body.appId || "").trim())
    : Boolean(String(body.url || "").trim());
}

function userAuthFromRequest(request) {
  const userToken = userTokenFromRequest(request) || tokenFromQuery(request, "userToken");
  const userSession = getUserSession(userToken);
  if (userSession) return { type: "user", user: userSession.user, session: userSession, token: userToken };
  return null;
}

async function requireWorkspaceAccess(request, reply) {
  const auth = userAuthFromRequest(request);
  if (!auth || auth.type !== "user") return reply.code(401).send({ error: "USER_AUTH_REQUIRED" });
  request.auth = auth;
}

// Desktop deletes await browser cleanup and the snapshot write before the task
// leaves memory. The id is marked synchronously first so no request can start,
// edit or re-persist the task in between; the mark is released on any outcome.
const deletingTasks = new Set();
function taskDeleting(taskId) {
  return standalone && Boolean(taskId) && deletingTasks.has(String(taskId));
}

async function requireTaskAccess(request, reply) {
  const auth = userAuthFromRequest(request);
  if (!auth || auth.type !== "user") return reply.code(401).send({ error: "USER_AUTH_REQUIRED" });
  const taskId = String(request.params?.taskId || request.body?.taskId || request.query?.taskId || "");
  const task = taskId ? getTask(taskId) : null;
  if (taskId && (!task || String(task.ownerUserId || "") !== String(auth.user.id))) return reply.code(403).send({ error: "TASK_ACCESS_DENIED" });
  if (request.method !== "GET" && taskDeleting(taskId)) return reply.code(409).send({ error: "TASK_DELETING" });
  request.auth = auth;
}

async function requireConnectorAccess(request, reply) {
  const auth = userAuthFromRequest(request);
  if (!auth || auth.type !== "user") return reply.code(401).send({ error: "USER_AUTH_REQUIRED" });
  const taskId = String(request.body?.taskId || "");
  const task = taskId ? getTask(taskId) : null;
  if (taskId && !task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
  if (taskDeleting(taskId)) return reply.code(409).send({ error: "TASK_DELETING" });
  if (taskId && String(task.ownerUserId || "") !== String(auth.user.id)) return reply.code(403).send({ error: "TASK_ACCESS_DENIED" });
  const requestedConnectorId = String(request.body?.connectorId || "");
  if (task && requestedConnectorId && requestedConnectorId !== String(task.target?.connectorId || "")) {
    return reply.code(403).send({ error: "CONNECTOR_TASK_MISMATCH" });
  }
  if (!taskId && request.body?.connectorId) {
    const connector = state.connectors.find((item) => item.connectorId === String(request.body.connectorId));
    const owned = connector && String(connector.ownerUserId || "") === auth.user.id;
    if (connector && !owned) return reply.code(403).send({ error: "CONNECTOR_ACCESS_DENIED" });
  }
  request.auth = auth;
}

function snapshot(auth = null) {
  const currentUser = auth?.type === "user" ? getUserSession(auth.token)?.user || auth.user : null;
  return {
    ...publicState({ userId: currentUser?.id || null }),
    health: { db: persistence.mode, dbAvailable: persistence.available, persistentSecret: hasPersistentSecret(), vault: vaultStatus() },
    rag: getRagStats(),
    credentials: currentUser ? publicOwnedCredentials({ type: "user", user: currentUser }) : [],
    auth: currentUser ? { type: "user", user: currentUser } : auth ? { type: auth.type, username: auth.username } : null,
  };
}

function broadcast(authFilter = null) {
  for (const entry of streams) {
    try {
      if (entry.auth?.type === "user") {
        const current = getUserSession(entry.auth.token);
        if (!current) {
          try { entry.socket.close(1008, "USER_SESSION_REVOKED"); } catch {}
          streams.delete(entry);
          continue;
        }
        entry.auth.user = current.user;
      }
      if (authFilter && entry.auth?.type === "user" && entry.auth.user.id !== authFilter) continue;
      entry.socket.send(JSON.stringify({ type: "workspace.updated", payload: snapshot(entry.auth) }));
    } catch {
      streams.delete(entry);
    }
  }
}

function disconnectUserConnections(userId, reason = "USER_SESSION_REVOKED") {
  const key = String(userId || "");
  for (const entry of streams) {
    if (entry.auth?.type !== "user" || String(entry.auth.user.id) !== key) continue;
    try { entry.socket.close(1008, reason); } catch {}
    streams.delete(entry);
  }
  for (const client of sseClients) {
    if (client.auth?.type !== "user" || String(client.auth.user.id) !== key) continue;
    try { client.reply.raw.end(); } catch {}
    sseClients.delete(client);
  }
  disconnectDesktopAiUser(key, reason);
}

function adminAccount(user) {
  const { assignedTaskIds, ...account } = user;
  return account;
}

function removeTaskFromMemory(taskId) {
  const key = String(taskId || "");
  state.tasks = state.tasks.filter((item) => String(item.id) !== key);
  state.runs = state.runs.filter((item) => String(item.taskId || "") !== key);
  state.analyses = state.analyses.filter((item) => String(item.taskId || "") !== key);
  state.agentRuns = state.agentRuns.filter((item) => String(item.taskId || "") !== key);
  state.agentOutput = state.agentOutput.filter((item) => String(item.taskId || "") !== key);
  state.orders = state.orders.filter((item) => String(item.taskId || "") !== key);
  state.events = state.events.filter((item) => String(item.metadata?.taskId || "") !== key);
  removeTaskAssignmentState(key);
}

function sendStream(message) {
  if (message.type === "workspace.event") return;
  const taskId = String(message.payload?.taskId || "");
  const eventUserId = String(message.payload?.metadata?.userId || message.payload?.userId || "");
  for (const entry of streams) {
    try {
      if (!entry.auth) continue;
      if (entry.auth.type === "user" && ((taskId && String(getTask(taskId)?.ownerUserId || "") !== String(entry.auth.user.id)) || (!taskId && eventUserId !== entry.auth.user.id))) continue;
      entry.socket.send(JSON.stringify(message));
    } catch {
      streams.delete(entry);
    }
  }
  for (const client of sseClients) {
    try {
      if (!client.auth) continue;
      if (taskId && client.taskId && client.taskId !== taskId) continue;
      if (client.auth.type === "user" && ((taskId && String(getTask(taskId)?.ownerUserId || "") !== String(client.auth.user.id)) || (!taskId && eventUserId !== client.auth.user.id))) continue;
      client.reply.raw.write(`event: ${message.type}\ndata: ${JSON.stringify(message.payload)}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

subscribeState((message) => {
  if (message.type === "agent.output" || message.type === "agent.run.completed") sendStream(message);
  if (message.type === "workspace.event") broadcast();
});

async function persistHydratedDefaults() {
  const records = [
    [state.tasks, restoredState?.tasks, persistTask],
    [state.skills, restoredState?.skills, persistSkill],
    [state.providers, restoredState?.providers, persistProvider],
    [state.connectors, restoredState?.connectors, persistConnector],
  ];
  for (const [current, restored, persist] of records) {
    const restoredIds = new Set((Array.isArray(restored) ? restored : []).map((item) => String(item?.id || item?.connectorId || "")));
    await Promise.all(current.filter((item) => !restoredIds.has(String(item?.id || item?.connectorId || ""))).map((item) => persist(item)));
  }
}

async function bootstrapDesktopUser() {
  if (listUsers().length || !state.tasks.length) return;
  const username = String(process.env.DESKTOP_USERNAME || "").trim();
  const password = String(process.env.DESKTOP_PASSWORD || "");
  if (!username || !password) return;
  const user = await createUser({ username, password, displayName: process.env.DESKTOP_DISPLAY_NAME || username });
  for (const task of state.tasks) {
    task.ownerUserId = user.id;
    await persistTask(task);
  }
  addEvent("user_bootstrapped", `已创建桌面用户 ${user.username}`, { userId: user.id });
}

async function migrateTenantOwnership() {
  const accounts = listUsers();
  for (const task of state.tasks) {
    if (!task.ownerUserId) {
      const legacyOwners = userIdsForTask(task.id);
      const owner = legacyOwners.length === 1 ? legacyOwners[0] : accounts.length === 1 ? accounts[0].id : "";
      if (!owner) continue;
      task.ownerUserId = owner;
      await persistTask(task);
    }
    const connector = state.connectors.find((item) => item.connectorId === task.target?.connectorId);
    if (connector && !connector.ownerUserId) {
      connector.ownerUserId = task.ownerUserId;
      delete connector.ownerUserIds;
      await persistConnector(connector);
    } else if (connector && String(connector.ownerUserId) !== String(task.ownerUserId)) {
      const owner = accounts.find((item) => item.id === task.ownerUserId);
      if (!owner) continue;
      const ownedConnector = rememberConnector(connector, { type: "user", user: owner });
      state.connectors.unshift(ownedConnector);
      task.target.connectorId = ownedConnector.connectorId;
      await persistConnector(ownedConnector);
      await persistTask(task);
    }
  }
}

if (stateLoadFailed) {
  console.error("skip persistHydratedDefaults/bootstrapDesktopUser: database state was not restored");
} else {
  if (restoredState) await persistHydratedDefaults();
  // New standalone workspaces start without the legacy bundled trading skill:
  // its flash-K waits and summary exits conflict with the desktop workflow.
  // Existing skill records are kept as they are and remain accessible.
  if (!standalone) {
    await bootstrapDesktopUser();
    await migrateTenantOwnership();
  }
}

app.get("/api/health", async () => ({ ok: true, service: "axiom-api", uptimeSec: Math.round(process.uptime()), persistence: await persistence.health(), persistentSecret: hasPersistentSecret(), vault: vaultStatus(), adapters: listConnectorAdapters().length }));
app.get("/api/updates/latest", async (_request, reply) => {
  try {
    return await updateFeed.latestRelease();
  } catch (error) {
    return reply.code(502).send({ error: error.message || "UPDATE_FEED_UNAVAILABLE" });
  }
});
app.get("/api/updates/download/:name", async (request, reply) => {
  const name = sanitizeUpdateAssetName(request.params.name);
  if (!name) return reply.code(400).send({ error: "UPDATE_ASSET_INVALID" });
  try {
    const asset = await updateFeed.findAsset(name);
    if (!asset) return reply.code(404).send({ error: "UPDATE_ASSET_NOT_FOUND" });
    const upstream = await proxyUpdateAsset(asset);
    request.raw.setTimeout(0);
    reply.raw.setTimeout(0);
    reply.type(upstream.headers.get("content-type") || "application/octet-stream");
    if (upstream.headers.get("content-length")) reply.header("content-length", upstream.headers.get("content-length"));
    reply.header("content-disposition", `attachment; filename="${name}"`);
    return reply.send(upstream.body ? Readable.fromWeb(upstream.body) : Buffer.alloc(0));
  } catch (error) {
    return reply.code(502).send({ error: error.message || "UPDATE_UPSTREAM_FAILED" });
  }
});
app.post("/api/admin/login", async (request, reply) => {
  const body = request.body || {};
  const session = createAdminSession(body.username, body.password);
  if (!session) return reply.code(401).send({ error: "ADMIN_CREDENTIALS_INVALID" });
  addEvent("admin_login", "管理账号登录成功", { username: session.username });
  return session;
});
app.get("/api/admin/session", { preHandler: requireAdmin }, async (request) => ({ authenticated: true, ...request.adminSession, config: adminAuthStatus() }));
app.post("/api/admin/logout", { preHandler: requireAdmin }, async (request) => { revokeAdminSession(adminTokenFromRequest(request)); return { ok: true }; });

app.post("/api/user/login", async (request, reply) => {
  const body = request.body || {};
  const session = await createUserSession(body.username, body.password);
  if (!session) return reply.code(401).send({ error: "USER_CREDENTIALS_INVALID" });
  addEvent("user_login", `桌面用户登录：${session.user.username}`, { userId: session.user.id });
  return session;
});
app.get("/api/user/session", { preHandler: requireUser }, async (request) => ({ authenticated: true, ...request.userSession, config: userAuthStatus() }));
app.post("/api/user/logout", { preHandler: requireUser }, async (request, reply) => {
  const userId = request.userSession.user.id;
  const revocation = revokeUserSession(userTokenFromRequest(request));
  const tasks = state.tasks.filter((task) => String(task.ownerUserId || "") === userId);
  for (const task of tasks) {
    stopTask(task.id);
    task.providerId = "";
  }
  disconnectUserConnections(userId, "USER_LOGOUT");
  const results = await Promise.allSettled([revocation, ...tasks.map((task) => persistTask(task))]);
  if (results.some((result) => result.status === "rejected")) return reply.code(503).send({ error: "USER_LOGOUT_FAILED" });
  addEvent("user_logout", `桌面用户退出，已停止 ${tasks.length} 个任务`, { userId });
  return { ok: true };
});

app.get("/api/admin/users", { preHandler: requireAdmin }, async () => ({ users: listUsers().map(adminAccount) }));
app.post("/api/admin/users", { preHandler: requireAdmin }, async (request, reply) => {
  try {
    const user = await createUser(request.body || {});
    addEvent("user_created", `已创建桌面用户 ${user.username}`, { userId: user.id });
    return reply.code(201).send({ user: adminAccount(user) });
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.patch("/api/admin/users/:userId", { preHandler: requireAdmin }, async (request, reply) => {
  try {
    const user = await updateUser(request.params.userId, request.body || {});
    if (user.status === "DISABLED" || request.body?.password) {
      disconnectUserConnections(user.id, user.status === "DISABLED" ? "USER_DISABLED" : "USER_PASSWORD_CHANGED");
    }
    if (user.status === "DISABLED") {
      for (const taskId of state.tasks.filter((task) => String(task.ownerUserId || "") === String(user.id)).map((task) => task.id)) {
        try { stopTask(taskId); } catch {}
      }
    }
    addEvent("user_updated", `已更新用户 ${user.username}`, { userId: user.id, status: user.status });
    return { user: adminAccount(user) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.delete("/api/admin/users/:userId", { preHandler: requireAdmin }, async (request, reply) => {
  const user = listUsers().find((item) => item.id === request.params.userId);
  if (!user) return reply.code(404).send({ error: "USER_NOT_FOUND" });
  if (String(request.body?.username || "") !== user.username) {
    return reply.code(400).send({ error: "USER_DELETE_CONFIRMATION_MISMATCH" });
  }
  const ownedTasks = state.tasks.filter((task) => String(task.ownerUserId || "") === String(user.id));
  const taskIds = ownedTasks.map((task) => task.id);
  disconnectUserConnections(user.id, "USER_DELETED");
  for (const task of ownedTasks) {
    try { stopTask(task.id); } catch { stopController(task.id); }
    await callBrowserMethod("closeBrowserSession", task.ownerUserId, { sessionId: task.target?.browserSessionId || `task:${task.id}` }).catch(() => {});
  }
  try {
    await persistence.deleteUserData({ userId: user.id, taskIds });
  } catch (error) {
    console.error("deleteUserData failed", error);
    return reply.code(503).send({ error: "USER_DELETE_FAILED" });
  }
  const deletedProviderIds = new Set(state.providers.filter((item) => String(item.ownerUserId || "") === String(user.id)).map((item) => item.id));
  state.providers = state.providers.filter((item) => !deletedProviderIds.has(item.id));
  state.connectors = state.connectors.filter((item) => String(item.ownerUserId || "") !== String(user.id));
  for (const taskId of taskIds) removeTaskFromMemory(taskId);
  for (const task of state.tasks) {
    if (!deletedProviderIds.has(task.providerId)) continue;
    task.providerId = "";
    await persistTask(task);
  }
  state.events = state.events.filter((item) => String(item.metadata?.userId || "") !== String(user.id));
  await removeOwnedCredentials(user.id).catch((error) => console.error("removeOwnedCredentials failed", error));
  removeUserState(user.id);
  addEvent("user_deleted", `已删除桌面用户 ${user.username} 及其全部账号数据`, { username: user.username });
  broadcast();
  return { ok: true };
});

app.get("/api/workspace", { preHandler: requireWorkspaceAccess }, async (request) => snapshot(request.auth));
app.get("/api/overview", { preHandler: requireWorkspaceAccess }, async (request) => {
  const data = snapshot(request.auth);
  return { task: data.tasks[0] || null, events: data.events.slice(0, 12), runs: data.runs, rag: data.rag };
});
app.get("/api/events", { preHandler: requireWorkspaceAccess }, async (request) => {
  const limit = Math.min(80, Math.max(1, Number(request.query?.limit) || 30));
  return { events: snapshot(request.auth).events.slice(0, limit) };
});

app.get("/api/events/stream", { websocket: true, preValidation: requireWorkspaceAccess }, (socket, request) => {
  if (!request.auth) {
    try { socket.close(1008, "USER_AUTH_REQUIRED"); } catch {}
    return;
  }
  const entry = { socket, auth: userAuthFromRequest(request) };
  streams.add(entry);
  socket.send(JSON.stringify({ type: "workspace.updated", payload: snapshot(entry.auth) }));
  socket.on("close", () => streams.delete(entry));
});
app.get("/api/desktop-ai", { websocket: true, preValidation: requireWorkspaceAccess }, (socket, request) => {
  if (!request.auth || request.auth.type !== "user") {
    try { socket.close(1008, "USER_AUTH_REQUIRED"); } catch {}
    return;
  }
  attachDesktopAiSocket(request.auth.user.id, socket);
  try { socket.send(JSON.stringify({ type: "ai.ready" })); } catch {}
});

// Electron asks before quitting or installing an update while trades are exposed.
function exposureSummary(userId) {
  const tasks = state.tasks.filter(task => userId && String(task.ownerUserId || "") === userId && taskHasExposure(task)).map(task => {
    const lanes = (task.workflowLanes || []).filter(laneExposed).map(row => {
      const view = publicWorkflowLane(row);
      return { lane: view.lane, phase: view.phase, remainingQuantity: view.position?.quantity ?? 0, pending: view.pending };
    });
    const legacyScope = legacyUnresolvedScope(task);
    return { id: task.id, name: task.name, legacyPending: legacyScope.length > 0, legacyPendingCount: legacyScope.length, lanes: lanes.map(item => item.lane), details: lanes };
  });
  return { exposed: tasks.length > 0, tasks, entryHold: entryHold.active };
}
app.get("/api/runtime/exposure", { preHandler: requireWorkspaceAccess }, async (request) => exposureSummary(String(request.auth?.user?.id || "")));

// Quit/update guard: hold new entries before reading exposure, so nothing can
// open between the prompt and API shutdown. Exits, reconciliation and
// in-flight orders keep running throughout.
//
// ENTRY_HOLD is a private, memory-only task flag set synchronously by the
// hold request (non-enumerable, never persisted or broadcast). The workflow
// controller exports the same symbol: lanes without exposure wait in place,
// late plans are dropped and every entry write re-checks the flag after
// queueing and right before submit. Clearing the flag lets the same lanes
// continue; a lane the user stopped stays stopped.
const ENTRY_HOLD = Symbol.for("axiom.entryHold");
if (standalone && workflows.ENTRY_HOLD !== ENTRY_HOLD) throw new Error("WORKFLOW_ENTRY_HOLD_UNSUPPORTED");
const entryHold = { active: false };
function setTaskEntryHold(task, hold) {
  if (hold) Object.defineProperty(task, ENTRY_HOLD, { value: true, writable: true, configurable: true, enumerable: false });
  else delete task[ENTRY_HOLD];
}
app.post("/api/runtime/entry-hold", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  if (!standalone) return reply.code(404).send({ error: "NOT_AVAILABLE" });
  const userId = String(request.auth?.user?.id || "");
  const hold = request.body?.hold !== false;
  entryHold.active = hold;
  // Synchronous for every task: no entry slips in while others are processed.
  for (const task of state.tasks) if (String(task.ownerUserId || "") === userId) setTaskEntryHold(task, hold);
  broadcast(userId);
  return exposureSummary(userId);
});
app.get("/api/tasks", { preHandler: requireWorkspaceAccess }, async (request) => ({ tasks: snapshot(request.auth).tasks }));
app.post("/api/tasks", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const body = request.body || {};
  if (!standalone && body.decisionSource !== undefined && !["AI", "ALGORITHM"].includes(body.decisionSource)) return reply.code(400).send({ error: "TASK_DECISION_SOURCE_INVALID" });
  const decisionSource = standalone ? "AI" : body.decisionSource || "AI";
  if (body.concurrency !== undefined && parseConcurrency(body.concurrency) === null) return reply.code(400).send({ error: "CONCURRENCY_MUST_BE_POSITIVE_INTEGER" });
  if (body.sessionClose !== undefined && !parseSessionClose(body.sessionClose)) return reply.code(400).send({ error: "INVALID_SESSION_CLOSE" });
  if (body.entryQuantity !== undefined && parseEntryQuantity(body.entryQuantity) === null) return reply.code(400).send({ error: "ENTRY_QUANTITY_MUST_BE_POSITIVE_INTEGER" });
  const targetType = body.targetType === "app" ? "app" : "website";
  const targetInput = { type: targetType, name: body.targetName, url: body.url, installPath: body.installPath, appId: body.appId };
  let profile = null;
  const hasTarget = targetType === "website" ? Boolean(String(body.url || "").trim()) : Boolean(String(body.installPath || body.appId || "").trim());
  if (hasTarget) {
    try { profile = discoverConnector(targetInput); } catch (error) { return reply.code(400).send({ error: error.message }); }
    profile = await upsertConnector(profile, request.auth);
  }
  let resolved = { credentialRef: "", accountLabel: "未配置", credentialOwnerUserId: "", hasCredential: false };
  if (profile) {
    try {
      resolved = await resolveOwnedCredential({
        auth: request.auth,
        profile,
        username: body.username,
        password: body.password,
      });
    } catch (error) {
      return reply.code(error.message === "CREDENTIAL_IN_USE" ? 409 : 400).send({ error: error.message || "CREDENTIALS_REQUIRED" });
    }
  }
  const analysisUrl = String(body.analysisUrl || "").trim();
  let analysisResolved = { credentialRef: "", accountLabel: "未配置", hasCredential: false };
  if (analysisUrl) {
    try { new URL(analysisUrl); } catch { return reply.code(400).send({ error: "INVALID_ANALYSIS_URL" }); }
    const analysisProfile = { type: "website", target: analysisUrl, name: String(body.analysisName || "行情分析端"), adapterId: "market-analysis" };
    try {
      analysisResolved = await resolveOwnedCredential({ auth: request.auth, profile: analysisProfile, username: body.analysisUsername, password: body.analysisPassword });
    } catch (error) {
      return reply.code(error.message === "CREDENTIAL_IN_USE" ? 409 : 400).send({ error: error.message || "ANALYSIS_CREDENTIALS_REQUIRED" });
    }
  }
  const task = {
    id: `task_${crypto.randomUUID()}`,
    ownerUserId: request.auth.user.id,
    name: String(body.name || "新建观察任务"),
    status: "READY",
    mode: body.mode === "PAPER" ? "PAPER" : body.mode === "SHADOW" ? "SHADOW"
      : body.mode === "LIVE" || (!standalone && decisionSource !== "ALGORITHM") ? "LIVE" : "SHADOW",
    decisionSource,
    symbol: String(body.symbol || "DGJJ"),
    timeframe: String(body.timeframe || "15m"),
    automationAuthorized: false,
    autoDecisionEnabled: !standalone && body.autoDecisionEnabled === true,
    entryQuantity: body.entryQuantity === undefined ? DEFAULT_ENTRY_QUANTITY : parseEntryQuantity(body.entryQuantity),
    concurrency: body.concurrency === undefined ? 1 : parseConcurrency(body.concurrency),
    workflowLanes: [],
    autoDecisionCountdownSec: 30,
    sessionClose: parseSessionClose(body.sessionClose || DEFAULT_SESSION_CLOSE),
    tradingSession: tradingSessionFromEnv() || defaultTradingSession(),
    providerId: "",
    pendingAction: null,
    target: {
      type: targetType,
      name: String(body.targetName || "未命名目标"),
      url: String(body.url || ""),
      appId: String(body.appId || ""),
      installPath: String(body.installPath || ""),
      connectorId: profile?.connectorId || "",
      adapterId: profile?.adapterId || "",
      adapterVersion: profile?.adapterVersion || "",
      accountLabel: resolved.accountLabel,
      credentialRef: resolved.credentialRef,
      credentialOwnerUserId: resolved.credentialOwnerUserId,
      credentialStatus: resolved.hasCredential ? "已托管" : "未配置",
      connectionStatus: profile?.reviewStatus === "APPROVED" ? (profile.adapterId === "haohan-readonly" ? "readonly_ready" : "disconnected") : profile ? "review_required" : "disconnected",
      loginStatus: profile?.reviewStatus === "APPROVED" ? (resolved.hasCredential ? "login_unverified" : "credential_required") : profile ? "adapter_review_required" : "unconfigured",
      executionModes: profile?.executionModes || [],
      adapterStatus: profile?.adapterStatus || "待发现",
      discoveryStatus: profile?.discoveryStatus || "未发现",
      selectedSymbol: String(body.symbol || "DGJJ"),
      selectedSymbolName: "",
      selectedInstrumentId: "",
      marketAnalysis: {
        enabled: Boolean(analysisUrl),
        name: String(body.analysisName || "行情分析端"),
        url: analysisUrl,
        accountLabel: analysisResolved.accountLabel,
        credentialStatus: analysisResolved.hasCredential ? "已托管" : "未配置",
        connectionStatus: analysisUrl ? "待连接" : "未配置",
        credentialRef: analysisResolved.credentialRef,
      },
    },
    monitorAllBoards: false,
    riskProfile: "Balanced",
    workflow: createWorkflow(),
    rules: createDefaultRules(),
    decision: { action: "HOLD", confidence: 0, targetPositionPct: 0, maxOrderValuePct: 0, reasonCodes: [], evidenceIds: [], riskFlags: ["NOT_ANALYZED"], invalidation: "", createdAt: new Date().toISOString(), ttlSec: 300 },
    metrics: { equity: 0, dayPnl: 0, dayPnlPct: 0, exposurePct: 0, riskBudgetPct: 100 },
    nextTrigger: "等待连接",
    updatedAt: new Date().toISOString(),
    stopLocked: false,
    monitoringEnabled: false,
    monitorGeneration: 0,
    monitoringRound: 0,
    monitorFailureCount: 0,
    lastObservedFingerprint: "",
    lastAnalyzedFingerprint: "",
    lastAnalysisSucceeded: false,
    lastPolledAt: null,
    lastCycleAt: null,
    nextPollAt: null,
    analysisCoverage: null,
  };
  await persistTask(task);
  state.tasks.unshift(task);
  addEvent("task_created", `已创建任务：${task.name}`, { taskId: task.id, userId: request.auth.user.id });
  broadcast();
  return reply.code(201).send({ task: publicTask(task) });
});

app.patch("/api/tasks/:taskId", { preHandler: requireTaskAccess }, async (request, reply) => {
  const task = getTask(request.params.taskId);
  if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
  const managed = managedTaskError(task);
  if (managed) return reply.code(409).send({ error: managed });
  if (["STARTING", "MONITORING", "ANALYZING", "RISK_CHECK", "EXECUTING", "STOPPING"].includes(task.status)) {
    return reply.code(409).send({ error: "TASK_MUST_BE_STOPPED" });
  }
  const body = request.body || {};
  if (body.concurrency !== undefined && parseConcurrency(body.concurrency) === null) return reply.code(400).send({ error: "CONCURRENCY_MUST_BE_POSITIVE_INTEGER" });
  if (!standalone && body.decisionSource !== undefined && !["AI", "ALGORITHM"].includes(body.decisionSource)) return reply.code(400).send({ error: "TASK_DECISION_SOURCE_INVALID" });
  const changesSource = !standalone && body.decisionSource !== undefined && body.decisionSource !== (task.decisionSource || "AI");
  if (changesSource && (task.monitoringEnabled || task.pendingAction?.status === "SUBMITTING")) return reply.code(409).send({ error: "TASK_MUST_BE_STOPPED" });
  if (body.sessionClose !== undefined && !parseSessionClose(body.sessionClose)) return reply.code(400).send({ error: "INVALID_SESSION_CLOSE" });
  if (body.entryQuantity !== undefined && parseEntryQuantity(body.entryQuantity) === null) return reply.code(400).send({ error: "ENTRY_QUANTITY_MUST_BE_POSITIVE_INTEGER" });
  const previous = { name: task.name, symbol: task.symbol, timeframe: task.timeframe, mode: task.mode, entryQuantity: task.entryQuantity, concurrency: task.concurrency, sessionClose: task.sessionClose, tradingSession: task.tradingSession, updatedAt: task.updatedAt, decisionSource: task.decisionSource, pendingAction: task.pendingAction };
  if (body.entryQuantity !== undefined) task.entryQuantity = parseEntryQuantity(body.entryQuantity);
  if (body.concurrency !== undefined) task.concurrency = parseConcurrency(body.concurrency);
  if (body.sessionClose !== undefined) task.sessionClose = parseSessionClose(body.sessionClose);
  task.name = String(body.name ?? task.name).trim().slice(0, 160) || task.name;
  task.symbol = String(body.symbol ?? task.symbol).trim().slice(0, 32) || task.symbol;
  task.timeframe = String(body.timeframe ?? task.timeframe).trim().slice(0, 16) || task.timeframe;
  if (["PAPER", "SHADOW", "LIVE"].includes(body.mode)) task.mode = body.mode;
  else if (changesSource && body.decisionSource === "ALGORITHM") task.mode = "SHADOW";
  if (changesSource) {
    task.decisionSource = body.decisionSource;
    if (task.pendingAction?.status === "WAITING" && !task.pendingAction.exitType) {
      task.pendingAction = { ...task.pendingAction, status: "CANCELLED", resolvedAt: new Date().toISOString(),
        message: "决策来源已切换，旧入场建议已取消" };
    }
  }
  task.updatedAt = new Date().toISOString();
  try {
    await persistTask(task);
  } catch {
    Object.assign(task, previous);
    return reply.code(503).send({ error: "TASK_UPDATE_FAILED" });
  }
  addEvent("task_updated", `已更新任务：${task.name}`, { taskId: task.id, userId: request.auth.user.id });
  broadcast(request.auth.user.id);
  return { task: publicTask(task) };
});

app.delete("/api/tasks/:taskId", { preHandler: requireTaskAccess }, async (request, reply) => {
  const task = getTask(request.params.taskId);
  if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
  if (standalone) {
    if (taskHasExposure(task)) return reply.code(409).send({ error: "TASK_HAS_EXPOSURE" });
    if (managedTaskError(task)) {
      // Lanes wind down asynchronously; deleting now could let a late lane write
      // resurrect the task, so stop new entries and ask for a retry.
      await workflows.stopWorkflows(task);
      broadcast(request.auth.user.id);
      return reply.code(409).send({ error: taskHasExposure(task) ? "TASK_HAS_EXPOSURE" : "TASK_STOPPING" });
    }
    deletingTasks.add(String(task.id));
  } else {
    try { stopTask(task.id); } catch { stopController(task.id); }
  }
  try {
    await callBrowserMethod("closeBrowserSession", task.ownerUserId, { sessionId: task.target?.browserSessionId || `task:${task.id}` }).catch(() => {});
    // A request admitted before the mark may still have changed the task.
    const managed = standalone ? managedTaskError(task) : "";
    if (managed) return reply.code(409).send({ error: managed });
    try {
      await persistDeletedTask({ taskId: task.id, ownerUserId: request.auth.user.id });
    } catch {
      return reply.code(503).send({ error: "TASK_DELETE_FAILED" });
    }
    removeTaskFromMemory(task.id);
  } finally {
    deletingTasks.delete(String(task.id));
  }
  addEvent("task_deleted", `已删除任务：${task.name}`, { userId: request.auth.user.id });
  broadcast(request.auth.user.id);
  return { ok: true };
});

app.post("/api/tasks/:taskId/start", { preHandler: requireTaskAccess }, async (request, reply) => {
  try {
    const task = getTask(request.params.taskId);
    if (!task) throw new Error("TASK_NOT_FOUND");
    assertTradingSessionOpen(parseTradingSession(task.tradingSession) || tradingSessionFromEnv());
    if (standalone) {
      if (legacyUnresolved(task)) return reply.code(409).send({ error: "TASK_LEGACY_UNRESOLVED" });
      if (entryHold.active) return reply.code(409).send({ error: "APP_EXIT_PENDING" });
      const providerId = ensureTaskProvider(task, request.body?.providerId, request.auth.user.id);
      resetIdleLanes(task);
      const started = await workflows.startWorkflows(task, { userId: request.auth.user.id, providerId, trigger: "manual" });
      broadcast();
      return { task: publicTask(started || task) };
    }
    if (task.decisionSource !== "ALGORITHM" && request.body?.providerId) setTaskProvider(request.params.taskId, request.body.providerId, request.auth.user.id);
    const started = startTask(request.params.taskId);
    broadcast();
    return { task: publicTask(started) };
  } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/stop", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) {
    try {
      const task = getTask(request.params.taskId);
      if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      const raw = request.body?.lane;
      const lane = raw === undefined || raw === null ? null : raw;
      if (lane !== null && !(Number.isSafeInteger(lane) && lane >= 1)) return reply.code(400).send({ error: "LANE_INVALID" });
      if (lane !== null && !(task.workflowLanes || []).some(item => Number(item?.lane) === lane)) return reply.code(404).send({ error: "LANE_NOT_FOUND" });
      // Stopping blocks new entries; held positions and unresolved orders stay managed.
      const stopped = await workflows.stopWorkflows(task, lane);
      broadcast();
      return { task: publicTask(stopped || task) };
    } catch (error) { return reply.code(400).send({ error: error.message }); }
  }
  try { const task = stopTask(request.params.taskId); broadcast(); return { task: publicTask(task) }; } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/manual", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  try { const task = claimManual(request.params.taskId); broadcast(); return { task: publicTask(task) }; } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/auto-judge", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  try {
    if (getTask(request.params.taskId)?.decisionSource !== "ALGORITHM" && request.body?.providerId) setTaskProvider(request.params.taskId, request.body.providerId, request.auth.user.id);
    const task = autoJudge(request.params.taskId);
    broadcast();
    return { task: publicTask(task) };
  } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/auto-decision", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  try {
    const task = setAutoDecision(request.params.taskId, { enabled: request.body?.enabled === true, countdownSec: request.body?.countdownSec });
    broadcast();
    return { task: publicTask(task) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.post("/api/tasks/:taskId/provider", { preHandler: requireTaskAccess }, async (request, reply) => {
  try {
    const task = setTaskProvider(request.params.taskId, request.body?.providerId, request.auth.user.id);
    broadcast();
    return { task: publicTask(task) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.post("/api/tasks/:taskId/market-selection", { preHandler: requireTaskAccess }, async (request, reply) => {
  const managed = managedTaskError(getTask(request.params.taskId));
  if (managed) return reply.code(409).send({ error: managed });
  try {
    const task = setTaskMarketSelection(request.params.taskId, request.body || {}, request.auth.user.id);
    broadcast();
    return { task: publicTask(task) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.post("/api/tasks/:taskId/mode", { preHandler: requireTaskAccess }, async (request, reply) => {
  const managed = managedTaskError(getTask(request.params.taskId));
  if (managed) return reply.code(409).send({ error: managed });
  try {
    const task = setTaskMode(request.params.taskId, request.body?.mode);
    broadcast();
    return { task: publicTask(task) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.post("/api/tasks/:taskId/pending-action/confirm", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  try { const task = await confirmPendingAction(request.params.taskId, { source: "manual_confirm" }); broadcast(); return { task: publicTask(task) }; } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/pending-action/cancel", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) return reply.code(404).send({ error: "NOT_AVAILABLE_IN_STANDALONE" });
  try { const task = cancelPendingAction(request.params.taskId); broadcast(); return { task: publicTask(task) }; } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/pending-action/takeover", { preHandler: requireTaskAccess }, async (request, reply) => {
  if (standalone) {
    // Only an old release's unresolved submission can be handed to the user; its
    // evidence stays on the record. Workflow lanes reconcile on their own.
    const task = getTask(request.params.taskId);
    if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
    const scope = legacyUnresolvedScope(task);
    if (scope.length) {
      // The UI confirms the exact rows it showed; a changed set needs a fresh check.
      const body = request.body || {};
      if (body.actionIds !== undefined) {
        const confirmed = Array.isArray(body.actionIds) ? [...new Set(body.actionIds.map(String))].sort() : [];
        if (confirmed.join("\n") !== [...scope].sort().join("\n")) return reply.code(409).send({ error: "TASK_LEGACY_SCOPE_CHANGED", actionIds: scope });
      }
      const previous = { pendingAction: task.pendingAction, unsettledActions: task.unsettledActions, nextTrigger: task.nextTrigger };
      const resolvedAt = new Date().toISOString();
      const message = "已人工接管旧版未决委托，请在目标页核对订单与持仓";
      // Only unresolved legacy rows change; terminal rows, evidence and workflow lanes stay as they are.
      const takeOver = item => legacyActionOpen(item)
        ? { ...item, status: "TAKEN_OVER", previousStatus: item.status, previousSource: item.source ?? null, source: "manual_takeover", resolvedAt, message }
        : item;
      task.pendingAction = takeOver(task.pendingAction) ?? null;
      if (Array.isArray(task.unsettledActions)) task.unsettledActions = task.unsettledActions.map(takeOver);
      if (!workflows.hasExposure(task)) task.nextTrigger = "旧版未决委托已人工接管，可选择模型后启动";
      try { await persistTask(task); } catch { Object.assign(task, previous); return reply.code(503).send({ error: "TASK_UPDATE_FAILED" }); }
      addEvent("legacy_pending_taken_over", message, { taskId: task.id, userId: request.auth.user.id, pendingId: scope[0], pendingIds: scope });
      broadcast(request.auth.user.id);
    }
    return { task: publicTask(task) };
  }
  try { const task = takeoverPendingAction(request.params.taskId); broadcast(); return { task: publicTask(task) }; } catch (error) { return reply.code(400).send({ error: error.message }); }
});
app.post("/api/tasks/:taskId/analyze", { preHandler: requireTaskAccess }, async (request, reply) => {
  try {
    const task = getTask(request.params.taskId);
    if (!task) throw new Error("TASK_NOT_FOUND");
    assertTradingSessionOpen(parseTradingSession(task.tradingSession) || tradingSessionFromEnv());
    if (standalone) {
      // One-off analysis never writes orders.
      const providerId = ensureTaskProvider(task, request.body?.providerId, request.auth.user.id);
      const result = await workflows.analyzeWorkflow(task, { userId: request.auth.user.id, providerId, trigger: "manual" });
      broadcast();
      return { ...result, task: publicTask(result?.task || task), output: getAgentOutput(task.id, result?.run?.id, 400) };
    }
    if (task.decisionSource !== "ALGORITHM" && request.body?.providerId) setTaskProvider(request.params.taskId, request.body.providerId, request.auth.user.id);
    const result = await runAnalysis(request.params.taskId, request.body?.providerId || getTask(request.params.taskId)?.providerId || "", { trigger: "manual", userId: request.auth.user.id });
    broadcast();
    return { ...result, task: publicTask(result.task), output: getAgentOutput(request.params.taskId, result.run?.id, 400) };
  } catch (error) {
    return reply.code(400).send({ error: error.message });
  }
});
app.get("/api/tasks/:taskId/agent-output", { preHandler: requireTaskAccess }, async (request) => {
  const runId = String(request.query?.runId || "");
  return { runs: getAgentRuns(request.params.taskId), output: getAgentOutput(request.params.taskId, runId, Number(request.query?.limit) || 500) };
});
app.get("/api/tasks/:taskId/agent-stream", { preHandler: requireTaskAccess }, async (request, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const client = { reply, auth: request.auth, taskId: request.params.taskId };
  sseClients.add(client);
  reply.raw.write(`event: snapshot\ndata: ${JSON.stringify({ runs: getAgentRuns(request.params.taskId), output: getAgentOutput(request.params.taskId, request.query?.runId, 400) })}\n\n`);
  request.raw.on("close", () => sseClients.delete(client));
});
app.post("/api/tasks/:taskId/browser/open", { preHandler: requireTaskAccess }, async (request, reply) => {
  const task = getTask(request.params.taskId);
  if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
  const connector = state.connectors.find((item) => item.connectorId === task.target.connectorId && String(item.ownerUserId || "") === request.auth.user.id);
  if (task.target.connectorId && !connector) return reply.code(404).send({ error: "CONNECTOR_NOT_FOUND" });
  const result = await callBrowserMethod("openMarketBrowser", request.auth.user.id, { task, connector, show: true });
  if (result.ok) {
    task.target.browserSessionId = result.sessionId;
    task.target.connectionStatus = "browser_ready";
    task.target.loginStatus = /#\/login(?:\?|$)/.test(String(result.url || "")) ? "reauth_required" : "credential_required";
    persistTask(task);
    broadcast();
  }
  return result;
});
app.post("/api/tasks/:taskId/browser/observe", { preHandler: requireTaskAccess }, async (request, reply) => {
  const task = getTask(request.params.taskId);
  if (!task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
  const connector = state.connectors.find((item) => item.connectorId === task.target.connectorId && String(item.ownerUserId || "") === request.auth.user.id);
  if (task.target.connectorId && !connector) return reply.code(404).send({ error: "CONNECTOR_NOT_FOUND" });
  return callBrowserMethod("observeMarket", request.auth.user.id, { task, connector });
});

app.get("/api/connectors", { preHandler: requireWorkspaceAccess }, async (request) => ({ connectors: snapshot(request.auth).connectors }));
app.get("/api/connectors/adapters", { preHandler: requireWorkspaceAccess }, async () => ({ adapters: listConnectorAdapters() }));
app.get("/api/credentials", { preHandler: requireWorkspaceAccess }, async (request) => ({ credentials: listCredentials(ownerOptions(request.auth)) }));

app.post("/api/connectors/discover", { preHandler: requireConnectorAccess }, async (request, reply) => {
  try {
    const body = request.body || {};
    const profile = await upsertConnector(discoverConnector(body), request.auth);
    const task = body.taskId ? getTask(String(body.taskId)) : null;
    const managed = managedTaskError(task);
    // A running or exposed task keeps its target; rediscovering it changes nothing.
    if (managed && profile.connectorId !== task.target?.connectorId) return reply.code(409).send({ error: managed });
    if (task && !managed) {
      applyConnectorToTask(task, profile);
      persistTask(task);
    }
    addEvent("connector_discovered", `已发现${profile.type === "website" ? "网站" : "桌面 App"}目标：${profile.name}`, { userId: request.auth.user.id, connectorId: profile.connectorId, adapterId: profile.adapterId, reviewStatus: profile.reviewStatus });
    broadcast();
    return publicConnector(profile);
  } catch (error) {
    return reply.code(400).send({ error: error.message || "CONNECTOR_DISCOVERY_FAILED" });
  }
});

app.post("/api/connectors/test", { preHandler: requireConnectorAccess }, async (request, reply) => {
  try {
    const body = request.body || {};
    const targetType = body.type === "app" ? "app" : "website";
    const task = body.taskId ? getTask(String(body.taskId)) : null;
    if (body.taskId && !task) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
    const hasTarget = hasConnectorTargetInput(body);
    let profile = hasTarget
      ? discoverConnector({ ...body, type: targetType })
      : body.connectorId
        ? state.connectors.find((item) => item.connectorId === String(body.connectorId))
        : task?.target?.connectorId
          ? state.connectors.find((item) => item.connectorId === String(task.target.connectorId))
          : null;
    if (!profile) return reply.code(404).send({ error: "CONNECTOR_NOT_FOUND" });
    if (task && !hasTarget && profile.connectorId !== task.target?.connectorId) return reply.code(403).send({ error: "CONNECTOR_TASK_MISMATCH" });
    if (!hasTarget && String(profile.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "CONNECTOR_ACCESS_DENIED" });
    if (request.auth.type === "user" && !task && String(profile.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "CONNECTOR_ACCESS_DENIED" });
    // A fresh discovery carries the raw id; compare with the owner-scoped id it is saved under.
    const requestedConnectorId = hasTarget ? rememberConnector(profile, request.auth).connectorId : profile.connectorId;
    const targetChanged = Boolean(task && task.target?.connectorId && task.target.connectorId !== requestedConnectorId);
    if (managedTaskError(task) && targetChanged) return reply.code(409).send({ error: managedTaskError(task) });
    const initialConnectorId = String(task?.target?.connectorId || "");
    const initialCredentialRef = String(task?.target?.credentialRef || "");
    const resolved = await resolveOwnedCredential({
      auth: request.auth,
      task,
      profile,
      username: body.username,
      password: body.password,
      targetChanged,
    });
    const credentialRef = resolved.credentialRef;
    // Re-check after the vault write: the task may have started meanwhile, and a
    // managed task never switches account or opens a probe login with another one.
    if (task && managedTaskError(task) && (credentialRef !== String(task.target?.credentialRef || "") || task.target?.connectorId !== requestedConnectorId)) {
      return reply.code(409).send({ error: managedTaskError(task) });
    }
    const credentialOwnerUserId = resolved.credentialOwnerUserId;
    const accountLabel = resolved.accountLabel;
    const credentialOptions = ownerOptions(request.auth, task?.id);
    profile = await upsertConnector(profile, request.auth);
    const adapterReady = profile.reviewStatus === "APPROVED";
    const hasCredential = resolved.hasCredential;
    let ok = false;
    let code = "CONNECTOR_NOT_VERIFIED";
    let message = "连接尚未验证";
    let loginStatus = adapterReady ? "credential_required" : "adapter_review_required";
    let connectionStatus = adapterReady ? (profile.adapterId === "haohan-readonly" ? "readonly_ready" : "disconnected") : "review_required";
    let observedUrl = "";
    let browserMode = "";
    let browserSessionId = "";
    if (adapterReady && profile.type === "website") {
      const probeTask = task
        ? {
          ...task,
          target: {
            ...task.target,
            type: profile.type,
            url: profile.type === "website" ? profile.target : "",
            installPath: profile.type === "app" ? profile.target : "",
            connectorId: profile.connectorId,
            adapterId: profile.adapterId,
            browserSessionId: targetChanged ? "" : task.target.browserSessionId,
          },
        }
        : { id: `connector_probe_${profile.connectorId}`, target: { url: profile.target, browserSessionId: `connector:${request.auth.type}:${profile.connectorId}` } };
      const opened = await callBrowserMethod("openMarketBrowser", request.auth.user.id, { task: probeTask, connector: profile });
      observedUrl = String(opened.url || "");
      browserMode = String(opened.mode || "");
      if (opened.ok) {
        const sessionId = opened.sessionId || probeTask.target.browserSessionId;
        browserSessionId = String(sessionId || "");
        const current = await callBrowserMethod("browserLoginStatus", request.auth.user.id, { sessionId, adapterId: profile.adapterId });
        if (current.authenticated) {
          ok = true;
          code = "LOGIN_CONFIRMED";
          message = "已确认目标页面登录态";
          connectionStatus = "connected";
          loginStatus = "authenticated";
        } else if (hasCredential) {
          const login = await callBrowserMethod("browserLogin", request.auth.user.id, {
            sessionId,
            credentialRef,
            ownerUserId: credentialOptions.ownerUserId,
            adapterId: profile.adapterId,
            targetUrl: profile.target,
            automationAuthorized: true,
            submit: true,
          });
          if (login.ok && login.authenticated) {
            const verified = await callBrowserMethod("browserLoginStatus", request.auth.user.id, { sessionId, adapterId: profile.adapterId });
            ok = verified.authenticated;
            code = ok ? "LOGIN_CONFIRMED" : "LOGIN_NOT_CONFIRMED";
            message = ok ? "已确认目标页面登录态" : "登录提交后未确认目标页面";
            connectionStatus = ok ? "connected" : "login_failed";
            loginStatus = ok ? "authenticated" : "reauth_required";
            observedUrl = String(verified.url || login.url || observedUrl);
          } else {
            code = login.code || "LOGIN_FAILED";
            message = login.message || "登录提交失败或未确认目标页面";
            connectionStatus = "login_failed";
            loginStatus = "reauth_required";
          }
        } else {
          code = "CREDENTIALS_REQUIRED";
          message = "目标页面已打开，但尚未配置登录凭据";
          connectionStatus = profile.adapterId === "haohan-readonly" ? "readonly_ready" : "browser_ready";
          loginStatus = "credential_required";
        }
      } else {
        code = opened.code || "BROWSER_NAVIGATION_FAILED";
        message = opened.message || "无法打开目标页面";
        connectionStatus = "disconnected";
        loginStatus = hasCredential ? "login_unverified" : "credential_required";
      }
    } else if (!adapterReady) {
      code = "ADAPTER_REVIEW_REQUIRED";
      message = "目标适配器尚未审核，不能验证登录或动作";
    } else {
      code = "APP_CONNECTION_REQUIRES_ADAPTER";
      message = "桌面 App 需要目标专属适配器后才能验证连接";
    }
    // The probe awaited the browser; verify against the latest task before writing.
    const latest = task && getTask(task.id) === task ? task : null;
    if (task && !latest) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
    if (latest && managedTaskError(latest)) {
      if (latest.target?.connectorId !== profile.connectorId || String(latest.target?.credentialRef || "") !== credentialRef) {
        return reply.code(409).send({ error: managedTaskError(latest) });
      }
    } else if (latest && (String(latest.target?.connectorId || "") !== initialConnectorId || String(latest.target?.credentialRef || "") !== initialCredentialRef)) {
      return reply.code(409).send({ error: "TASK_TARGET_CHANGED" });
    }
    if (latest && !managedTaskError(latest)) {
      applyConnectorToTask(task, profile);
      task.target.credentialRef = credentialRef;
      task.target.credentialOwnerUserId = credentialOwnerUserId;
      task.target.accountLabel = accountLabel;
      task.target.credentialStatus = hasCredential ? "已托管" : "未配置";
      task.target.connectionStatus = connectionStatus;
      task.target.loginStatus = loginStatus;
      if (browserSessionId) task.target.browserSessionId = browserSessionId;
      else if (targetChanged || task.target.browserSessionId === "") delete task.target.browserSessionId;
      persistTask(task);
    }
    addEvent("connector_test", `${profile.name} 连接检查：${message}`, { taskId: task?.id, userId: request.auth.type === "user" ? request.auth.user.id : undefined, connectorId: profile.connectorId, adapterId: profile.adapterId, loginStatus, connectionStatus, code });
    broadcast();
    return { ok, code, message, connectorId: profile.connectorId, type: profile.type, name: profile.name, target: profile.target, adapterId: profile.adapterId, adapterVersion: profile.adapterVersion, connectionStatus, loginStatus, credentialStatus: hasCredential ? "已托管" : "未配置", credentialRef, accountLabel, observedUrl, browserMode, liveExecution: profile.liveExecution === true, capabilities: profile.capabilities, executionModes: profile.executionModes };
  } catch (error) {
    return reply.code(error.message === "CREDENTIAL_IN_USE" ? 409 : 400).send({ error: error.message || "CONNECTOR_TEST_FAILED" });
  }
});

app.get("/api/providers", { preHandler: requireWorkspaceAccess }, async (request) => {
  collapseDuplicateProviders(request.auth.user.id);
  return { providers: publicProviderList(request.auth.user.id) };
});
app.post("/api/providers", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const body = request.body || {};
  const providerId = String(body.id || "");
  const existing = providerId
    ? state.providers.find((item) => item.id === providerId)
    : findOwnedProviderMatch(request.auth.user.id, body);
  if (providerId && !existing) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
  if (existing && String(existing.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "PROVIDER_SHARED_READ_ONLY" });
  let provider;
  try {
    provider = createProvider(body, existing);
    provider.ownerUserId = request.auth.user.id;
  } catch (error) { return reply.code(400).send({ error: error.message || "PROVIDER_INVALID" }); }
  try {
    await persistProvider(provider);
  } catch {
    return reply.code(503).send({ error: "PROVIDER_PERSIST_FAILED" });
  }
  state.providers = state.providers.filter((item) => item.id !== provider.id);
  state.providers.push(provider);
  addEvent("provider_saved", `已保存 Provider：${provider.name}（密钥${standalone ? "在本机" : "在服务端"}加密保存）`, { providerId: provider.id, userId: request.auth.user.id });
  broadcast();
  return reply.code(existing ? 200 : 201).send({ provider: publicProvider(provider, request.auth.user.id) });
});
app.post("/api/providers/:providerId/test", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const provider = findProviderForUser(request.params.providerId, request.auth.user.id);
  if (!provider) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
  if (String(provider.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "PROVIDER_SHARED_READ_ONLY" });
  let verification;
  try {
    verification = await callProviderMethod("verifyProvider", request.auth.user.id, { provider, options: { timeoutMs: 30000 } });
  } catch (error) {
    return reply.code(400).send({ error: error.message || "PROVIDER_TEST_FAILED" });
  }
  const previousStatus = provider.status;
  provider.status = verification.status;
  try {
    await persistProvider(provider);
  } catch {
    provider.status = previousStatus;
    return reply.code(503).send({ error: "PROVIDER_PERSIST_FAILED" });
  }
  addEvent("provider_test", `Provider ${provider.name} 状态：${provider.status}`, { providerId: provider.id, userId: request.auth.user.id, code: verification.code, httpStatus: verification.httpStatus });
  broadcast();
  return { provider: publicProvider(provider, request.auth.user.id), verification: { ok: verification.ok, code: verification.code, httpStatus: verification.httpStatus, message: verification.message || "" } };
});
app.post("/api/providers/:providerId/models", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const provider = findProviderForUser(request.params.providerId, request.auth.user.id);
  if (!provider) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
  if (String(provider.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "PROVIDER_SHARED_READ_ONLY" });
  let discovery;
  try {
    discovery = await callProviderMethod("listProviderModels", request.auth.user.id, { provider, options: { timeoutMs: 10000 } });
  } catch (error) {
    return reply.code(400).send({ error: error.message || "PROVIDER_MODELS_FAILED" });
  }
  const previousModels = provider.models;
  provider.models = [...new Set([provider.model, ...(discovery.models || [])].map((item) => String(item || "").trim()).filter(Boolean))].slice(0, 500);
  try {
    await persistProvider(provider);
  } catch {
    provider.models = previousModels;
    return reply.code(503).send({ error: "PROVIDER_PERSIST_FAILED" });
  }
  addEvent("provider_models_synced", `Provider ${provider.name} 已同步 ${provider.models.length} 个模型`, { providerId: provider.id, userId: request.auth.user.id, count: provider.models.length });
  broadcast();
  return { provider: publicProvider(provider, request.auth.user.id), models: provider.models, endpoint: discovery.endpoint || "" };
});
app.delete("/api/providers/:providerId", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const provider = findProviderForUser(request.params.providerId, request.auth.user.id);
  if (!provider) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
  if (String(provider.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "PROVIDER_SHARED_READ_ONLY" });
  state.providers = state.providers.filter((item) => item.id !== provider.id);
  try {
    await persistDeletedProvider(provider.id);
  } catch {
    state.providers.push(provider);
    return reply.code(503).send({ error: "PROVIDER_PERSIST_FAILED" });
  }
  for (const task of state.tasks) {
    if (task.providerId !== provider.id) continue;
    task.providerId = "";
    persistTask(task);
  }
  addEvent("provider_deleted", `已删除 Provider：${provider.name}`, { providerId: provider.id, userId: request.auth.user.id });
  broadcast();
  return { ok: true };
});

app.get("/api/skills", { preHandler: requireWorkspaceAccess }, async (request) => ({ skills: snapshot(request.auth).skills }));
app.post("/api/skills", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const body = request.body || {};
  const content = String(body.content || "").trim();
  if (!content) return reply.code(400).send({ error: "SKILL_CONTENT_REQUIRED" });
  const skill = {
    id: `skill_${crypto.randomUUID()}`,
    title: String(body.title || body.filename || "未命名专家经验"),
    kind: body.kind === "rule" ? "rule" : body.kind === "redline" || body.kind === "guardrail" ? "guardrail" : "expert",
    source: String(body.filename || "手动输入"),
    status: "REVIEW",
    version: "draft-1",
    tags: Array.isArray(body.tags) ? body.tags : String(body.tags || "").split(",").map((item) => item.trim()).filter(Boolean),
    chunks: 0,
    updatedAt: new Date().toISOString(),
    summary: content.slice(0, 120),
    content,
    ownerUserId: request.auth.user.id,
  };
  try {
    await persistSkill(skill);
  } catch {
    return reply.code(503).send({ error: "SKILL_PERSIST_FAILED" });
  }
  state.skills.unshift(skill);
  addEvent("skill_ingested", `已解析专家经验，等待审核：${skill.title}`, { skillId: skill.id, userId: request.auth.user.id, chunks: 0 });
  broadcast();
  return reply.code(201).send({ skill: publicSkill(skill, request.auth.user.id) });
});
app.post("/api/skills/:skillId/approve", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const skill = state.skills.find((item) => item.id === request.params.skillId);
  if (!skill) return reply.code(404).send({ error: "SKILL_NOT_FOUND" });
  if (String(skill.ownerUserId || "") !== request.auth.user.id) return reply.code(403).send({ error: "SKILL_ACCESS_DENIED" });
  const previous = { status: skill.status, version: skill.version, chunks: skill.chunks };
  skill.status = "APPROVED";
  skill.version = `v${Date.now().toString().slice(-3)}`;
  skill.chunks = indexSkill(skill);
  try {
    await persistSkill(skill);
  } catch {
    Object.assign(skill, previous);
    if (skill.status === "APPROVED") indexSkill(skill);
    else removeSkill(skill.id);
    return reply.code(503).send({ error: "SKILL_PERSIST_FAILED" });
  }
  addEvent("skill_approved", `Skill 已审核发布：${skill.title}`, { skillId: skill.id, userId: request.auth.user.id, version: skill.version, chunks: skill.chunks });
  broadcast();
  return { skill: publicSkill(skill, request.auth.user.id) };
});
app.delete("/api/skills/:skillId", { preHandler: requireWorkspaceAccess }, async (request, reply) => {
  const skill = state.skills.find((item) =>
    item.id === request.params.skillId
    && String(item.ownerUserId || "") === request.auth.user.id,
  );
  if (!skill) return reply.code(404).send({ error: "SKILL_NOT_FOUND" });
  try {
    await persistDeletedSkill(skill.id);
  } catch {
    return reply.code(503).send({ error: "SKILL_DELETE_FAILED" });
  }
  state.skills = state.skills.filter((item) => item.id !== skill.id);
  removeSkill(skill.id);
  addEvent("skill_deleted", `已删除经验：${skill.title}`, { skillId: skill.id, userId: request.auth.user.id });
  broadcast();
  return { ok: true };
});
app.get("/api/rag/search", { preHandler: requireWorkspaceAccess }, async (request) => ({ query: request.query?.q || "", results: searchKnowledge(request.query?.q || "", {}, 8), stats: getRagStats() }));

app.get("/api/admin/summary", { preHandler: requireAdmin }, async () => {
  const accounts = listUsers().map(adminAccount);
  const events = state.events.filter((event) => /^(admin_|user_)/.test(String(event.type || "")));
  return {
    scope: "accounts_audit",
    users: accounts.length,
    activeUsers: accounts.filter((account) => account.status === "ACTIVE").length,
    disabledUsers: accounts.filter((account) => account.status === "DISABLED").length,
    auditEvents: events.length,
    accounts,
    events,
    persistence: await persistence.health(),
  };
});

const port = Number(process.env.PORT || 8787);
const host = String(process.env.HOST || "127.0.0.1");
if (standalone) {
  // Restart restores only exposed lanes, in reconcile/exit-only management.
  for (const task of state.tasks) {
    if (!workflows.hasExposure(task)) continue;
    const userId = task.ownerUserId || "";
    const providerId = resolveDefaultProviderId(userId);
    if (providerId) task.providerId = providerId;
    try {
      await workflows.resumeWorkflows(task, { userId, providerId, trigger: "restart" });
    } catch (error) {
      task.nextTrigger = `恢复持仓管理失败：${error.message}`;
      addEvent("workflow_resume_failed", task.nextTrigger, { taskId: task.id });
    }
  }
} else {
  for (const task of state.tasks) if (task.monitoringEnabled === true || (task.monitoringEnabled === undefined && task.status === "MONITORING")) startController(task.id, { userId: task.ownerUserId || "" });
}

async function rollStoredTradingSessions() {
  const now = Date.now();
  let changed = false;
  for (const task of state.tasks) {
    const next = rolledTradingSession(task.tradingSession, now);
    if (!next) continue;
    task.tradingSession = next;
    changed = true;
    await persistTask(task);
  }
  if (changed) broadcast();
}
const tradingSessionTimer = setInterval(() => { rollStoredTradingSessions().catch((error) => console.error("trading session roll failed", error)); }, 30_000);
tradingSessionTimer.unref?.();
rollStoredTradingSessions().catch((error) => console.error("trading session roll failed", error));

try {
  await app.listen({ port, host });
  process.send?.({ type: "ready", port: app.server.address().port });
  console.log(`Axiom API listening on http://${host}:${port}`);
} catch (error) {
  console.error(error);
  process.exit(1);
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(tradingSessionTimer);
  if (workflows) await workflows.shutdownWorkflows().catch(error => console.error("workflow shutdown failed", error));
  stopAllControllers();
  for (const entry of streams) entry.socket.close();
  for (const client of sseClients) client.reply.raw.end();
  for (const userId of new Set(state.tasks.map(task => task.ownerUserId).concat(standalone ? ["local-user"] : []))) disconnectDesktopAiUser(userId);
  await closeAllBrowserSessions();
  await app.close();
  await persistence.close();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("message", message => { if (message?.type === "shutdown") void shutdown(); });
if (process.send) process.on("disconnect", () => { void shutdown(); });
