// Contract fixtures for the quit/update entry hold, bounded page and account
// locks, checkpoint exposure and late evidence. Isolated mocks only: no real
// site, account, model or order.
import assert from "node:assert/strict";
import test from "node:test";
import { ENTRY_HOLD, hasExposure, resumeWorkflows, shutdownWorkflows, startWorkflows, stopWorkflows } from "../server/agent/workflow.mjs";
import { runExclusive, writeOrder } from "../server/agent/tools.mjs";
import { applyReconcile, averagePrice } from "../server/agent/ledger.mjs";
import { buyPlan, createBrowserFactory, createExchange, createSampler, fixtureDeps, readRollout, rolloutWith, task as makeTask, until } from "./agent-workflow-fixtures.test.mjs";

test.afterEach(async () => { await shutdownWorkflows(); });

const holdUpdate = () => ({ action: "UPDATE", target: 102, stop: 99, ttlSec: 60, reason: "hold" });
const lane = (task, n = 1) => task.workflowLanes.find(row => row.lane === n);
const once = (n, plan) => (l, k) => k <= n ? plan : { action: "WAIT", reason: "" };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const setHold = (task, on) => {
  if (on) Object.defineProperty(task, ENTRY_HOLD, { value: true, writable: true, configurable: true, enumerable: false });
  else delete task[ENTRY_HOLD];
};
const ENTRY_PHASES = ["IDLE", "READ", "LOGIN", "COLLECT", "PREDICT_ENTRY", "WAIT_ENTRY"];

// Counts concurrent adapter calls per browser instance (one per lane tab).
function guarded(factory) {
  const state = { max: 0 };
  const wrapped = async input => {
    const browser = await factory(input);
    let active = 0;
    for (const method of ["open", "login", "observe", "reconcile", "submit", "cancel", "recover"]) {
      const original = browser[method];
      browser[method] = async (...args) => {
        active++;
        state.max = Math.max(state.max, active);
        try { return await original(...args); } finally { active--; }
      };
    }
    return browser;
  };
  wrapped.created = factory.created;
  wrapped.state = state;
  return wrapped;
}

test("entry hold: real lanes wait in place, a stop during the hold persists, clearing continues the same lanes", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask({ concurrency: 2 });
  setHold(task, true);
  await startWorkflows(task, deps);
  await sleep(80);
  for (const n of [1, 2]) {
    assert.ok(ENTRY_PHASES.includes(lane(task, n).phase), "lane " + n + " waits in an entry phase, got " + lane(task, n).phase);
    assert.equal(lane(task, n).running, true);
  }
  assert.equal(sample.calls.entry, 0, "no prediction while held");
  assert.equal(ex.submits.length, 0);
  // Manual stop and the quit hold at the same time: the stop wins and stays.
  await stopWorkflows(task, 1);
  assert.equal(lane(task, 1).phase, "STOPPED");
  setHold(task, false);
  await until(() => lane(task, 2).phase === "HOLDING", { label: "lane 2 continues after hold" });
  await sleep(40);
  assert.equal(lane(task, 1).phase, "STOPPED", "a lane stopped during the hold is never reopened");
  assert.equal(lane(task, 1).running, false);
  assert.deepEqual(ex.submits.map(s => [s.lane, s.kind]), [[2, "ENTRY"]]);
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "entry_hold_cleared"));
  assert.ok(events.some(e => e.type === "entry_hold") && events.some(e => e.type === "entry_hold_cleared"));
  assert.ok(!events.some(e => e.type === "lane_started" && e.lane === "2" && e.data.gen > 1), "same generation, no restart");
});

test("entry hold: a plan sampled during the hold is dropped; positions keep exiting while held", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sample = createSampler({
    entry: async (l, k) => { if (l === 1 && k === 1) await gate; return l === 2 && k > 1 ? { action: "WAIT", reason: "" } : buyPlan(); },
    exit: holdUpdate,
  });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps);
  await until(() => lane(task, 2).phase === "HOLDING" && sample.calls.byLane[1]?.entry === 1, { label: "lane 2 holding, lane 1 sampling" });
  setHold(task, true);
  release();
  await rolloutWith(dataDir, list => list.some(e => e.type === "plan_dropped"));
  assert.equal(lane(task, 1).plan, null, "late plan not adopted");
  assert.ok(ENTRY_PHASES.includes(lane(task, 1).phase));
  // Lane 2 holds a position: its stop exit still runs during the hold.
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task, 2).position === null && lane(task, 2).grossPnl < 0, { label: "lane 2 exits and settles while held" });
  assert.ok(ENTRY_PHASES.includes(lane(task, 2).phase), "next round waits for the hold");
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1, "no new entry while held");
  setHold(task, false);
  ex.bid = 100; ex.ask = 100.5;
  await until(() => lane(task, 1).phase === "HOLDING", { label: "lane 1 enters after the hold" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY" && s.lane === 1).length, 1);
});

test("entry hold set while an entry waits for the account queue: re-checked after queueing, never submitted", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample, timing: { queueWaitMs: 5000 } });
  let release;
  const blocker = writeOrder(deps.accountKey, 9, new AbortController().signal, () => new Promise(r => { release = r; }), 5000);
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).entryIntent?.status === "SUBMITTING", { label: "entry queued" });
  setHold(task, true);
  release();
  await blocker;
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "order_result"));
  const result = events.find(e => e.type === "order_result");
  assert.deepEqual([result.data.status, result.data.code, result.data.stage], ["NOT_SUBMITTED", "ENTRY_HELD", "GATE"]);
  assert.equal(ex.submits.length, 0);
  await sleep(30);
  assert.notEqual(lane(task).phase, "STOPPED", "hold is not a stop");
  assert.equal(hasExposure(task), false);
  setHold(task, false);
  await until(() => lane(task).phase === "HOLDING", { label: "enters after hold" });
});

test("first partial fill holds at once; a hung remainder cancel never blocks this lane's or another lane's stop exit", async t => {
  let task;
  // Lane 1 enters after lane 2 holds, so its hung cancel starts last.
  const sample = createSampler({
    entry: async (l, k) => { if (l === 1) await until(() => lane(task, 2)?.phase === "HOLDING", { timeout: 2000 }); return k <= 1 ? buyPlan() : { action: "WAIT", reason: "" }; },
    exit: holdUpdate,
  });
  const ex = createExchange();
  ex.fillRule = (order, want) => (order.kind === "ENTRY" ? (order.filled ? 0 : 1) : want);
  // Slow site: lane 1's cancel only ends when aborted, as ego does on abort.
  ex.onCancel = (intent, n, signal) => (n === 1 ? new Promise(resolve => signal.addEventListener("abort", () => resolve({ ok: false, code: "ABORTED" }), { once: true })) : null);
  const browser = guarded(createBrowserFactory(ex));
  const { deps } = await fixtureDeps(t, { ex, sample, browser, timing: { cancelLockMs: 3000, cancelRetryMs: 10, lockTimeoutMs: 3000, modelTimeoutMs: 3000 } });
  task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps);
  await until(() => lane(task, 1).phase === "HOLDING" && lane(task, 2).phase === "HOLDING", { label: "both holding on first partial" });
  assert.equal(lane(task, 1).position.quantity, 1);
  await until(() => ex.cancels.some(c => c.lane === 1), { label: "lane 1 cancel hanging" });
  const started = Date.now();
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => ex.submits.some(s => s.kind === "EXIT" && s.lane === 2), { timeout: 1500, label: "lane 2 exit not blocked by lane 1 cancel" });
  await until(() => ex.submits.some(s => s.kind === "EXIT" && s.lane === 1), { timeout: 1500, label: "lane 1 exit preempts its own cancel" });
  assert.ok(Date.now() - started < 1500);
  assert.equal(browser.state.max, 1, "one adapter call per lane tab at a time");
  assert.ok(ex.submits.filter(s => s.kind === "EXIT").every(s => s.quantity === 1));
});

test("account slot: exit preempts a running entry cancel; a write aborted before the click reports definitelyNotSubmitted", async () => {
  const slot = { busy: null, jobs: [], draining: false };
  const order = [];
  const cancel = runExclusive(slot, { priority: 1, timeoutMs: 5000, preemptible: true, graceMs: 50 },
    signal => new Promise((resolve, reject) => signal.addEventListener("abort", () => { order.push("cancel-aborted"); reject(signal.reason); })));
  await sleep(5);
  const exit = runExclusive(slot, { priority: 2, timeoutMs: 1000, preempts: true }, async () => { order.push("exit"); return "ok"; });
  await assert.rejects(cancel, /PREEMPTED/);
  assert.equal(await exit, "ok");
  assert.deepEqual(order, ["cancel-aborted", "exit"]);
  // The adapter answers after the lock timeout: its honest answer is kept.
  const late = await writeOrder("acct-late", 1, new AbortController().signal,
    signal => new Promise(resolve => signal.addEventListener("abort", () => setTimeout(() => resolve({ ok: false, code: "ABORTED", definitelyNotSubmitted: true }), 10))), 30, { graceMs: 200 });
  assert.deepEqual(late, { ok: false, code: "ABORTED", definitelyNotSubmitted: true });
});

test("submit timeout before the click is not submitted and re-predicts; no unknown, no reconcile of a ghost", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  let slow = 1;
  ex.onSubmit = (intent, n, signal) => intent.kind === "ENTRY" && slow-- > 0
    ? { override: new Promise(resolve => signal.addEventListener("abort", () => resolve({ ok: false, code: "ABORTED", definitelyNotSubmitted: true }))) }
    : null;
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { lockTimeoutMs: 40 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "second entry fills" });
  // Rollout lines land asynchronously: wait for both entry results and the fill.
  const entryResults = list => list.filter(e => e.type === "order_result" && list.some(s => s.type === "order_submit" && s.data.kind === "ENTRY" && s.data.id === e.data.id));
  const events = await rolloutWith(dataDir, list => entryResults(list).length >= 2 && list.some(e => e.type === "entry_filled"));
  const results = entryResults(events);
  assert.equal(results.length, 2, "two entry results");
  assert.deepEqual([results[0].data.status, results[0].data.stage], ["NOT_SUBMITTED", "BEFORE_CLICK"]);
  assert.deepEqual([results[1].data.status, results[1].data.stage], ["SUBMITTED", "ACCEPTED"]);
  const ghost = results[0].data.id;
  assert.notEqual(results[1].data.id, ghost, "the re-predicted entry is a new intent");
  assert.equal(events.filter(e => e.type === "reconcile" && e.data.id === ghost).length, 0, "the undispatched intent is never reconciled");
  assert.deepEqual(events.filter(e => e.type === "entry_cleared").map(e => e.data.reason), ["ABORTED"]);
  assert.equal(events.filter(e => e.type === "entry_filled").length, 1, "one filled entry");
  assert.equal(ex.orders.size, 1, "only the second entry exists");
  assert.equal(ex.orders.has(ghost), false);
  // Final leg: no new entry, exit this lane's own row, verify flat, settle once.
  const own = lane(task).position.positionOrderId;
  await stopWorkflows(task);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).phase === "STOPPED", { label: "exit settled" });
  const final = await rolloutWith(dataDir, list => list.some(e => e.type === "settled"));
  const settled = final.filter(e => e.type === "settled");
  assert.equal(settled.length, 1, "settled once");
  assert.deepEqual([settled[0].data.exitReason, settled[0].data.quantity, settled[0].data.grossPnl], ["TARGET", 2, 4]);
  assert.deepEqual(ex.submits.filter(s => s.kind === "EXIT").map(s => [s.positionOrderId, s.quantity]), [[own, 2]], "exits only its own row");
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 2, "no entry after the fill");
  assert.equal(final.filter(e => e.type === "entry_filled").length, 1, "no second filled entry");
  assert.deepEqual(ex.positions.map(p => p.quantity), [0], "flat");
  assert.deepEqual(ex.account().openOrders, []);
  assert.equal(hasExposure(task), false);
});

test("watchdog counts repeated stale quotes as no progress, retries and pushes the error", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const { ex, deps, store } = await fixtureDeps(t, { sample, timing: { watchdogMs: 120 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.observedAtOffset = -60000;
  await until(() => lane(task).watchdogRestarts >= 2, { timeout: 3000, label: "watchdog restarts" });
  assert.ok(lane(task).exitRetryCount >= 2);
  assert.ok(store.events.some(e => e.type === "workflow_watchdog"));
  assert.ok(store.outputs.some(line => /QUOTE_UNUSABLE|WATCHDOG_NO_PROGRESS/.test(line.message)));
  assert.equal(lane(task).phase, "HOLDING", "position kept, no new entry");
  ex.observedAtOffset = 0;
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2, { label: "exit after quotes recover" });
});

test("checkpoint: a positive entry fill without a position row is exposure; restart rebuilds it and never enters again", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  ex.orders.set("filled-intent", { orderId: "O7", intentId: "filled-intent", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, filled: 2, value: 201, status: "FILLED", positionOrderId: "PO7" });
  ex.positions.push({ positionOrderId: "PO7", side: "BUY", symbol: "FX", quantity: 2, frozenQuantity: 0, orderPrice: 100.5 });
  const { deps } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  task.workflowLanes = [{ lane: 1, phase: "ENTRY_PENDING", roundId: "r1", mode: "LIVE", position: null, entryLocked: false, exitFilled: 0,
    entryIntent: { id: "filled-intent", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, symbol: "FX", status: "FILLED", orderId: "O7",
      positionOrderId: "PO7", positionOrderIds: ["PO7"], filledQuantity: 2, fillValue: 201, expires: Date.now() + 60000 } }];
  assert.equal(hasExposure(task), true);
  await resumeWorkflows(task, deps);
  assert.equal(lane(task).position.quantity, 2);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).phase === "STOPPED", { label: "exit-only settle" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 0);
  assert.equal(lane(task).grossPnl, 4);
});

test("checkpoint: SETTLING with everything exited resumes in flat verification, not holding", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask();
  task.workflowLanes = [{ lane: 1, phase: "SETTLING", roundId: "r1", mode: "LIVE", entryLocked: true, exitFilled: 2, exitValue: 205, exitOrderIds: ["OX"],
    exitReason: "TARGET", position: { side: "BUY", quantity: 2, entryPrice: 100.5, positionOrderId: "PO8", positionOrderIds: ["PO8"], orderId: "O8" },
    entryIntent: { id: "e8", kind: "ENTRY", side: "BUY", quantity: 2, symbol: "FX", status: "FILLED", orderId: "O8", filledQuantity: 2, fillValue: 201 } }];
  await resumeWorkflows(task, deps);
  assert.equal(lane(task).phase, "SETTLING");
  await until(() => lane(task).phase === "STOPPED", { label: "settled after flat verification" });
  assert.equal(ex.submits.length, 0);
  const settled = (await rolloutWith(dataDir, list => list.some(e => e.type === "settled"))).filter(e => e.type === "settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].data.grossPnl, 4);
});

test("own detail row visible again after a claimed full exit: exits only the proven remainder, PnL unknown", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  // The site reports the exit FILLED but the row keeps one lot.
  let lied = false;
  ex.onReconcile = intent => {
    if (intent.kind !== "EXIT" || lied) return null;
    const order = ex.orders.get(intent.id);
    if (!order) return null;
    lied = true;
    order.status = "FILLED"; order.filled = order.quantity; order.value = order.quantity * 102.5;
    const row = ex.positions.find(p => p.positionOrderId === order.positionOrderId);
    row.quantity = 1;
    return { status: "FILLED", orderId: order.orderId, filledQuantity: order.quantity, averagePrice: 102.5, remainingQuantity: 0 };
  };
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2, { timeout: 4000, label: "settled after remainder exit" });
  const events = await readRollout(dataDir);
  assert.ok(events.some(e => e.type === "position_reappeared" && e.data.visible === 1));
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.deepEqual(exits.map(s => s.quantity), [2, 1], "only the proven remainder is exited again");
  assert.equal(events.find(e => e.type === "settled").data.grossPnl, null);
});

test("ledger: UNKNOWN answers are never evidence; a later answer may complete the average price, never guessed", () => {
  const intent = { id: "i", kind: "ENTRY", quantity: 2, status: "UNKNOWN", filledQuantity: 0 };
  const unknown = applyReconcile(intent, { status: "UNKNOWN", orderId: "O-other", positionOrderId: "P-other", filledQuantity: 2, averagePrice: 100 });
  assert.equal(unknown.delta, 0);
  assert.equal(intent.orderId, undefined);
  assert.equal(intent.positionOrderIds, undefined);
  assert.equal(intent.filledQuantity, 0);
  applyReconcile(intent, { status: "PARTIAL", orderId: "O1", filledQuantity: 1, remainingQuantity: 1 });
  assert.equal(averagePrice(intent), null, "no price, no guess");
  applyReconcile(intent, { status: "FILLED", orderId: "O1", filledQuantity: 2, remainingQuantity: 0 });
  assert.equal(averagePrice(intent), null);
  applyReconcile(intent, { status: "FILLED", orderId: "O1", filledQuantity: 2, averagePrice: 100.25, remainingQuantity: 0 });
  assert.equal(averagePrice(intent), 100.25, "late cumulative average completes the value");
});

test("skill and model failures while holding never block the stop exit", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: () => { throw new Error("PROVIDER_HTTP_500"); } });
  const { ex, deps } = await fixtureDeps(t, { sample });
  deps.skills = [{ id: "broken", status: "APPROVED", title: "broken", get content() { throw new Error("SKILL_BROKEN"); } }];
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).round === 2, { label: "stop exit despite failing model" });
  assert.ok(ex.submits.some(s => s.kind === "EXIT"));
});
