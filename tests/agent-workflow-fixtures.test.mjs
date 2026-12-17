// Isolated fixtures for workflow tests: in-memory exchange, browser adapter
// honoring package B's contract, scripted model and store. No network.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function createExchange() {
  const ex = {
    bid: 100, ask: 100.5, depth: 50, observedAtOffset: 0,
    orders: new Map(), positions: [], submits: [], cancels: [], sequence: 0,
    // Fault injection hooks: return a value to override default behavior.
    onSubmit: null, onReconcile: null, onObserve: null, onCancel: null, fillRule: null,
    book() {
      return { asks: [1, 2, 3].map(level => ({ level, price: ex.ask + (level - 1) * 0.5, volume: ex.depth })),
        bids: [1, 2, 3].map(level => ({ level, price: ex.bid - (level - 1) * 0.5, volume: ex.depth })) };
    },
    account() {
      return { positionsVerified: true, openOrdersVerified: true,
        positions: ex.positions.filter(p => p.quantity > 0).map(p => ({ ...p })),
        openOrders: [...ex.orders.values()].filter(o => ["OPEN", "PARTIAL"].includes(o.status)).map(o => ({ orderId: o.orderId, side: o.side, quantity: o.quantity })) };
    },
    // Fill marketable orders. Entry creates a dedicated position row; exit
    // reduces only the named row.
    match() {
      for (const order of ex.orders.values()) {
        if (!["OPEN", "PARTIAL"].includes(order.status)) continue;
        const crosses = order.side === "BUY" ? ex.ask <= order.price : ex.bid >= order.price;
        if (!crosses) continue;
        const want = order.quantity - order.filled;
        const take = ex.fillRule ? ex.fillRule(order, want) : want;
        if (take <= 0) continue;
        const price = order.side === "BUY" ? ex.ask : ex.bid;
        order.value += take * price;
        order.filled += take;
        order.status = order.filled >= order.quantity ? "FILLED" : "PARTIAL";
        if (order.kind === "ENTRY") {
          let row = ex.positions.find(p => p.positionOrderId === order.positionOrderId);
          if (!row) ex.positions.push(row = { positionOrderId: order.positionOrderId, side: order.side, symbol: "FX", quantity: 0, frozenQuantity: 0, orderPrice: price });
          row.quantity += take;
        } else {
          const row = ex.positions.find(p => p.positionOrderId === order.positionOrderId);
          if (!row || row.quantity < take) throw new Error("FIXTURE_CROSS_LANE_EXIT " + order.positionOrderId);
          row.quantity -= take;
        }
      }
    },
  };
  return ex;
}

export function createBrowserFactory(ex, extra = {}) {
  const created = [];
  const factory = async ({ task, lane, emit, diagnose, skills }) => {
    if (extra.create) await extra.create(lane);
    // requireSession: like package B after a restart, reads and writes fail
    // with REAUTH_REQUIRED until this instance has opened and logged in.
    let opened = false, session = false;
    const gate = () => extra.requireSession && !session ? { ok: false, code: "REAUTH_REQUIRED" } : null;
    const browser = {
      lane, closed: 0, logins: 0, recovers: 0, calls: [], skills,
      expire() { session = false; },
      async open() { browser.calls.push("open"); if (extra.open) return extra.open(lane); opened = true; return { ok: true }; },
      async login() {
        browser.calls.push("login");
        browser.logins++;
        const result = extra.login ? extra.login(lane) : { ok: true };
        if (result.ok !== false && (opened || !extra.requireSession)) session = true;
        return result;
      },
      async recover() { browser.calls.push("recover"); browser.recovers++; return { ok: true }; },
      async close() { browser.closed++; return { ok: true }; },
      async observe(signal) {
        browser.calls.push("observe");
        if (gate()) return gate();
        const hook = ex.onObserve?.(lane, signal);
        if (hook) return hook;
        ex.match();
        return { ok: true, symbol: "FX", symbolName: "Fixture", observedAt: new Date(Date.now() + ex.observedAtOffset).toISOString(),
          orderBook: ex.book(), latest: { price: (ex.bid + ex.ask) / 2 }, history: [], ticks: [], account: ex.account() };
      },
      async submit(intent, signal) {
        if (gate()) return { ...gate(), definitelyNotSubmitted: true };
        ex.submits.push({ lane, ...intent, baseline: undefined });
        const hook = ex.onSubmit?.(intent, lane, signal);
        if (hook && hook.override) return hook.override;
        const orderId = "O" + (++ex.sequence);
        const order = { orderId, intentId: intent.id, kind: intent.kind, side: intent.side, price: intent.price, quantity: intent.quantity,
          filled: 0, value: 0, status: hook?.status || "OPEN", positionOrderId: intent.kind === "ENTRY" ? "P" + orderId : intent.positionOrderId };
        ex.orders.set(intent.id, order);
        ex.match();
        if (hook?.throwAfter) throw new Error(hook.throwAfter);
        return { ok: true, orderId };
      },
      async cancel(intent, signal) {
        if (gate()) return { ...gate(), definitelyNotSubmitted: true };
        ex.cancels.push({ lane, id: intent.id });
        const hook = ex.onCancel?.(intent, lane, signal);
        if (hook) return hook;
        const order = ex.orders.get(intent.id);
        if (order && ["OPEN", "PARTIAL"].includes(order.status)) order.status = "CANCELLED";
        return { ok: true };
      },
      async reconcile(intent) {
        browser.calls.push("reconcile");
        if (gate()) return { status: "UNKNOWN", code: "REAUTH_REQUIRED" };
        const hook = await ex.onReconcile?.(intent, lane);
        if (hook) return hook;
        ex.match();
        const order = ex.orders.get(intent.id);
        if (!order) return { status: "REJECTED", filledQuantity: 0, code: "NO_ORDER" };
        return { status: order.status, orderId: order.orderId, positionOrderId: order.positionOrderId, filledQuantity: order.filled,
          averagePrice: order.filled ? order.value / order.filled : undefined, remainingQuantity: order.quantity - order.filled };
      },
    };
    created.push(browser);
    return browser;
  };
  factory.created = created;
  return factory;
}

// Scripted model. `entry(lane, n)` and `exit(lane, n)` return plan objects.
export function createSampler({ entry, exit }) {
  const calls = { entry: 0, exit: 0, byLane: {} };
  const sample = async (request, signal) => {
    const context = JSON.parse(request.input);
    const lane = context.lane;
    calls.byLane[lane] ||= { entry: 0, exit: 0 };
    if (context.position) {
      calls.exit++;
      const value = await exit(lane, ++calls.byLane[lane].exit, context, signal);
      return { calls: [], text: JSON.stringify(value) };
    }
    calls.entry++;
    const value = await entry(lane, ++calls.byLane[lane].entry, context, signal);
    return { calls: [], text: JSON.stringify(value) };
  };
  sample.calls = calls;
  return sample;
}

export function buyPlan(overrides = {}) {
  return { action: "BUY", entryMin: 100, entryMax: 101, target: 102, stop: 99, hardStop: 98.5, invalidBelow: 98, invalidAbove: 104, ttlSec: 60, reason: "fixture", ...overrides };
}
export function sellPlan(overrides = {}) {
  return { action: "SELL", entryMin: 99, entryMax: 100.5, target: 98, stop: 101, hardStop: 101.5, invalidBelow: 96, invalidAbove: 103, ttlSec: 60, reason: "fixture", ...overrides };
}

export function createStore({ failPersist = () => false } = {}) {
  const store = { persisted: 0, outputs: [], events: [], runs: 0, state: { skills: [] },
    async persistTask(task) {
      if (failPersist(task)) throw new Error("PERSIST_FAILED");
      store.persisted++;
      store.snapshot = JSON.parse(JSON.stringify(task));
    },
    appendAgentOutput(line) { store.outputs.push(line); },
    addEvent(type, message, metadata) { store.events.push({ type, message, metadata }); },
    startAgentRun() { return { id: "run" + (++store.runs) }; },
    finishAgentRun() {},
  };
  return store;
}

export async function fixtureDeps(t, { ex = createExchange(), sample, store = createStore(), timing = {}, browser } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-workflow-"));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-root-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return {
    ex, store, dataDir,
    deps: { store, dataDir, root, skills: [], sample, createBrowser: browser || createBrowserFactory(ex), accountKey: "acct-" + Math.random().toString(36).slice(2, 10),
      timing: { pollMs: 5, quoteMaxAgeMs: 5000, entryOrderTtlMs: 200, exitOrderTtlMs: 150, cancelRetryMs: 20, backoffMs: 5, maxBackoffMs: 40,
        lockTimeoutMs: 200, cancelLockMs: 200, queueWaitMs: 2000, settleGraceMs: 50, toolTimeoutMs: 1000, modelTimeoutMs: 200, exitAnalysisMs: 20, watchdogMs: 60000, flatConfirmations: 2, publishMs: 20, ...timing } },
  };
}

export function task(overrides = {}) {
  // Session open around now so LIVE gates pass regardless of wall-clock time.
  const tradingSession = { opensAt: new Date(Date.now() - 86400000).toISOString(), closesAt: new Date(Date.now() + 86400000).toISOString() };
  return { id: "task-" + Math.random().toString(36).slice(2, 10), mode: "LIVE", symbol: "FX", entryQuantity: 2, concurrency: 1, target: {}, tradingSession, ...overrides };
}

export async function until(predicate, { timeout = 3000, label = "condition" } = {}) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("timeout waiting for " + label);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export async function readRollout(dataDir) {
  const lines = [];
  async function walk(folder) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.name === "events.jsonl") {
        const lane = path.basename(folder);
        for (const line of (await fs.readFile(file, "utf8")).split("\n").filter(Boolean)) lines.push({ lane, ...JSON.parse(line) });
      }
    }
  }
  await walk(dataDir);
  return lines;
}

// Rollout lines are appended asynchronously: poll until the predicate holds.
export async function rolloutWith(dataDir, predicate, { timeout = 2000 } = {}) {
  const started = Date.now();
  for (;;) {
    const events = await readRollout(dataDir);
    if (predicate(events) || Date.now() - started > timeout) return events;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// Self-check so this helper module is also a valid test file under node --test.
import test from "node:test";
import assert from "node:assert/strict";
test("fixture exchange fills only the named position row", () => {
  const ex = createExchange();
  ex.orders.set("a", { orderId: "O1", kind: "ENTRY", side: "BUY", price: 101, quantity: 2, filled: 0, value: 0, status: "OPEN", positionOrderId: "P1" });
  ex.match();
  assert.equal(ex.positions[0].quantity, 2);
  ex.orders.set("b", { orderId: "O2", kind: "EXIT", side: "SELL", price: 99, quantity: 3, filled: 0, value: 0, status: "OPEN", positionOrderId: "P1" });
  assert.throws(() => ex.match(), /FIXTURE_CROSS_LANE_EXIT/);
});
