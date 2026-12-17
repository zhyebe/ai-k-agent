import { hqChartInPage, tablesInPage } from "../browser.mjs";
import { RESULT_MARK } from "./ego.mjs";

// Injected into the trading page. Every lookup is re-run against the live DOM
// and returns a fresh data-axiom-ref, so a Vue redraw only costs a re-query.
export function axiomPageLib() {
  const VERSION = 5;
  if (window.__axiomB && window.__axiomB.v === VERSION) return true;
  const compact = (value) => String(value ?? "").replace(/[\s:：|｜]/g, "");
  const visible = (node) => {
    if (!node || !node.isConnected) return false;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  let sequence = 0;
  const tag = (node) => {
    const id = Math.random().toString(36).slice(2, 8) + (++sequence).toString(36);
    node.setAttribute("data-axiom-ref", id);
    return id;
  };
  const byRef = (id) => id ? document.querySelector(`[data-axiom-ref="${String(id).replace(/[^a-z0-9]/gi, "")}"]`) : null;
  const SEMANTIC = "button, input[type=button], input[type=submit], [role=button], [role=tab], a, .el-button, .el-tabs__item, .el-radio-button__inner, .trade_btn, .tab_btn, .header_l_item, .head_l_btns, .spotS";
  const label = (node) => compact(node.value || node.getAttribute("aria-label") || node.textContent);
  const disabled = (node) => node.matches(":disabled") || Boolean(node.closest('[aria-disabled="true"], .is-disabled'));
  const FIXED = ".el-table__fixed, .el-table__fixed-right, .el-table__footer-wrapper";
  const textOf = (node) => String(node?.innerText ?? node?.textContent ?? "").replace(/\s+/g, " ").trim();

  function control(labels, scopeId = "") {
    const scope = scopeId ? byRef(scopeId) : document;
    if (!scope) return null;
    const wanted = labels.map(compact);
    const nodes = [...scope.querySelectorAll(`${SEMANTIC}, span, div, li, p`)].filter(visible);
    const exact = nodes.filter((node) => wanted.includes(label(node)));
    // Generic wrappers aggregate child labels. Only a semantic control or an exact leaf is clickable.
    const node = exact.find((item) => item.matches(SEMANTIC)) || exact.find((item) => !exact.some((child) => child !== item && item.contains(child)));
    if (!node) return null;
    return { id: tag(node), label: label(node), disabled: disabled(node),
      active: node.matches(".s, .is-active, .active, [aria-selected=true]") };
  }
  function press(id) {
    const node = byRef(id);
    if (!visible(node) || disabled(node)) return false;
    node.click();
    return true;
  }
  const editable = (input) => visible(input) && !/checkbox|radio|hidden|button|submit/.test(input.type) && !input.disabled && !input.readOnly;
  function field(labels, scopeId = "") {
    const scope = scopeId ? byRef(scopeId) : document;
    if (!scope) return null;
    const wanted = labels.map(compact);
    for (const input of scope.querySelectorAll("input")) {
      if (!editable(input)) continue;
      const box = input.closest(".inputWrap, .el-form-item, li, label, .form-item") || input.parentElement;
      if (!box || box === document.body || [...box.querySelectorAll("input")].filter(editable).length !== 1) continue;
      const names = [...box.querySelectorAll("label, span, p, .el-form-item__label")].filter(visible).map((node) => compact(node.textContent));
      if (names.some((name) => wanted.some((item) => name === item || name.includes(item)))) return { id: tag(input), value: input.value };
    }
    return null;
  }
  // Smallest visible ancestor of a submit button that also holds the labelled price field.
  function formRoot(buttonId, labels) {
    let node = byRef(buttonId)?.parentElement;
    while (node && node !== document.body) {
      const id = tag(node);
      if (field(labels, id)) return id;
      node = node.parentElement;
    }
    return null;
  }
  function value(id) {
    const node = byRef(id);
    return node ? String(node.value) : null;
  }
  // True after three consecutive polls see the expected value: the site may
  // overwrite a field shortly after a dialog mounts.
  function stable(id, expected) {
    const store = window.__axiomStable || (window.__axiomStable = {});
    const ok = Number(value(id)) === Number(expected);
    store[id] = ok ? (store[id] || 0) + 1 : 0;
    return store[id] >= 3;
  }
  function agree(buttonId) {
    let root = byRef(buttonId)?.parentElement;
    while (root && !root.querySelector(".cotract, .el-checkbox")) root = root.parentElement;
    if (!root) return true;
    const box = [...root.querySelectorAll("input[type=checkbox]")].find((input) => visible(input.closest(".cotract, .el-checkbox, label") || input));
    if (!box) return true;
    // Clicking input and label together toggles back off; click one node once.
    if (!box.checked) box.click();
    return box.checked;
  }
  function table(header) {
    const cell = [...document.querySelectorAll("th, [role=columnheader]")]
      .find((node) => visible(node) && compact(node.textContent) === compact(header) && !node.closest(FIXED));
    if (!cell) return null;
    const root = cell.closest(".el-table") || cell.closest("table, [role=table]");
    const headers = [...root.querySelectorAll("th, [role=columnheader]")].filter((node) => !node.closest(FIXED)).map((node) => textOf(node));
    const rows = [...root.querySelectorAll("tbody tr, [role=row]")]
      .filter((row) => visible(row) && !row.closest(FIXED) && row.querySelector("td, [role=gridcell], [role=cell]"));
    return { root, headers, rows };
  }
  const cellsOf = (row) => [...row.querySelectorAll("td, [role=gridcell], [role=cell]")].map((node) => textOf(node));
  function loadingMask(root = document) {
    return [...root.querySelectorAll(".el-loading-mask")].some(visible);
  }
  // Mark the table shown before a tab switch; a later read must see the
  // requested tab active and rows that were rendered after the switch.
  function markStale(header) {
    const found = table(header);
    if (!found) return true;
    found.root.setAttribute("data-axiom-stale", "1");
    for (const item of found.rows) item.setAttribute("data-axiom-stale", "1");
    for (const item of found.root.querySelectorAll(".el-table__empty-block, .el-table__empty-text")) item.setAttribute("data-axiom-stale", "1");
    return true;
  }
  function tabActive(tab) {
    if (!tab) return true;
    const found = control([tab]);
    return Boolean(found && found.active);
  }
  // Haohan mounts an empty table before the query resolves, without a mask.
  function ready(header, tab = "", columns = []) {
    const found = table(header);
    if (!found || loadingMask() || !tabActive(tab)) return false;
    const names = found.headers.map(compact);
    if (columns.some((item) => !names.includes(compact(item)))) return false;
    let owner = found.root.__vue__;
    while (owner && !owner.pageData) owner = owner.$parent;
    if (owner?.pageData) return owner.pageData.total != null && owner.isNetWrong !== true;
    const fresh = (node) => !node.hasAttribute("data-axiom-stale");
    const empty = [...found.root.querySelectorAll(".el-table__empty-text, .el-table__empty-block")].filter(visible);
    if (fresh(found.root)) return found.rows.length > 0 || empty.length > 0 || /暂无数据/.test(found.root.textContent);
    return found.rows.some(fresh) || empty.some(fresh);
  }
  function snapshotTable(header, tab = "", columns = []) {
    const found = table(header);
    if (!found) return null;
    const emptyText = [...found.root.querySelectorAll(".el-table__empty-block, .el-table__empty-text")].filter(visible).map(textOf).join(" ");
    return { rows: [found.headers, ...found.rows.map(cellsOf)], emptyText, loading: loadingMask() || !ready(header, tab, columns) };
  }
  function row(header, idHeader, id) {
    const found = table(header);
    if (!found) return null;
    const index = found.headers.findIndex((item) => compact(item) === compact(idHeader));
    if (index < 0) return null;
    const matches = found.rows.filter((item) => cellsOf(item)[index] === String(id));
    if (matches.length !== 1) return matches.length ? { duplicate: true } : null;
    const cells = cellsOf(matches[0]);
    return { id: tag(matches[0]), cells: Object.fromEntries(found.headers.map((name, at) => [compact(name), cells[at] ?? ""])) };
  }
  function rowCheckbox(rowId) {
    const node = byRef(rowId);
    const input = node?.querySelector("input[type=checkbox]");
    if (!input) return null;
    const target = input.closest("label.el-checkbox") || input;
    return { id: tag(target), checked: input.checked, disabled: input.disabled };
  }
  function checkedIds(idHeader) {
    const found = table(idHeader);
    if (!found) return null;
    const index = found.headers.findIndex((item) => compact(item) === compact(idHeader));
    return found.rows.filter((item) => item.querySelector("input[type=checkbox]:checked")).map((item) => cellsOf(item)[index]);
  }
  function pagination(header) {
    const found = table(header);
    let node = found?.root;
    let pager = null;
    while (node && node !== document.body && !pager) {
      pager = [...(node.querySelectorAll?.(".el-pagination") || [])].find(visible) || null;
      node = node.parentElement;
    }
    if (!pager) return { marker: "", prev: null, next: null, text: found ? textOf(found.root) : "" };
    const button = (kind) => {
      const item = pager.querySelector(`.btn-${kind}`);
      return item && visible(item) && !disabled(item) ? tag(item) : null;
    };
    return { marker: textOf(pager.querySelector(".el-pager .active, [aria-current=page]") || pager), prev: button("prev"), next: button("next"), text: textOf(found.root) };
  }
  function turned(header, marker, before) {
    const now = pagination(header);
    return now.marker !== marker && now.text !== before && !loadingMask();
  }
  function dialogs() {
    const nodes = [...document.querySelectorAll(".el-message-box, .el-dialog, [role=dialog], [role=alertdialog]")].filter(visible);
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node))).map((node) => ({
      id: tag(node), text: textOf(node).slice(0, 400),
      buttons: [...node.querySelectorAll("button, input[type=button], .el-button")].filter(visible).map((item) => ({ id: tag(item), label: label(item) })),
      inputs: [...node.querySelectorAll("input")].filter(visible).map((input) => {
        const box = input.closest(".inputWrap, .el-form-item, li") || input.parentElement;
        return { id: tag(input), label: compact(textOf(box)), value: input.value, disabled: input.disabled || input.readOnly };
      }),
    }));
  }
  function markMessages() {
    for (const node of document.querySelectorAll(".el-message, .el-notification")) node.setAttribute("data-axiom-seen", "1");
    return true;
  }
  function messages() {
    return [...document.querySelectorAll(".el-message, .el-notification")].filter((node) => visible(node) && !node.hasAttribute("data-axiom-seen")).map(textOf);
  }
  function auth() {
    const password = [...document.querySelectorAll("input[type=password]")].some(visible);
    return { url: location.href, secure: location.protocol === "https:", session: Boolean(sessionStorage.getItem("sessionStr") && sessionStorage.getItem("userId")),
      userId: sessionStorage.getItem("userId") || "", loginForm: password, text: textOf(document.body).slice(0, 4000) };
  }
  function loginForm() {
    return [...document.querySelectorAll("input[type=password]")].some(visible);
  }
  function page() {
    return { url: location.href, title: document.title, visibleText: document.body?.innerText || "" };
  }
  function gone(id) {
    return !visible(byRef(id));
  }
  // Product codes the board itself shows: "CODE | name" and "商品 CODE name"
  // lines of the rendered text. An open product menu makes the read moot.
  function instruments() {
    const codes = new Set();
    for (const raw of String(document.body?.innerText || "").split(/\n+/)) {
      const line = raw.replace(/\s+/g, " ").trim();
      if (!line || line.length > 200) continue;
      for (const match of line.matchAll(/(?:^|\s)([A-Z][A-Z0-9_-]{1,15})\s*\|/g)) codes.add(match[1]);
      const product = line.match(/(?:^|\s)商品\s+([A-Z][A-Z0-9_-]{1,15})\s/);
      if (product) codes.add(product[1]);
    }
    const menuOpen = [...document.querySelectorAll(".el-select-dropdown, .el-popper")].some(visible);
    return { codes: [...codes].slice(0, 8), menuOpen };
  }
  function activeIs(symbol) {
    const seen = instruments();
    return Boolean(symbol) && !seen.menuOpen && !loadingMask() && seen.codes.length === 1 && seen.codes[0] === symbol;
  }
  // The single product select next to the board's F10 control.
  function productTrigger() {
    const f10 = [...document.querySelectorAll("span, div, button, a")].find((node) => visible(node) && node.children.length === 0 && String(node.textContent || "").trim() === "F10");
    const near = f10?.closest(".el-row") || f10?.closest(".el-col")?.parentElement || null;
    const pick = (root) => [...root.querySelectorAll(".selectEl, .el-select")].filter((node) => visible(node) && !node.parentElement?.closest(".selectEl, .el-select"));
    let list = near ? pick(near) : [];
    if (!list.length) list = pick(document);
    if (list.length !== 1) return null;
    const trigger = list[0].querySelector(".el-input__inner, input, .el-input") || list[0];
    return { id: tag(trigger) };
  }
  function productOptions() {
    return [...document.querySelectorAll(".el-select-dropdown__item, .el-select-dropdown [role=option]")].filter(visible)
      .map((node) => ({ id: tag(node), text: textOf(node).slice(0, 80), disabled: disabled(node) }));
  }
  function anyOf(tests) {
    for (const [name, args] of tests) {
      const value = api[name](...args);
      if (value && (!Array.isArray(value) || value.length)) return true;
    }
    return false;
  }
  const api = { v: VERSION, control, press, field, formRoot, value, stable, agree, markStale, tabActive, ready, snapshotTable, row, rowCheckbox,
    checkedIds, pagination, turned, dialogs, markMessages, messages, auth, loginForm, page, gone, instruments, activeIs, productTrigger, productOptions, anyOf };
  Object.defineProperty(window, "__axiomB", { value: api, configurable: true, enumerable: false });
  return true;
}

// Fixed ego-browser script. Serialized with toString(), so it must not use
// module scope. `api` holds the ego globals, the other inputs are JSON.
export async function egoProgram(api, LIB, TABLES, CHART, op, args) {
  const started = Date.now();
  const stepError = (code) => Object.assign(new Error(code), { code });
  const left = () => {
    const remaining = args.budgetMs - (Date.now() - started);
    if (remaining <= 0) throw stepError("STEP_TIMEOUT");
    return remaining;
  };
  const ref = (id) => `loc=css:[data-axiom-ref="${id}"]`;
  const compact = (value) => String(value ?? "").replace(/[\s:：|｜]/g, "");
  const events = [];
  const note = (type, data = {}) => { if (events.length < 40) events.push({ type, ...data }); };

  // Spaces the user holds or was handed are never claimed back.
  async function space(create) {
    const entry = (await api.listTaskSpaces()).find((item) => item.name === args.space);
    if (!entry) {
      if (!create) return null;
      return api.createTaskSpace(args.space);
    }
    if (entry.ownership && entry.ownership !== "agent") throw stepError("EGO_USER_CONTROL");
    return api.useTaskSpace(args.space);
  }
  async function stillOurs() {
    const entry = (await api.listTaskSpaces()).find((item) => item.name === args.space);
    if (!entry || (entry.ownership && entry.ownership !== "agent")) throw stepError("EGO_USER_CONTROL");
  }
  const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };
  async function pageOf(task) {
    const own = (await task.tabs()).filter((tab) => tab.label && tab.openedBy !== "unknown");
    const tab = own.find((item) => hostOf(item.url) === args.host) || own[0];
    return tab ? task.page(tab.label) : null;
  }
  async function ensure(page) {
    if (!await page.evaluate(() => Boolean(window.__axiomB && window.__axiomB.v === 5))) await page.evaluate(LIB);
  }
  async function lib(page, method, ...input) {
    await ensure(page);
    return page.evaluate(({ method, input }) => window.__axiomB[method](...input), { method, input });
  }
  // Explicit condition wait. A navigation drops the lib; the predicate then
  // resolves, the lib is re-injected and the condition is waited on again.
  async function waitFor(page, method, input, ms) {
    const end = Date.now() + Math.min(ms, left());
    for (let errors = 0; errors < 20;) {
      await ensure(page);
      const remaining = end - Date.now();
      if (remaining <= 0) return false;
      try {
        await page.waitForFunction(({ method, input }) => {
          if (!window.__axiomB) return true;
          const value = window.__axiomB[method](...input);
          return Array.isArray(value) ? value.length > 0 : Boolean(value);
        }, { method, input }, { timeout: remaining, polling: 100 });
      } catch (error) {
        if (/timeout|timed out/i.test(String(error?.message)) || Date.now() >= end) return false;
        errors++;
        continue;
      }
      if (await page.evaluate(() => Boolean(window.__axiomB))) return true;
    }
    return false;
  }
  // Approved HTTPS origin, read from the browser and from the page itself.
  async function guardTarget(page) {
    const url = await page.url();
    if (hostOf(url) !== args.host || !/^https:/.test(url)) throw stepError("TARGET_MISMATCH");
    const state = await lib(page, "auth");
    if (!state.secure || hostOf(state.url) !== args.host) throw stepError("TARGET_MISMATCH");
    return state;
  }
  async function digest(value) {
    const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
    return [...new Uint8Array(bytes)].map((item) => item.toString(16).padStart(2, "0")).join("");
  }
  // A live session for the same site account that logged in and owns the
  // persisted positions. Missing or different identity stops the round.
  async function guardLogin(page) {
    const state = await guardTarget(page);
    if (/#\/login(?:[/?#]|$)/i.test(state.url) || state.loginForm || !state.session || !state.userId) throw stepError("REAUTH_REQUIRED");
    if (args.accountHash && await digest(`${args.adapterId}:${state.userId}`) !== args.accountHash) throw stepError("ACCOUNT_MISMATCH");
    return state;
  }
  // Structured stage marks for write rounds; no field values.
  const stage = (name) => note("stage", { stage: name });
  // Full-page accessibility snapshot taken right before a critical click:
  // the control and the identifying values must be visible to the user too.
  async function observed(page, texts) {
    const text = compact(await page.snapshot({ scope: "full_page" }));
    const ok = texts.every((item) => text.includes(compact(item)));
    note("observe", { ok, size: text.length });
    return ok;
  }
  // Click with popup and download waits armed first. A native dialog is
  // accepted only when its text matches what this action expects; anything
  // else is dismissed. Our own unexpected popups close; downloads cancel.
  async function act(task, page, id, label, { accept = null, arm = true } = {}) {
    await stillOurs();
    const window = Math.min(800, left());
    const popup = arm ? page.waitForEvent("popup", { timeout: window }).catch(() => null) : null;
    const download = arm ? page.waitForEvent("download", { timeout: window }).catch(() => null) : null;
    const receipt = await page.click(ref(id), { timeout: Math.min(3000, left()), label });
    let dismissed = false;
    if (receipt?.dialog) {
      const text = String(receipt.dialog.message ?? receipt.dialog.text ?? "");
      const kind = String(receipt.dialog.type || "");
      const allowed = kind === "alert" || Boolean(accept && (typeof accept === "function" ? accept(text) : accept.test(text)));
      note("dialog", { kind, accepted: allowed });
      dismissed = !allowed;
      if (allowed) await page.acceptDialog();
      else await page.dismissDialog();
    }
    const labels = new Set((receipt?.popups || []).map((item) => item.label));
    if (arm) {
      const [opened, file] = await Promise.all([popup, download]);
      if (opened?.label) labels.add(opened.label);
      if (file) { note("download", { cancelled: true }); try { await file.cancel(); } catch {} }
    }
    for (const item of labels) {
      note("popup", { closed: true });
      await task.page(item).close().catch(() => {});
    }
    return { ...(receipt || {}), dismissed };
  }
  async function activate(page, label) {
    const found = await lib(page, "control", [label]);
    if (!found) return false;
    if (found.active) return true;
    return lib(page, "press", found.id);
  }
  const TABS = {
    positions: { tab: "持仓明细", header: "持仓单号", columns: ["持仓单号"] },
    currentOrders: { tab: "当前委托", header: "委托单号", columns: ["委托单号", "状态"] },
    historyOrders: { tab: "历史委托", header: "委托单号", columns: ["委托单号", "状态"] },
  };
  // Every page of one account table, from page one, after switching to its
  // tab. A capped read is marked truncated; a failed load is marked loading.
  async function collect(page, kind, maxPages = 20) {
    const { tab, header, columns } = TABS[kind];
    const failed = (tables = []) => [...tables, { kind, loading: true, rows: [] }];
    const active = await lib(page, "tabActive", tab);
    if (!active) await lib(page, "markStale", header);
    if (!await activate(page, tab) || !await waitFor(page, "ready", [header, tab, columns], 8000)) return failed();
    for (let turn = 0; turn < 20; turn++) {
      const pager = await lib(page, "pagination", header);
      if (!pager.prev) break;
      await lib(page, "press", pager.prev);
      if (!await waitFor(page, "turned", [header, pager.marker, pager.text], 8000)) return failed();
    }
    const tables = [];
    for (let turn = 0; turn < maxPages; turn++) {
      const current = await lib(page, "snapshotTable", header, tab, columns);
      if (!current || current.loading) return failed(tables);
      tables.push({ ...current, kind, page: turn + 1 });
      const pager = await lib(page, "pagination", header);
      if (!pager.next) return tables;
      if (turn + 1 >= maxPages) break;
      await lib(page, "press", pager.next);
      if (!await waitFor(page, "turned", [header, pager.marker, pager.text], 8000)) return failed(tables);
    }
    return [...tables, { kind, truncated: true, loading: false, rows: [] }];
  }
  async function account(page, history) {
    const tables = [...await collect(page, "positions"), ...await collect(page, "currentOrders")];
    if (history) {
      tables.push(...await collect(page, "historyOrders", args.historyPages || 3));
      // Leave the account view on current orders for every later reader.
      await collect(page, "currentOrders", 1);
    }
    return tables;
  }
  async function findRow(page, kind, idHeader, id) {
    const { tab, header, columns } = TABS[kind];
    const active = await lib(page, "tabActive", tab);
    if (!active) await lib(page, "markStale", header);
    if (!await activate(page, tab) || !await waitFor(page, "ready", [header, tab, columns], 8000)) return null;
    for (let turn = 0; turn < 20; turn++) {
      const pager = await lib(page, "pagination", header);
      if (!pager.prev) break;
      await lib(page, "press", pager.prev);
      if (!await waitFor(page, "turned", [header, pager.marker, pager.text], 8000)) return null;
    }
    for (let turn = 0; turn < 20; turn++) {
      const found = await lib(page, "row", header, idHeader, id);
      if (found?.duplicate) throw stepError("ROW_DUPLICATE");
      if (found) return found;
      const pager = await lib(page, "pagination", header);
      if (!pager.next) return null;
      await lib(page, "press", pager.next);
      if (!await waitFor(page, "turned", [header, pager.marker, pager.text], 8000)) return null;
    }
    return null;
  }
  async function fillVerified(page, finder, value) {
    for (let attempt = 0; attempt < 3; attempt++) {
      // Fresh lookup each attempt: the previous node may have been redrawn.
      const found = await finder();
      if (!found) continue;
      try { await page.fill(ref(found.id), String(value), { clearFirst: true, timeout: Math.min(3000, left()) }); }
      catch { continue; }
      if (Number(await lib(page, "value", found.id)) === Number(value)) return found.id;
    }
    return null;
  }
  const confirmLabels = ["确定", "确认", "确定下单", "确认下单"];
  const confirmButton = (dialog) => dialog?.buttons.find((button) => confirmLabels.includes(button.label));
  const cancelButton = (dialog) => dialog?.buttons.find((button) => /取消/.test(button.label));
  const expired = () => Number.isFinite(args.expires) && Date.now() >= args.expires;
  // Codes, prices and quantities a confirm box states must be ours.
  function dialogMatches(text) {
    const codes = String(text).match(/\b[A-Z][A-Z0-9]{2,15}\b/g) || [];
    if (codes.some((code) => code !== args.symbol)) return false;
    const price = String(text).match(/价格\s*[:：]?\s*([\d,]+(?:\.\d+)?)/);
    if (price && Math.abs(Number(price[1].replace(/,/g, "")) - Number(args.price)) > 1e-9) return false;
    const quantity = String(text).match(/数量\s*[:：]?\s*([\d,]+)/);
    if (quantity && Number(quantity[1].replace(/,/g, "")) !== Number(args.quantity)) return false;
    return true;
  }
  const QUOTE_CHANGED = /价格.*(变化|变动|失效|已变)|报价.*(失效|变化|过期)|请刷新/;
  const DIALOG_OK = /下单|委托|订立|转让|撤单|撤销|风险|确认|继续/;
  // A native confirm on a write must state only this order's terms.
  const orderDialog = (text) => DIALOG_OK.test(text) && dialogMatches(text);
  const SENT = /成功|已委托|已提交|已报/;
  // Not sent only when the still-pending confirm box was closed by its own
  // cancel button and the site reported no accepted order meanwhile.
  async function declined(task, page, dialog, label) {
    const cancel = cancelButton(dialog);
    if (!dialog || !cancel) return false;
    await act(task, page, cancel.id, label, { arm: false });
    if (!await waitFor(page, "gone", [dialog.id], 3000)) return false;
    return !(await lib(page, "messages")).some((item) => SENT.test(item));
  }
  const optionCode = (text) => {
    const value = String(text).replace(/\s+/g, " ").trim();
    return (value.match(/^([A-Z][A-Z0-9_.-]{1,24})\s*\|/) || value.match(/^([A-Z][A-Z0-9_-]{1,15})(?=[\u4e00-\u9fff\s]|$)/) || [])[1] || "";
  };
  const optionMatches = (text) => {
    const code = optionCode(text);
    if (code) return code === args.symbol;
    return Boolean(args.symbolName) && compact(text) === compact(args.symbolName);
  };
  // Puts the task's product on the board: observe first, switch only to the
  // single selectable option for it, then wait until the board shows it.
  async function board(task, page) {
    if (!args.symbol) throw stepError("PAGE_INSTRUMENT_UNVERIFIED");
    if (await lib(page, "activeIs", args.symbol)) return false;
    const seen = await lib(page, "instruments");
    const trigger = await lib(page, "productTrigger");
    if (!trigger) throw stepError(seen.codes.length ? "PAGE_INSTRUMENT_UNAVAILABLE" : "PAGE_INSTRUMENT_UNVERIFIED");
    stage("INSTRUMENT_SELECT");
    await act(task, page, trigger.id, "open product menu");
    const options = await waitFor(page, "productOptions", [], 5000) ? await lib(page, "productOptions") : [];
    const matches = options.filter((item) => optionMatches(item.text));
    if (matches.length !== 1 || matches[0].disabled) {
      const again = options.length ? await lib(page, "productTrigger") : null;
      if (again) await act(task, page, again.id, "close product menu", { arm: false });
      throw stepError(matches.length > 1 ? "PAGE_INSTRUMENT_UNVERIFIED" : "PAGE_INSTRUMENT_UNAVAILABLE");
    }
    await act(task, page, matches[0].id, "select product");
    if (!await waitFor(page, "activeIs", [args.symbol], 8000)) throw stepError("PAGE_INSTRUMENT_UNVERIFIED");
    stage("INSTRUMENT_SELECTED");
    return true;
  }

  async function entry(task, page) {
    const sideLabel = args.side === "SELL" ? "卖出" : "买入";
    const submitLabels = args.side === "SELL" ? ["卖出订立", "卖订立"] : ["买入订立", "买订立"];
    const priceLabels = args.side === "SELL" ? ["卖价"] : ["买价"];
    const quantityLabels = args.side === "SELL" ? ["卖量"] : ["买量"];
    const notSent = (code) => ({ ok: false, code, dispatched: false, events });
    if (expired()) return notSent("INTENT_EXPIRED");
    if (Number.isFinite(args.entryMin) && Number.isFinite(args.entryMax) && (args.price < args.entryMin || args.price > args.entryMax)) return notSent("PRICE_OUTSIDE_PLAN");
    if (!await lib(page, "activeIs", args.symbol)) return notSent("PAGE_INSTRUMENT_MISMATCH");
    await activate(page, sideLabel);
    await activate(page, "订立");
    if (!await waitFor(page, "control", [submitLabels], 5000)) return notSent("SUBMIT_BUTTON_NOT_FOUND");
    const rootOf = async () => {
      const button = await lib(page, "control", submitLabels);
      return button && lib(page, "formRoot", button.id, priceLabels);
    };
    const priceId = await fillVerified(page, async () => lib(page, "field", priceLabels, await rootOf()), args.price);
    const quantityId = await fillVerified(page, async () => lib(page, "field", quantityLabels, await rootOf()), args.quantity);
    if (!priceId || !quantityId) return notSent("TRADE_FIELDS_UNVERIFIED");
    stage("FIELDS_VERIFIED");
    // The form may redraw after input; locate the button again right before use.
    let button = await lib(page, "control", submitLabels);
    if (!button || button.disabled || !await lib(page, "agree", button.id)) return notSent("SUBMIT_BUTTON_UNAVAILABLE");
    const root = await rootOf();
    const price = await lib(page, "field", priceLabels, root);
    const quantity = await lib(page, "field", quantityLabels, root);
    if (Number(price?.value) !== Number(args.price) || Number(quantity?.value) !== Number(args.quantity)) return notSent("TRADE_FIELDS_CHANGED");
    await guardLogin(page);
    if (expired()) return notSent("INTENT_EXPIRED");
    button = await lib(page, "control", submitLabels);
    if (!button || button.disabled) return notSent("SUBMIT_BUTTON_UNAVAILABLE");
    if (!await observed(page, [button.label])) return notSent("SUBMIT_NOT_OBSERVED");
    await lib(page, "markMessages");
    let dispatched = true;
    stage("SUBMIT_CLICK");
    try {
      await act(task, page, button.id, "submit entry order", { accept: orderDialog });
      // Arm on both outcomes before reading either: confirm box or site message.
      await waitFor(page, "anyOf", [[["dialogs", []], ["messages", []]]], 5000);
      const dialog = (await lib(page, "dialogs", [])).find((item) => confirmButton(item) && /下单|委托|订立|确认|继续/.test(item.text));
      if (!dialog) {
        const messages = await lib(page, "messages");
        // A message alone never proves the order was not sent.
        stage(messages.length ? "MESSAGE" : "NO_RESPONSE");
        if (messages.some((item) => QUOTE_CHANGED.test(item))) return { ok: false, code: "QUOTE_CHANGED", dispatched, stage: "MESSAGE", events };
        if (messages.length && messages.every((item) => /协议未勾选|请勾选|请输入|不能为空/.test(item))) return { ok: false, code: "SITE_VALIDATION_MESSAGE", dispatched, stage: "MESSAGE", events };
        return { ok: true, dispatched, stage: messages.length ? "MESSAGE" : "NO_RESPONSE", events };
      }
      stage("CONFIRM_SHOWN");
      // The confirm box is the real dispatch point: recheck everything first.
      // Fresh lookup: every lookup re-tags a node, so earlier refs are stale.
      // A field that cannot be found again is not proof that it held.
      const form = await rootOf();
      const values = [await lib(page, "field", priceLabels, form), await lib(page, "field", quantityLabels, form)];
      const fieldsHeld = Boolean(values[0] && values[1]) && Number(values[0].value) === Number(args.price) && Number(values[1].value) === Number(args.quantity);
      let refusal = "";
      try { await guardLogin(page); } catch (error) { refusal = error.code || "REAUTH_REQUIRED"; }
      if (!refusal && expired()) refusal = "INTENT_EXPIRED";
      if (!refusal && (!fieldsHeld || !dialogMatches(dialog.text))) refusal = "CONFIRM_MISMATCH";
      if (!refusal && !await observed(page, [confirmButton(dialog).label])) refusal = "CONFIRM_NOT_OBSERVED";
      if (refusal) {
        const closed = await declined(task, page, dialog, "cancel entry confirm");
        stage(closed ? "CONFIRM_DECLINED" : "DECLINE_UNVERIFIED");
        return { ok: false, code: refusal, dispatched: !closed, events };
      }
      stage("CONFIRM_CLICK");
      const confirmed = await act(task, page, confirmButton(dialog).id, "confirm entry order", { accept: orderDialog });
      // A dismissed native confirm after our click leaves the outcome open.
      if (confirmed.dismissed) return { ok: false, code: "NATIVE_CONFIRM_MISMATCH", dispatched, stage: "CONFIRM_CLICK", events };
      await waitFor(page, "anyOf", [[["messages", []]]], 5000);
      const messages = await lib(page, "messages");
      stage("CONFIRMED");
      if (messages.some((item) => QUOTE_CHANGED.test(item))) return { ok: false, code: "QUOTE_CHANGED", dispatched, stage: "CONFIRMED", events };
      return { ok: true, dispatched, stage: "CONFIRMED", events };
    } catch (error) {
      return { ok: false, code: error?.code || "SUBMIT_UNKNOWN", dispatched, events };
    }
  }

  async function exit(task, page) {
    const notSent = (code) => ({ ok: false, code, dispatched: false, events });
    if (expired()) return notSent("INTENT_EXPIRED");
    const found = await findRow(page, "positions", "持仓单号", args.positionOrderId);
    if (!found) return notSent("POSITION_ROW_NOT_FOUND");
    const number = (value) => Number(String(value ?? "").replace(/,/g, ""));
    const quantity = number(found.cells["存货数量"] ?? found.cells["持仓数量"]);
    const frozen = number(found.cells["冻结数量"] ?? "0") || 0;
    const rowSide = /买/.test(found.cells["买卖"] || "") ? "BUY" : /卖/.test(found.cells["买卖"] || "") ? "SELL" : "";
    const name = compact(found.cells["商品名称"] || "");
    const code = (found.cells["商品代码"] || name.match(/^([A-Z][A-Z0-9_.-]{1,24})/)?.[1] || "");
    // Whole-row transfer only: this row must be exactly the intent's row.
    if (quantity !== Number(args.quantity) || frozen !== 0) return notSent("POSITION_ROW_MISMATCH");
    if (!rowSide || rowSide === args.side) return notSent("POSITION_ROW_MISMATCH");
    if (code ? code !== args.symbol : !(args.symbolName && name === compact(args.symbolName))) return notSent("POSITION_ROW_MISMATCH");
    const action = await lib(page, "control", ["转让"], found.id);
    if (!action || action.disabled) return notSent("TRANSFER_CONTROL_NOT_FOUND");
    await guardLogin(page);
    if (!await observed(page, [args.positionOrderId, "转让"])) return notSent("POSITION_NOT_OBSERVED");
    await lib(page, "markMessages");
    // From the row click on, the site may have sent an order: a lost
    // receipt, a missing dialog, a timeout or a message is never proof it
    // did not. Only a pending dialog closed by its own cancel button is.
    const dispatched = true;
    try {
      stage("TRANSFER_OPEN");
      // A native confirm here would skip every dialog check below: dismiss it.
      await act(task, page, action.id, "open transfer dialog");
      if (!await waitFor(page, "dialogs", [], 5000)) {
        const messages = await lib(page, "messages");
        stage(messages.length ? "MESSAGE" : "NO_RESPONSE");
        return { ok: false, code: messages.length ? "TRANSFER_UNEXPECTED_MESSAGE" : "TRANSFER_DIALOG_MISSING", dispatched, stage: messages.length ? "MESSAGE" : "NO_RESPONSE", events };
      }
      const transferDialog = async () => (await lib(page, "dialogs", [])).find((item) => /转让/.test(item.text));
      const decline = async (code) => {
        const closed = await declined(task, page, await transferDialog(), "cancel transfer dialog");
        stage(closed ? "CONFIRM_DECLINED" : "DECLINE_UNVERIFIED");
        return { ok: false, code, dispatched: !closed, events };
      };
      let dialog = await transferDialog();
      const quantityInput = dialog?.inputs.find((input) => /转让数量|数量/.test(input.label));
      if (!dialog || !quantityInput || Number(quantityInput.value) !== Number(args.quantity)) return decline("TRANSFER_QUANTITY_MISMATCH");
      if (args.symbolName && !compact(dialog.text).includes(compact(args.symbolName)) && !dialog.text.includes(args.symbol)) return decline("CONFIRM_MISMATCH");
      // The site may rewrite the price after mounting: fill, wait until it
      // holds, and refill from a fresh read when it changes.
      let priceReady = false;
      for (let attempt = 0; attempt < 3 && !priceReady; attempt++) {
        dialog = await transferDialog();
        const priceInput = dialog?.inputs.find((input) => /转让价格|价格/.test(input.label) && !input.disabled);
        if (!priceInput) break;
        await page.fill(ref(priceInput.id), String(args.price), { clearFirst: true, timeout: Math.min(3000, left()) });
        priceReady = await waitFor(page, "stable", [priceInput.id, args.price], 2000);
      }
      if (!priceReady) return decline("TRANSFER_PRICE_UNVERIFIED");
      stage("FIELDS_VERIFIED");
      dialog = await transferDialog();
      const priceInput = dialog?.inputs.find((input) => /转让价格|价格/.test(input.label) && !input.disabled);
      const confirm = confirmButton(dialog);
      if (!confirm || !priceInput || Number(priceInput.value) !== Number(args.price)) return decline("TRANSFER_PRICE_UNVERIFIED");
      try { await guardLogin(page); } catch (error) { return decline(error.code || "REAUTH_REQUIRED"); }
      if (expired()) return decline("INTENT_EXPIRED");
      if (!await observed(page, [confirm.label])) return decline("CONFIRM_NOT_OBSERVED");
      // Last read before the click: a redrawn quantity or price stops here.
      dialog = await transferDialog();
      const held = dialog?.inputs.find((input) => /转让数量|数量/.test(input.label));
      const priced = dialog?.inputs.find((input) => /转让价格|价格/.test(input.label) && !input.disabled);
      if (!held || Number(held.value) !== Number(args.quantity)) return decline("TRANSFER_QUANTITY_CHANGED");
      if (!priced || Number(priced.value) !== Number(args.price) || !confirmButton(dialog)) return decline("TRANSFER_PRICE_UNVERIFIED");
      stage("CONFIRM_CLICK");
      const confirmed = await act(task, page, confirmButton(dialog).id, "confirm transfer order", { accept: orderDialog });
      if (confirmed.dismissed) return { ok: false, code: "NATIVE_CONFIRM_MISMATCH", dispatched, stage: "CONFIRM_CLICK", events };
      await waitFor(page, "anyOf", [[["messages", []]]], 5000);
      const messages = await lib(page, "messages");
      stage("CONFIRMED");
      if (messages.some((item) => QUOTE_CHANGED.test(item))) return { ok: false, code: "QUOTE_CHANGED", dispatched, stage: "CONFIRMED", events };
      return { ok: true, dispatched, stage: "CONFIRMED", events };
    } catch (error) {
      return { ok: false, code: error?.code || "SUBMIT_UNKNOWN", dispatched, events };
    }
  }

  async function cancel(task, page) {
    const notSent = (code) => ({ ok: false, code, dispatched: false, events });
    const found = await findRow(page, "currentOrders", "委托单号", args.orderId);
    if (!found) return notSent("ORDER_NO_LONGER_OPEN");
    if (!/^(已委托|部分成交)$/.test(found.cells["状态"] || "") || !(Number(found.cells["未成交数量"]) > 0)) return notSent("ORDER_NO_LONGER_OPEN");
    // Keep a nonempty selection while replacing the previous one; the site
    // re-queries when the selection empties. Rows redraw after each change.
    let verified = false;
    for (let attempt = 0; attempt < 3 && !verified; attempt++) {
      const own = await lib(page, "row", "委托单号", "委托单号", args.orderId);
      const box = own && !own.duplicate && await lib(page, "rowCheckbox", own.id);
      if (!box || box.disabled) return notSent("ORDER_CANCEL_CONTROL_NOT_FOUND");
      if (!box.checked) await act(task, page, box.id, "select order to cancel", { arm: false });
      for (const other of (await lib(page, "checkedIds", "委托单号")) || []) {
        if (other === args.orderId) continue;
        const row = await lib(page, "row", "委托单号", "委托单号", other);
        const otherBox = row && !row.duplicate && await lib(page, "rowCheckbox", row.id);
        if (otherBox?.checked) await act(task, page, otherBox.id, "clear other selection", { arm: false });
      }
      const selected = await lib(page, "checkedIds", "委托单号");
      verified = selected?.length === 1 && selected[0] === args.orderId;
    }
    if (!verified) return notSent("ORDER_SELECTION_UNVERIFIED");
    const button = await lib(page, "control", ["撤单"]);
    if (!button || button.disabled) return notSent("ORDER_CANCEL_CONTROL_NOT_FOUND");
    await guardLogin(page);
    if (!await observed(page, [args.orderId, "撤单"])) return notSent("ORDER_NOT_OBSERVED");
    await lib(page, "markMessages");
    let dispatched = false;
    try {
      stage("CANCEL_CLICK");
      await act(task, page, button.id, "cancel selected order", { accept: /撤单|撤销/ });
      if (!await waitFor(page, "anyOf", [[["dialogs", []], ["messages", []]]], 5000)) return { ok: false, code: "CANCEL_NO_RESPONSE", dispatched: true, events };
      const dialog = (await lib(page, "dialogs", [])).find((item) => /撤单|撤销/.test(item.text) && confirmButton(item));
      if (!dialog) return { ok: true, dispatched: true, stage: "MESSAGE", events };
      try { await guardLogin(page); } catch (error) {
        const back = cancelButton(dialog);
        if (back) await act(task, page, back.id, "keep order open", { arm: false });
        return { ok: false, code: error.code || "REAUTH_REQUIRED", dispatched: !back, events };
      }
      dispatched = true;
      stage("CONFIRM_CLICK");
      await act(task, page, confirmButton(dialog).id, "confirm order cancel", { accept: /撤单|撤销/ });
      await waitFor(page, "anyOf", [[["messages", []]]], 5000);
      stage("CONFIRMED");
      return { ok: true, dispatched, stage: "CONFIRMED", events };
    } catch (error) {
      return { ok: false, code: error?.code || "CANCEL_UNKNOWN", dispatched, events };
    }
  }

  // fresh tells the caller whether this round signed in with the managed
  // credential; a reused session only reports whose it is.
  async function login(task, page) {
    const state = await guardTarget(page);
    const target = async (fresh) => {
      if (!new RegExp(args.successUrlPattern, "i").test((await lib(page, "auth")).url)) await page.goto(args.targetUrl);
      await guardTarget(page);
      if (!await waitFor(page, "anyOf", [[["ready", ["持仓单号"]], ["ready", ["委托单号"]], ["control", [["持仓明细"]]]]], 15000)) return { ok: false, code: "TARGET_NOT_READY" };
      const after = await guardLogin(page);
      return { ok: true, userId: after.userId, fresh };
    };
    const live = state.session && !state.loginForm && !/#\/login/i.test(state.url);
    if (live && !args.forceLogin) return target(false);
    // Only this task's own page is navigated; no storage is cleared.
    if (!state.loginForm) await page.goto(args.loginUrl);
    await waitFor(page, "anyOf", [[["loginForm", []], ["ready", ["持仓单号"]], ["control", [["持仓明细"]]]]], 10000);
    if (!await lib(page, "loginForm")) return { ok: false, code: live ? "LOGIN_REVERIFY_UNAVAILABLE" : "LOGIN_FORM_NOT_FOUND" };
    await lib(page, "markMessages");
    const fillInput = async (selector, value) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        // Credentials only ever go to the approved HTTPS origin.
        await guardTarget(page);
        const id = await page.evaluate((selector) => {
          const input = [...document.querySelectorAll(selector)].find((node) => node.getBoundingClientRect().height > 0 && !node.disabled);
          if (!input) return null;
          const id = "l" + Math.random().toString(36).slice(2, 10);
          input.setAttribute("data-axiom-ref", id);
          return id;
        }, selector);
        if (!id) continue;
        try { await page.fill(ref(id), value, { clearFirst: true, timeout: Math.min(3000, left()) }); } catch { continue; }
        if (await lib(page, "value", id) === value) return true;
      }
      return false;
    };
    if (!await fillInput(args.passwordSelector, args.password)
      || !await fillInput(args.usernameSelector, args.username)) {
      return { ok: false, code: "LOGIN_FIELDS_UNVERIFIED" };
    }
    const agreed = await page.evaluate((selector) => {
      const box = [...document.querySelectorAll(selector)].find((node) => (node.closest("label") || node).getBoundingClientRect().height > 0);
      if (!box) return true;
      if (!box.checked) box.click();
      return box.checked;
    }, args.consentSelector || "input[type=checkbox]");
    if (!agreed) return { ok: false, code: "LOGIN_CONSENT_NOT_FOUND" };
    const submit = await lib(page, "control", ["登录", "登 录"]);
    if (!submit || submit.disabled) return { ok: false, code: "LOGIN_SUBMIT_NOT_FOUND" };
    await guardTarget(page);
    await act(task, page, submit.id, "sign in", { accept: /登录|协议|同意/ });
    const signedIn = await waitFor(page, "anyOf", [[["messages", []], ["ready", ["持仓单号"]], ["ready", ["委托单号"]]]], args.successTimeoutMs || 20000);
    const after = await lib(page, "auth");
    const messages = await lib(page, "messages");
    if (/验证码|人机|滑块|短信|二次验证/.test(after.text + messages.join(" "))) {
      await task.handOff();
      return { ok: false, code: "LOGIN_MANUAL_REQUIRED" };
    }
    if (messages.some((item) => /失败|错误|不正确|不存在|锁定|频繁|异常|拒绝/.test(item))) return { ok: false, code: "LOGIN_REJECTED" };
    if (!signedIn || !after.session || after.loginForm) return { ok: false, code: "LOGIN_NOT_CONFIRMED" };
    return target(true);
  }

  if (op === "close") {
    const task = await space(false);
    if (task) await task.finish({ keep: [] });
    return { ok: true };
  }
  const task = await space(op === "open" || op === "recover");
  if (!task) return { ok: false, code: "EGO_SPACE_MISSING" };
  let page = await pageOf(task);
  if (op === "recover") {
    // Rebuild inside the original space: a lost tab gets a new managed Page.
    if (!page) page = await task.newPage();
    if (hostOf(await page.url()) !== args.host) await page.goto(args.targetUrl);
    else await page.reload({ timeout: Math.min(20000, left()) });
    await guardTarget(page);
    return { ok: true, url: await page.url() };
  }
  if (!page) return { ok: false, code: "PAGE_LOST" };
  if (op === "open") {
    if (hostOf(await page.url()) !== args.host) await page.goto(args.targetUrl);
    await guardTarget(page);
    return { ok: true, url: await page.url() };
  }
  await guardTarget(page);
  if (op === "login") return login(task, page);
  if (op === "diagnose") {
    // A visible login form may hold typed credentials: capture nothing.
    if (await lib(page, "loginForm")) return { ok: true, snapshot: "", screenshot: "", redacted: "LOGIN_FORM" };
    const snapshot = String(await page.snapshot()).slice(0, 60000);
    const screenshot = await page.screenshot({ path: args.screenshotPath });
    return { ok: true, snapshot, screenshot };
  }
  await guardLogin(page);
  if (op === "account" || op === "observe") {
    const selected = op === "observe" ? await board(task, page) : false;
    const tables = await account(page, Boolean(args.history));
    const raw = await lib(page, "page");
    const result = { ok: true, url: raw.url, title: raw.title, visibleText: raw.visibleText, tables, capturedAt: Date.now() };
    if (op === "observe") {
      result.tables = [...tables, ...(await page.evaluate(TABLES)).filter((item) => !item.rows.some((row) => row.some((cell) => /委托单号|持仓单号/.test(cell))))];
      result.chart = await page.evaluate(CHART).catch(() => ({ klines: [] }));
    }
    // Identity again after the reads: a session swap mid-read voids them.
    await guardLogin(page);
    if (op === "observe") {
      // The board must still show this product after every read of it.
      if (!await lib(page, "activeIs", args.symbol)) throw stepError("PAGE_INSTRUMENT_UNVERIFIED");
      result.instrument = { symbol: args.symbol, selected };
    }
    return result;
  }
  if (op === "entry") return entry(task, page);
  if (op === "exit") return exit(task, page);
  if (op === "cancel") return cancel(task, page);
  return { ok: false, code: "UNKNOWN_OP" };
}

const literal = (value) => JSON.stringify(value).replace(/[\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`);

// Fixed script for one ego-browser round. Only `op` and JSON `args` vary.
export function buildEgoScript(op, args) {
  return [
    `const OP=${literal(op)};`,
    `const ARGS=${literal(args)};`,
    `const LIB=${literal(`(${axiomPageLib.toString()})()`)};`,
    `const TABLES=${literal(`(${tablesInPage.toString()})()`)};`,
    `const CHART=${literal(`(${hqChartInPage.toString()})()`)};`,
    `const program=${egoProgram.toString()};`,
    "let out;",
    "try { out = await program({ createTaskSpace, useTaskSpace, listTaskSpaces, claimTaskSpace }, LIB, TABLES, CHART, OP, ARGS); }",
    "catch (error) { const message = String(error && error.message || error); out = { ok: false, code: (error && error.code && /^[A-Z0-9_]{3,60}$/.test(error.code)) ? error.code : /^[A-Z0-9_]{3,60}$/.test(message) ? message : /closed|crash|detached|target/i.test(message) ? \"PAGE_LOST\" : \"EGO_STEP_FAILED\", message: message.slice(0, 240) }; }",
    `console.log(${literal(RESULT_MARK)} + JSON.stringify(out));`,
  ].join("\n");
}
