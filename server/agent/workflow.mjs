// Desktop trading workflow controller. Each lane independently predicts one
// entry, manages the resulting position and settles only after the account
// proves it is flat. Mirrors codex-rs session/turn.rs cancellation tokens:
// one AbortController and generation per lane; late callbacks never write.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { discoverSkills, instructionsFor, marketInput, runTurn } from "./turn.mjs";
import { bounded, failure, runExclusive, writeOrder } from "./tools.mjs";
import { recorder } from "./rollout.mjs";
import { isTradingSwitchOn } from "../execution.mjs";
import { assertTradingSessionOpen, parseTradingSession, tradingSessionFromEnv } from "../trading-session.mjs";
import {
  TERMINAL, applyReconcile, averagePrice, claimPosition, entryQuote, exitPlanProblem, exitQuote, exitTrigger, opposite, quoteProblem,
  referencePrice, releasePosition, sameSymbol, simulatedExecutor, verifiedFlat,
} from "./ledger.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PRIORITY = { ENTRY: 1, EXIT: 2 };
// Session loss codes from package B (ego-site REAUTH_REQUIRED) and older
// adapters. Any of them forces open + login before the next read or write.
const AUTH_LOST = /REAUTH_REQUIRED|LOGIN_EXPIRED|NOT_LOGGED_IN|SESSION_EXPIRED|LOGIN_NOT_CONFIRMED/;
// Page or space loss: rebuild in the original space, then open + login.
const PAGE_LOST = /PAGE_LOST|PAGE_CRASH|BROWSER|TARGET_CLOSED|TARGET_NOT_READY|CRASH|DETACHED|STALE_REF|EGO_SPACE_MISSING|EGO_NO_RESULT|EGO_SCRIPT_FAILED|EGO_STEP_FAILED|TOOL_TIMEOUT/;
const DONE = new Set([...TERMINAL, "NOT_SUBMITTED"]);
const intentDone = intent => !intent || DONE.has(intent.status);
const finite = value => typeof value === "number" && Number.isFinite(value);

// Quit/update entry hold shared with server/index.mjs. The flag is a private,
// memory-only task property. While set, lanes without exposure wait in place
// (IDLE/READ/LOGIN/COLLECT/PREDICT_ENTRY/WAIT_ENTRY) and continue in the same
// generation once cleared. Positions and in-flight orders keep being managed;
// late plans are dropped and every entry write re-checks it after queueing and
// right before submit.
export const ENTRY_HOLD = Symbol.for("axiom.entryHold");
const HOLDABLE = new Set(["IDLE", "SETTLED", "READ", "LOGIN", "COLLECT", "PREDICT_ENTRY", "WAIT_ENTRY", undefined, null]);

// Bounds derived from package B's per-step budgets (server/agent/browser.mjs
// STEP_MS: open 30s, login 60s, observe/account 40s, entry/exit/cancel 25s).
// - toolTimeouts: each read/session call, one B step plus margin; reconcile
//   may need two account reads. toolTimeoutMs caps them all.
// - lockTimeoutMs: hold of the account write slot for one submit. B's form
//   step is 25s; a pre-read aborted past this answers definitelyNotSubmitted,
//   a post-click abort is reconciled as unknown and never re-sent.
// - cancelLockMs: an entry cancel holds the account slot and the lane tab at
//   most this long and is preempted by any exit write, so a slow cancel never
//   keeps a stop loss queued. It is retried after cancelRetryMs; a remainder
//   that fills meanwhile joins the position and is exited too.
// - queueWaitMs: wait for the write slot; a job that never ran is not submitted.
// - settleGraceMs: after an abort, wait this long for the adapter's own answer
//   (ego kills the step with SIGTERM, then SIGKILL after 2s).
// - watchdogMs: no effective progress (usable quote, reconcile evidence,
//   accepted write, plan or phase change) for this long restarts the lane.
export const DEFAULT_TIMING = {
  pollMs: 1000, quoteMaxAgeMs: 5000, futureToleranceMs: 1000, entryOrderTtlMs: 15000, exitOrderTtlMs: 8000, cancelRetryMs: 2000,
  backoffMs: 250, maxBackoffMs: 4000, lockTimeoutMs: 30000, cancelLockMs: 8000, queueWaitMs: 45000, settleGraceMs: 2500,
  toolTimeoutMs: 90000, toolTimeouts: { open: 32000, login: 62000, observe: 42000, reconcile: 85000, recover: 42000, close: 16000 },
  modelTimeoutMs: 20000, exitAnalysisMs: 15000, watchdogMs: 150000, flatConfirmations: 2, publishMs: 1000, staleQuoteLimit: 3,
};

let defaults = {};
// Integration point for C and tests: override store, browser factory, sampler.
export function configureWorkflows(deps = {}) { defaults = { ...defaults, ...deps }; }

const runtimes = new Map();
const keyOf = (task, lane) => task.id + ":" + lane;

async function resolveDeps(options) {
  const deps = { ...defaults, ...options };
  if (!deps.store) {
    const store = await import("../store.mjs");
    deps.store = store;
  }
  // Browser (package B) and provider load lazily so fixtures inject either.
  if (!deps.createBrowser) deps.createBrowser = async input => (await import("./browser.mjs")).createWorkflowBrowser(input);
  if (!deps.sample) {
    const task = deps.task;
    deps.sample = async (request, signal, timeoutMs) => {
      const { requestAgentStep } = await import("../provider.mjs");
      const provider = deps.provider || deps.store.findProviderForUser?.(String(task?.providerId || ""), String(task?.ownerUserId || ""));
      if (!provider) throw new Error("PROVIDER_NOT_READY");
      return requestAgentStep(provider, request, { signal, timeoutMs });
    };
  }
  deps.timing = { ...DEFAULT_TIMING, ...(deps.timing || {}) };
  deps.now ||= Date.now;
  deps.dataDir ||= process.env.AXIOM_DATA_DIR || path.join(process.cwd(), ".axiom-data");
  deps.root ||= ROOT;
  return deps;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  function stop() { clearTimeout(timer); reject(signal.reason); }
  signal?.addEventListener("abort", stop, { once: true });
});

function codeOf(error) { return failure(error).code; }
function codeError(code) { return Object.assign(new Error(code), { code }); }
function symbolOf(task) { return String(task.symbol || task.target?.selectedSymbol || ""); }
function quantityOf(task) {
  const value = Number(task.entryQuantity ?? 1);
  return Number.isSafeInteger(value) && value > 0 ? value : 1;
}
function accountKeyOf(task, deps) {
  return String(deps.accountKey || task.target?.accountKey || task.target?.credentialRef || task.target?.connectorId || task.target?.url || task.id);
}
function concurrencyOf(task) {
  const value = Number(task.concurrency ?? 1);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 20) : 1;
}

function laneRow(lane) {
  return { lane, roundId: null, phase: "IDLE", running: false, stopRequested: false, plan: null, position: null,
    grossPnl: 0, exitRetryCount: 0, lastError: null, round: 0, exitOnly: false, entryLocked: false,
    entryIntent: null, exitIntent: null, exitReason: null, exitTarget: null, exitFilled: 0, exitValue: 0, exitOrderIds: [], exitLegs: [], pnlUnknown: false,
    watchdogRestarts: 0, recent: [] };
}

// Any position checkpoint, any positive entry fill (even before a position
// row was built) and any unresolved write is exposure until settle() clears
// the round. A restart therefore never opens a second entry for a filled one.
function rowExposure(row) {
  const pending = intent => intent && !["CANCELLED", "REJECTED", "FILLED", "NOT_SUBMITTED"].includes(intent.status);
  return Boolean(row.position || row.entryIntent?.filledQuantity > 0 || pending(row.entryIntent) || pending(row.exitIntent));
}

// Phase to resume a checkpoint in. Fully exited positions go back to proving
// the account flat; nothing with exposure resumes an entry phase.
function checkpointPhase(row) {
  if (row.position) {
    if (row.exitIntent) return "EXIT_PENDING";
    if (row.position.quantity - (row.exitFilled || 0) <= 0) return intentDone(row.entryIntent) ? "SETTLING" : "EXIT_PENDING";
    return row.exitReason ? "EXIT_PENDING" : "HOLDING";
  }
  if (row.entryIntent?.filledQuantity > 0) return "HOLDING";
  if (row.entryIntent && !intentDone(row.entryIntent)) return "ENTRY_PENDING";
  return row.exitIntent ? "EXIT_PENDING" : "ENTRY_PENDING";
}

export function hasExposure(task) {
  return (task?.workflowLanes || []).some(rowExposure);
}

function ensureLanes(task) {
  task.concurrency = concurrencyOf(task);
  task.workflowLanes = Array.isArray(task.workflowLanes) ? task.workflowLanes : [];
  for (let lane = 1; lane <= task.concurrency; lane++) {
    if (!task.workflowLanes.some(row => row.lane === lane)) task.workflowLanes.push(laneRow(lane));
  }
  task.workflowLanes.sort((a, b) => a.lane - b.lane);
  for (const row of task.workflowLanes) for (const [key, value] of Object.entries(laneRow(row.lane))) if (!(key in row)) row[key] = value;
}

function summarize(task) {
  const lanes = task.workflowLanes || [];
  const running = lanes.filter(row => row.running);
  task.monitoringEnabled = running.length > 0;
  task.status = !running.length ? (hasExposure(task) ? "BLOCKED" : "READY")
    : running.every(row => row.stopRequested || row.exitOnly) ? "STOPPING" : "MONITORING";
  const active = running.find(row => row.position) || running[0];
  task.nextTrigger = running.length ? lanes.map(row => "#" + row.lane + " " + row.phase).join(" / ") : "工作流已停止";
  if (active?.plan) task.decision = { ...(task.decision || {}), action: active.plan.action === "SELL" ? "SELL" : active.plan.action === "BUY" ? "BUY" : "HOLD", reason: active.plan.reason, lane: active.lane };
  task.updatedAt = new Date().toISOString();
}

// Gates re-checked right before every LIVE write: the global switch and the
// task's trading session. Returns a blocking code or "".
function liveGate(task, now) {
  if (task.mode !== "LIVE") return "";
  if (!isTradingSwitchOn()) return "TRADING_DISABLED";
  try { assertTradingSessionOpen(parseTradingSession(task.tradingSession) || tradingSessionFromEnv(), now); }
  catch { return "TRADING_SESSION_CLOSED"; }
  return "";
}

async function loadSkills(deps, onError) {
  try { return await discoverSkills(deps.root, deps.skills ?? deps.store.state?.skills ?? [], deps.home, onError); }
  catch (error) { onError({ code: codeOf(error) }); return new Map(); }
}

// One lane's runtime. Every mutation after an await checks alive() so a
// superseded generation (watchdog, stop, shutdown) cannot write state or orders.
function createLane(task, row, deps) {
  const key = keyOf(task, row.lane);
  const existing = runtimes.get(key);
  if (existing) return existing;
  const timing = deps.timing;
  const rt = { key, task, row, deps, gen: 0, controller: null, loop: null, browser: null, executor: null, market: null,
    exitTurn: null, entryAbort: null, entryTrack: null, writeAbort: null, progressAt: Date.now(), failures: 0, unknownStreak: 0,
    flatSeen: 0, reappearSeen: 0, staleQuotes: 0, watchdog: null, sessionReady: false, needsRecover: false, publishedAt: 0, published: "", publishTimer: null,
    // This lane's browser tab: one page-changing call at a time. Writes rank
    // highest and preempt a running read; session calls are not preempted.
    tab: { busy: null, jobs: [], draining: false }, holdNoted: false };
  rt.rollout = recorder(deps.dataDir, task.id, row.lane);
  const owner = key;
  const accountKey = accountKeyOf(task, deps);
  const live = () => (row.mode || task.mode) === "LIVE";

  function record(type, data = {}) {
    rt.rollout.record({ at: deps.now(), roundId: row.roundId, type, data });
  }
  function output(message, data = null, level = "info") {
    try { deps.store.appendAgentOutput?.({ taskId: task.id, runId: row.runId, stage: "workflow", kind: "text", level, message: "#" + row.lane + " " + message, data }); } catch {}
  }
  function event(type, message, metadata = {}) {
    try { deps.store.addEvent?.(type, "#" + row.lane + " " + message, { taskId: task.id, lane: row.lane, ...metadata }); } catch {}
  }
  // Push lane changes through the store's event broadcast, at most once per
  // publishMs; a trailing push carries the latest state after a burst.
  function signature() {
    const { phase, plan, position, lastError, exitFilled, running, stopRequested, exitRetryCount, watchdogRestarts } = row;
    return JSON.stringify([phase, plan && [plan.action, plan.entryMin, plan.entryMax, plan.target, plan.stop, plan.expires], position?.quantity,
      position?.positionOrderIds, exitFilled, lastError, running, stopRequested, exitRetryCount, watchdogRestarts]);
  }
  function publish() {
    const current = signature();
    if (current === rt.published) return;
    const wait = rt.publishedAt + timing.publishMs - Date.now();
    if (wait > 0) {
      if (!rt.publishTimer) {
        rt.publishTimer = setTimeout(() => { rt.publishTimer = null; publish(); }, wait);
        rt.publishTimer.unref?.();
      }
      return;
    }
    rt.published = current;
    rt.publishedAt = Date.now();
    event("workflow_update", row.phase + (row.lastError ? " " + row.lastError : ""), { roundId: row.roundId, phase: row.phase, lastError: row.lastError, exitRetryCount: row.exitRetryCount });
  }
  async function save() {
    summarize(task);
    await deps.store.persistTask(task);
    publish();
  }
  function touch() { rt.progressAt = Date.now(); }
  // Visible error: kept on the row, recorded, and shown once per new code.
  function noteError(code, data = {}) {
    if (!code) return;
    const changed = row.lastError !== code;
    row.lastError = code;
    record("lane_error", { phase: row.phase, code, ...data });
    if (changed) output("异常 " + code + " 阶段 " + row.phase, null, "warn");
    publish();
  }
  function markLost(code) {
    if (AUTH_LOST.test(code)) rt.sessionReady = false;
    if (PAGE_LOST.test(code)) { rt.sessionReady = false; rt.needsRecover = true; }
  }

  function mayEnter() {
    return !row.stopRequested && !row.exitOnly && !row.entryLocked && !row.entryIntent && !row.position;
  }
  const held = () => task[ENTRY_HOLD] === true;

  async function ensureBrowser(signal) {
    if (rt.browser) return rt.browser;
    rt.skills ||= await loadSkills(deps, info => record("skill_skipped", info));
    signal.throwIfAborted();
    rt.browser = await deps.createBrowser({ task, lane: row.lane, emit: (type, data) => record("browser_" + type, data),
      diagnose: value => rt.rollout.diagnose(value), skills: rt.skills });
    signal.throwIfAborted();
    return rt.browser;
  }
  async function executorFor(signal) {
    if (live()) return ensureBrowser(signal);
    rt.executor ||= simulatedExecutor(() => rt.market);
    return rt.executor;
  }
  const READS = new Set(["observe", "reconcile"]);
  const stepMs = method => Math.min(timing.toolTimeoutMs, timing.toolTimeouts?.[method] ?? Infinity);
  // Run one adapter call on this lane's tab. Reads are preemptible by writes;
  // a call still running after its timeout and grace marks the page for rebuild.
  // An entry cancel ranks below writes and is preempted by an exit write.
  function onTab(signal, method, run, { write = false, timeoutMs = stepMs(method), preemptible = READS.has(method) } = {}) {
    return runExclusive(rt.tab, { priority: write ? (preemptible ? 2.5 : 3) : READS.has(method) ? 1 : 2, signal, timeoutMs,
      queueMs: timeoutMs * 2 + timing.settleGraceMs, graceMs: Math.min(timing.settleGraceMs, timeoutMs), preemptible, preempts: write && !preemptible,
      onWedged: () => { rt.needsRecover = true; rt.sessionReady = false; record("tab_wedged", { method }); } }, run);
  }
  // Bounded, interruptible browser call. ok:false and thrown codes both raise.
  async function invoke(signal, method, ...args) {
    const browser = await ensureBrowser(signal);
    let result;
    try { result = await onTab(signal, method, abort => browser[method](...args, abort)); }
    catch (error) { const code = codeOf(error); if (!signal.aborted) markLost(code); throw error; }
    if (result && result.ok === false) {
      const code = String(result.code || method.toUpperCase() + "_FAILED");
      markLost(code);
      throw codeError(code);
    }
    return result;
  }
  // Restart, watchdog or a lost session: rebuild the original space if
  // needed, then open the site and verify login before any read or write.
  async function recoverIfNeeded(signal) {
    if (rt.needsRecover && rt.browser?.recover) {
      rt.needsRecover = false;
      try { await invoke(signal, "recover"); record("browser_recovered", {}); }
      catch (error) { signal.throwIfAborted(); record("browser_recover_failed", { code: codeOf(error) }); }
    }
    rt.needsRecover = false;
  }
  async function ensureSession(signal) {
    if (rt.sessionReady) return;
    await recoverIfNeeded(signal);
    await invoke(signal, "open");
    await invoke(signal, "login");
    rt.sessionReady = true;
    record("session_ready", { phase: row.phase });
    touch();
  }
  async function call(signal, method, ...args) {
    await ensureSession(signal);
    return invoke(signal, method, ...args);
  }
  async function observe(signal, alive) {
    const market = await call(signal, "observe");
    if (!alive()) throw codeError("STALE_GENERATION");
    if (!sameSymbol(market, symbolOf(task))) throw codeError("SYMBOL_MISMATCH");
    rt.market = market;
    task.market = market;
    // Only a usable quote is progress; with a position only an executable
    // exit side is. Repeated stale, crossed, empty or one-sided books are
    // surfaced and left to the watchdog. While exiting, a successful read is
    // never progress by itself: only changed order evidence or an accepted
    // write is, so an unchanged order, a frozen row or silence still trips it.
    const problem = quoteProblem(market, deps.now(), timing.quoteMaxAgeMs, timing.futureToleranceMs, exitSide());
    if (!problem) { rt.staleQuotes = 0; if (row.phase !== "EXIT_PENDING") touch(); }
    else if (++rt.staleQuotes >= timing.staleQuoteLimit) noteError(problem, { count: rt.staleQuotes });
    return market;
  }
  const exitSide = () => (row.position ? opposite(row.position.side) : null);
  function usable(market) { return !quoteProblem(market, deps.now(), timing.quoteMaxAgeMs, timing.futureToleranceMs, exitSide()); }

  function context() {
    return {
      symbol: symbolOf(task), lane: row.lane, roundId: row.roundId, mode: row.mode || task.mode, quantity: quantityOf(task),
      position: row.position ? { side: row.position.side, quantity: row.position.quantity - row.exitFilled, entryPrice: row.position.entryPrice } : null,
      plan: row.plan, market: marketInput(rt.market),
      // Recent outcomes of this lane only, tagged shadow or live, as feedback.
      recentOutcomes: row.recent.slice(-6),
    };
  }
  async function predict(signal) {
    rt.skills ||= await loadSkills(deps, info => record("skill_skipped", info));
    rt.instructions ||= await instructionsFor(deps.root, rt.skills);
    return runTurn({
      sample: (request, abort) => deps.sample(request, abort, timing.modelTimeoutMs),
      skills: rt.skills, instructions: rt.instructions, context: context(), readMarket: () => rt.market,
      emit: (type, data) => record(type, data), signal, timeoutMs: timing.modelTimeoutMs,
    });
  }

  // Durable intent before any click. Returns after the account queue settles.
  // order_result.stage tells where a failure happened: QUEUE and GATE never
  // reached the adapter; BEFORE_CLICK is the adapter's explicit not-submitted
  // answer (also when it arrives after a timeout); AFTER_DISPATCH is unknown
  // and is only reconciled, never sent again.
  async function submit(intent, signal, alive) {
    intent.status = "SUBMITTING";
    intent.submittedAt = deps.now();
    try { await deps.store.persistTask(task); }
    catch {
      intent.status = "NOT_SUBMITTED";
      intent.code = "INTENT_PERSIST_FAILED";
      throw codeError("INTENT_PERSIST_FAILED");
    }
    if (!alive()) return;
    record("order_submit", { id: intent.id, kind: intent.kind, side: intent.side, price: intent.price, quantity: intent.quantity, positionOrderId: intent.positionOrderId });
    // Stop may withdraw an entry still waiting for the account queue.
    const withdraw = new AbortController();
    if (intent.kind === "ENTRY") rt.writeAbort = withdraw;
    const writeSignal = AbortSignal.any([signal, withdraw.signal]);
    let stage = "PRECHECK";
    try {
      if (live()) await ensureSession(writeSignal);
      if (!alive()) return;
      verifyWriteAllowed(intent);
      const executor = await executorFor(writeSignal);
      stage = "QUEUE";
      const result = await writeOrder(accountKey, PRIORITY[intent.kind], writeSignal, abort => {
        stage = "GATE";
        if (!alive()) throw codeError("STALE_GENERATION");
        verifyWriteAllowed(intent);
        return onTab(abort, "submit", tabSignal => {
          // Last gate on the tab itself, synchronous with the dispatch: a later
          // generation treats a SUBMITTING intent without this mark as never sent.
          if (!alive()) throw codeError("STALE_GENERATION");
          verifyWriteAllowed(intent);
          intent.dispatched = true;
          stage = "AFTER_DISPATCH";
          return executor.submit(intent, tabSignal);
        }, { write: true, timeoutMs: timing.lockTimeoutMs });
      }, timing.lockTimeoutMs + timing.settleGraceMs, { queueMs: timing.queueWaitMs, preempts: intent.kind === "EXIT", graceMs: timing.settleGraceMs });
      if (!alive()) return;
      if (result?.ok === false) markLost(String(result.code || ""));
      if (result?.ok) {
        intent.status = "SUBMITTED";
        if (result.orderId) intent.orderId = String(result.orderId);
        if (result.positionOrderId && !intent.positionOrderId) intent.positionOrderId = String(result.positionOrderId);
        touch();
      } else if (result?.definitelyNotSubmitted) {
        stage = "BEFORE_CLICK";
        Object.assign(intent, { status: "NOT_SUBMITTED", code: result.code || "NOT_SUBMITTED" });
      } else Object.assign(intent, { status: "UNKNOWN", code: result?.code || "SUBMIT_UNKNOWN" });
    } catch (error) {
      if (!alive()) return;
      intent.code = codeOf(error);
      if (!signal.aborted) markLost(intent.code);
      // A write that never reached the adapter is safely not submitted. Any
      // dispatched write that timed out or failed is reconciled as unknown.
      intent.status = intent.dispatched ? "UNKNOWN" : "NOT_SUBMITTED";
    } finally { if (rt.writeAbort === withdraw) rt.writeAbort = null; }
    if (intent.code && intent.status !== "SUBMITTED") noteError(intent.code, { id: intent.id, stage });
    record("order_result", { id: intent.id, status: intent.status, orderId: intent.orderId, code: intent.code, stage: intent.status === "SUBMITTED" ? "ACCEPTED" : stage });
    await save();
  }
  // Cancel this lane's own order. Entry cancels yield to any exit on the same
  // account; a slow cancel is bounded and simply retried after cancelRetryMs.
  async function cancel(intent, signal, alive) {
    if (intent.cancelAt && deps.now() - intent.cancelAt < timing.cancelRetryMs) return;
    intent.cancelAt = deps.now();
    record("order_cancel", { id: intent.id, orderId: intent.orderId });
    const limit = intent.kind === "EXIT" ? timing.lockTimeoutMs : timing.cancelLockMs;
    try {
      // Reconnect outside the account lock; only the click runs inside it.
      if (live()) await ensureSession(signal);
      const executor = await executorFor(signal);
      const result = await writeOrder(accountKey, PRIORITY[intent.kind], signal, abort => {
        if (!alive()) throw codeError("STALE_GENERATION");
        return onTab(abort, "cancel", tabSignal => executor.cancel(intent, tabSignal), { write: true, timeoutMs: limit, preemptible: intent.kind === "ENTRY" });
      }, limit + timing.settleGraceMs, { queueMs: timing.queueWaitMs, preemptible: intent.kind === "ENTRY", preempts: intent.kind === "EXIT", graceMs: timing.settleGraceMs });
      if (!alive()) return;
      if (result?.ok === false) {
        markLost(String(result.code || ""));
        record("order_cancel_failed", { id: intent.id, code: result.code || "CANCEL_FAILED", definitelyNotSubmitted: result.definitelyNotSubmitted === true });
        if (result.code !== "ORDER_NO_LONGER_OPEN") noteError(result.code || "CANCEL_FAILED", { id: intent.id });
      }
    } catch (error) {
      if (!alive()) return;
      record("order_cancel_failed", { id: intent.id, code: codeOf(error) });
      noteError(codeOf(error), { id: intent.id });
    }
  }
  // Fresh evidence for one intent. Nothing is folded once this generation is
  // superseded, so the next generation still sees the fill as new. Session
  // loss inside an UNKNOWN answer raises so the loop reconnects and backs off.
  async function reconcile(intent, signal, alive) {
    let result;
    if (live()) result = await call(signal, "reconcile", intent);
    else result = await (await executorFor(signal)).reconcile(intent, signal);
    if (!alive()) throw codeError("STALE_GENERATION");
    const before = [intent.lastStatus, intent.filledQuantity || 0, intent.orderId];
    const folded = applyReconcile(intent, result || {});
    record("reconcile", { id: intent.id, kind: intent.kind, status: folded.status, filledQuantity: intent.filledQuantity || 0, orderId: intent.orderId, code: folded.code });
    if (folded.status === "UNKNOWN") {
      const code = String(folded.code || "RECONCILE_UNKNOWN");
      rt.unknownStreak++;
      if (AUTH_LOST.test(code) || PAGE_LOST.test(code)) { markLost(code); throw codeError(code); }
      noteError(code, { id: intent.id });
    } else {
      rt.unknownStreak = 0;
      // While exiting, re-reading the same unchanged order is not progress.
      const changed = folded.terminal || before[0] !== folded.status || before[1] !== (intent.filledQuantity || 0) || before[2] !== intent.orderId;
      if (row.phase !== "EXIT_PENDING" || changed) touch();
    }
    return folded;
  }
  const unknownWait = () => Math.min(timing.maxBackoffMs, timing.pollMs * 2 ** Math.min(6, rt.unknownStreak));

  function verifyWriteAllowed(intent) {
    const gate = live() ? liveGate(task, deps.now()) : "";
    if (gate) throw codeError(gate);
    if (intent.kind === "EXIT") {
      if (live() && !claimPosition(accountKey, intent.positionOrderId, owner)) throw codeError("POSITION_OWNERSHIP_CONFLICT");
      return;
    }
    if (row.stopRequested || row.exitOnly || row.entryLocked || row.position) throw codeError("ENTRY_LOCKED");
    if (held()) throw codeError("ENTRY_HELD");
    if ((row.mode || task.mode) !== task.mode) throw codeError("MODE_CHANGED");
    if (intent.symbol !== symbolOf(task) || intent.quantity !== quantityOf(task)) throw codeError("ORDER_CHANGED");
    if (deps.now() >= intent.expires || !row.plan || row.plan.expires <= deps.now()) throw codeError("PLAN_EXPIRED");
    if (row.plan.action !== intent.side || intent.price < row.plan.entryMin || intent.price > row.plan.entryMax) throw codeError("ORDER_CHANGED");
  }

  function finishZero(reason) {
    record("entry_cleared", { reason });
    row.entryIntent = null;
    row.plan = null;
    row.phase = row.stopRequested || row.exitOnly ? "STOPPED" : "COLLECT";
  }

  // Merge the proven fill of this lane's entry into the position. Every
  // detail row id is claimed per account; rows held by another lane are never
  // managed here and keep the lane blocked with a visible conflict.
  function takePosition(intent) {
    const quantity = intent.filledQuantity;
    if (!(quantity > 0)) return;
    const previous = row.position;
    if (!row.entryLocked) {
      row.entryLocked = true;
      row.filledAt = deps.now();
      record("entry_filled", { id: intent.id, quantity, orderId: intent.orderId, side: intent.side });
      event("workflow_entry_filled", "入场成交 " + intent.side + " " + quantity, { roundId: row.roundId });
      // The latest exit time is the sampled plan's own expiry; UPDATE never extends it.
      if (row.plan) row.plan = { ...row.plan, deadline: row.plan.deadline ?? row.plan.expires };
    } else if (previous && quantity > previous.quantity) record("entry_fill_added", { id: intent.id, quantity, orderId: intent.orderId });
    const ids = [...new Set([...(intent.positionOrderIds || []), intent.positionOrderId].filter(Boolean).map(String))];
    const conflicts = new Set(previous?.conflicts || []);
    const owned = [];
    for (const id of ids) {
      if (conflicts.has(id)) continue;
      if (claimPosition(accountKey, id, owner)) owned.push(id);
      else conflicts.add(id);
    }
    row.position = { side: intent.side, quantity, entryPrice: averagePrice(intent), positionOrderId: owned[0] || null, positionOrderIds: owned,
      orderId: intent.orderId, conflicts: [...conflicts] };
    if (conflicts.size) noteError("POSITION_OWNERSHIP_CONFLICT", { ids: [...conflicts] });
  }

  // While holding or exiting, keep reconciling an unfinished entry in the
  // background: late fills join the position, the remainder is cancelled,
  // and price monitoring never waits for it.
  // `fresh` is evidence just read by the caller: the remainder is cancelled
  // at once without a second read.
  function trackEntry(signal, alive, fresh = null) {
    const intent = row.entryIntent;
    if (!intent || intentDone(intent) || rt.entryTrack || (!fresh && deps.now() - (rt.entryTrackAt || 0) < timing.pollMs)) return;
    rt.entryTrackAt = deps.now();
    const track = (async () => {
      const folded = fresh || await reconcile(intent, signal, alive);
      // Same intent only: a later round or generation never folds this answer.
      if (!alive() || row.entryIntent !== intent) return;
      if (intent.filledQuantity > 0) takePosition(intent);
      if (!folded.terminal && ["OPEN", "PARTIAL"].includes(folded.status)) await cancel(intent, signal, alive);
      if (alive()) await save();
    })().catch(error => { if (alive()) noteError(codeOf(error), { id: intent.id }); });
    rt.entryTrack = track.finally(() => { if (rt.entryTrack === tracked) rt.entryTrack = null; });
    const tracked = rt.entryTrack;
  }

  async function predictEntry(signal, alive) {
    rt.entryAbort = new AbortController();
    const combined = AbortSignal.any([signal, rt.entryAbort.signal]);
    try {
      const plan = await predict(combined);
      if (!alive()) return;
      if (!mayEnter()) { row.phase = "STOPPED"; return; }
      touch();
      // A plan sampled before or during the entry hold is never adopted.
      if (held()) { record("plan_dropped", { reason: "ENTRY_HELD", action: plan.action }); row.plan = null; row.phase = "COLLECT"; return; }
      if (plan.action === "WAIT") {
        record("entry_wait", { reason: plan.reason });
        row.plan = null;
        row.phase = "COLLECT";
        await sleep(timing.pollMs, signal);
        return;
      }
      row.plan = { ...plan, sampledAt: Date.parse(rt.market.observedAt) || deps.now() };
      record("entry_plan", row.plan);
      output("入场计划 " + plan.action + " " + plan.entryMin + "-" + plan.entryMax + " 目标 " + plan.target + " 止损 " + plan.stop, row.plan);
      row.phase = "WAIT_ENTRY";
    } catch (error) {
      if (!alive()) return;
      if (rt.entryAbort.signal.aborted && row.stopRequested) { row.phase = "STOPPED"; return; }
      throw error;
    } finally { rt.entryAbort = null; }
  }

  async function waitEntry(signal, alive) {
    while (alive()) {
      if (!mayEnter()) { row.plan = null; row.phase = "STOPPED"; return; }
      if (held()) { await waitHeld(signal, alive); continue; }
      const market = await observe(signal, alive);
      const now = deps.now();
      const plan = row.plan;
      if (now >= plan.expires) { record("plan_expired", {}); row.plan = null; row.phase = "COLLECT"; return; }
      const reference = referencePrice(market);
      if (reference !== null && (reference <= plan.invalidBelow || reference >= plan.invalidAbove)) {
        record("plan_invalidated", { price: reference });
        row.plan = null;
        row.phase = "COLLECT";
        return;
      }
      const gate = liveGate(task, now);
      if (gate) { noteError(gate); await save(); await sleep(timing.pollMs, signal); continue; }
      if (usable(market)) {
        const quantity = quantityOf(task);
        const quote = entryQuote(market, plan, quantity);
        if (quote && !held()) {
          const intent = { id: randomUUID(), kind: "ENTRY", symbol: symbolOf(task), symbolName: market.symbolName || "", side: plan.action,
            price: quote.price, quantity, entryMin: plan.entryMin, entryMax: plan.entryMax, baseline: market.account || null,
            expires: Math.min(plan.expires, now + timing.entryOrderTtlMs), status: "PENDING", filledQuantity: 0 };
          record("entry_trigger", { price: quote.price, best: quote.best, depth: quote.depth });
          row.entryIntent = intent;
          row.phase = "ENTRY_PENDING";
          try { await submit(intent, signal, alive); }
          catch (error) { if (error.message === "INTENT_PERSIST_FAILED") finishZero("INTENT_PERSIST_FAILED"); throw error; }
          return;
        }
      }
      await sleep(timing.pollMs, signal);
    }
  }

  // No fill yet: wait for terminal evidence, cancelling on expiry or stop.
  // The first positive fill moves to HOLDING at once; the remainder is then
  // tracked by trackEntry while the position is monitored.
  async function settleEntry(signal, alive) {
    while (alive()) {
      const intent = row.entryIntent;
      if (!intent) { row.phase = row.position ? "HOLDING" : "COLLECT"; return; }
      // SUBMITTING without a dispatch mark: the superseded write never ran.
      if (intent.status === "SUBMITTING" && !intent.dispatched) Object.assign(intent, { status: "NOT_SUBMITTED", code: intent.code || "NOT_DISPATCHED" });
      if (intent.status === "NOT_SUBMITTED") return finishZero(intent.code || "NOT_SUBMITTED");
      const folded = await reconcile(intent, signal, alive);
      if (intent.filledQuantity > 0) {
        // First positive fill: hold at once. The remainder is cancelled in the
        // background so price monitoring and exits never wait for it.
        takePosition(intent);
        row.phase = "HOLDING";
        await save();
        if (!folded.terminal) trackEntry(signal, alive, folded);
        return;
      }
      if (folded.terminal) return finishZero(folded.status);
      if (folded.status === "OPEN" && (deps.now() >= intent.expires || row.stopRequested)) await cancel(intent, signal, alive);
      if (!alive()) return;
      await save();
      await sleep(folded.status === "UNKNOWN" ? unknownWait() : timing.pollMs, signal);
    }
  }

  function maybeAnalyzeExit(alive) {
    if (rt.exitTurn || deps.now() - (rt.exitAnalysisAt || 0) < timing.exitAnalysisMs) return;
    rt.exitAnalysisAt = deps.now();
    const roundId = row.roundId;
    const controller = new AbortController();
    const signal = AbortSignal.any([rt.controller.signal, controller.signal]);
    const turn = predict(signal).then(async plan => {
      // Apply only to the same generation and round while still holding.
      // A model answer is not progress: only market or order evidence is.
      if (!alive() || row.roundId !== roundId || !row.position || row.phase !== "HOLDING") return;
      if (plan.action === "EXIT") {
        row.exitReason = "MODEL_EXIT";
        record("exit_plan", { action: "EXIT", reason: plan.reason });
        output("模型请求离场 " + plan.reason);
      } else {
        const deadline = row.plan?.deadline ?? row.plan?.expires ?? plan.expires;
        row.plan = { ...row.plan, target: plan.target, stop: plan.stop, expires: Math.min(plan.expires, deadline), deadline, reason: plan.reason };
        record("exit_plan", { action: "UPDATE", target: plan.target, stop: plan.stop, expires: row.plan.expires, reason: plan.reason });
        output("离场计划更新 目标 " + plan.target + " 止损 " + plan.stop, { target: plan.target, stop: plan.stop, expires: row.plan.expires });
      }
      if (row.lastError && /^(PROVIDER|TOOL_TIMEOUT|INVALID_|TURN_LIMIT|TOOL_LIMIT)/.test(row.lastError)) row.lastError = null;
      await save();
    }, error => {
      if (!alive()) return;
      record("exit_analysis_failed", { code: codeOf(error) });
      noteError(codeOf(error));
    }).catch(() => {}).finally(() => { if (rt.exitTurn === turn) rt.exitTurn = null; });
    rt.exitTurn = turn;
  }

  async function hold(signal, alive) {
    while (alive()) {
      trackEntry(signal, alive);
      if (!row.position.positionOrderId) {
        // Fill without a proven position row: keep reconciling, never guess.
        if (row.entryIntent && intentDone(row.entryIntent)) {
          await reconcile(row.entryIntent, signal, alive);
          if (row.entryIntent.filledQuantity > 0) takePosition(row.entryIntent);
        }
        if (!row.position.positionOrderId) noteError(row.position.conflicts?.length ? "POSITION_OWNERSHIP_CONFLICT" : "POSITION_UNATTRIBUTED");
        await save();
        await sleep(timing.pollMs, signal);
        continue;
      }
      const market = await observe(signal, alive);
      // A proven own position without a usable plan (lost or corrupt
      // checkpoint) exits at once at the executable book; it never waits for
      // the model. Ownership, quantity and in-flight gates still apply in EXIT_PENDING.
      const planProblem = exitPlanProblem(row.plan);
      if (!planProblem) maybeAnalyzeExit(alive);
      const remaining = row.position.quantity - row.exitFilled;
      const quote = usable(market) ? exitQuote(market, row.position, remaining) : null;
      const trigger = row.exitReason || planProblem || (quote ? exitTrigger(row.position, row.plan, quote, deps.now()) : null)
        || (finite(row.plan?.deadline) && deps.now() >= row.plan.deadline ? "DEADLINE" : null);
      if (trigger) {
        row.exitReason = trigger;
        row.exitTarget = planProblem ? null : row.plan?.target ?? null;
        record("exit_trigger", { reason: trigger, price: quote?.best ?? null });
        output("离场触发 " + trigger, null, planProblem ? "warn" : "info");
        if (planProblem) noteError(planProblem);
        row.phase = "EXIT_PENDING";
        await save();
        return;
      }
      await save();
      await sleep(timing.pollMs, signal);
    }
  }

  // One retry per failed exit attempt: a repeated error, an UNKNOWN answer,
  // a lost browser or a watchdog restart. Each call site counts once.
  function exitRetry(code, data = {}) {
    row.exitRetryCount = (row.exitRetryCount || 0) + 1;
    if (code) noteError(code, data);
    publish();
  }
  function backoff() {
    return Math.min(timing.maxBackoffMs, timing.backoffMs * 2 ** Math.min(10, row.exitRetryCount));
  }

  // Exit fills per order. Each leg keeps its own cumulative quantity and
  // value; a missing average price leaves that leg's value unknown until a
  // later answer for the same order supplies it. Nothing is guessed.
  function foldExit(intent) {
    row.exitLegs ||= [];
    let leg = row.exitLegs.find(item => item.id === intent.id);
    if (!(intent.filledQuantity > 0)) return;
    if (!leg) row.exitLegs.push(leg = { id: intent.id, orderId: intent.orderId || null, filled: 0, value: null, intent: null, priceTries: 0 });
    leg.filled = intent.filledQuantity;
    leg.orderId = intent.orderId || leg.orderId;
    // Enough of the order to re-read its average price later; no baseline.
    const { baseline, ...kept } = intent;
    leg.intent = kept;
    const price = averagePrice(intent);
    leg.value = price === null ? null : price * intent.filledQuantity;
    row.exitFilled = row.exitLegs.reduce((sum, item) => sum + item.filled, 0);
    row.exitValue = row.exitLegs.reduce((sum, item) => sum + (item.value ?? 0), 0);
  }
  const exitPriceKnown = () => (row.exitLegs || []).every(leg => leg.value !== null);

  // Pick the next exit leg from a verified account. A leg is one of this
  // lane's own detail rows, transferred whole. Returns {leg} or {wait:code}
  // or {flat:true}. Never submits on the first sight of a flat account, while
  // anything is frozen or in flight, or when rows exceed this lane's share.
  function nextLeg(account, remaining) {
    const ids = row.position.positionOrderIds?.length ? row.position.positionOrderIds : [row.position.positionOrderId].filter(Boolean);
    if (!live()) return { leg: { positionOrderId: ids[0], quantity: remaining } };
    if (account?.positionsVerified !== true || account?.openOrdersVerified !== true) return { wait: "ACCOUNT_UNVERIFIED" };
    const ours = new Set([...row.exitOrderIds, row.exitIntent?.orderId].filter(Boolean).map(String));
    if ((account.openOrders || []).some(order => ours.has(String(order.orderId || "")))) return { wait: "EXIT_ORDER_IN_FLIGHT" };
    const rows = (account.positions || []).filter(item => ids.includes(String(item.positionOrderId || "")) && (Number(item.quantity) > 0 || Number(item.frozenQuantity) > 0));
    if (!rows.length) return { flat: true };
    if (rows.some(item => Number(item.frozenQuantity) > 0)) return { wait: "POSITION_FROZEN" };
    const total = rows.reduce((sum, item) => sum + Number(item.quantity), 0);
    if (total > remaining) return { wait: "POSITION_QUANTITY_UNRECONCILED" };
    return { leg: { positionOrderId: String(rows[0].positionOrderId), quantity: Number(rows[0].quantity) } };
  }

  async function exitPosition(signal, alive) {
    while (alive()) {
      trackEntry(signal, alive);
      const remaining = row.position.quantity - row.exitFilled;
      let intent = row.exitIntent;
      if (!intent) {
        if (remaining <= 0 && intentDone(row.entryIntent)) { row.phase = "SETTLING"; return; }
        const market = await observe(signal, alive);
        if (remaining <= 0) { await save(); await sleep(timing.pollMs, signal); continue; }
        const choice = nextLeg(market.account, remaining);
        if (choice.flat) {
          // Flat without our own fill: confirm on consecutive reads, settle
          // with unknown PnL, never send an exit for a row already gone.
          if (intentDone(row.entryIntent) && ++rt.flatSeen >= timing.flatConfirmations) {
            row.pnlUnknown = true;
            record("external_flat", { remaining });
            row.phase = "SETTLING";
            return;
          }
          await save();
          await sleep(timing.pollMs, signal);
          continue;
        }
        rt.flatSeen = 0;
        const gate = choice.wait || liveGate(task, deps.now());
        if (gate) { exitRetry(gate); await save(); await sleep(choice.wait ? timing.pollMs : backoff(), signal); continue; }
        if (live() && !claimPosition(accountKey, choice.leg.positionOrderId, owner)) {
          exitRetry("POSITION_OWNERSHIP_CONFLICT", { positionOrderId: choice.leg.positionOrderId });
          await save();
          await sleep(backoff(), signal);
          continue;
        }
        const quote = usable(market) ? exitQuote(market, row.position, choice.leg.quantity) : null;
        if (!quote) { exitRetry(); await save(); await sleep(timing.pollMs, signal); continue; }
        intent = { id: randomUUID(), kind: "EXIT", symbol: symbolOf(task), symbolName: market.symbolName || "", side: opposite(row.position.side),
          price: quote.price, quantity: choice.leg.quantity, positionOrderId: choice.leg.positionOrderId, baseline: market.account || null,
          expires: deps.now() + timing.exitOrderTtlMs, status: "PENDING", filledQuantity: 0 };
        row.exitIntent = intent;
        try { await submit(intent, signal, alive); }
        catch (error) {
          if (error.message !== "INTENT_PERSIST_FAILED") throw error;
          row.exitIntent = null;
          exitRetry("INTENT_PERSIST_FAILED");
          await sleep(backoff(), signal);
        }
        continue;
      }
      if (intent.status === "SUBMITTING" && !intent.dispatched) Object.assign(intent, { status: "NOT_SUBMITTED", code: intent.code || "NOT_DISPATCHED" });
      if (intent.status === "NOT_SUBMITTED") {
        row.exitIntent = null;
        exitRetry(intent.code || "NOT_SUBMITTED");
        await save();
        await sleep(backoff(), signal);
        continue;
      }
      const folded = await reconcile(intent, signal, alive);
      foldExit(intent);
      // reconcile() already showed the code; only the retry is counted here.
      if (folded.status === "UNKNOWN" && intent === row.exitIntent) exitRetry();
      if (folded.terminal) {
        row.exitIntent = null;
        if (intent.orderId && !row.exitOrderIds.includes(intent.orderId)) row.exitOrderIds = [...row.exitOrderIds, intent.orderId];
        if (folded.status !== "FILLED" || row.position.quantity - row.exitFilled > 0) {
          // Rejected, cancelled, partially exited or another leg left: retry
          // only what the account still shows.
          exitRetry(folded.status !== "FILLED" ? "EXIT_" + folded.status : null);
          await save();
          await sleep(folded.status === "FILLED" ? timing.pollMs : backoff(), signal);
        } else await save();
        continue;
      }
      if (folded.status !== "UNKNOWN") {
        const market = rt.market;
        const quote = market && usable(market) ? exitQuote(market, row.position, intent.quantity - (intent.filledQuantity || 0)) : null;
        const stale = intent.side === "SELL" ? quote && quote.best < intent.price : quote && quote.best > intent.price;
        if (deps.now() >= intent.expires || stale) await cancel(intent, signal, alive);
        try { await observe(signal, alive); } catch (error) { if (!alive()) return; record("observe_failed", { code: codeOf(error) }); }
      }
      await save();
      await sleep(folded.status === "UNKNOWN" ? unknownWait() : timing.pollMs, signal);
    }
  }

  // Bounded late reads for a missing average price. Entry and exit orders are
  // re-reconciled up to three times each; a price still missing stays unknown.
  async function completePrices(signal, alive) {
    if (!live()) return;
    const entry = row.entryIntent;
    if (entry && entry.filledQuantity > 0 && averagePrice(entry) === null && (entry.priceTries || 0) < 3) {
      entry.priceTries = (entry.priceTries || 0) + 1;
      try {
        await reconcile(entry, signal, alive);
        const price = averagePrice(entry);
        if (price !== null && row.position && entry.filledQuantity === row.position.quantity) row.position.entryPrice = price;
      } catch (error) { if (!alive()) throw error; }
    }
    for (const leg of row.exitLegs || []) {
      if (leg.value !== null || !leg.intent || leg.priceTries >= 3) continue;
      leg.priceTries++;
      try {
        const folded = await reconcile(leg.intent, signal, alive);
        if (folded.status !== "UNKNOWN" && leg.intent.filledQuantity === leg.filled) foldExit(leg.intent);
      } catch (error) { if (!alive()) throw error; }
    }
  }

  async function settle(signal, alive) {
    if (!intentDone(row.entryIntent)) { row.phase = "EXIT_PENDING"; return; }
    const { position } = row;
    if (live()) {
      const market = await observe(signal, alive);
      const legs = [...(position.positionOrderIds || []), position.positionOrderId, ...(position.conflicts || [])].filter(Boolean);
      const orderIds = [row.entryIntent?.orderId, position.orderId, ...row.exitOrderIds];
      if (!verifiedFlat(market.account, legs, orderIds)) {
        // Our own detail rows still visible with nothing of ours in flight:
        // after consecutive confirmations, exit only what the account proves
        // is left. Frozen, in-flight or unverified reads keep reconciling.
        const account = market.account || {};
        const own = new Set((position.positionOrderIds || [position.positionOrderId]).filter(Boolean).map(String));
        const rows = (account.positions || []).filter(item => own.has(String(item.positionOrderId || "")));
        const visible = rows.reduce((sum, item) => sum + Math.max(0, Number(item.quantity) || 0), 0);
        const inFlight = (account.openOrders || []).some(order => orderIds.filter(Boolean).map(String).includes(String(order.orderId || "")));
        const clean = account.positionsVerified === true && account.openOrdersVerified === true && !inFlight
          && rows.every(item => !(Number(item.frozenQuantity) > 0)) && visible > 0 && visible <= position.quantity;
        rt.reappearSeen = clean ? rt.reappearSeen + 1 : 0;
        if (clean && rt.reappearSeen >= Math.max(3, timing.flatConfirmations)) {
          rt.reappearSeen = 0;
          record("position_reappeared", { visible, exitFilled: row.exitFilled });
          output("本单明细仍在 " + visible + "，按剩余可证数量继续离场", null, "warn");
          // Earlier exit evidence over-counted; PnL of this round is no longer exact.
          row.exitLegs = [{ id: "reconciled-" + deps.now(), orderId: null, filled: position.quantity - visible, value: null, intent: null, priceTries: 3 }];
          row.exitFilled = position.quantity - visible;
          row.exitValue = 0;
          row.pnlUnknown = true;
          row.exitReason ||= "RECONCILED_REMAINDER";
          row.exitRetryCount++;
          row.phase = "EXIT_PENDING";
          return;
        }
        noteError("FLAT_UNVERIFIED");
        await save();
        await sleep(timing.pollMs, signal);
        return;
      }
      rt.reappearSeen = 0;
      await completePrices(signal, alive);
      if (!alive()) return;
    }
    const direction = position.side === "BUY" ? 1 : -1;
    const known = !row.pnlUnknown && exitPriceKnown() && position.entryPrice !== null && row.exitFilled === position.quantity;
    const grossPnl = known ? Number((direction * (row.exitValue - position.entryPrice * position.quantity)).toFixed(8)) : null;
    const exitPrice = row.exitFilled && !row.pnlUnknown && exitPriceKnown() ? row.exitValue / row.exitFilled : null;
    // Target hit means the actual exit fills reached the effective target.
    const target = row.exitTarget ?? row.plan?.target ?? null;
    const hitTarget = known && exitPrice !== null && target !== null && (position.side === "BUY" ? exitPrice >= target : exitPrice <= target);
    const mode = live() ? "LIVE" : row.mode || "SHADOW";
    record("settled", { grossPnl, hitTarget, exitReason: row.exitReason, side: position.side, quantity: position.quantity, entryPrice: position.entryPrice, exitPrice, target, mode });
    output("本轮结算 " + (grossPnl ?? "未知") + " " + row.exitReason, null, grossPnl !== null && grossPnl < 0 ? "warn" : "info");
    event("workflow_settled", "本轮结算 " + (grossPnl ?? "未知"), { roundId: row.roundId, grossPnl });
    if (grossPnl !== null) row.grossPnl = Number((row.grossPnl + grossPnl).toFixed(8));
    row.recent = [...row.recent, { roundId: row.roundId, side: position.side, grossPnl, hitTarget, exitReason: row.exitReason, mode }].slice(-10);
    for (const id of position.positionOrderIds || [position.positionOrderId]) if (id) releasePosition(accountKey, id, owner);
    try { deps.store.finishAgentRun?.(row.runId, { status: "completed", action: position.side, route: "AGENT_WORKFLOW" }); } catch {}
    Object.assign(row, { position: null, plan: null, entryIntent: null, exitIntent: null, exitReason: null, exitTarget: null, exitFilled: 0, exitValue: 0,
      exitOrderIds: [], exitLegs: [], pnlUnknown: false, entryLocked: false, exitRetryCount: 0, lastError: null });
    rt.flatSeen = 0;
    row.phase = row.stopRequested || row.exitOnly ? "STOPPED" : "IDLE";
    await rt.rollout.flush().catch(() => { row.lastError = "ROLLOUT_WRITE_FAILED"; });
  }

  function beginRound() {
    row.round = (row.round || 0) + 1;
    row.roundId = task.id.slice(0, 12) + "-" + row.lane + "-" + row.round + "-" + randomUUID().slice(0, 6);
    row.mode = task.mode === "LIVE" ? "LIVE" : task.mode || "SHADOW";
    try { row.runId = deps.store.startAgentRun?.(task.id, { trigger: "workflow" })?.id || null; } catch { row.runId = null; }
    record("round_started", { mode: row.mode, symbol: symbolOf(task), quantity: quantityOf(task) });
    row.phase = "READ";
  }

  async function waitHeld(signal, alive) {
    if (!rt.holdNoted) {
      rt.holdNoted = true;
      record("entry_hold", { phase: row.phase });
      output("应用退出确认中，暂停新入场，原地等待");
    }
    // Waiting for the user's quit decision is expected, not a stall.
    touch();
    await sleep(timing.pollMs, signal);
  }

  async function step(signal, alive) {
    if (held() && HOLDABLE.has(row.phase) && mayEnter()) return waitHeld(signal, alive);
    if (rt.holdNoted && !held()) { rt.holdNoted = false; record("entry_hold_cleared", { phase: row.phase }); }
    switch (row.phase) {
      case "IDLE": case "SETTLED": case undefined: case null:
        if (!mayEnter()) { row.phase = "STOPPED"; return; }
        beginRound();
        return;
      // Every round re-opens the site and re-verifies the account.
      // A late answer of a stopped or superseded generation changes nothing.
      case "READ":
        rt.sessionReady = false;
        await recoverIfNeeded(signal);
        if (!alive()) return;
        await invoke(signal, "open");
        if (!alive()) return;
        row.phase = "LOGIN";
        return;
      case "LOGIN":
        await invoke(signal, "login");
        if (!alive()) return;
        rt.sessionReady = true; touch(); row.phase = "COLLECT";
        return;
      case "COLLECT":
        if (!mayEnter()) { row.phase = "STOPPED"; return; }
        await observe(signal, alive);
        row.phase = "PREDICT_ENTRY";
        return;
      case "PREDICT_ENTRY": return predictEntry(signal, alive);
      case "WAIT_ENTRY": return waitEntry(signal, alive);
      case "ENTRY_PENDING": return settleEntry(signal, alive);
      case "HOLDING": return hold(signal, alive);
      case "EXIT_PENDING": return exitPosition(signal, alive);
      case "SETTLING": return settle(signal, alive);
      default: row.phase = "STOPPED";
    }
  }

  async function finishStopped() {
    row.running = false;
    record("lane_stopped", {});
    clearInterval(rt.watchdog);
    clearTimeout(rt.publishTimer);
    rt.publishTimer = null;
    runtimes.delete(key);
    const browser = rt.browser;
    rt.browser = null;
    rt.sessionReady = false;
    // Close is bounded and never holds up the stop itself.
    if (browser?.close) void bounded(null, timing.toolTimeoutMs, abort => browser.close(abort)).catch(() => {});
    try { deps.store.finishAgentRun?.(row.runId, { status: "stopped", route: "AGENT_WORKFLOW" }); } catch {}
    try { await save(); } catch {}
    await rt.rollout.flush().catch(() => {});
  }

  async function loop(gen) {
    const signal = rt.controller.signal;
    const alive = () => rt.gen === gen && !signal.aborted;
    record("lane_started", { gen, phase: row.phase, exitOnly: row.exitOnly });
    while (alive() && row.phase !== "STOPPED") {
      try {
        const before = row.phase;
        await step(signal, alive);
        if (!alive()) break;
        if (row.phase !== before) { record("phase", { from: before, to: row.phase }); rt.failures = 0; touch(); }
        await save();
      } catch (error) {
        if (!alive()) break;
        const result = failure(error);
        rt.failures++;
        // Lost browser, failed read or thrown UNKNOWN while exiting is one retry.
        if (row.phase === "EXIT_PENDING") row.exitRetryCount = (row.exitRetryCount || 0) + 1;
        noteError(result.code, { status: result.status });
        if (row.phase === "PREDICT_ENTRY" || row.phase === "COLLECT") row.phase = "COLLECT";
        // Entry-side phases without exposure redo the round's open + login.
        if (!rt.sessionReady && ["LOGIN", "COLLECT", "PREDICT_ENTRY", "WAIT_ENTRY"].includes(row.phase) && !rowExposure(row)) row.phase = "READ";
        try { await save(); } catch {}
        // Model, page and fatal errors alike back off at most maxBackoffMs.
        const wait = Math.min(timing.maxBackoffMs, timing.backoffMs * 2 ** Math.min(10, rt.failures - 1) * (result.status === "fatal" ? 4 : 1));
        try { await sleep(wait, signal); } catch { break; }
      }
    }
    if (rt.gen !== gen) return;
    if (row.phase === "STOPPED") await finishStopped();
    else await rt.rollout.flush().catch(() => {});
  }

  // Rebuild what a checkpoint implies before running: a positive entry fill
  // without a position row becomes the position, and exit fills recorded by
  // an older release become one leg so the remainder stays exact.
  function restoreCheckpoint() {
    if (!Array.isArray(row.exitLegs)) row.exitLegs = [];
    if (!row.exitLegs.length && row.exitFilled > 0) {
      row.exitLegs.push({ id: "checkpoint", orderId: null, filled: row.exitFilled, value: row.pnlUnknown ? null : row.exitValue, intent: null, priceTries: 3 });
    }
    if (!row.position && row.entryIntent?.filledQuantity > 0) {
      takePosition(row.entryIntent);
      record("position_restored", { id: row.entryIntent.id, quantity: row.entryIntent.filledQuantity });
      row.phase = checkpointPhase(row);
    }
  }
  rt.start = function start() {
    rt.controller?.abort(new Error("SUPERSEDED"));
    restoreCheckpoint();
    rt.gen++;
    rt.controller = new AbortController();
    row.running = true;
    rt.progressAt = Date.now();
    rt.exitTurn = null;
    rt.entryTrack = null;
    rt.loop = loop(rt.gen);
    return rt.loop;
  };
  // Watchdog: a lane without effective progress (a fresh observation,
  // reconcile evidence, accepted write, plan or phase change) is superseded
  // and restarted from its row. Late callbacks of the old generation fail alive().
  rt.watchdog = setInterval(() => {
    if (!row.running || Date.now() - rt.progressAt < timing.watchdogMs) return;
    // Repeated no-progress (stale quotes only, hung calls, unknown answers)
    // counts as a retry and is pushed as a visible error.
    row.watchdogRestarts = (row.watchdogRestarts || 0) + 1;
    row.exitRetryCount = (row.exitRetryCount || 0) + 1;
    record("watchdog_restart", { phase: row.phase, restarts: row.watchdogRestarts });
    noteError("WATCHDOG_NO_PROGRESS", { restarts: row.watchdogRestarts });
    event("workflow_watchdog", "看门狗重启 " + row.phase + " 第 " + row.watchdogRestarts + " 次", { restarts: row.watchdogRestarts });
    rt.needsRecover = true;
    rt.sessionReady = false;
    rt.start();
  }, Math.max(50, Math.floor(timing.watchdogMs / 2)));
  rt.watchdog.unref?.();
  // Stop forbids new entries. A lane without exposure stops at once even if
  // the site is failing or a call hangs; an entry still queued for the
  // account lock is withdrawn before it can be dispatched.
  // halt() is synchronous so stopWorkflows can mark every target lane before
  // any cleanup awaits. Returns true when the lane has no exposure and needs
  // finishStopped(); a lane with exposure keeps managing it, entries locked.
  rt.halt = function halt() {
    row.stopRequested = true;
    rt.entryAbort?.abort(new Error("STOP_REQUESTED"));
    if (rt.writeAbort && !row.entryIntent?.dispatched) rt.writeAbort.abort(new Error("STOP_REQUESTED"));
    if (rowExposure(row)) return false;
    rt.gen++;
    rt.controller?.abort(new Error("STOP_REQUESTED"));
    row.plan = null;
    row.phase = "STOPPED";
    row.running = false;
    return true;
  };
  rt.finishStopped = finishStopped;
  rt.stop = async function stop() { if (rt.halt()) await finishStopped(); };
  rt.shutdown = async function shutdown() {
    clearInterval(rt.watchdog);
    clearTimeout(rt.publishTimer);
    rt.gen++;
    rt.controller?.abort(new Error("SHUTDOWN"));
    rt.entryAbort?.abort(new Error("SHUTDOWN"));
    const loop = rt.loop;
    try { await Promise.race([loop, sleep(2000)]); } catch {}
    record("lane_shutdown", { phase: row.phase });
    // Ownership is re-claimed by resumeWorkflows from the persisted row.
    for (const id of row.position?.positionOrderIds || [row.position?.positionOrderId]) if (id) releasePosition(accountKey, id, owner);
    try { if (rt.browser?.close) await bounded(null, 2000, abort => rt.browser.close(abort)); } catch {}
    await rt.rollout.flush().catch(() => {});
    runtimes.delete(key);
  };
  runtimes.set(key, rt);
  return rt;
}

function prepare(task) {
  if (!task?.id) throw new Error("TASK_NOT_FOUND");
  ensureLanes(task);
}

export async function startWorkflows(task, options = {}) {
  prepare(task);
  const deps = await resolveDeps({ ...options, task });
  task.stopLocked = false;
  for (const row of task.workflowLanes) {
    if (row.lane > task.concurrency && !rowExposure(row)) continue;
    const rt = runtimes.get(keyOf(task, row.lane));
    if (rt && row.running) continue;
    Object.assign(row, { stopRequested: false, exitOnly: row.lane > task.concurrency });
    if (row.phase === "STOPPED") row.phase = rowExposure(row) ? checkpointPhase(row) : "IDLE";
    void createLane(task, row, deps).start();
  }
  summarize(task);
  deps.store.addEvent?.("workflow_started", "启动 " + task.concurrency + " 条工作流", { taskId: task.id, mode: task.mode });
  await deps.store.persistTask(task);
  return task;
}

// Stop forbids new entries only. Lanes with positions or unresolved intents
// keep reconciling, cancelling their own remainder and exiting.
export async function stopWorkflows(task, lane = null) {
  ensureLanes(task);
  const live = task.workflowLanes.map(row => runtimes.get(keyOf(task, row.lane))).find(Boolean);
  const deps = live?.deps || await resolveDeps({ task });
  // Mark every target lane synchronously first, so no lane can enter while
  // another lane's cleanup awaits. Dispatched writes stay managed.
  const finishing = [];
  for (const row of task.workflowLanes) {
    if (lane !== null && row.lane !== Number(lane)) continue;
    row.stopRequested = true;
    const rt = runtimes.get(keyOf(task, row.lane));
    if (rt) { if (rt.halt()) finishing.push(rt); }
    else if (!rowExposure(row)) { row.phase = "STOPPED"; row.running = false; }
  }
  await Promise.all(finishing.map(rt => rt.finishStopped().catch(() => {})));
  if (lane === null) task.stopLocked = true;
  summarize(task);
  deps.store.addEvent?.("workflow_stop", lane === null ? "停止全部工作流新入场" : "停止第 " + lane + " 条工作流新入场", { taskId: task.id, lane });
  await deps.store.persistTask(task);
  return task;
}

// Restart recovery: only lanes with exposure resume, always exit-only.
export async function resumeWorkflows(task, options = {}) {
  ensureLanes(task);
  const deps = await resolveDeps({ ...options, task });
  for (const row of task.workflowLanes) {
    if (runtimes.get(keyOf(task, row.lane))) continue;
    row.running = false;
    if (!rowExposure(row)) {
      if (row.phase !== "STOPPED") row.phase = "STOPPED";
      continue;
    }
    row.exitOnly = true;
    // A write persisted as in flight may have reached the site before the
    // crash: it stays unknown and is only reconciled, never re-sent.
    for (const intent of [row.entryIntent, row.exitIntent]) {
      if (intent && ["SUBMITTING", "PENDING"].includes(intent.status)) Object.assign(intent, { status: "UNKNOWN", dispatched: true });
    }
    row.exitOrderIds = Array.isArray(row.exitOrderIds) ? row.exitOrderIds : [];
    row.phase = checkpointPhase(row);
    // Re-claim every detail row. A row another lane already holds is never
    // managed here: the lane runs but refuses to submit for it.
    if (row.position) {
      const ids = [...new Set([...(row.position.positionOrderIds || []), row.position.positionOrderId].filter(Boolean).map(String))];
      const conflicts = new Set(row.position.conflicts || []);
      const owned = ids.filter(id => claimPosition(accountKeyOf(task, deps), id, keyOf(task, row.lane)) || (conflicts.add(id), false));
      Object.assign(row.position, { positionOrderIds: owned, positionOrderId: owned[0] || null, conflicts: [...conflicts] });
      if (conflicts.size) row.lastError = "POSITION_OWNERSHIP_CONFLICT";
    }
    void createLane(task, row, deps).start();
  }
  summarize(task);
  await deps.store.persistTask(task);
  return task;
}

// Read-only single analysis. Never constructs an executor or writes orders.
// Lane 0 marks the read-only browser; creation failures, site errors and
// model errors all finish the run and are reported, never left running.
export async function analyzeWorkflow(task, options = {}) {
  const deps = await resolveDeps({ ...options, task });
  const rollout = recorder(deps.dataDir, task.id, "analysis");
  const emit = (type, data) => rollout.record({ at: deps.now(), roundId: null, type, data });
  let run = null;
  try { run = deps.store.startAgentRun?.(task.id, { trigger: "analysis" }) || null; } catch {}
  const output = (message, data = null, level = "info") => {
    try { deps.store.appendAgentOutput?.({ taskId: task.id, runId: run?.id, stage: "analysis", kind: "text", level, message, data }); } catch {}
  };
  const finish = value => { try { if (run) deps.store.finishAgentRun?.(run.id, value); } catch {} };
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const call = async (browser, method) => {
    const result = await bounded(signal, deps.timing.toolTimeoutMs, abort => browser[method](abort));
    if (result?.ok === false) throw codeError(result.code || method.toUpperCase() + "_FAILED");
    return result;
  };
  let browser = null;
  try {
    const skills = await loadSkills(deps, info => emit("skill_skipped", info));
    browser = await deps.createBrowser({ task, lane: 0, readOnly: true, emit, diagnose: value => rollout.diagnose(value), skills });
    await call(browser, "open");
    await call(browser, "login");
    const market = await call(browser, "observe");
    if (!sameSymbol(market, symbolOf(task))) throw codeError("SYMBOL_MISMATCH");
    task.market = market;
    const instructions = await instructionsFor(deps.root, skills);
    const plan = await runTurn({ sample: (request, abort) => deps.sample(request, abort, deps.timing.modelTimeoutMs), skills, instructions,
      context: { symbol: symbolOf(task), quantity: quantityOf(task), position: null, plan: null, market: marketInput(market), recentOutcomes: [] },
      readMarket: () => market, emit, signal, timeoutMs: deps.timing.modelTimeoutMs });
    emit("analysis_plan", plan);
    task.decision = { ...(task.decision || {}), action: plan.action === "WAIT" ? "HOLD" : plan.action, reason: plan.reason,
      plan, source: "AGENT_ANALYSIS", analyzedAt: new Date(deps.now()).toISOString(), code: null };
    output("单次分析 " + plan.action + (plan.action === "WAIT" ? "" : " " + plan.entryMin + "-" + plan.entryMax + " 目标 " + plan.target + " 止损 " + plan.stop), plan);
    finish({ status: "completed", action: plan.action, route: "AGENT_ANALYSIS" });
    try { await deps.store.persistTask(task); } catch {}
    return { task, run, route: "AGENT_ANALYSIS", plan };
  } catch (error) {
    const code = codeOf(error);
    emit("analysis_failed", { code });
    task.decision = { ...(task.decision || {}), source: "AGENT_ANALYSIS", analyzedAt: new Date(deps.now()).toISOString(), code };
    output("单次分析失败 " + code, null, "warn");
    finish({ status: "failed", route: "AGENT_ANALYSIS", code });
    try { await deps.store.persistTask(task); } catch {}
    return { task, run, route: "AGENT_ANALYSIS", plan: null, code };
  } finally {
    if (browser?.close) { try { await bounded(null, deps.timing.toolTimeoutMs, abort => browser.close(abort)); } catch {} }
    await rollout.flush().catch(() => {});
  }
}

// Abort every lane, keep phases and intents, persist for exit-only resume.
export async function shutdownWorkflows() {
  const tasks = new Map();
  const all = [...runtimes.values()];
  for (const rt of all) tasks.set(rt.task.id, rt);
  await Promise.all(all.map(rt => rt.shutdown()));
  for (const rt of tasks.values()) {
    for (const row of rt.task.workflowLanes || []) row.running = false;
    summarize(rt.task);
    try { await rt.deps.store.persistTask(rt.task); } catch {}
  }
}

// Test helper: wait until the predicate holds or time runs out.
export function laneRuntime(task, lane) { return runtimes.get(keyOf(task, lane)) || null; }
