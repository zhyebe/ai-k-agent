import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import WebSocket from "ws";

// A mock workflow controller stands in for server/agent/workflow.mjs so the
// desktop API, persistence and restart recovery are exercised without any
// browser, model or trading site.
const storeUrl = new URL("../server/store.mjs", import.meta.url).href;
const mockWorkflow = `
export const ENTRY_HOLD = Symbol.for("axiom.entryHold");
import fs from "node:fs";
import { persistTask } from ${JSON.stringify(storeUrl)};
const note = (type, task, extra = {}) => fs.appendFileSync(process.env.MOCK_WORKFLOW_LOG, JSON.stringify({ type, taskId: task?.id, ...extra }) + "\\n");
const exposed = lane => Number(lane.position?.quantity) > 0 || Boolean(lane.pendingIntent);
function sync(task) {
  const lanes = task.workflowLanes || [];
  task.monitoringEnabled = lanes.some(lane => lane.running);
  task.stopLocked = !lanes.some(lane => lane.running && !lane.stopRequested);
  task.status = task.monitoringEnabled ? "MONITORING" : "MANUAL_CONTROL";
}
export function hasExposure(task) { return (task.workflowLanes || []).some(exposed); }
export async function startWorkflows(task, options = {}) {
  task.workflowLanes = Array.from({ length: task.concurrency }, (_, index) => ({
    lane: index + 1, roundId: "round-" + (index + 1), phase: index === 0 && task.name.includes("持仓") ? "HOLDING" : "WAIT_ENTRY", running: true, stopRequested: false,
    plan: { action: "BUY", entryMin: 100, entryMax: 101, target: 105, stop: 98, hardStop: 96, ttlSec: 60, expires: Date.now() + 60000, reason: "mock" },
    position: index === 0 && task.name.includes("持仓") ? { side: "BUY", quantity: 2, entryPrice: 100.5, positionOrderId: "P-1" } : null,
    grossPnl: index === 0 ? 1.5 : null, exitRetryCount: index, lastError: index === 1 ? { code: "MOCK_RETRY" } : null,
    pendingIntent: null, privateEvidence: { orderId: "O-" + (index + 1), baseline: { positions: [] } },
  }));
  sync(task);
  await persistTask(task);
  note("start", task, { providerId: options.providerId, userId: options.userId });
  return task;
}
export async function stopWorkflows(task, lane = null) {
  for (const item of task.workflowLanes || []) {
    if (lane !== null && item.lane !== lane) continue;
    item.stopRequested = true;
    if (!exposed(item)) { item.running = false; item.phase = "STOPPED"; }
  }
  sync(task);
  await persistTask(task);
  note("stop", task, { lane });
  return task;
}
export async function resumeWorkflows(task, options = {}) {
  for (const item of task.workflowLanes || []) if (exposed(item)) { item.running = true; item.stopRequested = true; }
  sync(task);
  await persistTask(task);
  note("resume", task, { providerId: options.providerId, trigger: options.trigger });
  return task;
}
export async function analyzeWorkflow(task, options = {}) { note("analyze", task, { providerId: options.providerId }); return { task, run: null, route: "WAIT" }; }
export async function shutdownWorkflows() { note("shutdown", null); }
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
    pid: child.pid, port: message.port, token,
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

test("desktop workflow API manages lanes, guards exposure and resumes only exposed lanes after restart", { timeout: 40000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-api-"));
  const directory = path.join(root, "data");
  const workflowFile = path.join(root, "mock-workflow.mjs");
  const log = path.join(root, "workflow.log");
  await fs.writeFile(workflowFile, mockWorkflow);
  let runtime;
  t.after(async () => { await runtime?.close(); await fs.rm(root, { recursive: true, force: true }); });
  runtime = await start(directory, workflowFile, log);

  const provider = (await runtime.request("/api/providers", { name: "Mock AI", baseUrl: "https://example.invalid/v1", apiKey: "mock-key", model: "mock-model" })).body.provider;
  const site = { targetType: "website", url: "https://smyw.haohandahan.cn/client/#/transcc", username: "mock-user", password: "mock-password" };
  assert.equal((await runtime.request("/api/tasks", { ...site, name: "bad", concurrency: 0 })).status, 400);
  assert.equal((await runtime.request("/api/tasks", { ...site, name: "bad", concurrency: 1.5 })).body.error, "CONCURRENCY_MUST_BE_POSITIVE_INTEGER");
  assert.equal((await runtime.request("/api/tasks", { ...site, name: "bad", concurrency: 21 })).status, 400, "the workflow controller caps lanes at 20");
  const held = await runtime.request("/api/tasks", { ...site, name: "持仓任务", concurrency: 2 });
  assert.equal(held.status, 201);
  assert.equal(held.body.task.decisionSource, "AI");
  assert.equal(held.body.task.mode, "SHADOW");
  assert.equal(held.body.task.concurrency, 2);
  assert.equal(held.body.task.providerSelectionRequired, true);
  assert.deepEqual(held.body.task.workflowLanes, []);
  const flat = (await runtime.request("/api/tasks", { name: "空仓任务" , targetType: "website", url: site.url })).body.task;
  assert.equal(flat.concurrency, 1);
  const taskId = held.body.task.id;

  for (const route of ["auto-decision", "auto-judge", "manual", "pending-action/confirm", "pending-action/cancel"]) {
    assert.equal((await runtime.request(`/api/tasks/${taskId}/${route}`, {})).status, 404, route);
  }
  assert.equal((await runtime.request(`/api/tasks/${taskId}/start`, {})).body.error, "PROVIDER_NOT_READY");
  const started = (await runtime.request(`/api/tasks/${taskId}/start`, { providerId: provider.id })).body.task;
  assert.equal(started.workflowLanes.length, 2);
  assert.ok(started.workflowLanes.every(lane => lane.running && !lane.stopRequested));
  assert.deepEqual(started.workflowLanes[0].position, { side: "BUY", quantity: 2, entryQuantity: 2, exitedQuantity: 0, entryPrice: 100.5, positionOrderId: "P-1" });
  assert.equal(started.workflowLanes[0].plan.target, 105);
  assert.equal(started.workflowLanes[1].exitRetryCount, 1);
  assert.equal(Object.hasOwn(started.workflowLanes[0], "privateEvidence"), false, "private reconciliation evidence stays off the API");
  assert.equal((await runtime.request(`/api/tasks/${flat.id}/start`, { providerId: provider.id })).status, 200);
  assert.equal((await readLog(log)).find(item => item.type === "start" && item.taskId === taskId).providerId, provider.id);

  assert.equal((await runtime.request(`/api/tasks/${taskId}/analyze`, { providerId: provider.id })).body.route, "WAIT");
  assert.equal((await runtime.request(`/api/tasks/${taskId}/stop`, { lane: 0 })).body.error, "LANE_INVALID");
  assert.equal((await runtime.request(`/api/tasks/${taskId}/stop`, { lane: "1" })).body.error, "LANE_INVALID");
  assert.equal((await runtime.request(`/api/tasks/${taskId}/stop`, { lane: 9 })).status, 404);
  const laneTwoStopped = (await runtime.request(`/api/tasks/${taskId}/stop`, { lane: 2 })).body.task;
  assert.equal(laneTwoStopped.workflowLanes[1].running, false);
  assert.equal(laneTwoStopped.workflowLanes[0].running, true, "single-lane stop leaves other lanes alone");
  const allStopped = (await runtime.request(`/api/tasks/${taskId}/stop`, {})).body.task;
  assert.equal(allStopped.workflowLanes[0].running, true, "held position keeps exit management after stop");
  assert.equal(allStopped.workflowLanes[0].stopRequested, true);

  for (const [route, body, method] of [
    [`/api/tasks/${taskId}`, undefined, "DELETE"],
    [`/api/tasks/${taskId}`, { symbol: "OTHER" }, "PATCH"],
    [`/api/tasks/${taskId}/mode`, { mode: "LIVE" }, "POST"],
    [`/api/tasks/${taskId}/market-selection`, { symbol: "OTHER" }, "POST"],
    ["/api/connectors/test", { taskId, username: "other-user", password: "other-password" }, "POST"],
  ]) {
    const response = await runtime.request(route, body, method);
    assert.equal(response.status, 409, `${method} ${route}`);
    // Another account on an exposed task's credential is refused by the vault guard first.
    assert.equal(response.body.error, route === "/api/connectors/test" ? "CREDENTIAL_IN_USE" : "TASK_HAS_EXPOSURE");
  }
  assert.equal((await runtime.request(`/api/tasks/${flat.id}`, { name: "renamed" }, "PATCH")).body.error, "TASK_MUST_BE_STOPPED");
  const flatDelete = await runtime.request(`/api/tasks/${flat.id}`, undefined, "DELETE");
  assert.equal(flatDelete.body.error, "TASK_STOPPING", "running lanes are stopped first, never deleted mid-flight");
  assert.equal((await runtime.request(`/api/tasks/${flat.id}`, undefined, "DELETE")).status, 200, "a fully stopped flat task deletes");
  const exposure = (await runtime.request("/api/runtime/exposure")).body;
  assert.equal(exposure.exposed, true);
  assert.deepEqual(exposure.tasks.map(item => [item.id, item.lanes]), [[taskId, [1]]]);

  await runtime.close();
  assert.ok((await readLog(log)).some(item => item.type === "shutdown"));
  const saved = JSON.parse(await fs.readFile(path.join(directory, "workspace.json"), "utf8"));
  const savedHeld = saved.tasks.find(item => item.id === taskId);
  assert.equal(savedHeld.concurrency, 2);
  assert.equal(savedHeld.workflowLanes[0].privateEvidence.orderId, "O-1", "local snapshot keeps reconciliation evidence");
  // A previous release's interrupted submission must survive migration as unresolved evidence.
  saved.tasks.push({ ...savedHeld, id: "legacy-task", name: "旧任务", decisionSource: "ALGORITHM", autoDecisionEnabled: true, workflowLanes: [], concurrency: undefined,
    monitoringEnabled: true, status: "MONITORING", pendingAction: { id: "old-submit", status: "SUBMITTING", action: "BUY", baselinePositionQty: 0 } });
  // Old releases archived AWAITING_FILL/UNVERIFIED pending actions into unsettledActions.
  const terminalRow = { id: "old-rejected", status: "REJECTED", action: "BUY", message: "旧拒单" };
  saved.tasks.push({ ...savedHeld, id: "legacy-archive", name: "旧归档任务", workflowLanes: [], concurrency: undefined, monitoringEnabled: false, status: "PAUSED",
    pendingAction: null, unsettledActions: [{ id: "old-await", status: "AWAITING_FILL", action: "SELL", entrustedOrderIds: ["E-9"], baselinePositionQty: 1 }, terminalRow] });
  saved.tasks.push({ ...savedHeld, id: "legacy-both", name: "旧混合任务", workflowLanes: [savedHeld.workflowLanes[0]], concurrency: undefined, monitoringEnabled: false, status: "PAUSED",
    pendingAction: { id: "both-submit", status: "SUBMITTING", action: "BUY", baselinePositionQty: 0 },
    unsettledActions: [{ id: "both-unverified", status: "UNVERIFIED", action: "BUY", entrustedOrderIds: ["E-1"] },
      { id: "both-waiting", status: "WAITING", action: "BUY", source: "manual_confirm", entrustedOrderIds: ["E-2"] }, terminalRow] });
  await fs.writeFile(path.join(directory, "workspace.json"), JSON.stringify(saved));
  await fs.rm(log);

  runtime = await start(directory, workflowFile, log);
  const resumed = (await readLog(log)).filter(item => item.type === "resume");
  assert.deepEqual(resumed.map(item => item.taskId), [taskId, "legacy-both"], "only exposed tasks resume");
  assert.equal(resumed[0].trigger, "restart");
  assert.equal(resumed[0].providerId, provider.id, "restart reuses the local provider preference");
  const restored = (await runtime.request("/api/workspace")).body.tasks;
  const heldAfter = restored.find(item => item.id === taskId);
  assert.equal(heldAfter.concurrency, 2);
  assert.equal(heldAfter.workflowLanes[0].running, true);
  assert.equal(heldAfter.workflowLanes[0].stopRequested, true, "restart never re-enables new entries");
  assert.equal(heldAfter.workflowLanes[0].position.quantity, 2);
  assert.equal(restored.some(item => item.id === flat.id), false);
  const legacy = restored.find(item => item.id === "legacy-task");
  assert.equal(legacy.decisionSource, "AI");
  assert.equal(legacy.concurrency, 1);
  assert.equal(legacy.status, "PAUSED");
  assert.equal(legacy.pendingAction.status, "UNVERIFIED");
  assert.equal(legacy.pendingAction.id, "old-submit");
  assert.equal((await runtime.request("/api/tasks/legacy-task/start", { providerId: provider.id })).body.error, "TASK_LEGACY_UNRESOLVED");
  assert.equal((await runtime.request("/api/tasks/legacy-task", undefined, "DELETE")).body.error, "TASK_HAS_EXPOSURE");
  const takenOver = (await runtime.request("/api/tasks/legacy-task/pending-action/takeover", {})).body.task;
  assert.equal(takenOver.pendingAction.status, "TAKEN_OVER");
  assert.equal(takenOver.pendingAction.baselinePositionQty, 0, "takeover keeps the original evidence");
  assert.equal((await runtime.request("/api/tasks/legacy-task", { concurrency: 3 }, "PATCH")).body.task.concurrency, 3);
  assert.equal((await runtime.request("/api/tasks/legacy-task", undefined, "DELETE")).status, 200);

  // Archived-only and pending-plus-archive legacy submissions block every write path.
  const archived = restored.find(item => item.id === "legacy-archive");
  assert.equal(archived.status, "PAUSED");
  assert.match(archived.nextTrigger, /旧版提交结果未知/);
  const both = restored.find(item => item.id === "legacy-both");
  assert.equal(both.pendingAction.status, "UNVERIFIED");
  assert.deepEqual(both.unsettledActions.map(item => [item.id, item.status]), [["both-unverified", "UNVERIFIED"], ["both-waiting", "UNVERIFIED"], ["old-rejected", "REJECTED"]],
    "dispatched archived WAITING migrates to UNVERIFIED, terminal rows stay");
  assert.deepEqual(both.unsettledActions[1].entrustedOrderIds, ["E-2"], "migration keeps dispatch evidence");
  for (const id of ["legacy-archive", "legacy-both"]) {
    assert.equal((await runtime.request(`/api/tasks/${id}/start`, { providerId: provider.id })).body.error, "TASK_LEGACY_UNRESOLVED", id);
    assert.equal((await runtime.request(`/api/tasks/${id}`, undefined, "DELETE")).body.error, "TASK_HAS_EXPOSURE", id);
    assert.equal((await runtime.request(`/api/tasks/${id}`, { name: "x" }, "PATCH")).body.error, "TASK_HAS_EXPOSURE", id);
    assert.equal((await runtime.request(`/api/tasks/${id}/mode`, { mode: "LIVE" })).body.error, "TASK_HAS_EXPOSURE", id);
  }
  const legacyExposure = (await runtime.request("/api/runtime/exposure")).body;
  assert.deepEqual(legacyExposure.tasks.filter(item => item.legacyPending).map(item => item.id).sort(), ["legacy-archive", "legacy-both"]);
  assert.equal(legacyExposure.tasks.find(item => item.id === "legacy-archive").legacyPendingCount, 1);
  assert.equal(legacyExposure.tasks.find(item => item.id === "legacy-both").legacyPendingCount, 3);

  const archivedTaken = (await runtime.request("/api/tasks/legacy-archive/pending-action/takeover", {})).body.task;
  assert.equal(archivedTaken.pendingAction, null);
  assert.deepEqual(archivedTaken.unsettledActions.map(item => [item.id, item.status, item.previousStatus ?? null]), [["old-await", "TAKEN_OVER", "AWAITING_FILL"], ["old-rejected", "REJECTED", null]]);
  assert.deepEqual(archivedTaken.unsettledActions[0].entrustedOrderIds, ["E-9"]);
  assert.deepEqual(archivedTaken.unsettledActions[1], terminalRow, "terminal rows are left untouched");
  const bothLanes = both.workflowLanes;
  const bothTaken = (await runtime.request("/api/tasks/legacy-both/pending-action/takeover", {})).body.task;
  assert.equal(bothTaken.pendingAction.status, "TAKEN_OVER");
  assert.equal(bothTaken.pendingAction.previousStatus, "UNVERIFIED");
  assert.deepEqual(bothTaken.unsettledActions.map(item => item.status), ["TAKEN_OVER", "TAKEN_OVER", "REJECTED"]);
  assert.equal(bothTaken.unsettledActions[1].previousSource, "manual_confirm", "original source stays as evidence");
  assert.deepEqual(bothTaken.workflowLanes, bothLanes, "takeover never touches workflow lanes");
  assert.equal((await runtime.request("/api/tasks/legacy-both", undefined, "DELETE")).body.error, "TASK_HAS_EXPOSURE", "lane exposure still blocks delete");
  await runtime.close();

  runtime = await start(directory, workflowFile, log);
  const again = (await runtime.request("/api/workspace")).body.tasks;
  const archivedAgain = again.find(item => item.id === "legacy-archive");
  assert.equal(archivedAgain.unsettledActions[0].status, "TAKEN_OVER", "takeover persists across restart");
  assert.doesNotMatch(String(archivedAgain.nextTrigger), /旧版提交结果未知/);
  assert.equal(again.find(item => item.id === "legacy-both").unsettledActions[1].status, "TAKEN_OVER");
  assert.equal((await runtime.request("/api/runtime/exposure")).body.tasks.some(item => item.legacyPending), false);
  assert.equal((await runtime.request("/api/tasks/legacy-archive/start", { providerId: provider.id })).status, 200);
});

// The test acts as the desktop client: it parks closeBrowserSession until
// released, and a "fail" release makes the snapshot write fail so the delete
// rolls back. No real browser, account or site is touched.
test("desktop delete marks the task deleting until cleanup finishes and releases it on failure", { timeout: 40000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-agent-delete-"));
  const directory = path.join(root, "data");
  const workflowFile = path.join(root, "mock-workflow.mjs");
  const log = path.join(root, "workflow.log");
  await fs.writeFile(workflowFile, mockWorkflow);
  let runtime;
  t.after(async () => { await runtime?.close(); await fs.rm(root, { recursive: true, force: true }); });
  runtime = await start(directory, workflowFile, log);
  const provider = (await runtime.request("/api/providers", { name: "Mock AI", baseUrl: "https://example.invalid/v1", apiKey: "mock-key", model: "mock-model" })).body.provider;
  const site = { targetType: "website", url: "https://smyw.haohandahan.cn/client/#/transcc", username: "mock-user", password: "mock-password" };
  const desktop = new WebSocket(`ws://127.0.0.1:${runtime.port}/api/desktop-ai?userToken=${runtime.token}`);
  t.after(() => desktop.close());
  await once(desktop, "open");
  desktop.send(JSON.stringify({ type: "runtime.hello", capabilities: ["browser-v1"] }));
  let parked = null;
  desktop.on("message", raw => {
    const message = JSON.parse(String(raw));
    if (message.type !== "browser.call") return;
    if (message.method !== "closeBrowserSession") { desktop.send(JSON.stringify({ type: "browser.result", id: message.id, ok: false, error: "MOCK_UNSUPPORTED" })); return; }
    parked = { id: message.id };
  });
  const waitFor = async predicate => { for (let i = 0; i < 250; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error("MOCK_WAIT_TIMEOUT"); };
  const tmp = path.join(directory, `workspace.json.${runtime.pid}.tmp`);

  for (const outcome of ["fail", "ok"]) {
    const task = (await runtime.request("/api/tasks", { ...site, name: `删除-${outcome}` })).body.task;
    await fs.rm(log, { force: true });
    parked = null;
    const deleting = runtime.request(`/api/tasks/${task.id}`, undefined, "DELETE");
    await waitFor(() => parked);
    for (const [route, body, method] of [
      [`/api/tasks/${task.id}/start`, { providerId: provider.id }, "POST"],
      [`/api/tasks/${task.id}`, { name: "复活" }, "PATCH"],
      [`/api/tasks/${task.id}/mode`, { mode: "LIVE" }, "POST"],
      [`/api/tasks/${task.id}/pending-action/takeover`, {}, "POST"],
      [`/api/tasks/${task.id}`, undefined, "DELETE"],
      ["/api/connectors/test", { taskId: task.id, username: "other-user", password: "other-password" }, "POST"],
    ]) {
      const response = await runtime.request(route, body, method);
      assert.deepEqual([response.status, response.body.error], [409, "TASK_DELETING"], `${outcome} ${method} ${route}`);
    }
    assert.equal((await readLog(log)).some(item => item.type === "start"), false, "no lane starts during delete");
    if (outcome === "fail") await fs.mkdir(tmp);
    desktop.send(JSON.stringify({ type: "browser.result", id: parked.id, ok: true, result: true }));
    const result = await deleting;
    if (outcome === "fail") {
      assert.deepEqual([result.status, result.body.error], [503, "TASK_DELETE_FAILED"]);
      await fs.rm(tmp, { recursive: true, force: true });
      const renamed = await runtime.request(`/api/tasks/${task.id}`, { name: "删除失败后仍可编辑" }, "PATCH");
      assert.equal(renamed.status, 200, "failed delete releases the marker");
      assert.equal((await runtime.request(`/api/tasks/${task.id}/start`, { providerId: provider.id })).status, 200);
      await runtime.request(`/api/tasks/${task.id}/stop`, {});
    } else {
      assert.equal(result.status, 200);
      assert.equal((await runtime.request("/api/workspace")).body.tasks.some(item => item.id === task.id), false);
      assert.equal((await runtime.request(`/api/tasks/${task.id}/start`, { providerId: provider.id })).status, 403, "deleted task cannot be revived");
    }
  }
});
