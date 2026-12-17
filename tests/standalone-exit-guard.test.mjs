import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";

// Drives electron/main.cjs quit/update guards with a stubbed electron module,
// a stubbed update service and a local mock API. Nothing is downloaded,
// installed or traded.
const require = createRequire(import.meta.url);
const events = [];
let dialogResponse = 0;
let dialogs = [];
let summary = { exposed: false, tasks: [] };

const electron = {
  app: {
    isPackaged: true, getVersion: () => "1.0.0", setPath() {}, on() {}, whenReady: () => new Promise(() => {}),
    requestSingleInstanceLock: () => true, quit() {}, exit(code) { events.push(`exit:${code}`); },
  },
  BrowserWindow: class {},
  dialog: {
    async showMessageBox(...args) { const options = args.at(-1); dialogs.push(options); events.push("dialog"); return { response: dialogResponse }; },
    showErrorBox() {},
  },
  ipcMain: { handle() {}, on() {} },
  screen: {},
  shell: {},
};
let installerFile = "";
let installerError = null;
const updateService = {
  async checkForUpdates() { return { available: true, asset: { name: "next" }, latestVersion: "1.0.1" }; },
  async downloadInstaller() { events.push("download"); await fs.writeFile(installerFile, "installer"); return installerFile; },
  async openInstaller(file) {
    events.push(`open:${path.basename(file)}`);
    if (installerError) throw installerError;
  },
};
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "electron") return electron;
  if (request === "./update-service.cjs") return updateService;
  if (request === "./ai-runtime.cjs") return { bindIpc() {}, async disconnect() { events.push("disconnect"); } };
  return originalLoad.call(this, request, parent, isMain);
};
process.env.AXIOM_MAIN_TEST = "1";
const main = require("../electron/main.cjs");
Module._load = originalLoad;

const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    if (request.url === "/api/runtime/entry-hold" && request.method === "POST") {
      const { hold } = JSON.parse(body);
      events.push(`hold:${hold}`);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...summary, entryHold: hold }));
      return;
    }
    response.writeHead(404).end("{}");
  });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-exit-guard-"));
installerFile = path.join(directory, "Axiom-next.dmg");
test.after(async () => { server.close(); await fs.rm(directory, { recursive: true, force: true }); });

const exposed = { exposed: true, tasks: [{ id: "t1", name: "持仓任务", lanes: [1] }] };
function reset(next, response = 0) { events.length = 0; dialogs = []; summary = next; dialogResponse = response; }

test("quit with exposure: entries are held before asking; cancel releases the hold", async () => {
  main.setRuntimeForTest({ baseUrl });
  reset(exposed, 0);
  assert.equal(await main.confirmLeavingExposure("quit"), false);
  assert.deepEqual(events, ["hold:true", "dialog", "hold:false"]);
  assert.match(dialogs[0].detail, /持仓任务（第 1 条）/);
});

test("quit with exposure: confirming keeps entries held until the API stops", async () => {
  main.setRuntimeForTest({ baseUrl });
  reset(exposed, 1);
  assert.equal(await main.confirmLeavingExposure("quit"), true);
  assert.deepEqual(events, ["hold:true", "dialog"]);
});

test("quit without exposure does not prompt, and an unreachable API is treated as exposed", async () => {
  main.setRuntimeForTest({ baseUrl });
  reset({ exposed: false, tasks: [] }, 0);
  assert.equal(await main.confirmLeavingExposure("quit"), true);
  assert.deepEqual(events, ["hold:true"]);
  main.setRuntimeForTest({ baseUrl: "http://127.0.0.1:1" });
  reset(exposed, 0);
  assert.equal(await main.confirmLeavingExposure("quit"), false);
  assert.match(dialogs[0].message, /无法确认/);
});

const updateTest = { skip: !["darwin", "win32"].includes(process.platform) };

test("update downloads first, then asks with the latest exposure; cancel keeps managing", updateTest, async () => {
  main.setRuntimeForTest({ baseUrl, asset: { name: "next" } });
  reset(exposed, 0);
  const cancelled = await main.installDownloadedUpdate();
  assert.deepEqual(events, ["download", "hold:true", "dialog", "hold:false"], "prompt follows the download, never before it");
  assert.equal(cancelled.status, "downloaded");
  assert.deepEqual(main.runtimeStateForTest(), { runtimeReady: true, stoppingApi: false, quittingForUpdate: false, installingUpdate: false, updateStatus: "downloaded" });
});

test("installer launch failure keeps the engine, AI runtime and management running", updateTest, async () => {
  main.setRuntimeForTest({ baseUrl, asset: { name: "next" }, installerPath: installerFile });
  reset(exposed, 1);
  installerError = new Error("无法打开安装包");
  try {
    const state = await main.installDownloadedUpdate();
    assert.deepEqual(events, ["hold:true", "dialog", "open:Axiom-next.dmg", "hold:false"], "API is never stopped before the installer launches; the hold is released");
    assert.equal(state.status, "downloaded");
    assert.equal(state.error, "无法打开安装包");
    assert.deepEqual(main.runtimeStateForTest(), { runtimeReady: true, stoppingApi: false, quittingForUpdate: false, installingUpdate: false, updateStatus: "downloaded" });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.ok(!events.includes("exit:0"));
    // Quit guard still works afterwards: a later prompt holds and releases again.
    reset(exposed, 0);
    assert.equal(await main.confirmLeavingExposure("quit"), false);
    assert.deepEqual(events, ["hold:true", "dialog", "hold:false"]);
  } finally {
    installerError = null;
  }
});

test("confirmed update launches the installer before stopping the engine, then exits", updateTest, async () => {
  main.setRuntimeForTest({ baseUrl, asset: { name: "next" }, installerPath: installerFile });
  reset(exposed, 1);
  await main.installDownloadedUpdate();
  assert.deepEqual(events, ["hold:true", "dialog", "open:Axiom-next.dmg", "disconnect"], "installer opens with entries still held, before shutdown");
  assert.equal(main.runtimeStateForTest().quittingForUpdate, true);
  assert.equal(main.runtimeStateForTest().stoppingApi, true);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.ok(events.includes("exit:0"));
});

test("concurrent quit prompts share one dialog and one answer", async () => {
  main.setRuntimeForTest({ baseUrl });
  reset(exposed, 0);
  const [first, second] = await Promise.all([main.confirmLeavingExposure("quit"), main.confirmLeavingExposure("quit")]);
  assert.deepEqual([first, second], [false, false]);
  assert.deepEqual(events, ["hold:true", "dialog", "hold:false"]);
});
