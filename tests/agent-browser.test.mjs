import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { chromium } from "playwright";

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-browser-"));
process.env.AXIOM_DATA_DIR = directory;
process.env.AXIOM_SECRET_FILE = path.join(directory, "secret");
const vault = await import("../server/vault.mjs");
const { ABSENT_SETTLE_MS, createWorkflowBrowser, matchesInstrument, reconcileEvidence, resetWorkflowBrowserState } = await import("../server/agent/browser.mjs");
const { egoRunner, parseEgoOutput, resolveEgoCommand, RESULT_MARK } = await import("../server/agent/ego.mjs");
const { analyzeWorkflow } = await import("../server/agent/workflow.mjs");
const { buildEgoScript } = await import("../server/agent/ego-site.mjs");
const { createFakeEgo } = await import("./fixtures/agent-browser-ego.mjs");
const { agentSiteFixture } = await import("./fixtures/agent-browser-site.mjs");

const TARGET = "https://smyw.haohandahan.cn/client/#/transcc";
let browser, ego, credentialRef, ledgerDir, taskSeq = 0;

before(async () => {
  browser = await chromium.launch({ ...(process.platform === "darwin" ? { channel: "chrome" } : {}), headless: true });
  const stored = await vault.storeCredential({ username: "fixture", password: "fixture-password", ownerUserId: "owner-1",
    target: { type: "website", url: TARGET, adapterId: "haohan-readonly" } });
  credentialRef = stored.credentialRef;
});
after(async () => { await browser?.close(); });
beforeEach(async () => {
  resetWorkflowBrowserState();
  ledgerDir = await fs.mkdtemp(path.join(directory, "ledger-"));
  await ego?.context.close();
  ego = await createFakeEgo(browser, agentSiteFixture);
});

function makeTask(extra = {}) {
  return { id: `task-${++taskSeq}`, ownerUserId: "owner-1", symbol: "DGKZ", timeframe: "15m",
    target: { adapterId: "haohan-readonly", url: TARGET, credentialRef }, ...extra };
}
async function lane(task, number, events = [], extra = {}) {
  const diagnostics = [];
  const instance = await createWorkflowBrowser({ task, lane: number, runner: ego.runner, dataDir: ledgerDir, ...extra,
    emit: (type, data) => events.push({ type, data }), diagnose: async (item) => { diagnostics.push(item); } });
  instance.events = events;
  instance.diagnostics = diagnostics;
  return instance;
}
async function ready(instance) {
  assert.deepEqual(await instance.open(), { ok: true });
  assert.deepEqual(await instance.login(), { ok: true });
  return instance;
}
const entry = (id, extra = {}) => ({ id, kind: "ENTRY", symbol: "DGKZ", symbolName: "测试商品", side: "BUY", price: 100, quantity: 1, expires: Date.now() + 60000, ...extra });
const site = (instance) => ego.page(instance.space);
const fx = (instance, fn, arg) => site(instance).evaluate(fn, arg);

test("rejects unapproved targets before any browser work", async () => {
  await assert.rejects(createWorkflowBrowser({ task: makeTask({ target: { adapterId: "haohan-readonly", url: "https://evil.example/client/" } }), lane: 1, runner: ego.runner }), /TARGET_NOT_APPROVED/);
  await assert.rejects(createWorkflowBrowser({ task: makeTask({ target: { adapterId: "haohan-readonly", url: "http://smyw.haohandahan.cn/client/" } }), lane: 1, runner: ego.runner }), /TARGET_NOT_APPROVED/);
  await assert.rejects(createWorkflowBrowser({ task: makeTask({ target: { adapterId: "generic-web", url: TARGET } }), lane: 1, runner: ego.runner }), /TARGET_NOT_APPROVED/);
  assert.equal(ego.rounds.length, 0);
});

test("logs in from the vault without exposing credentials and observes market and account", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const market = await instance.observe();
  assert.equal(market.ok, true);
  assert.equal(market.symbol, "DGKZ");
  assert.equal(market.latest.price, 100);
  assert.deepEqual(market.orderBook.asks[0], { level: 1, price: 101, volume: 20 });
  assert.equal(market.account.positionsVerified, true);
  assert.equal(market.account.openOrdersVerified, true);
  assert.deepEqual(market.account.positions, []);
  const visible = JSON.stringify(instance.events);
  assert.equal(visible.includes("fixture-password"), false);
  assert.equal(ego.rounds.filter((round) => round.op !== "login").some((round) => round.source.includes("fixture-password")), false);
  assert.deepEqual(ego.blocked, []);
});

test("rejects an account swap behind the same credential while a write or holding is open", async () => {
  const task = makeTask();
  const one = await ready(await lane(task, 1));
  assert.equal((await one.submit(entry("swap-open"))).ok, true);
  const second = await lane(task, 2);
  assert.deepEqual(await second.open(), { ok: true });
  await fx(second, () => { window.__fx.user = "someone-else"; });
  assert.deepEqual(await second.login(), { ok: false, code: "ACCOUNT_MISMATCH", status: "fatal" });
  // Survives a restart: the fingerprint and the open write are on disk.
  resetWorkflowBrowserState();
  const third = await lane(task, 3);
  assert.deepEqual(await third.open(), { ok: true });
  await fx(third, () => { window.__fx.user = "someone-else"; });
  assert.deepEqual(await third.login(), { ok: false, code: "ACCOUNT_MISMATCH", status: "fatal" });
  assert.equal(await fx(one, () => window.__fx.entries), 1);
});

test("an account change with nothing outstanding is adopted and old sessions stop", async () => {
  const task = makeTask();
  const one = await ready(await lane(task, 1));
  const two = await lane(task, 2);
  assert.deepEqual(await two.open(), { ok: true });
  await fx(two, () => { window.__fx.user = "someone-else"; });
  assert.deepEqual(await two.login(), { ok: true });
  assert.ok(two.events.some((event) => event.type === "browser_account" && event.data.status === "changed"));
  // Lane 1's page still shows the old account: every read stops before use.
  assert.equal((await one.observe()).code, "ACCOUNT_MISMATCH");
});

test("two lanes on one account and instrument keep exact orders and detail rows", async () => {
  const task = makeTask();
  const one = await ready(await lane(task, 1));
  const two = await ready(await lane(task, 2));
  const first = await one.submit(entry("lane1-r1"));
  const second = await two.submit(entry("lane2-r1"));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.orderId, second.orderId);
  // Second lane fills first; the other lane's rival order is still open with no fill.
  await fx(one, (id) => window.__fx.fill(id, 1), second.orderId);
  const filledTwo = await two.reconcile({ ...entry("lane2-r1"), orderId: second.orderId });
  assert.equal(filledTwo.status, "FILLED");
  assert.equal(filledTwo.filledQuantity, 1);
  assert.match(filledTwo.positionOrderId, /^P-/);
  const stillOpen = await one.reconcile({ ...entry("lane1-r1"), orderId: first.orderId });
  assert.equal(stillOpen.status, "OPEN");
  assert.equal(stillOpen.filledQuantity, 0);
  await fx(one, (id) => window.__fx.fill(id, 1), first.orderId);
  const filledOne = await one.reconcile({ ...entry("lane1-r1"), orderId: first.orderId });
  assert.equal(filledOne.status, "FILLED");
  assert.notEqual(filledOne.positionOrderId, filledTwo.positionOrderId);
  // Lane 1 cannot exit or cancel lane 2's rows.
  const crossExit = await one.submit({ id: "lane1-x", kind: "EXIT", symbol: "DGKZ", symbolName: "测试商品", side: "SELL", price: 99, quantity: 1, positionOrderId: filledTwo.positionOrderId, expires: Date.now() + 60000 });
  assert.equal(crossExit.definitelyNotSubmitted, true);
  const crossCancel = await one.cancel({ id: "lane1-c", kind: "ENTRY", side: "BUY", orderId: second.orderId });
  assert.equal(crossCancel.definitelyNotSubmitted, true);
  // Exact whole-row exit with the dialog price rewritten by the site.
  const exitIntent = { id: "lane1-x2", kind: "EXIT", symbol: "DGKZ", symbolName: "测试商品", side: "SELL", price: 99.5, quantity: 1, positionOrderId: filledOne.positionOrderId, expires: Date.now() + 60000 };
  const exit = await one.submit(exitIntent);
  assert.equal(exit.ok, true);
  assert.equal(exit.positionOrderId, filledOne.positionOrderId);
  assert.equal(await fx(one, () => window.__fx.lastExitPrice), 99.5);
  const pendingExit = await one.reconcile({ ...exitIntent, orderId: exit.orderId });
  assert.equal(pendingExit.status, "OPEN");
  await fx(one, (id) => window.__fx.fill(id, 1), exit.orderId);
  const exited = await one.reconcile({ ...exitIntent, orderId: exit.orderId });
  assert.equal(exited.status, "FILLED");
  assert.equal(exited.remainingQuantity, 0);
  const lane2Rows = (await two.observe()).account.positions.map((item) => item.positionOrderId);
  assert.deepEqual(lane2Rows, [filledTwo.positionOrderId]);
});

test("same price and size on one account: explicit links give each lane its own row and exit", async () => {
  const task = makeTask();
  const one = await ready(await lane(task, 1));
  const two = await ready(await lane(task, 2));
  const first = await one.submit(entry("tie-1"));
  const second = await two.submit(entry("tie-2"));
  await fx(one, ([a, b]) => { window.__fx.fill(b, 1); window.__fx.fill(a, 1); }, [first.orderId, second.orderId]);
  const left = await one.reconcile({ ...entry("tie-1"), orderId: first.orderId });
  const right = await two.reconcile({ ...entry("tie-2"), orderId: second.orderId });
  assert.equal(left.status, "FILLED");
  assert.equal(right.status, "FILLED");
  const rows = await fx(one, () => Object.fromEntries(window.__fx.history.map((item) => [item.id, item.positionId])));
  assert.equal(left.positionOrderId, rows[first.orderId]);
  assert.equal(right.positionOrderId, rows[second.orderId]);
  // Each lane closes only its own row; the other row is refused.
  const exitOf = (id, positionOrderId) => ({ id, kind: "EXIT", symbol: "DGKZ", symbolName: "测试商品", side: "SELL", price: 99, quantity: 1, positionOrderId, expires: Date.now() + 60000 });
  assert.deepEqual(await one.submit(exitOf("tie-x-cross", right.positionOrderId)), { ok: false, code: "POSITION_NOT_OWNED", definitelyNotSubmitted: true });
  const exitOne = await one.submit(exitOf("tie-x1", left.positionOrderId));
  const exitTwo = await two.submit(exitOf("tie-x2", right.positionOrderId));
  assert.equal(exitOne.ok && exitTwo.ok, true);
  await fx(one, ([a, b]) => { window.__fx.fill(a, 1); window.__fx.fill(b, 1); }, [exitOne.orderId, exitTwo.orderId]);
  assert.equal((await one.reconcile({ ...exitOf("tie-x1", left.positionOrderId), orderId: exitOne.orderId })).status, "FILLED");
  assert.equal((await two.reconcile({ ...exitOf("tie-x2", right.positionOrderId), orderId: exitTwo.orderId })).status, "FILLED");
});

test("a fill without an explicit detail link stays unknown instead of guessing rows", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { window.__fx.linkPositions = false; });
  const sent = await instance.submit(entry("nolink"));
  await fx(instance, (id) => window.__fx.fill(id, 1), sent.orderId);
  const state = await instance.reconcile({ ...entry("nolink"), orderId: sent.orderId });
  assert.deepEqual([state.status, state.code, state.positionOrderId], ["UNKNOWN", "POSITION_LINK_MISSING", undefined]);
});

test("partial fill then cancel reports the real fill and the detail row", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const intent = entry("partial", { quantity: 3 });
  const sent = await instance.submit(intent);
  await fx(instance, (id) => window.__fx.fill(id, 1), sent.orderId);
  const partial = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.equal(partial.status, "PARTIAL");
  assert.equal(partial.filledQuantity, 1);
  assert.equal(partial.remainingQuantity, 2);
  assert.deepEqual(await instance.cancel({ ...intent, orderId: sent.orderId }), { ok: true, orderId: sent.orderId });
  const done = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.equal(done.status, "CANCELLED");
  assert.equal(done.filledQuantity, 1);
  assert.equal(done.positionOrderId, partial.positionOrderId);
  assert.equal(await fx(instance, () => window.__fx.cancelAll || 0), 0);
});

test("cancel with zero fill needs the history row; an empty current table alone is not enough", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const intent = entry("zero");
  const sent = await instance.submit(intent);
  await instance.cancel({ ...intent, orderId: sent.orderId });
  const done = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.deepEqual([done.status, done.filledQuantity], ["CANCELLED", 0]);
  // Same evidence minus history: absent from current orders stays unknown.
  const account = { positions: [], tables: [{ kind: "currentOrders", rows: [["委托单号"], ["暂无数据"]], loading: false }] };
  assert.equal(reconcileEvidence({ ...intent, orderId: sent.orderId }, null, account, [], new Map(), "x", 0).status, "UNKNOWN");
});

test("redrawn controls, slow tables, delayed confirm and a native dialog still give one order", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => Object.assign(window.__fx, { tableDelay: 400, confirmDelay: 700, nativeAlert: true }));
  const sent = await instance.submit(entry("slow"));
  assert.equal(sent.ok, true);
  assert.match(sent.orderId, /^O-/);
  assert.ok(await fx(instance, () => window.__fx.redraws) >= 1);
  assert.equal(await fx(instance, () => window.__fx.entries), 1);
  assert.ok(instance.events.some((event) => event.type === "browser_page_event" && event.data.type === "dialog"));
  const source = ego.rounds.map((round) => round.source).join("\n");
  assert.equal(/waitForTimeout\(/.test(source.replace(/Do not use `waitForTimeout\(\)`/g, "")), false);
});

test("unknown submit is reconciled, never resent", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { window.__fx.noResponse = "silent"; });
  const intent = entry("silent");
  const sent = await instance.submit(intent);
  assert.equal(sent.ok, true);
  const again = await instance.submit(intent);
  assert.equal(again.code, "SUBMIT_ALREADY_DISPATCHED");
  assert.equal(again.definitelyNotSubmitted, undefined);
  assert.equal(await fx(instance, () => window.__fx.entries), 1);
  const state = await instance.reconcile(intent);
  assert.equal(state.status, "OPEN");
  assert.equal(state.orderId, sent.orderId);
});

test("an interrupted write round stays unknown and blocks resubmission", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { window.__fx.noResponse = "drop"; });
  ego.hooks.beforeRun = async (op) => { if (op === "entry") ego.hooks.abortNext = true; };
  const controller = new AbortController();
  const intent = entry("aborted");
  const pending = instance.submit(intent, controller.signal);
  // Abort once the write round starts: the click may or may not have happened.
  while (!ego.rounds.some((round) => round.op === "entry")) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending.catch((error) => ({ thrown: error }));
  assert.notEqual(result.definitelyNotSubmitted, true);
  ego.hooks.beforeRun = null;
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  const state = await instance.reconcile(intent);
  assert.equal(state.status, "UNKNOWN");
});

test("invalid or expired intents fail before any click", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  for (const intent of [entry("bad", { quantity: 1.5 }), entry("other", { symbol: "XXXX" }), entry("old", { expires: Date.now() - 1 }), entry("zone", { entryMin: 101, entryMax: 102 })]) {
    const result = await instance.submit(intent);
    assert.equal(result.definitelyNotSubmitted, true, intent.id);
  }
  const rowMismatch = await instance.submit({ id: "exit-missing", kind: "EXIT", symbol: "DGKZ", side: "SELL", price: 99, quantity: 1, positionOrderId: "P-404", expires: Date.now() + 60000 });
  assert.deepEqual(rowMismatch, { ok: false, code: "POSITION_NOT_OWNED", definitelyNotSubmitted: true });
  assert.equal(await fx(instance, () => window.__fx.entries + window.__fx.exits), 0);
});

test("session expiry is reported, then login restores the same space", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => window.__fx.expire());
  const expired = await instance.observe();
  assert.equal(expired.code, "REAUTH_REQUIRED");
  // A login form on screen: nothing is captured at all.
  assert.equal(instance.diagnostics.length, 0);
  assert.ok(instance.events.some((event) => event.type === "browser_diagnose" && event.data.redacted === "LOGIN_FORM"));
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal((await instance.observe()).ok, true);
});

test("a crashed page is rebuilt inside the original task space", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await ego.crash(instance.space);
  const lost = await instance.observe();
  assert.equal(lost.ok, false);
  assert.equal(lost.code, "PAGE_LOST");
  assert.deepEqual(await instance.recover(), { ok: true });
  assert.equal(ego.hasSpace(instance.space), true);
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal((await instance.observe()).ok, true);
  assert.deepEqual(await instance.close(), { ok: true });
  assert.equal(ego.hasSpace(instance.space), false);
});

test("user takeover stops every action", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  ego.setOwnership(instance.space, "agentDelegatedToUser");
  assert.deepEqual(await instance.observe(), { ok: false, code: "EGO_USER_CONTROL", status: "fatal" });
  const write = await instance.submit(entry("user"));
  assert.equal(write.code, "EGO_USER_CONTROL");
  assert.equal(write.definitelyNotSubmitted, true);
  assert.equal((await instance.reconcile(entry("user"))).code, "EGO_USER_CONTROL");
  assert.equal(await fx(instance, () => window.__fx.entries), 0);
});

test("instant fill is attributed during the serialized write", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { window.__fx.fillMode = "instant"; });
  const intent = entry("instant");
  const sent = await instance.submit(intent);
  assert.match(sent.positionOrderId, /^P-/);
  const state = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.equal(state.status, "FILLED");
  assert.equal(state.positionOrderId, sent.positionOrderId);
});

test("a failed write step on the trading page saves an encrypted-ready diagnostic without credentials", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { document.querySelector("#view div").textContent = "XXXX | 其他商品"; });
  const result = await instance.submit(entry("diag"));
  assert.deepEqual([result.code, result.definitelyNotSubmitted], ["PAGE_INSTRUMENT_MISMATCH", true]);
  assert.equal(instance.diagnostics.length, 1);
  assert.ok(instance.diagnostics[0].screenshot.length > 100);
  assert.equal(JSON.stringify(instance.diagnostics).includes("fixture-password"), false);
});

test("ego CLI runner: stdin script, missing binary, timeout and status line", async () => {
  const missing = egoRunner({ command: path.join(directory, "no-such-ego") });
  assert.deepEqual(await missing.run("1", undefined, 1000), { ok: false, code: "EGO_NOT_INSTALLED" });
  await assert.rejects(missing.guide(), /EGO_NOT_INSTALLED/);
  const fake = path.join(directory, "fake-ego.mjs");
  await fs.writeFile(fake, `#!/usr/bin/env node
let input = ""; process.stdin.on("data", c => input += c); process.stdin.on("end", () => {
  if (process.argv.includes("skill")) { console.log("[ego-browser:skill] ego-browser usage guide v9.9.9\\ncreateTaskSpace useTaskSpace listTaskSpaces waitForFunction waitForEvent finish handOff receipt.dialog receipt.popups dismissDialog acceptDialog snapshot user_control\\n[ego-browser:skill] end of guide v9.9.9"); return; }
  if (input.includes("HANG")) { setInterval(() => {}, 1000); return; }
  if (input.includes("USER")) { console.log('[1 "x" user_control: p1 "a"]'); return; }
  console.log(${JSON.stringify(RESULT_MARK)} + JSON.stringify({ ok: true, argv: process.argv.slice(2), bytes: input.length }));
});`, { mode: 0o700 });
  const runner = egoRunner({ command: fake });
  assert.equal((await runner.guide()).version, "9.9.9");
  const ok = await runner.run("secret-in-stdin", undefined, 5000);
  assert.deepEqual(ok, { ok: true, argv: ["nodejs"], bytes: "secret-in-stdin".length });
  const started = Date.now();
  assert.deepEqual(await runner.run("HANG", undefined, 300), { ok: false, code: "STEP_TIMEOUT", interrupted: true });
  assert.ok(Date.now() - started < 4000);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  assert.deepEqual(await runner.run("HANG", controller.signal, 5000), { ok: false, code: "ABORTED", interrupted: true });
  assert.equal((await runner.run("USER", undefined, 5000)).code, "EGO_USER_CONTROL");
  assert.equal(parseEgoOutput(`${RESULT_MARK}{"ok":true}\n[2 "s" ready: p1 "t"]`).result.ok, true);
});

test("generated script is fixed code with JSON-only arguments", () => {
  const script = buildEgoScript("entry", { side: "BUY", note: "\u2028</script>" });
  assert.match(script, /^const OP="entry";$/m);
  assert.equal(script.includes("\u2028"), false);
  assert.equal(buildEgoScript("cancel", {}).replace(/^const (OP|ARGS)=.*$/gm, ""), buildEgoScript("entry", { x: 1 }).replace(/^const (OP|ARGS)=.*$/gm, ""));
});

test("lane 0 exists only read-only: reads work, submit and cancel are refused", async () => {
  const task = makeTask();
  await assert.rejects(createWorkflowBrowser({ task, lane: 0, runner: ego.runner, dataDir: ledgerDir }), /INVALID_ARGUMENT/);
  const reader = await ready(await lane(task, 0, [], { readOnly: true }));
  assert.match(reader.space, /-analysis$/);
  assert.equal((await reader.observe()).ok, true);
  assert.deepEqual(await reader.submit(entry("ro")), { ok: false, code: "READ_ONLY", definitelyNotSubmitted: true });
  assert.deepEqual(await reader.cancel({ ...entry("ro"), orderId: "O-1" }), { ok: false, code: "READ_ONLY", definitelyNotSubmitted: true });
  assert.equal(ego.rounds.some((round) => ["entry", "exit", "cancel"].includes(round.op)), false);
});

test("analyzeWorkflow runs end to end through createWorkflowBrowser and the ego runner, read-only", async (t) => {
  const home = await fs.mkdtemp(path.join(directory, "home-"));
  const root = await fs.mkdtemp(path.join(directory, "root-"));
  const dataDir = await fs.mkdtemp(path.join(directory, "data-"));
  await fs.mkdir(path.join(home, ".claude/skills/ego-browser"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude/skills/ego-browser/SKILL.md"), "---\nname: ego-browser\ndescription: fixture\n---\nBefore any browser task, run:\n\n    ego-browser skill\n");
  const created = [];
  const store = { state: { skills: [] }, async persistTask() {}, appendAgentOutput() {}, addEvent() {}, startAgentRun: () => ({ id: "run-1" }), finishAgentRun() {} };
  const task = makeTask();
  const result = await analyzeWorkflow(task, {
    store, root, home, dataDir, skills: [],
    sample: async () => ({ calls: [], text: JSON.stringify({ action: "WAIT", reason: "fixture" }) }),
    createBrowser: async (input) => { created.push({ lane: input.lane, readOnly: input.readOnly }); return createWorkflowBrowser({ ...input, runner: ego.runner, dataDir: ledgerDir }); },
  });
  assert.equal(result.code, undefined, String(result.code));
  assert.equal(result.plan.action, "WAIT");
  assert.deepEqual(created, [{ lane: 0, readOnly: true }]);
  assert.deepEqual([...new Set(ego.rounds.map((round) => round.op))].sort(), ["close", "login", "observe", "open"]);
  const events = [];
  const walk = async (folder) => { for (const item of await fs.readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, item.name);
    if (item.isDirectory()) await walk(file); else if (item.name.endsWith(".jsonl")) events.push(...(await fs.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line)));
  } };
  await walk(path.join(dataDir, "rollouts"));
  const loaded = events.find((event) => event.type === "ego_skill_loaded");
  assert.ok(loaded, "SKILL.md body loaded on demand");
  assert.equal(JSON.stringify(loaded).includes("ego-browser skill"), false, "only size and digest are recorded");
  assert.equal(JSON.stringify(events).includes("fixture-password"), false);
});

test("ego command resolves the macOS ~/.local/bin install for GUI launches, with PATH and injection first", () => {
  const home = "/Users/someone";
  const installed = new Set([`${home}/.local/bin/ego-browser`, "/opt/tools/ego-browser", "/custom/ego"]);
  const exists = (file) => installed.has(file);
  assert.equal(resolveEgoCommand({ env: { PATH: "/usr/bin:/bin" }, home, platform: "darwin", exists }), `${home}/.local/bin/ego-browser`);
  assert.equal(resolveEgoCommand({ env: { PATH: "/opt/tools:/usr/bin" }, home, platform: "darwin", exists }), "/opt/tools/ego-browser");
  assert.equal(resolveEgoCommand({ env: { PATH: "/usr/bin", AXIOM_EGO_BROWSER: "/custom/ego" }, home, platform: "darwin", exists }), "/custom/ego");
  assert.equal(resolveEgoCommand({ command: "/injected/ego", env: {}, home, platform: "darwin", exists }), "/injected/ego");
  assert.equal(resolveEgoCommand({ env: { PATH: "" }, home, platform: "darwin", exists: () => false }), "ego-browser");
});

test("the guide step loads the discovered SKILL.md before the runtime guide", async () => {
  let loads = 0;
  const skills = new Map([["ego-browser", { name: "ego-browser", load: async () => { loads++; return "run `ego-browser skill` first"; } }]]);
  const instance = await lane(makeTask(), 1, [], { skills });
  assert.deepEqual(await instance.open(), { ok: true });
  assert.deepEqual(await instance.open(), { ok: true });
  assert.equal(loads, 1);
  const types = instance.events.map((event) => event.type);
  assert.ok(types.indexOf("ego_skill_loaded") >= 0 && types.indexOf("ego_skill_loaded") < types.indexOf("ego_guide"));
  const bad = await lane(makeTask(), 2, [], { skills: new Map([["ego-browser", { load: async () => "unrelated" }]]) });
  assert.deepEqual(await bad.open(), { ok: false, code: "EGO_SKILL_INVALID", status: "fatal" });
});

test("an unrelated confirm is dismissed and an opened popup is closed; the order is still exact", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => Object.assign(window.__fx, { nativeConfirm: "是否开启消息推送?", popupOnEntry: true }));
  const sent = await instance.submit(entry("popup"));
  assert.equal(sent.ok, true);
  assert.deepEqual(await fx(instance, () => window.__fx.confirmAnswers), [false]);
  const page = instance.events.filter((event) => event.type === "browser_page_event");
  assert.ok(page.some((event) => event.data.type === "dialog" && event.data.accepted === false));
  assert.ok(page.some((event) => event.data.type === "popup" && event.data.closed === true));
  assert.ok(page.some((event) => event.data.type === "stage" && event.data.stage === "CONFIRM_CLICK"));
  assert.equal(await fx(instance, () => window.__fx.entries), 1);
  assert.equal(ego.context.pages().length, 1, "popup page closed");
});

test("unknown dispatch survives a restart: the persisted baseline finds the order after it reached history", async () => {
  const task = makeTask();
  const instance = await ready(await lane(task, 1));
  await fx(instance, () => { window.__fx.confirmDelay = 0; });
  const controller = new AbortController();
  const intent = entry("restart");
  const pending = instance.submit(intent, controller.signal);
  while (!await fx(instance, () => window.__fx.entries).catch(() => 0)) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const result = await pending.catch((error) => ({ thrown: error }));
  assert.notEqual(result.definitelyNotSubmitted, true);
  const orderId = await fx(instance, () => window.__fx.orders[0].id);
  await fx(instance, (id) => window.__fx.fill(id, 1), orderId);
  // Process restart: no memory, same ledger on disk.
  resetWorkflowBrowserState();
  const again = await ready(await lane(task, 1));
  assert.equal((await again.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  const state = await again.reconcile(intent);
  assert.equal(state.status, "FILLED");
  assert.equal(state.orderId, orderId);
  assert.match(state.positionOrderId, /^P-/);
  const raw = await fs.readdir(path.join(ledgerDir, "agent-browser"));
  const text = await fs.readFile(path.join(ledgerDir, "agent-browser", raw.find((name) => name.endsWith(".enc"))), "utf8");
  assert.equal(text.includes(orderId), false, "ledger is encrypted");
});

test("a dispatched order that never appears stays UNKNOWN however long it is absent", async () => {
  let offset = 0;
  const task = makeTask();
  const instance = await ready(await lane(task, 1, [], { now: () => Date.now() + offset }));
  await fx(instance, () => { window.__fx.noResponse = "drop"; });
  const controller = new AbortController();
  const intent = entry("absent");
  const pending = instance.submit(intent, controller.signal);
  while (!await fx(instance, () => window.__fx.entries).catch(() => 0)) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await pending.catch(() => {});
  assert.deepEqual(Object.values(await instance.reconcile(intent)), ["UNKNOWN", "ORDER_NOT_FOUND"]);
  offset = ABSENT_SETTLE_MS * 3;
  for (let i = 0; i < 2; i++) assert.deepEqual(Object.values(await instance.reconcile(intent)), ["UNKNOWN", "ORDER_ABSENT_UNPROVEN"]);
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  assert.equal(await fx(instance, () => window.__fx.entries), 1);
});

test("partial entry, partial exit, then the entry terminal: ids and quantities stay exact", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const intent = entry("mixed", { quantity: 3 });
  const sent = await instance.submit(intent);
  await fx(instance, (id) => window.__fx.fill(id, 1), sent.orderId);
  const partial = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.deepEqual([partial.status, partial.filledQuantity], ["PARTIAL", 1]);
  const exitIntent = { id: "mixed-x", kind: "EXIT", symbol: "DGKZ", symbolName: "测试商品", side: "SELL", price: 99, quantity: 1, positionOrderId: partial.positionOrderId, expires: Date.now() + 60000 };
  const exit = await instance.submit(exitIntent);
  await fx(instance, (id) => window.__fx.fill(id, 1), exit.orderId);
  assert.equal((await instance.reconcile({ ...exitIntent, orderId: exit.orderId })).status, "FILLED");
  await fx(instance, (id) => window.__fx.fill(id, 1), sent.orderId);
  await instance.cancel({ ...intent, orderId: sent.orderId });
  const done = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.equal(done.status, "CANCELLED");
  assert.equal(done.filledQuantity, 2);
  assert.equal(done.positionOrderIds.length, 2);
  assert.equal(done.positionOrderIds[0], partial.positionOrderId);
});

test("history beyond the page cap still allows writes and covers the baseline", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => {
    const fx = window.__fx;
    for (let i = 0; i < 5; i++) fx.history.push({ id: "H-" + i, side: "BUY", price: 100, quantity: 1, kind: "订立", filled: 0, status: "已撤单", positionId: "" });
    Object.assign(fx, { historyPageSize: 1, fillMode: "instant" });
    localStorage.setItem("fxAccount", JSON.stringify({ ...JSON.parse(localStorage.getItem("fxAccount") || "{}"), history: fx.history }));
  });
  let truncated = 0;
  const run = ego.runner.run.bind(ego.runner);
  ego.runner.run = async (...input) => { const out = await run(...input); truncated += (out.tables || []).filter((table) => table.truncated).length; return out; };
  const intent = entry("deep");
  const sent = await instance.submit(intent);
  ego.runner.run = run;
  assert.ok(truncated >= 1, "pre-read hit the three-page cap");
  assert.equal(sent.ok, true);
  assert.match(sent.orderId, /^O-/);
  assert.match(sent.positionOrderId, /^P-/);
  const state = await instance.reconcile({ ...intent, orderId: sent.orderId });
  assert.equal(state.status, "FILLED");
});

test("a write still held by an abandoned earlier call fails fast instead of queueing behind it", async () => {
  const task = makeTask();
  const one = await ready(await lane(task, 1));
  const two = await ready(await lane(task, 2, [], { lockWaitMs: 150 }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  ego.hooks.beforeRun = async (op) => { if (op === "entry") await gate; };
  const first = one.submit(entry("hold-1"));
  while (!ego.rounds.some((round) => round.op === "entry")) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await two.submit(entry("hold-2")), { ok: false, code: "ACCOUNT_WRITE_BUSY", definitelyNotSubmitted: true });
  ego.hooks.beforeRun = null;
  release();
  assert.equal((await first).ok, true);
});

test("instrument checks: distinct codes never match by name, and every order term is compared", () => {
  assert.equal(matchesInstrument({ symbolName: "DGKZ2 测试商品" }, { symbol: "DGKZ", symbolName: "测试商品" }), false);
  assert.equal(matchesInstrument({ symbolName: "测试商品加强" }, { symbol: "", symbolName: "测试商品" }), false);
  assert.equal(matchesInstrument({ symbolName: "测试商品" }, { symbol: "DGKZ", symbolName: "测试商品" }), true);
  const header = ["委托单号", "商品名称", "买 | 卖", "委托价格", "订立 | 转让", "委托数量", "已成交数量", "未成交数量", "状态", "持仓单号"];
  const account = (row) => ({ positions: [], tables: [{ kind: "currentOrders", rows: [header, row], loading: false }] });
  const intent = { id: "t", kind: "ENTRY", side: "BUY", symbol: "DGKZ", symbolName: "测试商品", price: 100, quantity: 1, orderId: "O-9" };
  for (const row of [
    ["O-9", "DGKZ2 测试商品", "买入", "100", "订立", "1", "0", "1", "已委托", ""],
    ["O-9", "测试商品", "卖出", "100", "订立", "1", "0", "1", "已委托", ""],
    ["O-9", "测试商品", "买入", "101", "订立", "1", "0", "1", "已委托", ""],
    ["O-9", "测试商品", "买入", "100", "订立", "2", "0", "2", "已委托", ""],
  ]) assert.deepEqual(reconcileEvidence(intent, null, account(row), [], new Map(), "me").code, "ORDER_MISMATCH", row.join(","));
  // Another lane's order id with identical terms is never taken.
  const owners = new Map([["O-9", "other"]]);
  assert.equal(reconcileEvidence(intent, null, account(["O-9", "测试商品", "买入", "100", "订立", "1", "0", "1", "已委托", ""]), [], owners, "me").code, "ORDER_CLAIMED_BY_OTHER");
  // No order id and no persisted baseline: nothing is attributed.
  assert.equal(reconcileEvidence({ ...intent, orderId: "" }, null, account(["O-9", "测试商品", "买入", "100", "订立", "1", "0", "1", "已委托", ""]), [], new Map(), "me").code, "ORDER_BASELINE_MISSING");
  // A summary row or a partial page is not history evidence.
  const record = { preOrderIds: [], prePositionIds: [], preHistoryIds: ["H-1"], dispatchedAt: 0 };
  const history = [{ source: "historyOrders", orderId: "O-10", kind: "ENTRY", side: "BUY", symbolName: "测试商品", orderPrice: 100, quantity: 1, filledQuantity: 1, status: "已成交", positionOrderId: "P-1" }];
  assert.equal(reconcileEvidence({ ...intent, orderId: "" }, record, { positions: [], tables: [] }, history, new Map(), "me", { historyLoaded: true, historyCovered: false }).code, "HISTORY_WINDOW_INCOMPLETE");
});

// Opens one filled position for this lane and returns its detail id.
async function holding(instance, id) {
  await fx(instance, () => { window.__fx.fillMode = "instant"; });
  const sent = await instance.submit(entry(id));
  assert.equal((await instance.reconcile({ ...entry(id), orderId: sent.orderId })).status, "FILLED");
  await fx(instance, () => { window.__fx.fillMode = "rest"; });
  return sent.positionOrderId;
}
const exitOf = (id, positionOrderId, extra = {}) => ({ id, kind: "EXIT", symbol: "DGKZ", symbolName: "测试商品", side: "SELL", price: 99, quantity: 1, positionOrderId, expires: Date.now() + 60000, ...extra });
const until = async (check) => { for (let i = 0; i < 200 && !await check(); i++) await new Promise((resolve) => setTimeout(resolve, 25)); };

test("a row transfer click without a dialog stays UNKNOWN; the late order is reconciled, never resent", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const position = await holding(instance, "tx-late");
  await fx(instance, () => { window.__fx.transferMode = "direct-late"; });
  const intent = exitOf("tx-late-x", position);
  const result = await instance.submit(intent);
  assert.equal(result.ok, false);
  assert.notEqual(result.definitelyNotSubmitted, true, result.code);
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  await until(() => fx(instance, () => window.__fx.exits === 1));
  const orderId = await fx(instance, () => window.__fx.orders.find((item) => item.kind === "转让").id);
  await fx(instance, (id) => window.__fx.fill(id, 1), orderId);
  const state = await instance.reconcile(intent);
  assert.deepEqual([state.status, state.orderId], ["FILLED", orderId]);
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  assert.deepEqual(await fx(instance, () => [window.__fx.transferClicks, window.__fx.exits]), [1, 1]);
});

test("a page lost after the transfer click is never reported as not sent", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const position = await holding(instance, "tx-crash");
  await fx(instance, () => { window.__fx.transferMode = "nodialog"; });
  const intent = exitOf("tx-crash-x", position);
  const pending = instance.submit(intent);
  await until(() => fx(instance, () => window.__fx.transferClicks > 0).catch(() => true));
  await ego.crash(instance.space);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.notEqual(result.definitelyNotSubmitted, true, result.code);
  assert.deepEqual(await instance.recover(), { ok: true });
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal((await instance.submit(intent)).code, "SUBMIT_ALREADY_DISPATCHED");
  assert.equal((await instance.reconcile(intent)).status, "UNKNOWN");
  assert.equal(await fx(instance, () => window.__fx.transferClicks), 0, "fresh page: no second click");
});

test("a transfer quantity redrawn before confirmation stops; the cancelled dialog is proven not sent", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const position = await holding(instance, "tx-qty");
  await fx(instance, () => { window.__fx.transferQuantityRedraw = 2; });
  const result = await instance.submit(exitOf("tx-qty-x", position));
  assert.deepEqual([result.code, result.definitelyNotSubmitted], ["TRANSFER_QUANTITY_CHANGED", true]);
  assert.equal(await fx(instance, () => window.__fx.exits), 0);
  assert.equal(await fx(instance, () => document.querySelectorAll(".el-dialog").length), 0);
});

test("a native transfer confirm with another quantity is dismissed, never accepted", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const position = await holding(instance, "tx-native");
  await fx(instance, () => { window.__fx.nativeTransferConfirm = "确认转让 DGKZ 数量 2，是否继续？"; });
  const result = await instance.submit(exitOf("tx-native-x", position));
  assert.equal(result.ok, false);
  assert.notEqual(result.definitelyNotSubmitted, true);
  assert.deepEqual(await fx(instance, () => window.__fx.confirmAnswers), [false]);
  assert.equal(await fx(instance, () => window.__fx.exits), 0);
});

test("an entry confirm whose quantity changed is declined; only a verified close counts as not sent", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { window.__fx.entryConfirmQuantity = 5; });
  const declined = await instance.submit(entry("confirm-qty"));
  assert.deepEqual([declined.code, declined.definitelyNotSubmitted], ["CONFIRM_MISMATCH", true]);
  await fx(instance, () => { window.__fx.stickyCancel = true; });
  const stuck = await instance.submit(entry("confirm-stuck"));
  assert.equal(stuck.ok, false);
  assert.notEqual(stuck.definitelyNotSubmitted, true, "confirm box still open after cancel");
  assert.equal((await instance.submit(entry("confirm-stuck"))).code, "SUBMIT_ALREADY_DISPATCHED");
  assert.equal(await fx(instance, () => window.__fx.entries), 0);
});

test("a rebuilt page on another default product is switched back and the own position exits", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const position = await holding(instance, "board");
  await fx(instance, () => localStorage.setItem("fxDefault", "XXYZ"));
  await ego.crash(instance.space);
  assert.deepEqual(await instance.recover(), { ok: true });
  assert.deepEqual(await instance.login(), { ok: true });
  assert.match(await fx(instance, () => document.querySelector("#product").textContent), /^XXYZ/);
  const market = await instance.observe();
  assert.equal(market.ok, true, market.code);
  assert.deepEqual([market.symbol, market.latest.price, market.orderBook.asks[0].price], ["DGKZ", 100, 101]);
  assert.deepEqual(market.account.positions.map((item) => item.positionOrderId), [position]);
  assert.equal(await fx(instance, () => window.__fx.selections), 1);
  // Already on the product: no second switch.
  assert.equal((await instance.observe()).ok, true);
  assert.equal(await fx(instance, () => window.__fx.selections), 1);
  const intent = exitOf("board-x", position);
  const sent = await instance.submit(intent);
  assert.equal(sent.ok, true, sent.code);
  await fx(instance, (id) => window.__fx.fill(id, 1), sent.orderId);
  assert.equal((await instance.reconcile({ ...intent, orderId: sent.orderId })).status, "FILLED");
});

test("an unavailable or unproven product fails safely and never trades another product", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  await fx(instance, () => { localStorage.setItem("fxDefault", "XXYZ"); localStorage.setItem("fxUnavailable", JSON.stringify(["DGKZ"])); });
  assert.deepEqual(await instance.recover(), { ok: true });
  const unavailable = await instance.observe();
  assert.deepEqual([unavailable.ok, unavailable.code], [false, "PAGE_INSTRUMENT_UNAVAILABLE"]);
  assert.match(await fx(instance, () => document.querySelector("#product").textContent), /^XXYZ/);
  const write = await instance.submit(entry("board-off"));
  assert.equal(write.definitelyNotSubmitted, true);
  // No product evidence on the page: the task symbol never stands in for it.
  await fx(instance, () => { document.querySelector("#product").remove(); document.querySelector(".el-select").remove(); });
  const unproven = await instance.observe();
  assert.deepEqual([unproven.ok, unproven.code], [false, "PAGE_INSTRUMENT_UNVERIFIED"]);
  assert.equal(await fx(instance, () => window.__fx.entries + window.__fx.selections), 0);
  await fx(instance, () => { localStorage.removeItem("fxDefault"); localStorage.removeItem("fxUnavailable"); });
});

test("a live session is reused only for the account this credential verified", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  assert.equal(await fx(instance, () => window.__fx.logins), 1);
  // Same credential, same verified account: hot reuse without the form.
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal(await fx(instance, () => window.__fx.logins), 1);
  // The tab now shows another account: re-verified with the managed credential.
  await fx(instance, () => sessionStorage.setItem("userId", "stranger"));
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal(await fx(instance, () => [window.__fx.logins, sessionStorage.getItem("userId")].join()), "2,synthetic-user");
  assert.equal((await instance.observe()).ok, true);
  const visible = JSON.stringify(instance.events);
  assert.equal(visible.includes("fixture-password") || visible.includes("stranger"), false);
});

test("a first login that meets a stranger's session signs in itself or refuses, never adopts it", async () => {
  const stranger = () => { sessionStorage.setItem("sessionStr", "foreign"); sessionStorage.setItem("userId", "stranger"); location.hash = "#/transcc"; };
  const instance = await lane(makeTask(), 1);
  assert.deepEqual(await instance.open(), { ok: true });
  await fx(instance, stranger);
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal(await fx(instance, () => [window.__fx.logins, sessionStorage.getItem("userId")].join()), "1,synthetic-user");
  // Login page unreachable while the stranger session lives: refuse.
  resetWorkflowBrowserState();
  ledgerDir = await fs.mkdtemp(path.join(directory, "ledger-"));
  const blocked = await lane(makeTask(), 2);
  assert.deepEqual(await blocked.open(), { ok: true });
  await fx(blocked, stranger);
  await fx(blocked, () => { window.__fx.loginRedirect = true; });
  const refused = await blocked.login();
  assert.deepEqual([refused.ok, refused.code], [false, "LOGIN_REVERIFY_UNAVAILABLE"]);
  assert.deepEqual(await blocked.submit(entry("stranger")), { ok: false, code: "ACCOUNT_UNVERIFIED", definitelyNotSubmitted: true });
  assert.equal(await fx(blocked, () => window.__fx.entries), 0);
});

test("a changed managed credential must sign in again before a live session is reused", async () => {
  const instance = await ready(await lane(makeTask(), 1));
  const store = (password) => vault.storeCredential({ username: "fixture", password, ownerUserId: "owner-1", target: { type: "website", url: TARGET, adapterId: "haohan-readonly" } });
  await store("fixture-password-new");
  try {
    const result = await instance.login();
    assert.deepEqual([result.ok, result.code], [false, "LOGIN_REJECTED"]);
    assert.equal(await fx(instance, () => window.__fx.logins), 2);
  } finally { await store("fixture-password"); }
  assert.deepEqual(await instance.login(), { ok: true });
  assert.equal(await fx(instance, () => window.__fx.logins), 3);
  assert.equal(JSON.stringify(instance.events).includes("fixture-password"), false);
});
