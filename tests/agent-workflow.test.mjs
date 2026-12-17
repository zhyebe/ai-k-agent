import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWorkflow, hasExposure, laneRuntime, resumeWorkflows, shutdownWorkflows, startWorkflows, stopWorkflows } from "../server/agent/workflow.mjs";
import { evaluate } from "../server/agent/rollout.mjs";
import { writeOrder } from "../server/agent/tools.mjs";
import { applyReconcile, claimPosition, entryQuote, exitTrigger, releasePosition, verifiedFlat } from "../server/agent/ledger.mjs";
import { buyPlan, createBrowserFactory, createExchange, createSampler, fixtureDeps, readRollout, rolloutWith, sellPlan, task as makeTask, until } from "./agent-workflow-fixtures.test.mjs";

test.afterEach(async () => { await shutdownWorkflows(); });

const holdUpdate = () => ({ action: "UPDATE", target: 102, stop: 99, ttlSec: 60, reason: "hold" });
const lane = (task, n = 1) => task.workflowLanes.find(row => row.lane === n);
const types = (events, n, type) => events.filter(e => e.lane === String(n) && e.type === type);

// Final leg for a fault case: stop new entries, move the book to the target,
// exit only this lane's own row, verify flat and settle exactly once.
async function exitAndSettle({ task, ex, dataDir, n = 1, entries = 1 }) {
  const { positionOrderId: own, quantity, entryPrice } = lane(task, n).position;
  const roundId = lane(task, n).roundId;
  await stopWorkflows(task, n);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task, n).phase === "STOPPED", { label: "lane " + n + " exit settled" });
  const events = await rolloutWith(dataDir, list => types(list, n, "settled").length >= 1);
  const settled = types(events, n, "settled");
  assert.equal(settled.length, 1, "settled once");
  assert.equal(settled[0].roundId, roundId, "settled in the faulted round");
  assert.deepEqual([settled[0].data.exitReason, settled[0].data.quantity], ["TARGET", quantity]);
  assert.equal(settled[0].data.grossPnl, Number(((102.5 - entryPrice) * quantity).toFixed(8)));
  assert.equal(types(events, n, "exit_trigger").length, 1, "one exit trigger");
  const exits = ex.submits.filter(s => s.kind === "EXIT" && s.lane === n);
  assert.deepEqual(exits.map(s => [s.positionOrderId, s.quantity]), [[own, quantity]], "one exit of its own row");
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY" && s.lane === n).length, entries, "no further entry");
  assert.equal(types(events, n, "entry_filled").length, 1, "one filled entry");
  assert.equal(ex.positions.find(p => p.positionOrderId === own).quantity, 0, "own row flat");
  assert.deepEqual(ex.account().openOrders, [], "no open order left");
  assert.equal(lane(task, n).position, null);
  return events;
}

test("LIVE round: predict, trigger on executable ask, hold, exit on target, verify flat, settle and start a new round", async t => {
  const sample = createSampler({ entry: (l, n) => n <= 1 ? buyPlan() : { action: "WAIT", reason: "done" }, exit: holdUpdate });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding" });
  assert.equal(lane(task).position.quantity, 2);
  assert.equal(lane(task).position.entryPrice, 100.5);
  assert.ok(hasExposure(task));
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2, { label: "second round" });
  const row = lane(task);
  assert.equal(row.grossPnl, 4, "(102.5-100.5)*2");
  assert.equal(ex.positions[0].quantity, 0);
  await stopWorkflows(task);
  await until(() => lane(task).phase === "STOPPED");
  const events = await readRollout(dataDir);
  const settled = types(events, 1, "settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].data.hitTarget, true);
  assert.equal(types(events, 1, "entry_filled").length, 1);
  const metrics = evaluate(events);
  assert.equal(metrics.entryHitRate, 1);
  assert.equal(metrics.exitHitRate, 1);
  assert.equal(metrics.grossPnl, 4);
  assert.equal(metrics.profitFactor, null, "no losses: zero denominator");
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
  assert.equal(hasExposure(task), false);
});

test("two lanes on one account: own order ids, quantities, independent stop and fault isolation", async t => {
  const sample = createSampler({
    entry: (l, n) => n === 1 ? (l === 1 ? buyPlan() : sellPlan({ stop: 103, hardStop: 103.5, invalidAbove: 105 })) : { action: "WAIT", reason: "" },
    exit: holdUpdate,
  });
  const ex = createExchange();
  const { deps } = await fixtureDeps(t, { ex, sample });
  // Lane 2 observe fails intermittently; lane 1 must be unaffected.
  let failures = 0;
  ex.onObserve = l => (l === 2 && failures++ < 3 ? { ok: false, code: "PAGE_CRASHED" } : null);
  const task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps);
  await until(() => lane(task, 1).phase === "HOLDING" && lane(task, 2).phase === "HOLDING", { label: "both holding" });
  const [a, b] = [lane(task, 1).position, lane(task, 2).position];
  assert.notEqual(a.positionOrderId, b.positionOrderId);
  assert.equal(a.side, "BUY");
  assert.equal(b.side, "SELL");
  assert.ok(deps.createBrowser.created.find(x => x.lane === 2).recovers >= 1, "lane 2 rebuilt its page");
  await stopWorkflows(task, 1);
  assert.equal(lane(task, 1).stopRequested, true);
  assert.equal(lane(task, 2).stopRequested, false);
  // Lane 1 long exits on target; lane 2 short stays because the ask stays below its stop.
  ex.bid = 102.2; ex.ask = 102.4;
  await until(() => lane(task, 1).phase === "STOPPED", { label: "lane1 stopped after exit" });
  assert.equal(lane(task, 2).phase, "HOLDING");
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.ok(exits.every(s => s.positionOrderId === a.positionOrderId), "no cross-lane exit");
  assert.equal(ex.positions.find(p => p.positionOrderId === b.positionOrderId).quantity, 2);
  // Lane 2 short target: ask <= 98.
  ex.bid = 97.5; ex.ask = 97.8;
  await until(() => lane(task, 2).round === 2, { label: "lane2 settled" });
  assert.equal(lane(task, 2).grossPnl, Number(((100 - 97.8) * 2).toFixed(8)));
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 2);
});

test("rejected entry with explicit zero fill re-predicts in the same round", async t => {
  const sample = createSampler({ entry: (l, n) => n <= 2 ? buyPlan() : { action: "WAIT", reason: "" }, exit: holdUpdate });
  const ex = createExchange();
  let rejects = 1;
  ex.onSubmit = intent => intent.kind === "ENTRY" && rejects-- > 0 ? { status: "REJECTED" } : null;
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding after re-predict" });
  const roundIds = new Set((await rolloutWith(dataDir, events => events.filter(e => e.type === "entry_plan").length >= 2)).filter(e => e.type === "entry_plan").map(e => e.roundId));
  assert.equal(roundIds.size, 1, "same round");
  assert.equal(sample.calls.entry, 2);
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 2);
  const events = await exitAndSettle({ task, ex, dataDir, entries: 2 });
  assert.deepEqual(events.filter(e => e.type === "entry_cleared").map(e => e.data.reason), ["REJECTED"]);
  assert.deepEqual(types(events, 1, "settled").map(e => e.roundId), [...roundIds], "one settle for the re-predicted round");
  assert.equal(hasExposure(task), false);
});

test("unknown submit is reconciled, never resubmitted, and the fill is attributed", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  ex.onSubmit = intent => intent.kind === "ENTRY" ? { throwAfter: "NETWORK_RESET" } : null;
  let unknownReplies = 3;
  ex.onReconcile = () => unknownReplies-- > 0 ? { status: "UNKNOWN" } : null;
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
  assert.equal(lane(task).position.quantity, 2);
  const events = await exitAndSettle({ task, ex, dataDir });
  const entryId = types(events, 1, "order_submit").find(e => e.data.kind === "ENTRY").data.id;
  assert.deepEqual(types(events, 1, "order_result").filter(e => e.data.id === entryId).map(e => e.data.status), ["UNKNOWN"]);
  const answers = types(events, 1, "reconcile").filter(e => e.data.id === entryId).map(e => e.data.status);
  assert.deepEqual(answers.slice(0, 3), ["UNKNOWN", "UNKNOWN", "UNKNOWN"], "unknown answers kept unknown");
  assert.equal(answers.at(-1), "FILLED");
  assert.deepEqual(types(events, 1, "entry_cleared"), [], "unknown is never cleared");
  assert.equal(hasExposure(task), false);
});

test("partial entry locks new entries, cancels remainder, and exits only the filled quantity", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  ex.fillRule = (order, want) => (order.kind === "ENTRY" ? Math.min(1, want - (order.filled ? want : 0)) : want);
  const { deps } = await fixtureDeps(t, { ex, sample });
  const task = makeTask({ entryQuantity: 3 });
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding partial" });
  assert.equal(lane(task).position.quantity, 1);
  assert.ok(ex.cancels.length >= 1, "remainder cancelled");
  ex.bid = 99; ex.ask = 99.5;
  await stopWorkflows(task);
  await until(() => lane(task).phase === "STOPPED", { label: "stopped" });
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.equal(exits.at(-1).quantity, 1);
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
});

test("exit rejections and partial exits retry only the remainder with bounded backoff and no attempt limit", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  let rejects = 4;
  ex.onSubmit = intent => intent.kind === "EXIT" && rejects-- > 0 ? { status: "REJECTED" } : null;
  const { deps } = await fixtureDeps(t, { ex, sample });
  const task = makeTask({ entryQuantity: 4 });
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  // After rejects, fill exits one lot per order.
  ex.fillRule = (order, want) => (order.kind === "EXIT" ? 1 : want);
  ex.bid = 98.9; ex.ask = 99.2;
  await stopWorkflows(task);
  await until(() => lane(task).phase === "STOPPED", { timeout: 5000, label: "stopped after retries" });
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.ok(exits.length >= 5);
  const accepted = exits.slice(4).map(s => s.quantity);
  assert.deepEqual(accepted.slice(0, 1), [4]);
  assert.ok(accepted.every((q, i) => i === 0 || q <= accepted[i - 1]), "remaining quantity only shrinks");
  assert.equal(ex.positions[0].quantity, 0);
});

test("model timeout and rate limit while holding never stop price monitoring or stop-loss exit", async t => {
  const sample = createSampler({
    entry: () => buyPlan(),
    exit: (l, n, ctx, signal) => n % 2 ? new Promise(() => {}) : Promise.reject(new Error("PROVIDER_HTTP_429")),
  });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  await until(() => sample.calls.exit >= 2, { label: "exit analysis attempted" });
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).round === 2, { label: "stop exit settled" });
  const events = await readRollout(dataDir);
  assert.equal(types(events, 1, "settled")[0].data.exitReason, "STOP");
  assert.ok(types(events, 1, "settled")[0].data.grossPnl < 0);
  assert.ok(types(events, 1, "exit_analysis_failed").length >= 1);
});

test("stop during WAIT_ENTRY stops without orders; stop while holding keeps managing until exit", async t => {
  const sample = createSampler({ entry: () => buyPlan({ entryMin: 90, entryMax: 91, stop: 89, hardStop: 88, invalidBelow: 85, target: 102 }), exit: holdUpdate });
  const { ex, deps } = await fixtureDeps(t, { sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "WAIT_ENTRY");
  await stopWorkflows(task);
  await until(() => lane(task).phase === "STOPPED");
  assert.equal(ex.submits.length, 0);
  assert.equal(task.status, "READY");
});

test("restart resumes only exposed lanes in exit-only mode and never opens a new position", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { ex, deps, store } = await fixtureDeps(t, { sample });
  const task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps);
  await until(() => lane(task, 1).phase === "HOLDING" && lane(task, 2).phase === "HOLDING");
  await shutdownWorkflows();
  assert.equal(store.snapshot.workflowLanes[0].running, false);
  assert.ok(hasExposure(store.snapshot));
  // Restored task from persistence; lane 2 settled meanwhile by another exit.
  const restored = JSON.parse(JSON.stringify(store.snapshot));
  restored.workflowLanes[1] = { ...restored.workflowLanes[1], position: null, phase: "WAIT_ENTRY", plan: buyPlan(), entryIntent: null };
  await resumeWorkflows(restored, deps);
  assert.equal(lane(restored, 2).phase, "STOPPED");
  assert.equal(lane(restored, 1).exitOnly, true);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(restored, 1).phase === "STOPPED", { label: "exit-only lane settled" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 2, "no new entries after restart");
  assert.equal(lane(restored, 1).grossPnl, 4);
});

test("restart with an unknown entry intent reconciles before anything else", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { ex, deps } = await fixtureDeps(t, { sample });
  const task = makeTask();
  task.workflowLanes = [{ lane: 1, phase: "ENTRY_PENDING", roundId: "r1", round: 1, mode: "LIVE", plan: { ...buyPlan(), expires: Date.now() + 60000, sampledAt: Date.now() }, position: null,
    entryIntent: { id: "persisted-intent", kind: "ENTRY", side: "BUY", price: 101, quantity: 2, symbol: "FX", status: "SUBMITTING", filledQuantity: 0, expires: Date.now() + 60000 } }];
  // The order reached the exchange before the crash, with zero fill and cancelled.
  ex.orders.set("persisted-intent", { orderId: "O9", intentId: "persisted-intent", kind: "ENTRY", side: "BUY", price: 101, quantity: 2, filled: 0, value: 0, status: "CANCELLED", positionOrderId: "PO9" });
  await resumeWorkflows(task, deps);
  await until(() => lane(task).phase === "STOPPED");
  assert.equal(ex.submits.length, 0, "zero-fill terminal in exit-only mode stops without new entry");
});

test("account lock: exits run before queued entries, queue wait is bounded and a timed-out write stays unknown", async t => {
  const order = [];
  const signal = new AbortController().signal;
  let release;
  const first = writeOrder("acct", 1, signal, () => new Promise(resolve => { release = resolve; order.push("hold"); }), 500);
  const entry = writeOrder("acct", 1, signal, async () => order.push("entry"), 500);
  const exit = writeOrder("acct", 2, signal, async () => order.push("exit"), 500);
  await new Promise(r => setTimeout(r, 10));
  release();
  await Promise.all([first, entry, exit]);
  assert.deepEqual(order, ["hold", "exit", "entry"]);
  // Hung operation is released after timeout and the next job proceeds.
  const hung = writeOrder("acct2", 1, signal, () => new Promise(() => {}), 30);
  const after = writeOrder("acct2", 1, signal, async () => "ok", 30);
  await assert.rejects(hung, /TOOL_TIMEOUT/);
  assert.equal(await after, "ok");
});

test("entry submit timeout under the lock is treated as unknown and reconciled, not resubmitted", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  const browser = createBrowserFactory(ex);
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, browser, timing: { lockTimeoutMs: 30 } });
  ex.onSubmit = intent => {
    if (intent.kind !== "ENTRY") return null;
    // Order lands, adapter hangs past the lock timeout.
    const orderId = "OSLOW";
    ex.orders.set(intent.id, { orderId, intentId: intent.id, kind: "ENTRY", side: intent.side, price: intent.price, quantity: intent.quantity, filled: 0, value: 0, status: "OPEN", positionOrderId: "PSLOW" });
    return { override: new Promise(() => {}) };
  };
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding after slow submit" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
  assert.equal(lane(task).position.positionOrderId, "PSLOW");
  const events = await exitAndSettle({ task, ex, dataDir });
  assert.deepEqual(types(events, 1, "order_result").filter(e => e.data.status !== "SUBMITTED").map(e => e.data.status), ["UNKNOWN"], "timed-out entry stays unknown");
  assert.equal(ex.positions.find(p => p.positionOrderId === "PSLOW").quantity, 0);
  assert.equal(hasExposure(task), false);
});

test("account write slot held by a hung entry: a holding lane's exit runs before queued entries and settles after the timeout release", async t => {
  // Each lane enters once, only when the test allows it.
  const allow = {}, used = {};
  const sample = createSampler({ entry: l => allow[l] && !used[l] ? (used[l] = true, buyPlan()) : { action: "WAIT", reason: "" }, exit: holdUpdate });
  const ex = createExchange();
  const browser = createBrowserFactory(ex);
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, browser, timing: { lockTimeoutMs: 600, entryOrderTtlMs: 3000 } });
  // Lane 2's entry lands but the adapter hangs past the lock timeout (same fault as above).
  ex.onSubmit = (intent, l) => {
    if (intent.kind !== "ENTRY" || l !== 2) return null;
    ex.orders.set(intent.id, { orderId: "OHUNG", intentId: intent.id, kind: "ENTRY", side: intent.side, price: intent.price, quantity: intent.quantity, filled: 0, value: 0, status: "OPEN", positionOrderId: "PHUNG" });
    return { override: new Promise(() => {}) };
  };
  const task = makeTask({ concurrency: 3 });
  allow[1] = true;
  await startWorkflows(task, deps);
  await until(() => lane(task, 1).phase === "HOLDING", { label: "lane 1 holding" });
  const own = lane(task, 1).position.positionOrderId;
  // Lane 2 takes the account slot and hangs there; keep its order from filling.
  ex.fillRule = (order, want) => order.intentId === lane(task, 2).entryIntent?.id ? 0 : want;
  allow[2] = true;
  await until(() => ex.submits.some(s => s.kind === "ENTRY" && s.lane === 2), { label: "lane 2 write in the slot" });
  // Lane 3's entry queues behind it.
  allow[3] = true;
  await until(() => lane(task, 3).entryIntent?.status === "SUBMITTING", { label: "lane 3 entry queued" });
  // Lane 1 hits its target while the slot is still held.
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task, 1).exitIntent?.status === "SUBMITTING", { label: "lane 1 exit queued" });
  assert.equal(lane(task, 2).entryIntent?.status, "SUBMITTING", "slot still held by the hung write");
  assert.equal(lane(task, 3).entryIntent?.status, "SUBMITTING");
  assert.equal(ex.submits.filter(s => s.kind === "EXIT" || s.lane === 3).length, 0, "nothing passed the held slot");
  await until(() => lane(task, 1).round === 2, { timeout: 4000, label: "lane 1 settled after the release" });
  await until(() => ex.submits.some(s => s.kind === "ENTRY" && s.lane === 3), { label: "lane 3 entry after the exit" });
  assert.deepEqual(ex.submits.map(s => s.kind + s.lane), ["ENTRY1", "ENTRY2", "EXIT1", "ENTRY3"], "exit runs before the earlier-queued entry");
  await stopWorkflows(task);
  await until(() => task.workflowLanes.every(row => row.phase === "STOPPED" && !row.running), { timeout: 4000, label: "all lanes stopped" });
  const events = await rolloutWith(dataDir, list => types(list, 1, "settled").length >= 1);
  const settled = types(events, 1, "settled");
  assert.equal(settled.length, 1, "lane 1 settled once");
  assert.deepEqual([settled[0].data.exitReason, settled[0].data.quantity, settled[0].data.grossPnl], ["TARGET", 2, 4]);
  assert.deepEqual(ex.submits.filter(s => s.kind === "EXIT").map(s => [s.lane, s.positionOrderId, s.quantity]), [[1, own, 2]], "only lane 1's own row is exited");
  assert.equal(types(events, 2, "order_result").find(e => e.data.status !== "SUBMITTED")?.data.status, "UNKNOWN", "hung write is unknown, not resent");
  for (const n of [2, 3]) {
    assert.equal(ex.submits.filter(s => s.kind === "ENTRY" && s.lane === n).length, 1, "lane " + n + " entry sent once");
    assert.ok(ex.cancels.some(c => c.lane === n), "lane " + n + " unfilled entry cancelled on stop");
    assert.deepEqual(types(events, n, "settled"), [], "lane " + n + " had no fill to settle");
    assert.equal(lane(task, n).position, null);
  }
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 3);
  assert.deepEqual(ex.positions.map(p => [p.positionOrderId, p.quantity]), [[own, 0]], "account flat, no other row opened");
  assert.deepEqual(ex.account().openOrders, [], "no open order left");
  assert.equal(hasExposure(task), false);
});

test("watchdog supersedes a hung lane; the late callback cannot write", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  let hang = true, late;
  ex.onObserve = (l, signal) => {
    if (!hang) return null;
    hang = false;
    // Ignores the signal, resolves long after the watchdog fired.
    return new Promise(resolve => { late = () => resolve({ ok: true, symbol: "FX", observedAt: new Date().toISOString(), orderBook: ex.book(), latest: { price: 100 }, account: ex.account() }); });
  };
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { watchdogMs: 120 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding after watchdog" });
  const gen = laneRuntime(task, 1).gen;
  assert.ok(gen >= 2);
  late();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1, "no duplicate entry");
  assert.ok((await readRollout(dataDir)).some(e => e.type === "watchdog_restart"));
  assert.ok(deps.createBrowser.created[0].recovers >= 1, "page rebuilt in the original space");
});

test("login expiry while holding re-logs in and exit continues", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  const { deps } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  let expired = 2;
  ex.onObserve = () => expired-- > 0 ? { ok: false, code: "LOGIN_EXPIRED" } : null;
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2);
  assert.ok(deps.createBrowser.created[0].logins >= 2);
});

test("SHADOW mode simulates fills and never calls browser write methods", async t => {
  const sample = createSampler({ entry: (l, n) => n === 1 ? buyPlan() : { action: "WAIT", reason: "" }, exit: holdUpdate });
  const { ex, deps, dataDir } = await fixtureDeps(t, { sample });
  const task = makeTask({ mode: "SHADOW" });
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2);
  assert.equal(ex.submits.length, 0);
  assert.equal(ex.cancels.length, 0);
  const events = await readRollout(dataDir);
  assert.equal(types(events, 1, "settled")[0].data.mode, "SHADOW");
  assert.equal(evaluate(events, { mode: "LIVE" }).trades, 0);
  assert.equal(evaluate(events, { mode: "SHADOW" }).trades, 1);
});

test("analyzeWorkflow is read-only and returns task, run and route", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { ex, deps } = await fixtureDeps(t, { sample });
  const task = makeTask();
  const result = await analyzeWorkflow(task, deps);
  assert.equal(result.route, "AGENT_ANALYSIS");
  assert.equal(result.task, task);
  assert.ok(result.run.id);
  assert.equal(result.plan.action, "BUY");
  assert.equal(ex.submits.length, 0);
});

test("intent persistence failure blocks the write", async t => {
  const sample = createSampler({ entry: (l, n) => n === 1 ? buyPlan() : { action: "WAIT", reason: "" }, exit: holdUpdate });
  const ex = createExchange();
  let armed = true;
  const { deps, store } = await fixtureDeps(t, { ex, sample });
  store.persistTask = async task => { if (armed && task.workflowLanes?.[0]?.entryIntent?.status === "SUBMITTING") { armed = false; throw new Error("DISK_FULL"); } };
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => sample.calls.entry >= 2, { label: "re-predicted after persist failure" });
  assert.equal(ex.submits.length, 0);
});

test("ledger: zero fill only from explicit terminal evidence; fills never decrease; ownership is unique per account", () => {
  const intent = { id: "i", quantity: 3, filledQuantity: 0, status: "SUBMITTED" };
  assert.equal(applyReconcile(intent, { status: "CANCELLED" }).terminal, false, "terminal without fill count is unknown");
  assert.equal(applyReconcile(intent, { status: "UNKNOWN", filledQuantity: 0 }).zeroFill, false);
  assert.equal(applyReconcile(intent, { status: "PARTIAL", filledQuantity: 2, averagePrice: 10 }).delta, 2);
  assert.equal(applyReconcile(intent, { status: "PARTIAL", filledQuantity: 1 }).delta, 0);
  const done = applyReconcile(intent, { status: "CANCELLED", filledQuantity: 2, averagePrice: 10 });
  assert.equal(done.terminal && !done.zeroFill, true);
  const quote = entryQuote({ orderBook: { asks: [{ price: 100.5, volume: 1 }, { price: 101.5, volume: 5 }] } }, { action: "BUY", entryMin: 100, entryMax: 101 }, 2);
  assert.equal(quote, null, "insufficient depth inside zone");
  assert.equal(exitTrigger({ side: "SELL" }, { target: 98, stop: 101, hardStop: 102 }, { best: 102 }, 0), "HARD_STOP");
  assert.equal(verifiedFlat({ positionsVerified: true, openOrdersVerified: false, positions: [] }, "P1"), false);
  assert.equal(verifiedFlat({ positionsVerified: true, openOrdersVerified: true, positions: [{ positionOrderId: "P1", quantity: 0, frozenQuantity: 1 }], openOrders: [] }, "P1"), false);
  assert.equal(claimPosition("acct-x", "P1", "a"), true);
  assert.equal(claimPosition("acct-x", "P1", "b"), false);
  releasePosition("acct-x", "P1", "a");
  assert.equal(claimPosition("acct-x", "P1", "b"), true);
});

test("evaluate: hit rates, profit factor, max drawdown and unknown PnL with zero denominators", () => {
  assert.deepEqual(evaluate([]), { entries: 0, filled: 0, trades: 0, unknownPnl: 0, entryHitRate: null, exitHitRate: null, grossPnl: 0, profitFactor: null, maxDrawdown: 0 });
  const events = [
    { type: "entry_plan", roundId: "a" }, { type: "entry_filled", roundId: "a" }, { type: "entry_filled", roundId: "a" },
    { type: "settled", roundId: "a", data: { grossPnl: 3, hitTarget: true } },
    { type: "entry_plan", roundId: "b" }, { type: "entry_plan", roundId: "b" }, { type: "entry_filled", roundId: "b" },
    { type: "settled", roundId: "b", data: { grossPnl: -5 } }, { type: "settled", roundId: "b", data: { grossPnl: -5 } },
    { type: "entry_plan", roundId: "c" }, { type: "entry_filled", roundId: "c" }, { type: "settled", roundId: "c", data: { grossPnl: null } },
  ];
  const m = evaluate(events);
  assert.equal(m.entries, 4);
  assert.equal(m.filled, 3);
  assert.equal(m.entryHitRate, 0.75);
  assert.equal(m.trades, 3);
  assert.equal(m.unknownPnl, 1);
  assert.equal(m.grossPnl, -2);
  assert.equal(m.profitFactor, 0.6);
  assert.equal(m.maxDrawdown, 5);
  assert.equal(m.exitHitRate, 1 / 3);
});
