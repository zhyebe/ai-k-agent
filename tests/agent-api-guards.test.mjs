import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// Mock controller with the workflow's real lane shape: position.quantity is the
// entry fill, exitFilled the cumulative exit, intents carry their own status.
// No browser, model, real account or site order is touched.
const storeUrl = new URL("../server/store.mjs", import.meta.url).href;
const mockWorkflow = `
import fs from "node:fs";
import { persistTask } from ${JSON.stringify(storeUrl)};
const note = (type, task, extra = {}) => fs.appendFileSync(process.env.MOCK_WORKFLOW_LOG, JSON.stringify({ type, taskId: task?.id, ...extra }) + "\\n");
const terminal = new Set(["CANCELLED", "REJECTED", "FILLED", "NOT_SUBMITTED"]);
const pending = intent => Boolean(intent && !terminal.has(intent.status));
const exposed = row => Boolean((row.position && row.position.quantity - (row.exitFilled || 0) > 0) || pending(row.entryIntent) || pending(row.exitIntent));
const snap = task => (task.workflowLanes || []).map(row => ({ lane: row.lane, phase: row.phase, plan: row.plan ?? null, mode: row.mode ?? null,
  entryIntent: row.entryIntent ?? null, stopRequested: row.stopRequested, grossPnl: row.grossPnl ?? null }));
function sync(task) {
  const lanes = task.workflowLanes || [];
  task.monitoringEnabled = lanes.some(row => row.running);
  task.status = task.monitoringEnabled ? "MONITORING" : "READY";
}
// Entry-hold contract (see server/index.mjs ENTRY_HOLD): the controller
// exports the shared symbol and reads task[ENTRY_HOLD] at its entry gates
// while lanes keep running, so the API never stops or restarts lanes for a
// quit prompt. hasExposure logs the flag each time the API reads exposure.
export const ENTRY_HOLD = Symbol.for("axiom.entryHold");
const gates = new Map();
export function hasExposure(task) {
  const held = task?.[ENTRY_HOLD] === true;
  if (task?.id && gates.get(task.id) !== held) { gates.set(task.id, held); note("gate", task, { held }); }
  return (task?.workflowLanes || []).some(exposed);
}
const runtimes = new Set();
export function laneRuntime(task, lane) { return runtimes.has(task.id + ":" + lane) ? {} : null; }
export async function startWorkflows(task, options = {}) {
  note("start", task, { trigger: options.trigger, lanes: snap(task) });
  task.workflowLanes = Array.isArray(task.workflowLanes) ? task.workflowLanes : [];
  for (let lane = 1; lane <= task.concurrency; lane++) {
    let row = task.workflowLanes.find(item => item.lane === lane);
    if (!row) { row = { lane, grossPnl: 0 }; task.workflowLanes.push(row); }
    if (runtimes.has(task.id + ":" + lane)) continue;
    runtimes.add(task.id + ":" + lane);
    Object.assign(row, { running: true, stopRequested: false, roundId: "r" + lane, mode: task.mode,
      phase: ["IDLE", "STOPPED", undefined].includes(row.phase) ? "WAIT_ENTRY" : row.phase,
      plan: { action: "BUY", entryMin: 100, entryMax: 101, target: 105, stop: 98, hardStop: 96, ttlSec: 60, expires: Date.now() + 60000, reason: "mock" } });
    if (lane === 1 && task.name.includes("持仓") && !row.position) Object.assign(row, { phase: "EXIT_PENDING",
      position: { side: "BUY", quantity: 2, entryPrice: 100.5, positionOrderId: "P-1" }, exitFilled: 1,
      exitIntent: { id: "x1", kind: "EXIT", status: "OPEN", side: "SELL", price: 103, quantity: 1, filledQuantity: 0, baseline: { secret: true } } });
  }
  task.workflowLanes.sort((a, b) => a.lane - b.lane);
  sync(task);
  await persistTask(task);
  return task;
}
export async function stopWorkflows(task, lane = null) {
  for (const row of task.workflowLanes || []) {
    if (lane !== null && row.lane !== lane) continue;
    row.stopRequested = true;
    if (!exposed(row)) { row.running = false; row.phase = "STOPPED"; runtimes.delete(task.id + ":" + row.lane); }
  }
  sync(task);
  await persistTask(task);
  note("stop", task, { lane });
  return task;
}
export async function resumeWorkflows(task, options = {}) {
  note("resume", task, { trigger: options.trigger, lanes: snap(task) });
  for (const row of task.workflowLanes || []) if (exposed(row)) { runtimes.add(task.id + ":" + row.lane); Object.assign(row, { running: true, exitOnly: true }); }
  sync(task);
  await persistTask(task);
  return task;
}
export async function analyzeWorkflow(task) {
  return { task, run: null, route: "AGENT_ANALYSIS", plan: { action: "SELL", entryMin: 99, entryMax: 99, target: 95, stop: 101, reason: "mock" } };
}
export async function shutdownWorkflows() {
  note("shutdown", null);
}
`;

async function start(directory, workflowFile, log) {
  const token = crypto.randomBytes(32).toString("hex");
  const session = JSON.stringify({ opensAt: new Date(Date.now() - 3600_000).toISOString(), closesAt: new Date(Date.now() + 86400_000).toISOString() });
  const env = { ...process.env, AXIOM_STANDALONE: "1", AXIOM_LOCAL_TOKEN: token, AXIOM_DATA_DIR: directory, PORT: "0",
    AXIOM_STANDALONE_TEST_WORKFLOW: workflowFile, MOCK_WORKFLOW_LOG: log, AXIOM_TRADING_SESSION: session };
  delete env.AXIOM_DESKTOP;
  const child = spawn(process.execPath, ["server/index.mjs"], { env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  let timer;
  const message = await new Promise((resolve, reject) => {
    timer = setTimeout(() => { child.kill(); reject(new Error(`LOCAL_START_TIMEOUT ${errors}`)); }, 15000);
    child.once("message", resolve);
    child.once("exit", code => reject(new Error(`LOCAL_START_FAILED ${code} ${errors}`)));
  }).finally(() => clearTimeout(timer));
  const base = `http://127.0.0.1:${message.port}`;
  return {
    async request(route, body, method = body === undefined ? "GET" : "POST") {
      const response = await fetch(`${base}${route}`, { method, headers: { "x-user-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    },
    async close() {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.send({ type: "shutdown" });
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      const [code] = await exited.finally(() => clearTimeout(kill));
      assert.equal(code, 0, errors);
    },
  };
}

const readLog = async file => (await fs.readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
const site = "https://smyw.haohandahan.cn/client/#/transcc";
// Unreviewed targets never open a browser, so connector checks stay local.
const unreviewed = "https://unreviewed.example.invalid/trade";

test("exposed or running tasks keep their target and trading account", { timeout: 40000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-guards-"));
  const workflowFile = path.join(root, "mock-workflow.mjs");
  const log = path.join(root, "workflow.log");
  await fs.writeFile(workflowFile, mockWorkflow);
  let runtime;
  t.after(async () => { await runtime?.close(); await fs.rm(root, { recursive: true, force: true }); });
  const directory = path.join(root, "data");
  runtime = await start(directory, workflowFile, log);
  const provider = (await runtime.request("/api/providers", { name: "Mock AI", baseUrl: "https://example.invalid/v1", apiKey: "mock-key", model: "mock-model" })).body.provider;

  const held = (await runtime.request("/api/tasks", { name: "持仓任务", targetType: "website", url: site, username: "mock-user", password: "mock-password", concurrency: 2 })).body.task;
  const label = held.target.accountLabel;
  assert.equal(held.target.credentialStatus, "已托管");
  const started = (await runtime.request(`/api/tasks/${held.id}/start`, { providerId: provider.id })).body.task;
  const lane = started.workflowLanes[0];
  assert.deepEqual(lane.position, { side: "BUY", quantity: 1, entryQuantity: 2, exitedQuantity: 1, entryPrice: 100.5, positionOrderId: "P-1" }, "partial exit leaves 1 of 2 held");
  assert.deepEqual(lane.pending, { entry: null, exit: { kind: "EXIT", status: "OPEN", side: "SELL", price: 103, quantity: 1, filledQuantity: 0 } });
  assert.equal(Object.hasOwn(lane.pending.exit, "baseline"), false, "intent evidence stays private");
  assert.equal(started.workflowLanes[1].position, null);

  const exposure = (await runtime.request("/api/runtime/exposure")).body;
  assert.deepEqual(exposure.tasks.map(item => [item.id, item.lanes]), [[held.id, [1]]], "only lanes with real exposure are listed");
  assert.equal(exposure.tasks[0].details[0].remainingQuantity, 1);
  assert.equal(exposure.tasks[0].details[0].pending.exit.status, "OPEN");

  // Another workflow cannot repoint the shared credential to a different account.
  const otherAccount = await runtime.request("/api/tasks", { name: "同站点", targetType: "website", url: site, username: "other-user", password: "other-password" });
  assert.equal(otherAccount.status, 409);
  assert.equal(otherAccount.body.error, "CREDENTIAL_IN_USE");
  const probe = await runtime.request("/api/connectors/test", { connectorId: held.target.connectorId, username: "other-user", password: "other-password" });
  assert.equal(probe.status, 409, "task-less connector test cannot overwrite either");
  assert.equal(probe.body.error, "CREDENTIAL_IN_USE");
  const sameAccount = await runtime.request("/api/tasks", { name: "同账号", targetType: "website", url: site, username: "mock-user", password: "mock-password-2" });
  assert.equal(sameAccount.status, 201, "same account may be reused");
  assert.equal(sameAccount.body.task.target.accountLabel, label);

  // Discover/test cannot retarget an exposed task; rediscovering the same target is a no-op.
  const retarget = await runtime.request("/api/connectors/discover", { taskId: held.id, type: "website", url: unreviewed });
  assert.equal(retarget.status, 409);
  assert.equal(retarget.body.error, "TASK_HAS_EXPOSURE");
  assert.equal((await runtime.request("/api/connectors/discover", { taskId: held.id, type: "website", url: site })).status, 200);
  assert.equal((await runtime.request("/api/connectors/test", { taskId: held.id, type: "website", url: unreviewed })).body.error, "TASK_HAS_EXPOSURE");
  const intact = (await runtime.request("/api/workspace")).body.tasks.find(item => item.id === held.id);
  assert.equal(intact.target.accountLabel, label);
  assert.equal(intact.target.connectorId, held.target.connectorId);

  // A running flat task is protected the same way.
  const flat = (await runtime.request("/api/tasks", { name: "空仓运行", targetType: "website", url: unreviewed, username: "flat-user", password: "flat-password" })).body.task;
  await runtime.request(`/api/tasks/${flat.id}/start`, { providerId: provider.id });
  assert.equal((await runtime.request("/api/connectors/test", { taskId: flat.id, type: "website", url: site })).body.error, "TASK_MUST_BE_STOPPED");
  assert.equal((await runtime.request("/api/connectors/test", { connectorId: flat.target.connectorId, username: "someone-else", password: "x" })).body.error, "CREDENTIAL_IN_USE");
  const sameFlat = await runtime.request("/api/connectors/test", { taskId: flat.id, type: "website", url: unreviewed, username: "flat-user", password: "flat-password" });
  assert.equal(sameFlat.status, 200, "rechecking a running task with its own account is allowed");
  await runtime.request(`/api/tasks/${flat.id}/stop`, {});
  const changed = await runtime.request("/api/connectors/test", { taskId: flat.id, type: "website", url: unreviewed, username: "someone-else", password: "x" });
  assert.equal(changed.status, 200, "a stopped flat task may switch account");
  await runtime.close();
  // Credential references live only in the local snapshot.
  const saved = JSON.parse(await fs.readFile(path.join(directory, "workspace.json"), "utf8"));
  const refOf = id => saved.tasks.find(item => item.id === id).target.credentialRef;
  assert.ok(refOf(held.id));
  assert.equal(refOf(sameAccount.body.task.id), refOf(held.id), "same account reuses the protected reference");
});

test("restart and new start begin flat lanes from a fresh cycle; exposure stays for resume", { timeout: 40000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-reset-"));
  const directory = path.join(root, "data");
  const workflowFile = path.join(root, "mock-workflow.mjs");
  const log = path.join(root, "workflow.log");
  await fs.writeFile(workflowFile, mockWorkflow);
  let runtime;
  t.after(async () => { await runtime?.close(); await fs.rm(root, { recursive: true, force: true }); });
  runtime = await start(directory, workflowFile, log);
  const provider = (await runtime.request("/api/providers", { name: "Mock AI", baseUrl: "https://example.invalid/v1", apiKey: "mock-key", model: "mock-model" })).body.provider;
  const held = (await runtime.request("/api/tasks", { name: "持仓任务", targetType: "website", url: unreviewed, concurrency: 2 })).body.task;
  const stale = (await runtime.request("/api/tasks", { name: "崩溃空仓", targetType: "website", url: unreviewed })).body.task;
  await runtime.close();

  const file = path.join(directory, "workspace.json");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  const stalePlan = { action: "BUY", entryMin: 1, entryMax: 2, target: 3, stop: 0, expires: Date.now() + 600000 };
  const savedHeld = saved.tasks.find(item => item.id === held.id);
  savedHeld.workflowLanes = [
    { lane: 1, phase: "HOLDING", running: true, mode: "LIVE", plan: stalePlan, position: { side: "BUY", quantity: 2, entryPrice: 1.5 }, exitFilled: 0, grossPnl: 0 },
    { lane: 2, phase: "WAIT_ENTRY", running: true, mode: "LIVE", plan: stalePlan, entryIntent: { status: "CANCELLED" }, grossPnl: 4, round: 3, recent: [{ pnl: 4 }] },
  ];
  const savedStale = saved.tasks.find(item => item.id === stale.id);
  savedStale.mode = "SHADOW";
  savedStale.concurrency = 1;
  savedStale.workflowLanes = [
    { lane: 1, phase: "PREDICT_ENTRY", running: true, mode: "LIVE", plan: stalePlan, entryIntent: { status: "REJECTED" }, grossPnl: 3, round: 5 },
    { lane: 2, phase: "READ", running: true, mode: "LIVE", plan: stalePlan, grossPnl: 2 },
  ];
  await fs.writeFile(file, JSON.stringify(saved));
  await fs.rm(log, { force: true });

  runtime = await start(directory, workflowFile, log);
  const resumed = (await readLog(log)).filter(item => item.type === "resume");
  assert.deepEqual(resumed.map(item => item.taskId), [held.id]);
  const [exposedLane, flatLane] = resumed[0].lanes;
  assert.equal(exposedLane.phase, "HOLDING", "exposed lane keeps its checkpoint");
  assert.equal(exposedLane.mode, "LIVE");
  assert.deepEqual([flatLane.phase, flatLane.plan, flatLane.mode, flatLane.entryIntent, flatLane.grossPnl], ["IDLE", null, null, null, 4], "flat lane next to a position is reset, PnL kept");
  const tasks = (await runtime.request("/api/workspace")).body.tasks;
  const staleAfter = tasks.find(item => item.id === stale.id);
  assert.equal(staleAfter.workflowLanes.length, 1, "lanes above the concurrency retire");
  assert.deepEqual([staleAfter.workflowLanes[0].phase, staleAfter.workflowLanes[0].plan, staleAfter.workflowLanes[0].running], ["IDLE", null, false]);
  assert.equal(staleAfter.workflowLanes[0].grossPnl, 3);
  assert.equal(staleAfter.retiredGrossPnl, 2, "retired lane PnL stays on the task");
  assert.equal(staleAfter.status, "PAUSED");

  // New start sees only fresh flat lanes.
  await runtime.request(`/api/tasks/${stale.id}/start`, { providerId: provider.id });
  const startLog = (await readLog(log)).find(item => item.type === "start" && item.taskId === stale.id);
  assert.deepEqual(startLog.lanes.map(item => [item.lane, item.phase, item.mode, item.plan]), [[1, "IDLE", null, null]]);
  await runtime.request(`/api/tasks/${stale.id}/stop`, {});
  assert.equal((await runtime.request(`/api/tasks/${stale.id}`, undefined, "DELETE")).status, 200);
});

async function holdFixture(t, source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-hold-"));
  const workflowFile = path.join(root, "mock-workflow.mjs");
  const log = path.join(root, "workflow.log");
  await fs.writeFile(workflowFile, source);
  const runtime = await start(path.join(root, "data"), workflowFile, log);
  t.after(async () => { await runtime.close(); await fs.rm(root, { recursive: true, force: true }); });
  const provider = (await runtime.request("/api/providers", { name: "Mock AI", baseUrl: "https://example.invalid/v1", apiKey: "mock-key", model: "mock-model" })).body.provider;
  const held = (await runtime.request("/api/tasks", { name: "持仓任务", targetType: "website", url: unreviewed })).body.task;
  const flat = (await runtime.request("/api/tasks", { name: "空仓", targetType: "website", url: unreviewed, concurrency: 2 })).body.task;
  const idle = (await runtime.request("/api/tasks", { name: "未运行", targetType: "website", url: unreviewed })).body.task;
  await runtime.request(`/api/tasks/${held.id}/start`, { providerId: provider.id });
  await runtime.request(`/api/tasks/${flat.id}/start`, { providerId: provider.id });
  await runtime.request(`/api/tasks/${flat.id}/stop`, { lane: 2 });
  const lanes = async id => (await runtime.request("/api/workspace")).body.tasks.find(item => item.id === id).workflowLanes;
  const after = async mark => (await readLog(log)).slice(mark);
  return { runtime, provider, held, flat, idle, lanes, after, mark: async () => (await readLog(log)).length };
}

test("quit/update entry hold: flag only, lanes keep running, stops during the hold persist, start is refused", { timeout: 40000 }, async t => {
  const { runtime, provider, held, flat, idle, lanes, after, mark } = await holdFixture(t, mockWorkflow);
  const before = await mark();
  const hold = await runtime.request("/api/runtime/entry-hold", { hold: true });
  assert.deepEqual(hold.body.tasks.map(item => [item.id, item.lanes]), [[held.id, [1]]]);
  let log = await after(before);
  assert.ok([held.id, flat.id, idle.id].every(id => log.some(item => item.type === "gate" && item.taskId === id && item.held === true)), "flag set before exposure is read");
  assert.equal(log.filter(item => item.type === "stop" || item.type === "start").length, 0, "hold neither stops nor restarts lanes");
  assert.deepEqual((await lanes(flat.id)).map(row => [row.lane, row.running, row.stopRequested]), [[1, true, false], [2, false, true]]);
  assert.equal((await runtime.request(`/api/tasks/${idle.id}/start`, { providerId: provider.id })).status, 409);
  const workspace = JSON.stringify((await runtime.request("/api/workspace")).body);
  assert.doesNotMatch(workspace, /axiom\.entryHold/, "flag stays private");

  // User stops lane 1 during the prompt, then cancels: lane 1 stays stopped.
  await runtime.request(`/api/tasks/${flat.id}/stop`, { lane: 1 });
  const mid = await mark();
  await runtime.request("/api/runtime/entry-hold", { hold: false });
  log = await after(mid);
  assert.ok([held.id, flat.id, idle.id].every(id => log.some(item => item.type === "gate" && item.taskId === id && item.held === false)), "cancel clears the flag");
  assert.equal(log.filter(item => item.type === "stop" || item.type === "start").length, 0, "cancel only clears the flag");
  assert.deepEqual((await lanes(flat.id)).map(row => [row.lane, row.running, row.stopRequested]), [[1, false, true], [2, false, true]]);
  const heldLane = (await lanes(held.id))[0];
  assert.deepEqual([heldLane.running, heldLane.stopRequested], [true, false]);
  const analysis = (await runtime.request(`/api/tasks/${held.id}/analyze`, { providerId: provider.id })).body;
  assert.deepEqual([analysis.route, analysis.plan.action], ["AGENT_ANALYSIS", "SELL"]);
});


test("a workflow controller without the entry-hold contract is refused at startup", { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-legacy-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workflowFile = path.join(root, "legacy-workflow.mjs");
  await fs.writeFile(workflowFile, mockWorkflow.replace('export const ENTRY_HOLD = Symbol.for("axiom.entryHold");', 'const ENTRY_HOLD = Symbol.for("axiom.entryHold");'));
  await assert.rejects(start(path.join(root, "data"), workflowFile, path.join(root, "workflow.log")), /WORKFLOW_ENTRY_HOLD_UNSUPPORTED/);
});
