// Junction tests: real startWorkflows/resumeWorkflows + real createWorkflowBrowser
// + fake ego runner over the synthetic Playwright site. Synthetic model,
// throwaway vault and data dir; no network, no real ego, no real credentials.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, afterEach, before, beforeEach } from "node:test";
import { chromium } from "playwright";

// Isolation must be in place before any application module loads.
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-integration-"));
process.env.AXIOM_DATA_DIR = directory;
process.env.AXIOM_SECRET_FILE = path.join(directory, "secret");
process.env.AXIOM_TRADING_ENABLED = "1";
const vault = await import("../server/vault.mjs");
const { ABSENT_SETTLE_MS, createWorkflowBrowser, resetWorkflowBrowserState } = await import("../server/agent/browser.mjs");
const { resumeWorkflows, shutdownWorkflows, startWorkflows, stopWorkflows } = await import("../server/agent/workflow.mjs");
const { createFakeEgo } = await import("./fixtures/agent-browser-ego.mjs");
const { agentSiteFixture } = await import("./fixtures/agent-browser-site.mjs");

const TARGET = "https://smyw.haohandahan.cn/client/#/transcc";
const SITE_URL = "https://smyw.haohandahan.cn/client/#/monitor";
let browser, ego, monitor, credentialRef, dataDir, home;

before(async () => {
  browser = await chromium.launch({ ...(process.platform === "darwin" ? { channel: "chrome" } : {}), headless: true });
  const stored = await vault.storeCredential({ username: "fixture", password: "fixture-password", ownerUserId: "owner-1",
    target: { type: "website", url: TARGET, adapterId: "haohan-readonly" } });
  credentialRef = stored.credentialRef;
  home = await fs.mkdtemp(path.join(directory, "home-"));
});
after(async () => { await browser?.close(); await fs.rm(directory, { recursive: true, force: true }).catch(() => {}); });
beforeEach(async () => {
  resetWorkflowBrowserState();
  dataDir = await fs.mkdtemp(path.join(directory, "data-"));
  await ego?.context.close();
  ego = await createFakeEgo(browser, agentSiteFixture);
  // Side page on the same origin: reads and drives the shared account state.
  monitor = await ego.context.newPage();
  await monitor.goto(SITE_URL);
});
afterEach(async () => { await shutdownWorkflows(); });

// ---- helpers ---------------------------------------------------------------

async function until(predicate, { timeout = 30000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeout) throw new Error("timeout waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const account = () => monitor.evaluate(() => { load(); return JSON.parse(JSON.stringify({ orders: fx.orders, history: fx.history, positions: fx.positions, entries: fx.entries, exits: fx.exits, cancels: fx.cancels, cancelAll: fx.cancelAll || 0 })); });
const fill = (orderId, quantity = 1) => monitor.evaluate(([id, q]) => fx.fill(id, q), [orderId, quantity]);

function makeTask(extra = {}) {
  const tradingSession = { opensAt: new Date(Date.now() - 86400000).toISOString(), closesAt: new Date(Date.now() + 86400000).toISOString() };
  return { id: "itask-" + Math.random().toString(36).slice(2, 10), ownerUserId: "owner-1", mode: "LIVE", symbol: "DGKZ", timeframe: "15m",
    entryQuantity: 1, concurrency: 1, tradingSession, target: { adapterId: "haohan-readonly", url: TARGET, credentialRef }, ...extra };
}
const buyPlan = () => ({ action: "BUY", entryMin: 100, entryMax: 101, target: 102, stop: 99, hardStop: 98.5, invalidBelow: 98, invalidAbove: 104, ttlSec: 120, reason: "fixture" });
const holdUpdate = () => ({ action: "UPDATE", target: 102, stop: 99, ttlSec: 120, reason: "hold" });

// Scripted model keyed by lane; exit turns return EXIT once the test asks.
function sampler({ entry, exitNow }) {
  const calls = { entry: {}, exit: {} };
  const fn = async (request) => {
    const context = JSON.parse(request.input);
    const kind = context.position ? "exit" : "entry";
    const n = calls[kind][context.lane] = (calls[kind][context.lane] || 0) + 1;
    const value = kind === "entry" ? entry(context.lane, n) : exitNow[context.lane] ? { action: "EXIT", reason: "test exit" } : holdUpdate();
    return { calls: [], text: JSON.stringify(value) };
  };
  fn.calls = calls;
  return fn;
}

function createStore() {
  const store = { snapshot: null, events: [], state: { skills: [] },
    async persistTask(task) { store.snapshot = JSON.parse(JSON.stringify(task)); },
    appendAgentOutput() {}, addEvent(type, message, metadata) { store.events.push({ type, message, metadata }); },
    startAgentRun() { return { id: "run-" + Math.random().toString(36).slice(2, 8) }; }, finishAgentRun() {} };
  return store;
}

// The real browser module per lane; the test only supplies runner, clock and data dir.
function browserFactory({ runner, now } = {}) {
  const created = new Map();
  const events = [];
  const factory = async (input) => {
    const instance = await createWorkflowBrowser({ ...input, runner: runner || ego.runner, dataDir, ...(now ? { now } : {}),
      emit: (type, data) => { events.push({ lane: input.lane, type, data }); input.emit?.(type, data); } });
    created.set(input.lane, instance);
    return instance;
  };
  factory.created = created;
  factory.events = events;
  return factory;
}

function deps({ sample, createBrowser, store = createStore(), timing = {} }) {
  return { store, dataDir, root: home, home, skills: [], sample, createBrowser, accountKey: "acct-" + Math.random().toString(36).slice(2, 10),
    timing: { pollMs: 50, backoffMs: 50, maxBackoffMs: 500, quoteMaxAgeMs: 30000, entryOrderTtlMs: 60000, exitOrderTtlMs: 60000,
      cancelRetryMs: 1000, modelTimeoutMs: 5000, exitAnalysisMs: 100, watchdogMs: 300000, publishMs: 100, ...timing } };
}

async function rollout(taskId) {
  const { createHash } = await import("node:crypto");
  const root = path.join(dataDir, "rollouts", createHash("sha256").update(taskId).digest("hex").slice(0, 20));
  const lines = [];
  for (const lane of await fs.readdir(root).catch(() => [])) {
    const text = await fs.readFile(path.join(root, lane, "events.jsonl"), "utf8").catch(() => "");
    for (const line of text.split("\n").filter(Boolean)) lines.push({ lane, ...JSON.parse(line) });
  }
  return lines;
}
const laneOf = (task, n) => task.workflowLanes.find((row) => row.lane === n);

// Fills each lane's entry once both same-priced orders sit on the site, then
// waits for both lanes to hold their own detail row.
async function enterBoth(task) {
  await until(async () => (await account()).orders.filter((o) => o.kind === "订立").length === 2, { label: "two entry orders" });
  const opened = (await account()).orders.filter((o) => o.kind === "订立");
  assert.deepEqual(opened.map((o) => [o.side, o.price, o.quantity]), [["BUY", 101, 1], ["BUY", 101, 1]], "same side, price and size");
  // Fill in reverse order of submission: attribution must still follow ids.
  for (const order of [...opened].reverse()) await fill(order.id);
  await until(() => laneOf(task, 1).phase === "HOLDING" && laneOf(task, 2).phase === "HOLDING"
    && laneOf(task, 1).position?.positionOrderId && laneOf(task, 2).position?.positionOrderId, { label: "both holding" });
  const site = await account();
  const rowOf = (n) => site.history.find((o) => o.id === laneOf(task, n).position.orderId);
  for (const n of [1, 2]) {
    assert.ok(rowOf(n), "lane " + n + " entry order in history");
    assert.equal(laneOf(task, n).position.positionOrderId, rowOf(n).positionId, "lane " + n + " owns the row its order opened");
    assert.equal(laneOf(task, n).position.quantity, 1);
  }
  assert.notEqual(laneOf(task, 1).position.orderId, laneOf(task, 2).position.orderId);
  assert.notEqual(laneOf(task, 1).position.positionOrderId, laneOf(task, 2).position.positionOrderId);
  return { 1: laneOf(task, 1).position.positionOrderId, 2: laneOf(task, 2).position.positionOrderId };
}

// Asks lane n's model to exit, fills only that lane's transfer order.
async function exitLane(task, exitNow, n, positionId) {
  exitNow[n] = true;
  await until(async () => (await account()).orders.some((o) => o.kind === "转让" && o.positionId === positionId), { label: "lane " + n + " exit order" });
  const site = await account();
  const exits = site.orders.filter((o) => o.kind === "转让");
  assert.deepEqual(exits.map((o) => o.positionId), [positionId], "only lane " + n + "'s own row is transferred");
  await fill(exits[0].id);
}

// ---- 1) N=2 same account, same instrument, full rounds ---------------------

test("N=2 same account and instrument: each lane enters once, exits only its own row, survives a page crash", { timeout: 180000 }, async () => {
  const exitNow = {};
  const sample = sampler({ entry: (lane, n) => n === 1 ? buyPlan() : { action: "WAIT", reason: "one round" }, exitNow });
  const createBrowser = browserFactory();
  const task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps({ sample, createBrowser }));
  const rows = await enterBoth(task);

  // Fault on lane 2 mid-hold: its page dies. Lane 1 keeps working meanwhile.
  const crashedAt = createBrowser.events.length;
  await ego.crash(createBrowser.created.get(2).space);
  await exitLane(task, exitNow, 1, rows[1]);
  await until(() => laneOf(task, 1).round === 2, { label: "lane 1 settled" });
  let site = await account();
  assert.deepEqual(site.positions.map((p) => [p.id, p.quantity]), [[rows[2], 1]], "lane 2's row untouched by lane 1's exit");
  // Lane 2 rebuilt its page in the original space and still holds.
  await until(() => createBrowser.events.some((e) => e.lane === 2 && e.type === "browser_result" && e.data.op === "recover" && e.data.status === "success"), { label: "lane 2 recover" });
  await until(() => laneOf(task, 2).phase === "HOLDING" && createBrowser.events.slice(crashedAt).some((e) => e.lane === 2 && e.type === "browser_result" && e.data.op === "observe" && e.data.status === "success"), { label: "lane 2 observing again" });
  assert.equal(laneOf(task, 2).position.positionOrderId, rows[2]);

  await exitLane(task, exitNow, 2, rows[2]);
  await until(() => laneOf(task, 2).round === 2, { label: "lane 2 settled" });
  await stopWorkflows(task);
  await until(() => task.workflowLanes.every((row) => row.phase === "STOPPED" && !row.running), { label: "stopped" });

  site = await account();
  assert.deepEqual([site.entries, site.exits, site.positions.length, site.orders.length, site.cancelAll], [2, 2, 0, 0, 0]);
  const entries = site.history.filter((o) => o.kind === "订立");
  const exits = site.history.filter((o) => o.kind === "转让");
  assert.deepEqual(entries.map((o) => o.status), ["已成交", "已成交"]);
  assert.deepEqual(exits.map((o) => o.status), ["已成交", "已成交"]);
  assert.deepEqual(new Set(exits.map((o) => o.positionId)), new Set([rows[1], rows[2]]), "one exit per lane row");

  const events = await rollout(task.id);
  for (const n of ["1", "2"]) {
    const of = (type) => events.filter((e) => e.lane === n && e.type === type);
    assert.equal(of("entry_filled").length, 1, "lane " + n + " entry_filled once");
    assert.equal(of("settled").length, 1, "lane " + n + " settled once");
    assert.equal(of("order_submit").filter((e) => e.data.kind === "ENTRY").length, 1, "lane " + n + " one entry write");
    const exitWrites = of("order_submit").filter((e) => e.data.kind === "EXIT");
    assert.ok(exitWrites.length >= 1 && exitWrites.every((e) => e.data.positionOrderId === rows[Number(n)]), "lane " + n + " exits only its own row");
    assert.equal(of("settled")[0].data.quantity, 1);
  }
  assert.equal(laneOf(task, 1).grossPnl, laneOf(task, 2).grossPnl, "identical fills, identical PnL");
});

// ---- 2) lost receipt, absent for a while, then booked late -----------------

// Runs the real script (the click really happens) but loses the reply, as a
// dropped connection would. With noResponse="drop" the site books nothing yet.
function lostReceiptRunner(ops = ["entry"]) {
  let lost = 0;
  const runner = {
    kind: "lost-receipt",
    guide: ego.runner.guide,
    async run(source, signal, timeoutMs) {
      const op = JSON.parse(source.match(/^const OP=(.*);$/m)[1]);
      if (ops.includes(op) && lost === 0) {
        lost++;
        const args = JSON.parse(source.match(/^const ARGS=(.*);$/m)[1]);
        await ego.page(args.space).evaluate(() => { window.__fx.noResponse = "drop"; });
        await ego.runner.run(source, signal, timeoutMs);
        return { ok: false, code: "STEP_TIMEOUT", interrupted: true };
      }
      return ego.runner.run(source, signal, timeoutMs);
    },
  };
  runner.lost = () => lost;
  return runner;
}
// The site books the clicked order late, straight into history, filled.
const bookLate = () => monitor.evaluate(() => { const order = addOrder({ side: "BUY", price: 101, quantity: 1, kind: "订立" }); fx.fill(order.id, 1); return order.id; });

test("browser: a lost receipt stays UNKNOWN through absence until the late history row, never a zero-fill rejection", { timeout: 120000 }, async () => {
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const runner = lostReceiptRunner();
  const task = makeTask();
  const instance = await createWorkflowBrowser({ task, lane: 1, runner, now, dataDir, emit: () => {}, diagnose: async () => {} });
  assert.deepEqual(await instance.open(), { ok: true });
  assert.deepEqual(await instance.login(), { ok: true });
  const intent = { id: "lost-1", kind: "ENTRY", symbol: "DGKZ", symbolName: "测试商品", side: "BUY", price: 101, quantity: 1, entryMin: 100, entryMax: 101, expires: now() + 600000 };
  const sent = await instance.submit(intent);
  assert.equal(sent.ok, false);
  assert.notEqual(sent.definitelyNotSubmitted, true, "a click that may have happened is never 'not submitted'");
  assert.equal((await account()).entries, 1);

  const before = [];
  before.push((await instance.reconcile(intent)).status);
  // Time passes well beyond any settle window; the site still shows nothing.
  clock.offset = ABSENT_SETTLE_MS * 3;
  for (let i = 0; i < 3; i++) {
    const state = await instance.reconcile(intent);
    before.push(state.status + (state.code ? ":" + state.code : ""));
  }
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED", "never resent");
  const lateId = await bookLate();
  const late = await instance.reconcile(intent);
  assert.equal(late.status, "FILLED", "late history row is attributed");
  assert.equal(late.orderId, lateId);
  assert.match(late.positionOrderId || "", /^P-/);
  assert.equal((await account()).entries, 1);
  // Strict: absence and time alone are not terminal zero-fill evidence.
  assert.deepEqual(before.map((s) => s.split(":")[0]), ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"], "statuses before the late row: " + before.join(", "));
});

test("workflow: lost receipt plus absence does not re-enter; the late fill becomes this lane's position", { timeout: 120000 }, async () => {
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const runner = lostReceiptRunner();
  const exitNow = {};
  const sample = sampler({ entry: () => buyPlan(), exitNow });
  const createBrowser = browserFactory({ runner, now });
  const task = makeTask();
  await startWorkflows(task, deps({ sample, createBrowser }));
  await until(() => runner.lost() === 1 && laneOf(task, 1).entryIntent?.status === "UNKNOWN", { label: "unknown entry" });
  const reconciles = () => createBrowser.events.filter((e) => e.type === "browser_reconcile");
  await until(() => reconciles().length >= 1, { label: "first reconcile" });
  clock.offset = ABSENT_SETTLE_MS * 3;
  const mark = reconciles().length;
  const entryRounds = () => ego.rounds.filter((r) => r.op === "entry").length;
  // Either several more absent reads, or the lane wrongly clears and re-enters.
  await until(() => reconciles().length >= mark + 4 || entryRounds() > 1 || laneOf(task, 1).entryIntent?.status !== "UNKNOWN", { label: "absent reads", timeout: 60000 });
  const statuses = reconciles().map((e) => e.data.status + (e.data.code ? ":" + e.data.code : ""));
  const clicksBeforeLate = (await account()).entries;
  const lateId = await bookLate();
  await until(() => laneOf(task, 1).phase === "HOLDING" || entryRounds() > 1, { label: "late fill held", timeout: 60000 });
  const events = await rollout(task.id);
  const cleared = events.filter((e) => e.type === "entry_cleared").map((e) => e.data.reason);
  assert.ok(!statuses.some((s) => /^(REJECTED|CANCELLED)/.test(s)), "absence reported as terminal: " + statuses.join(", "));
  assert.deepEqual(cleared, [], "entry cleared without terminal evidence");
  assert.equal(clicksBeforeLate, 1, "no second entry click while the first is unproven");
  assert.equal(entryRounds(), 1, "one entry write round");
  assert.equal(laneOf(task, 1).position?.orderId, lateId);
  assert.equal(laneOf(task, 1).position?.quantity, 1);

  // Final leg: no new entry, exit only the late row, verify flat, settle once.
  const own = laneOf(task, 1).position.positionOrderId;
  const roundId = laneOf(task, 1).roundId;
  await stopWorkflows(task);
  await exitLane(task, exitNow, 1, own);
  await until(() => laneOf(task, 1).phase === "STOPPED" && !laneOf(task, 1).running, { label: "late fill exited and settled", timeout: 60000 });
  const site = await account();
  assert.deepEqual([site.entries, site.exits, site.positions.length, site.orders.length, site.cancelAll], [1, 1, 0, 0, 0], "one entry click, one exit, flat");
  assert.deepEqual(site.history.filter((o) => o.kind === "转让").map((o) => [o.positionId, o.status]), [[own, "已成交"]], "only the late row is transferred");
  assert.equal(entryRounds(), 1, "no entry write after the late fill");
  const final = await rollout(task.id);
  const settled = final.filter((e) => e.lane === "1" && e.type === "settled");
  assert.equal(settled.length, 1, "settled once");
  assert.equal(settled[0].roundId, roundId);
  assert.equal(settled[0].data.quantity, 1);
  assert.equal(final.filter((e) => e.type === "entry_filled").length, 1);
  assert.equal(final.filter((e) => e.type === "order_submit" && e.data.kind === "ENTRY").length, 1, "the unknown entry is never resent");
  const exitWrites = final.filter((e) => e.type === "order_submit" && e.data.kind === "EXIT");
  assert.ok(exitWrites.length >= 1 && exitWrites.every((e) => e.data.positionOrderId === own), "exits only its own row");
  assert.equal(laneOf(task, 1).position, null);
});

// ---- 3) restart: encrypted ledger keeps ownership and positions ------------

test("restart: resumed lanes reuse the encrypted ledger, exit-only, each closes only its own row", { timeout: 180000 }, async () => {
  const exitNow = {};
  const sample = sampler({ entry: (lane, n) => n === 1 ? buyPlan() : { action: "WAIT", reason: "" }, exitNow });
  const store = createStore();
  const task = makeTask({ concurrency: 2 });
  await startWorkflows(task, deps({ sample, store, createBrowser: browserFactory() }));
  const rows = await enterBoth(task);
  await shutdownWorkflows();

  // The ledger on disk is encrypted: no order or detail ids in clear text.
  const ledgerDir = path.join(dataDir, "agent-browser");
  const files = (await fs.readdir(ledgerDir)).filter((name) => name.endsWith(".ledger.enc"));
  assert.equal(files.length, 1);
  const raw = await fs.readFile(path.join(ledgerDir, files[0]), "utf8");
  for (const id of [rows[1], rows[2], laneOf(task, 1).position.orderId]) assert.equal(raw.includes(id), false, "plaintext id " + id);

  // Process restart: in-memory locks and ledger cache are gone; task comes from the store.
  resetWorkflowBrowserState();
  const restored = JSON.parse(JSON.stringify(store.snapshot));
  const resumedStore = createStore();
  const createBrowser = browserFactory();
  await resumeWorkflows(restored, deps({ sample, store: resumedStore, createBrowser }));
  for (const n of [1, 2]) {
    assert.equal(laneOf(restored, n).exitOnly, true);
    assert.equal(laneOf(restored, n).position.positionOrderId, rows[n]);
    assert.deepEqual(laneOf(restored, n).position.conflicts, []);
  }
  await exitLane(restored, exitNow, 2, rows[2]);
  await until(() => laneOf(restored, 2).phase === "STOPPED", { label: "lane 2 settled after resume" });
  assert.deepEqual((await account()).positions.map((p) => p.id), [rows[1]]);
  await exitLane(restored, exitNow, 1, rows[1]);
  await until(() => laneOf(restored, 1).phase === "STOPPED", { label: "lane 1 settled after resume" });
  const site = await account();
  assert.deepEqual([site.entries, site.exits, site.positions.length, site.orders.length], [2, 2, 0, 0], "no new entry after restart");
  const events = await rollout(restored.id);
  for (const n of ["1", "2"]) {
    assert.equal(events.filter((e) => e.lane === n && e.type === "settled").length, 1);
    assert.ok(events.filter((e) => e.lane === n && e.type === "order_submit" && e.data.kind === "EXIT").every((e) => e.data.positionOrderId === rows[Number(n)]));
  }
});
