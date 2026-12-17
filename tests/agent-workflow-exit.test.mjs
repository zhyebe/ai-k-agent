// Exit-side fixtures: missing or corrupt plans after a restart, exit-side
// quote progress, exit retry counting, and stop races between lanes.
// Isolated mocks only: no real site, account, model or order.
import assert from "node:assert/strict";
import test from "node:test";
import { resumeWorkflows, shutdownWorkflows, startWorkflows, stopWorkflows } from "../server/agent/workflow.mjs";
import { exitPlanProblem, quoteProblem, quoteUsable } from "../server/agent/ledger.mjs";
import { buyPlan, createBrowserFactory, createExchange, createSampler, fixtureDeps, rolloutWith, task as makeTask, until } from "./agent-workflow-fixtures.test.mjs";

test.afterEach(async () => { await shutdownWorkflows(); });

const holdUpdate = () => ({ action: "UPDATE", target: 102, stop: 99, ttlSec: 60, reason: "hold" });
const lane = (task, n = 1) => task.workflowLanes.find(row => row.lane === n);
const once = (n, plan) => (l, k) => k <= n ? plan : { action: "WAIT", reason: "" };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Model that never answers until aborted by its timeout.
const hang = (l, k, context, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
const marketOf = (ex, orderBook) => ({ ok: true, symbol: "FX", symbolName: "Fixture", observedAt: new Date().toISOString(), orderBook,
  latest: { price: 100.25 }, history: [], ticks: [], account: ex.account() });

function filledCheckpoint(ex, extra = {}) {
  ex.orders.set("filled-intent", { orderId: "O7", intentId: "filled-intent", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, filled: 2, value: 201, status: "FILLED", positionOrderId: "PO7" });
  ex.positions.push({ positionOrderId: "PO7", side: "BUY", symbol: "FX", quantity: 2, frozenQuantity: 0, orderPrice: 100.5 });
  return { lane: 1, phase: "ENTRY_PENDING", roundId: "r1", round: 1, mode: "LIVE", position: null, entryLocked: false, exitFilled: 0,
    entryIntent: { id: "filled-intent", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, symbol: "FX", status: "FILLED", orderId: "O7",
      positionOrderId: "PO7", positionOrderIds: ["PO7"], filledQuantity: 2, fillValue: 201, expires: Date.now() + 60000 }, ...extra };
}

test("ledger: exit plan validity and exit-side quote problems", () => {
  assert.equal(exitPlanProblem(null), "PLAN_MISSING");
  assert.equal(exitPlanProblem({ target: 102 }), "PLAN_INVALID");
  assert.equal(exitPlanProblem({ target: 102, stop: "x" }), "PLAN_INVALID");
  assert.equal(exitPlanProblem({ target: 102, stop: 99, hardStop: Number.NaN }), "PLAN_INVALID");
  assert.equal(exitPlanProblem({ target: 102, stop: 99 }), null);
  assert.equal(exitPlanProblem(buyPlan()), null);
  const now = Date.now();
  const at = new Date(now).toISOString();
  assert.equal(quoteProblem({ observedAt: at, orderBook: { bids: [], asks: [] } }, now, 5000), "BOOK_EMPTY");
  assert.equal(quoteProblem({ observedAt: at, orderBook: { bids: [{ price: 100, volume: 0 }], asks: [{ price: 100.5, volume: 0 }] } }, now, 5000), "BOOK_EMPTY");
  const asksOnly = { observedAt: at, orderBook: { bids: [{ price: 100, volume: 0 }], asks: [{ price: 100.5, volume: 3 }] } };
  assert.equal(quoteUsable(asksOnly, now, 5000), true, "entry side may still be usable");
  assert.equal(quoteProblem(asksOnly, now, 5000, 1000, "SELL"), "EXIT_SIDE_EMPTY", "a long position exits into bids");
  assert.equal(quoteProblem(asksOnly, now, 5000, 1000, "BUY"), null);
  assert.equal(quoteProblem({ ...asksOnly, observedAt: new Date(now - 60000).toISOString() }, now, 5000), "QUOTE_STALE");
});

test("restart without a plan and a model that times out: exits at the latest executable book, never enters again", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: hang });
  const ex = createExchange();
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { modelTimeoutMs: 100 } });
  const task = makeTask();
  task.workflowLanes = [filledCheckpoint(ex)];
  await resumeWorkflows(task, deps);
  await until(() => lane(task).phase === "STOPPED", { label: "controlled exit without plan" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 0, "no new entry");
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.deepEqual(exits.map(s => [s.positionOrderId, s.quantity, s.side, s.price]), [["PO7", 2, "SELL", 100]], "exact own row at the best bid");
  assert.equal(ex.positions.find(p => p.positionOrderId === "PO7").quantity, 0);
  assert.equal(lane(task).grossPnl, -1);
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "settled"));
  assert.equal(events.find(e => e.type === "exit_trigger").data.reason, "PLAN_MISSING");
  assert.equal(events.find(e => e.type === "settled").data.exitReason, "PLAN_MISSING");
  assert.equal(sample.calls.entry, 0);
});

test("restart holding with a corrupt plan and a failing model: exits, keeps ownership checks, settles once", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: () => { throw new Error("PROVIDER_HTTP_500"); } });
  const ex = createExchange();
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  const row = filledCheckpoint(ex, { phase: "HOLDING", entryLocked: true, plan: { action: "BUY", target: "?", stop: null, expires: "soon" },
    position: { side: "BUY", quantity: 2, entryPrice: 100.5, positionOrderId: "PO7", positionOrderIds: ["PO7"], orderId: "O7" } });
  // Someone else's row of the same side must never be touched.
  ex.positions.push({ positionOrderId: "OTHER", side: "BUY", symbol: "FX", quantity: 5, frozenQuantity: 0, orderPrice: 100 });
  task.workflowLanes = [row];
  await resumeWorkflows(task, deps);
  await until(() => lane(task).phase === "STOPPED", { label: "controlled exit with corrupt plan" });
  assert.deepEqual(ex.submits.map(s => [s.kind, s.positionOrderId, s.quantity]), [["EXIT", "PO7", 2]]);
  assert.equal(ex.positions.find(p => p.positionOrderId === "OTHER").quantity, 5);
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "settled"));
  assert.equal(events.find(e => e.type === "exit_trigger").data.reason, "PLAN_INVALID");
  assert.equal(events.filter(e => e.type === "settled").length, 1);
});

test("holding with only the opposite side or zero exit depth is no progress: error shown, watchdog restarts, exit on recovery", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const { ex, deps, store } = await fixtureDeps(t, { sample, timing: { watchdogMs: 120 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  // A long position exits into bids. Asks alone are fresh but not executable.
  ex.onObserve = () => marketOf(ex, { asks: ex.book().asks, bids: [] });
  await until(() => lane(task).watchdogRestarts >= 1, { label: "watchdog on missing exit side" });
  assert.ok(store.outputs.some(line => /EXIT_SIDE_EMPTY/.test(line.message)), "visible exit-side error");
  ex.onObserve = () => marketOf(ex, { asks: ex.book().asks, bids: ex.book().bids.map(level => ({ ...level, volume: 0 })) });
  const before = lane(task).watchdogRestarts;
  await until(() => lane(task).watchdogRestarts > before, { label: "watchdog on zero exit depth" });
  assert.equal(lane(task).phase, "HOLDING");
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 0, "nothing sent without an executable exit quote");
  ex.onObserve = null;
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).round === 2, { label: "stop exit at the recovered quote" });
  assert.equal(ex.submits.find(s => s.kind === "EXIT").price, 98.9);
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
});

test("exit pending on a frozen row: successful observation is not progress, retries count and are published", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const { ex, deps, store } = await fixtureDeps(t, { sample, timing: { watchdogMs: 150 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.positions[0].frozenQuantity = 2;
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).phase === "EXIT_PENDING", { label: "stop triggered" });
  await until(() => lane(task).watchdogRestarts >= 1, { label: "watchdog in EXIT_PENDING" });
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 0, "frozen gate is never bypassed");
  await sleep(60);
  const counts = new Set(store.events.filter(e => e.type === "workflow_update" && e.metadata.lastError === "POSITION_FROZEN").map(e => e.metadata.exitRetryCount));
  assert.ok(counts.size >= 2, "retry count keeps moving under the same error, got " + [...counts]);
  ex.positions[0].frozenQuantity = 0;
  await until(() => lane(task).round === 2, { label: "exit after unfreeze" });
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 1);
});

test("exit retries count UNKNOWN evidence and browser loss exactly once each", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const { ex, deps, store } = await fixtureDeps(t, { sample });
  let max = 0;
  const persist = store.persistTask;
  store.persistTask = async task => { max = Math.max(max, lane(task)?.exitRetryCount || 0); return persist(task); };
  const answers = [{ status: "UNKNOWN", code: "EXIT_EVIDENCE_PENDING" }, { status: "UNKNOWN", code: "PAGE_CRASH" },
    { status: "UNKNOWN", code: "EXIT_EVIDENCE_PENDING" }, { status: "UNKNOWN", code: "PAGE_CRASH" }];
  ex.onReconcile = intent => intent.kind === "EXIT" ? answers.shift() || null : null;
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).round === 2, { label: "settled after unknown exit evidence" });
  assert.equal(answers.length, 0);
  assert.equal(max, 4, "two UNKNOWN answers and two page losses");
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 1, "unknown exit never re-sent");
});

test("stop all marks every lane at once: a delayed first cleanup never lets a later lane enter", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  ex.bid = 101.5; ex.ask = 102;
  const { deps, store } = await fixtureDeps(t, { ex, sample });
  const task = makeTask({ concurrency: 3 });
  let release, blocked = false;
  const gate = new Promise(resolve => { release = resolve; });
  const persist = store.persistTask;
  store.persistTask = async value => {
    if (!blocked && lane(value, 1).phase === "STOPPED") { blocked = true; await gate; }
    return persist(value);
  };
  await startWorkflows(task, deps);
  await until(() => [1, 2, 3].every(n => lane(task, n).phase === "WAIT_ENTRY"), { label: "all lanes waiting for price" });
  const stopping = stopWorkflows(task);
  await until(() => blocked, { label: "first cleanup delayed" });
  ex.bid = 100; ex.ask = 100.5;
  await sleep(80);
  assert.equal(ex.submits.length, 0, "no lane enters while the first cleanup is pending");
  assert.ok([2, 3].every(n => lane(task, n).stopRequested));
  release();
  await stopping;
  await until(() => [1, 2, 3].every(n => lane(task, n).phase === "STOPPED" && !lane(task, n).running), { label: "all stopped" });
  assert.equal(ex.submits.length, 0);
});

test("stop one lane leaves a dispatched entry in another lane managed", async t => {
  let task;
  const sample = createSampler({ entry: (l, k) => (l === 2 && k === 1 ? buyPlan() : buyPlan({ entryMin: 95, entryMax: 96, stop: 94, hardStop: 93.5, invalidBelow: 93 })), exit: holdUpdate });
  const { ex, deps } = await fixtureDeps(t, { sample });
  task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps);
  await until(() => lane(task, 2).phase === "HOLDING" && lane(task, 1).phase === "WAIT_ENTRY", { label: "lane 2 holds" });
  await stopWorkflows(task, 1);
  assert.equal(lane(task, 1).phase, "STOPPED");
  assert.equal(lane(task, 2).stopRequested, false);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task, 2).round === 2, { label: "lane 2 exits independently" });
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY" && s.lane === 1).length, 0);
});

test("a late open answer after a manual stop never moves the lane out of STOPPED", async t => {
  const ex = createExchange();
  let opening = false;
  const browser = createBrowserFactory(ex, { open: () => { opening = true; return sleep(30).then(() => ({ ok: true })); } });
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { deps, store } = await fixtureDeps(t, { ex, sample, browser, timing: { settleGraceMs: 200 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => opening, { label: "open running" });
  await stopWorkflows(task, 1);
  await sleep(120);
  assert.equal(lane(task).phase, "STOPPED");
  assert.equal(store.snapshot.workflowLanes[0].phase, "STOPPED");
  assert.equal(ex.submits.length, 0);
});
