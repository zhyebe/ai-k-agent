// Regression fixtures for restart, session loss, partial entries, late
// results, read-only analysis, stop and live gates. Isolated mocks only.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { analyzeWorkflow, laneRuntime, resumeWorkflows, shutdownWorkflows, startWorkflows, stopWorkflows } from "../server/agent/workflow.mjs";
import { writeOrder } from "../server/agent/tools.mjs";
import { applyReconcile, entryQuote, quoteUsable, walkBook } from "../server/agent/ledger.mjs";
import { buyPlan, createBrowserFactory, createExchange, createSampler, fixtureDeps, rolloutWith, task as makeTask, until } from "./agent-workflow-fixtures.test.mjs";

test.afterEach(async () => { await shutdownWorkflows(); delete process.env.AXIOM_TRADING_ENABLED; });

const holdUpdate = () => ({ action: "UPDATE", target: 102, stop: 99, ttlSec: 60, reason: "hold" });
const lane = (task, n = 1) => task.workflowLanes.find(row => row.lane === n);
const once = (n, plan) => (l, k) => k <= n ? plan : { action: "WAIT", reason: "" };

async function holdingSnapshot(t, options = {}) {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  const first = await fixtureDeps(t, { ex, sample });
  const task = makeTask(options);
  await startWorkflows(task, first.deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding" });
  await shutdownWorkflows();
  return { ex, sample, accountKey: first.deps.accountKey, restored: JSON.parse(JSON.stringify(first.store.snapshot)) };
}

test("restart with a position opens and verifies login before observe, then exits and settles", async t => {
  const { ex, sample, accountKey, restored } = await holdingSnapshot(t);
  const browser = createBrowserFactory(ex, { requireSession: true });
  const { deps } = await fixtureDeps(t, { ex, sample, browser });
  deps.accountKey = accountKey;
  await resumeWorkflows(restored, deps);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(restored).phase === "STOPPED", { label: "exit-only lane settled" });
  const calls = browser.created[0].calls;
  assert.deepEqual(calls.slice(0, 2), ["open", "login"], "session first, never observe on a closed space");
  assert.equal(calls.filter(c => c === "observe" || c === "reconcile").length > 0, true);
  assert.equal(lane(restored).grossPnl, 4);
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1, "no new entry after restart");
});

test("restart with an unknown entry: REAUTH_REQUIRED inside UNKNOWN re-logs in, login failures retry, write never re-sent", async t => {
  const ex = createExchange();
  let loginFailures = 2;
  const browser = createBrowserFactory(ex, { requireSession: true, login: () => loginFailures-- > 0 ? { ok: false, code: "LOGIN_NOT_CONFIRMED" } : { ok: true } });
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, browser });
  let expired = false;
  ex.onReconcile = () => {
    if (expired) return null;
    expired = true;
    browser.created[0].expire();
    return { status: "UNKNOWN", code: "REAUTH_REQUIRED" };
  };
  const task = makeTask();
  task.workflowLanes = [{ lane: 1, phase: "ENTRY_PENDING", roundId: "r1", round: 1, mode: "LIVE", plan: { ...buyPlan(), expires: Date.now() + 60000, sampledAt: Date.now() }, position: null,
    entryIntent: { id: "persisted", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, symbol: "FX", status: "SUBMITTING", filledQuantity: 0, expires: Date.now() + 60000 } }];
  ex.orders.set("persisted", { orderId: "O9", intentId: "persisted", kind: "ENTRY", side: "BUY", price: 100.5, quantity: 2, filled: 2, value: 201, status: "FILLED", positionOrderId: "PO9" });
  ex.positions.push({ positionOrderId: "PO9", side: "BUY", symbol: "FX", quantity: 2, frozenQuantity: 0, orderPrice: 100.5 });
  await resumeWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "fill attributed after re-login", timeout: 5000 });
  assert.equal(ex.submits.length, 0, "unknown write is reconciled only");
  assert.ok(browser.created[0].logins >= 4, "two failed logins, one success, one re-login after REAUTH_REQUIRED");
  const errors = (await rolloutWith(dataDir, events => events.some(e => e.type === "lane_error" && e.data.code === "REAUTH_REQUIRED")))
    .filter(e => e.type === "lane_error").map(e => e.data.code);
  assert.ok(errors.includes("LOGIN_NOT_CONFIRMED"));
  assert.ok(errors.includes("REAUTH_REQUIRED"));
  assert.equal(lane(task).position.positionOrderId, "PO9");
});

test("partial entry: hard stop fires while the remainder cancel is delayed; the late fill of the same order is exited too", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  let late = false;
  ex.fillRule = (order, want) => order.kind === "ENTRY" ? (order.filled === 0 ? 1 : late ? want : 0) : want;
  // The site accepts the cancel but the order stays open for a while.
  ex.onCancel = intent => ex.orders.get(intent.id)?.kind === "ENTRY" ? { ok: true } : null;
  // Entry reconcile is slow; price monitoring must not wait for it.
  ex.onReconcile = async intent => {
    if (ex.orders.get(intent.id)?.kind === "ENTRY") await new Promise(r => setTimeout(r, 60));
    return null;
  };
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask({ entryQuantity: 3 });
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding partial" });
  assert.equal(lane(task).position.quantity, 1);
  assert.notEqual(lane(task).entryIntent.status, "FILLED");
  ex.bid = 98; ex.ask = 98.4;
  await until(() => ex.submits.some(s => s.kind === "EXIT"), { label: "hard stop exit" });
  const entry = ex.orders.get(lane(task).entryIntent.id);
  assert.ok(["OPEN", "PARTIAL"].includes(entry.status), "exit sent while entry remainder still open");
  assert.equal(ex.submits.find(s => s.kind === "EXIT").quantity, 1, "only the proven share");
  await until(() => lane(task).exitFilled === 1, { label: "first exit filled" });
  late = true;
  await until(() => lane(task).round === 2 || lane(task).phase === "STOPPED", { label: "settled after late fill", timeout: 5000 });
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.equal(exits.reduce((sum, s) => sum + s.quantity, 0), 3);
  assert.equal(ex.positions.find(p => p.side === "BUY").quantity, 0);
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
  const settled = (await rolloutWith(dataDir, events => events.some(e => e.type === "settled"))).find(e => e.type === "settled");
  assert.equal(settled.data.exitReason, "HARD_STOP");
  assert.equal(settled.data.quantity, 3);
  assert.equal(settled.data.hitTarget, false);
});

test("late reconcile of a superseded generation is not folded; the new generation still counts the fill once", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  let hung = false;
  ex.onSubmit = intent => intent.kind === "ENTRY" ? { status: "OPEN" } : null;
  ex.onReconcile = intent => {
    if (hung || intent.kind !== "ENTRY") return null;
    hung = true;
    const order = ex.orders.get(intent.id);
    Object.assign(order, { status: "FILLED", filled: 2, value: 201 });
    ex.positions.push({ positionOrderId: order.positionOrderId, side: "BUY", symbol: "FX", quantity: 2, frozenQuantity: 0, orderPrice: 100.5 });
    // Ignores its signal and answers long after the watchdog fired.
    return new Promise(resolve => setTimeout(() => resolve({ status: "FILLED", orderId: order.orderId, positionOrderId: order.positionOrderId, filledQuantity: 2, averagePrice: 100.5 }), 400));
  };
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { watchdogMs: 120, toolTimeoutMs: 5000 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING", { label: "holding after watchdog" });
  assert.ok(laneRuntime(task, 1).gen >= 2);
  await new Promise(r => setTimeout(r, 450));
  assert.equal(lane(task).position.quantity, 2);
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "watchdog_restart"));
  assert.equal(events.filter(e => e.type === "entry_filled").length, 1);
  assert.ok(events.some(e => e.type === "watchdog_restart"));
  assert.equal(ex.submits.filter(s => s.kind === "ENTRY").length, 1);
});

test("watchdog ignores log noise: repeated failures and model events do not count as progress", async t => {
  const sample = createSampler({ entry: () => { throw new Error("PROVIDER_HTTP_500"); }, exit: holdUpdate });
  const ex = createExchange();
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { watchdogMs: 150 } });
  // Observe keeps working once, then the site fails every read.
  let reads = 0;
  ex.onObserve = () => reads++ > 0 ? { ok: false, code: "SITE_DOWN" } : null;
  const task = makeTask();
  await startWorkflows(task, deps);
  const events = await rolloutWith(dataDir, list => list.some(e => e.type === "watchdog_restart"), { timeout: 3000 });
  assert.ok(events.some(e => e.type === "watchdog_restart"), "no effective progress triggers recovery");
  assert.ok(["SITE_DOWN", "PROVIDER_HTTP_500"].includes(lane(task).lastError), "failure stays visible");
  assert.ok(events.filter(e => e.type === "lane_error").length >= 2);
});

test("read-only analysis: lane 0, skills passed, broken skill skipped, plan in decision and output, failures finish the run", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  const browser = createBrowserFactory(ex);
  const { deps, store } = await fixtureDeps(t, { ex, sample, browser });
  await fs.mkdir(path.join(deps.root, "skills/good"), { recursive: true });
  await fs.writeFile(path.join(deps.root, "skills/good/SKILL.md"), "---\nname: good-skill\ndescription: ok\n---\nbody");
  await fs.mkdir(path.join(deps.root, "skills/bad/SKILL.md"), { recursive: true });
  deps.home = deps.root;
  const finished = [];
  store.finishAgentRun = (id, value) => finished.push(value);
  const task = makeTask();
  const result = await analyzeWorkflow(task, deps);
  assert.equal(result.plan.action, "BUY");
  assert.equal(browser.created[0].lane, 0);
  assert.ok(browser.created[0].skills.has("good-skill"));
  assert.equal(task.decision.plan.entryMin, 100);
  assert.ok(store.outputs.some(line => /单次分析 BUY/.test(line.message)));
  assert.equal(finished.at(-1).status, "completed");
  assert.equal(ex.submits.length + ex.cancels.length, 0);
  // Browser package rejects lane 0: reported, run finished, nothing thrown.
  const rejecting = async () => { throw Object.assign(new Error("INVALID_ARGUMENT"), { code: "INVALID_ARGUMENT" }); };
  const failed = await analyzeWorkflow(task, { ...deps, createBrowser: rejecting });
  assert.equal(failed.code, "INVALID_ARGUMENT");
  assert.equal(failed.plan, null);
  assert.equal(finished.at(-1).status, "failed");
  assert.equal(task.decision.code, "INVALID_ARGUMENT");
  assert.ok(store.outputs.some(line => /单次分析失败 INVALID_ARGUMENT/.test(line.message)));
});

test("stop ends a lane whose site open hangs, and withdraws an entry still queued for the account lock", async t => {
  const sample = createSampler({ entry: () => buyPlan(), exit: holdUpdate });
  const ex = createExchange();
  const hanging = createBrowserFactory(ex, { open: () => new Promise(() => {}) });
  const first = await fixtureDeps(t, { ex, sample, browser: hanging, timing: { toolTimeoutMs: 60000 } });
  const stuck = makeTask();
  await startWorkflows(stuck, first.deps);
  await until(() => lane(stuck).phase === "READ" && hanging.created.length === 1, { label: "open in flight" });
  await stopWorkflows(stuck);
  assert.equal(lane(stuck).phase, "STOPPED");
  assert.equal(lane(stuck).running, false);

  const second = await fixtureDeps(t, { ex, sample, timing: { lockTimeoutMs: 2000 } });
  let release;
  const held = writeOrder(second.deps.accountKey, 9, new AbortController().signal, () => new Promise(r => { release = r; }), 5000);
  const task = makeTask();
  await startWorkflows(task, second.deps);
  await until(() => lane(task).entryIntent?.status === "SUBMITTING", { label: "entry queued" });
  await stopWorkflows(task);
  await until(() => lane(task).phase === "STOPPED", { label: "stopped before dispatch" });
  release();
  await held;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(ex.submits.length, 0, "queued entry never reached the site");
});

test("live gates: switch off blocks entries and exits with a visible status, re-enabling resumes the exit; closed session blocks entry", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  const { deps, store } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  process.env.AXIOM_TRADING_ENABLED = "0";
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).lastError === "TRADING_DISABLED", { label: "exit blocked" });
  assert.equal(lane(task).phase, "EXIT_PENDING");
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 0);
  await until(() => store.events.some(e => e.type === "workflow_update" && e.metadata.lastError === "TRADING_DISABLED"), { label: "status pushed" });
  delete process.env.AXIOM_TRADING_ENABLED;
  await until(() => lane(task).round === 2, { label: "exit after re-enable" });
  await stopWorkflows(task);

  const closed = makeTask({ tradingSession: { opensAt: "2020-01-01T00:00:00.000Z", closesAt: "2020-01-02T00:00:00.000Z" } });
  const other = await fixtureDeps(t, { ex: createExchange(), sample: createSampler({ entry: () => buyPlan(), exit: holdUpdate }) });
  await startWorkflows(closed, other.deps);
  await until(() => lane(closed).lastError === "TRADING_SESSION_CLOSED", { label: "session gate" });
  assert.equal(other.ex.submits.length, 0);
});

test("first sight of a flat account never sends an exit; consecutive confirmations settle with unknown PnL", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  const { deps, dataDir } = await fixtureDeps(t, { ex, sample, timing: { flatConfirmations: 3 } });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  ex.positions[0].quantity = 0;
  ex.bid = 98.9; ex.ask = 99.1;
  await until(() => lane(task).round === 2, { label: "external flat settled" });
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 0);
  const settled = (await rolloutWith(dataDir, list => list.some(e => e.type === "settled"))).find(e => e.type === "settled");
  assert.equal(settled.data.grossPnl, null);
});

test("several detail rows from one entry are exited row by row with exact quantities", async t => {
  const sample = createSampler({ entry: once(1, buyPlan()), exit: holdUpdate });
  const ex = createExchange();
  ex.onSubmit = intent => {
    if (intent.kind !== "ENTRY") return null;
    ex.positions.push({ positionOrderId: "PA", side: "BUY", symbol: "FX", quantity: 1, frozenQuantity: 0 }, { positionOrderId: "PB", side: "BUY", symbol: "FX", quantity: 1, frozenQuantity: 0 });
    return { override: { ok: true, orderId: "OM" } };
  };
  ex.onReconcile = intent => intent.kind === "ENTRY" ? { status: "FILLED", orderId: "OM", positionOrderIds: ["PA", "PB"], filledQuantity: 2, averagePrice: 100.5 } : null;
  const { deps } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  assert.deepEqual(lane(task).position.positionOrderIds, ["PA", "PB"]);
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(task).round === 2, { label: "both rows exited" });
  const exits = ex.submits.filter(s => s.kind === "EXIT");
  assert.deepEqual(exits.map(s => [s.positionOrderId, s.quantity]).sort(), [["PA", 1], ["PB", 1]]);
  assert.equal(lane(task).grossPnl, 4);
});

test("restart ownership conflict: a second task claiming the same row never submits for it", async t => {
  const { ex, sample, accountKey, restored } = await holdingSnapshot(t);
  const { deps } = await fixtureDeps(t, { ex, sample });
  deps.accountKey = accountKey;
  const rival = { ...JSON.parse(JSON.stringify(restored)), id: restored.id + "-rival" };
  await resumeWorkflows(restored, deps);
  await resumeWorkflows(rival, deps);
  assert.equal(lane(rival).lastError, "POSITION_OWNERSHIP_CONFLICT");
  ex.bid = 102.5; ex.ask = 103;
  await until(() => lane(restored).phase === "STOPPED", { label: "owner settled" });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ex.submits.filter(s => s.kind === "EXIT").length, 1);
  assert.ok(lane(rival).position, "rival keeps its unresolved row visible");
});

test("UPDATE never extends the sampled deadline; updates are persisted and pushed; hit rate uses actual fills", async t => {
  const sample = createSampler({ entry: once(1, buyPlan({ ttlSec: 1 })), exit: () => ({ action: "UPDATE", target: 103, stop: 99, ttlSec: 600, reason: "later" }) });
  const ex = createExchange();
  const { deps, store, dataDir } = await fixtureDeps(t, { ex, sample });
  const task = makeTask();
  await startWorkflows(task, deps);
  await until(() => lane(task).phase === "HOLDING");
  const deadline = lane(task).plan.deadline;
  assert.equal(deadline, lane(task).plan.sampledAt + 1000, "deadline is the sampled expiry, not a fixed hold time");
  await until(() => lane(task).plan?.target === 103, { label: "update applied" });
  assert.ok(lane(task).plan.expires <= deadline);
  await until(() => store.snapshot.workflowLanes[0].plan?.target === 103, { label: "update persisted" });
  assert.ok(store.events.some(e => e.type === "workflow_update"));
  await until(() => lane(task).round === 2, { label: "deadline exit", timeout: 4000 });
  const settled = (await rolloutWith(dataDir, list => list.some(e => e.type === "settled"))).find(e => e.type === "settled");
  assert.ok(["DEADLINE", "EXPIRED"].includes(settled.data.exitReason));
  assert.equal(settled.data.hitTarget, false);
});

test("ledger rejects contradictory evidence, crossed or future quotes and zero-depth levels", () => {
  const base = () => ({ id: "i", kind: "ENTRY", quantity: 3, filledQuantity: 0, status: "SUBMITTED", orderId: "O1" });
  assert.equal(applyReconcile(base(), { status: "FILLED" }).code, "FILLED_QUANTITY_MISSING", "FILLED without a count is not a full fill");
  assert.equal(applyReconcile(base(), { status: "FILLED", filledQuantity: 2 }).code, "FILLED_QUANTITY_CONFLICT");
  assert.equal(applyReconcile(base(), { status: "OPEN", orderId: "O2" }).code, "ORDER_ID_CONFLICT");
  assert.equal(applyReconcile(base(), { status: "REJECTED", filledQuantity: 1 }).code, "TERMINAL_FILL_CONFLICT");
  assert.equal(applyReconcile(base(), { status: "PARTIAL", filledQuantity: 4 }).code, "FILL_QUANTITY_CONFLICT");
  assert.equal(applyReconcile(base(), { status: "PARTIAL", filledQuantity: 2, remainingQuantity: 2 }).code, "REMAINING_QUANTITY_CONFLICT");
  const intent = base();
  applyReconcile(intent, { status: "PARTIAL", filledQuantity: 2, averagePrice: 10 });
  assert.equal(applyReconcile(intent, { status: "PARTIAL", filledQuantity: 1 }).code, "FILL_QUANTITY_CONFLICT");
  assert.equal(intent.filledQuantity, 2);
  const exit = { id: "e", kind: "EXIT", quantity: 1, positionOrderId: "P1", status: "SUBMITTED" };
  assert.equal(applyReconcile(exit, { status: "OPEN", positionOrderId: "P2" }).code, "POSITION_ID_CONFLICT");
  const now = Date.parse("2026-12-17T01:00:00.000Z");
  const book = (bid, ask, extra = {}) => ({ observedAt: new Date(now).toISOString(), orderBook: { bids: [{ price: bid, volume: 5 }], asks: [{ price: ask, volume: 5 }] }, ...extra });
  assert.equal(quoteUsable(book(100, 100.5), now, 5000), true);
  assert.equal(quoteUsable(book(101, 100.5), now, 5000), false, "crossed");
  assert.equal(quoteUsable({ ...book(100, 100.5), observedAt: new Date(now + 60000).toISOString() }, now, 5000), false, "future");
  const thin = { orderBook: { asks: [{ price: 100, volume: 0 }, { price: 100.5, volume: 5 }], bids: [] } };
  assert.equal(walkBook(thin, "BUY", 2).best, 100.5, "zero-volume level skipped");
  assert.equal(entryQuote(thin, { action: "BUY", entryMin: 100, entryMax: 100.2 }, 1), null);
});
