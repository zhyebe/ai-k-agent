// Test double for the ego-browser TaskSpace/Page API, backed by Playwright.
// Only the pinned HTTPS fixture host is fulfilled; every other request aborts.
import { parseEgoOutput } from "../../server/agent/ego.mjs";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const FIXTURE_PREFIX = "https://smyw.haohandahan.cn/client/";

function css(selector) {
  const value = String(selector);
  if (value.startsWith("loc=css:")) return value.slice(8);
  return value;
}

export async function createFakeEgo(browser, html) {
  const context = await browser.newContext();
  const blocked = [];
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith(FIXTURE_PREFIX)) return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    blocked.push(url);
    return route.abort();
  });
  const spaces = new Map();
  const rounds = [];
  const events = [];

  function wrapPage(space, label) {
    const entry = () => {
      const item = space.pages.get(label);
      if (!item || item.pw.isClosed()) throw new Error("Target page, context or browser has been closed");
      return item;
    };
    const pw = () => entry().pw;
    return {
      label,
      url: async () => pw().url(),
      title: async () => pw().title(),
      goto: async (url) => { await pw().goto(url, { waitUntil: "load" }); },
      reload: async (options = {}) => { await pw().reload({ timeout: options.timeout, waitUntil: "load" }); },
      evaluate: async (fn, arg) => typeof fn === "string" ? pw().evaluate(fn) : pw().evaluate(fn, arg),
      waitForFunction: async (fn, arg, options = {}) => { await pw().waitForFunction(fn, arg, { timeout: options.timeout, polling: options.polling }); return true; },
      fill: async (selector, value, options = {}) => { await pw().fill(css(selector), String(value), { timeout: options.timeout }); },
      click: async (selector, options = {}) => {
        const item = entry();
        item.dialog = null;
        const dialog = new Promise((resolve) => item.pw.once("dialog", (value) => { item.dialog = value; resolve(value); }));
        const clicked = item.pw.click(css(selector), { timeout: options.timeout });
        const first = await Promise.race([clicked.then(() => null), dialog]);
        if (first) {
          item.pendingClick = clicked.catch(() => {});
          return { dialog: { type: first.type(), message: first.message() }, popups: [] };
        }
        return { popups: [] };
      },
      acceptDialog: async () => { const item = entry(); await item.dialog?.accept(); item.dialog = null; await item.pendingClick; },
      dismissDialog: async () => { const item = entry(); await item.dialog?.dismiss(); item.dialog = null; await item.pendingClick; },
      // Accessibility-like text: visible text plus button input names.
      snapshot: async () => pw().evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('input[type=button], input[type=submit]')].map((node) => node.value)].join("\n")),
      waitForEvent: async (name, options = {}) => {
        const item = entry();
        if (name === "popup") {
          const opened = await item.pw.waitForEvent("popup", { timeout: options.timeout });
          const label = `p${++space.seq}`;
          space.pages.set(label, { pw: opened });
          events.push({ type: "popup", label });
          return { label };
        }
        if (name === "download") {
          const download = await item.pw.waitForEvent("download", { timeout: options.timeout });
          events.push({ type: "download" });
          return { cancel: () => download.cancel(), url: () => download.url() };
        }
        throw new Error("unsupported event " + name);
      },
      screenshot: async ({ path } = {}) => { await pw().screenshot({ path }); return path; },
      close: async () => { await pw().close(); },
    };
  }

  function wrapSpace(space) {
    return {
      name: space.name,
      get ownership() { return space.ownership; },
      page: (label) => wrapPage(space, label),
      tabs: async () => [...space.pages.entries()].filter(([, item]) => !item.pw.isClosed())
        .map(([label, item]) => ({ label, url: item.pw.url(), openedBy: "agent", targetId: label, title: "", active: true })),
      newPage: async () => {
        const label = `p${++space.seq}`;
        space.pages.set(label, { pw: await context.newPage() });
        return wrapPage(space, label);
      },
      finish: async () => {
        for (const item of space.pages.values()) if (!item.pw.isClosed()) await item.pw.close();
        spaces.delete(space.name);
      },
      handOff: async () => { space.ownership = "agentDelegatedToUser"; },
    };
  }

  const api = {
    listTaskSpaces: async () => [...spaces.values()].map((space) => ({ name: space.name, ownership: space.ownership })),
    createTaskSpace: async (name) => {
      if (spaces.has(name)) throw new Error("EGO_TASK_SPACE_NAME_IN_USE");
      const space = { name, ownership: "agent", pages: new Map(), seq: 1 };
      space.pages.set("p1", { pw: await context.newPage() });
      spaces.set(name, space);
      return wrapSpace(space);
    },
    useTaskSpace: async (name) => {
      const space = spaces.get(name);
      if (!space) throw new Error("EGO_TASK_SPACE_NOT_FOUND");
      return wrapSpace(space);
    },
    claimTaskSpace: async (name) => {
      const space = spaces.get(name);
      space.ownership = "agent";
      return wrapSpace(space);
    },
  };

  const hooks = { beforeRun: null };
  // Mirrors the CLI runner contract: same script text, same result marker.
  const runner = {
    kind: "fake",
    guide: async () => ({ version: "fixture" }),
    async run(source, signal, timeoutMs) {
      const op = JSON.parse(source.match(/^const OP=(.*);$/m)[1]);
      rounds.push({ op, source });
      if (hooks.beforeRun) await hooks.beforeRun(op);
      const lines = [];
      const output = { log: (...values) => lines.push(values.join(" ")) };
      const script = new AsyncFunction("createTaskSpace", "useTaskSpace", "listTaskSpaces", "claimTaskSpace", "console", source);
      let timer, onAbort;
      const stop = new Promise((resolve) => {
        timer = setTimeout(() => resolve("STEP_TIMEOUT"), timeoutMs);
        onAbort = () => resolve("ABORTED");
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const done = script(api.createTaskSpace, api.useTaskSpace, api.listTaskSpaces, api.claimTaskSpace, output).then(() => null, () => "EGO_SCRIPT_FAILED");
      const reason = await Promise.race([done, stop]);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (reason) return { ok: false, code: reason, interrupted: true };
      const { result } = parseEgoOutput(lines.join("\n"));
      return result || { ok: false, code: "EGO_NO_RESULT", interrupted: true };
    },
  };

  return {
    runner, rounds, blocked, hooks, context, events,
    page: (name, label) => {
      const space = spaces.get(name);
      const own = [...(space?.pages.values() || [])].filter((item) => !item.pw.isClosed());
      return label ? space.pages.get(label).pw : own.at(-1)?.pw;
    },
    crash: async (name) => { for (const item of spaces.get(name).pages.values()) await item.pw.close(); },
    setOwnership: (name, ownership) => { spaces.get(name).ownership = ownership; },
    hasSpace: (name) => spaces.has(name),
  };
}
