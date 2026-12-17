import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getConnectorAdapter } from "../connectors.mjs";
import { credentialTargetMatches, getCredential, initVault } from "../vault.mjs";
import { extractHaohanPageInstrument, HAO_HAN_HOST, HAO_HAN_TARGET_URL, parseHaohanAccount, parseHaohanPageSnapshot } from "../haohan.mjs";
import { egoRunner } from "./ego.mjs";
import { openLedger, resetLedgerCache } from "./ego-ledger.mjs";
import { buildEgoScript } from "./ego-site.mjs";

// Reviewed sites only. Host and entry points are pinned here, never taken
// from task input or page content.
const SITES = Object.freeze({
  "haohan-readonly": Object.freeze({ host: HAO_HAN_HOST, targetUrl: HAO_HAN_TARGET_URL }),
});
const STEP_MS = Object.freeze({ open: 30000, login: 60000, observe: 40000, account: 40000, entry: 25000, exit: 25000, cancel: 25000, recover: 40000, close: 15000, diagnose: 15000 });
const FATAL = /^(EGO_USER_CONTROL|EGO_NOT_INSTALLED|EGO_GUIDE_INCOMPATIBLE|ACCOUNT_MISMATCH|LOGIN_REJECTED|LOGIN_MANUAL_REQUIRED|TARGET_NOT_APPROVED|TARGET_MISMATCH|CREDENTIAL_[A-Z_]+|INVALID_ARGUMENT|READ_ONLY|LEDGER_UNREADABLE)$/;
// History pages read for a baseline and for a first reconcile; a deeper read
// runs only when the first window does not reach back to the baseline.
const HISTORY_PAGES = 3;
const HISTORY_DEEP_PAGES = 10;
// A dispatched order still absent this long after the click is reported with
// its own code so the block is visible. Absence is never terminal evidence:
// a lost receipt may be booked late, so the intent stays UNKNOWN.
export const ABSENT_SETTLE_MS = 8000;
const TERMINAL = new Set(["FILLED", "CANCELLED", "REJECTED"]);

let defaultRunner = null;
const accounts = new Map();

function codeError(code) {
  return Object.assign(new Error(code), { code });
}
const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
const compact = (value) => String(value ?? "").replace(/\s+/g, "").toLowerCase();
const sideOf = (value) => /买|多|buy|long/i.test(String(value)) ? "BUY" : /卖|空|sell|short/i.test(String(value)) ? "SELL" : "";
const kindOf = (value) => /转让/.test(String(value)) ? "EXIT" : /订立/.test(String(value)) ? "ENTRY" : "";
const samePrice = (left, right) => Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(right));
const number = (value) => {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  if (!raw || raw === "--") return null;
  const parsed = Number(raw.match(/[-+]?\d+(?:\.\d+)?/)?.[0]);
  return Number.isFinite(parsed) ? parsed : null;
};
const CODE = /^([A-Z][A-Z0-9_.-]{1,24})(?:\s+|$)/;
const codeOf = (item) => String(item?.symbol || String(item?.symbolName || "").trim().match(CODE)?.[1] || "");
const nameOf = (item) => compact(String(item?.symbolName || "").trim().replace(CODE, ""));
const splitIds = (value) => String(value || "").split(/[,，;；\s]+/).map((item) => item.trim()).filter(Boolean);

// In-process lock per account; durable state lives in the ledger.
function accountState(key) {
  if (!accounts.has(key)) accounts.set(key, { lock: Promise.resolve() });
  return accounts.get(key);
}

// Test hook. Drops in-process locks and the ledger cache, as a restart would.
export function resetWorkflowBrowserState() {
  accounts.clear();
  resetLedgerCache();
  defaultRunner = null;
}

// Every order row with its status, including terminal rows from history.
export function parseOrderRows(tables = []) {
  const orders = [];
  for (const table of tables) {
    if (table.loading) continue;
    const header = table.rows?.find((row) => row.some((cell) => String(cell).trim() === "委托单号"));
    if (!header) continue;
    const index = (...labels) => header.findIndex((cell) => labels.includes(String(cell).replace(/\s+/g, "")));
    const at = (row, ...labels) => {
      const position = index(...labels);
      return position >= 0 ? String(row[position] ?? "").trim() : "";
    };
    for (const row of table.rows.slice(table.rows.indexOf(header) + 1)) {
      const orderId = at(row, "委托单号");
      if (!orderId || /暂无数据|合计/.test(row.join(" "))) continue;
      orders.push({ source: table.kind, orderId, symbolName: at(row, "商品名称"), symbol: at(row, "商品代码"),
        side: sideOf(at(row, "买|卖", "买卖")), kind: kindOf(at(row, "订立|转让")), orderPrice: number(at(row, "委托价格")),
        quantity: number(at(row, "委托数量")), filledQuantity: number(at(row, "已成交数量", "成交数量")),
        remainingQuantity: number(at(row, "未成交数量")), averagePrice: number(at(row, "成交均价", "成交价格")),
        status: at(row, "状态"), positionOrderId: at(row, "持仓单号") });
    }
  }
  return orders;
}

function terminalOf(status) {
  if (/部分成交后撤单|已撤单|已撤销|撤单成功/.test(status)) return "CANCELLED";
  if (/已成交|全部成交/.test(status)) return "FILLED";
  if (/拒|失败|废单|无效|驳回/.test(status)) return "REJECTED";
  if (/^(已委托|部分成交|未成交|待成交|已报)$/.test(status)) return "OPEN";
  return "";
}

// Same instrument only. Two explicit codes must be equal; without both codes
// the display names must be equal, never a substring of one another.
export function matchesInstrument(row, intent) {
  const left = codeOf(row), right = codeOf(intent);
  if (left && right) return left === right;
  const a = nameOf(row), b = nameOf(intent);
  return Boolean(a && b && a === b);
}

function normalizeAccount(account) {
  return {
    positionsVerified: account.positionsVerified === true,
    openOrdersVerified: account.openOrdersVerified === true,
    positions: account.positions.map((item) => ({ ...item, sideText: item.side, side: sideOf(item.side) })),
    openOrders: account.openOrders.map((item) => ({ ...item, sideText: item.side, side: sideOf(item.side), kind: kindOf(item.orderKind) })),
    availableFunds: account.availableFunds, equity: account.equity,
  };
}

// Decide one intent's state from a fresh, verified account read. Pure and
// strict: anything not proven by exact ids and quantities stays UNKNOWN.
// owners maps order and detail ids to their owning lane key. options:
// rivals (other unresolved writes with the same terms and no order id),
// historyLoaded, historyCovered (loaded pages reach back to the baseline),
// exited (detail id to quantity this owner's exits already filled), now.
export function reconcileEvidence(intent, record, account, history, owners, owner, options = {}) {
  const opts = typeof options === "number" ? { rivals: options } : options || {};
  const rivals = opts.rivals || 0;
  const historyLoaded = opts.historyLoaded ?? history.length > 0;
  const historyCovered = opts.historyCovered ?? historyLoaded;
  const now = opts.now ?? Date.now();
  const claimed = (id) => owners.has(id);
  const foreign = (id) => claimed(id) && owners.get(id) !== owner;
  const unknown = (code, extra = {}) => ({ status: "UNKNOWN", code, ...extra });
  const open = parseOrderRows((account.tables || []).filter((table) => table.kind === "currentOrders"));
  const rows = [...open, ...history];
  const terms = (row) => row.kind === intent.kind && row.side === intent.side && matchesInstrument(row, intent)
    && row.quantity === intent.quantity && row.orderPrice != null && samePrice(row.orderPrice, intent.price)
    && (intent.kind !== "EXIT" || row.positionOrderId === intent.positionOrderId);
  if (intent.orderId && record?.orderId && intent.orderId !== record.orderId) return unknown("ORDER_ID_CONFLICT");
  let orderId = intent.orderId || record?.orderId || "";
  if (!orderId) {
    // Without a known id, attribute only a row created after this write's
    // own baseline, unclaimed, with every term equal, and with no rival.
    if (!record?.preOrderIds) return unknown("ORDER_BASELINE_MISSING");
    const preOrders = new Set(record.preOrderIds);
    const preHistory = Array.isArray(record.preHistoryIds) ? new Set(record.preHistoryIds) : null;
    const fresh = (row) => !preOrders.has(row.orderId) && !claimed(row.orderId)
      && (row.source === "currentOrders" || (preHistory && historyCovered && !preHistory.has(row.orderId)));
    const ids = [...new Set(rows.filter((row) => fresh(row) && terms(row)).map((row) => row.orderId))];
    if (ids.length > 1 || (ids.length === 1 && rivals)) return unknown("ORDER_ATTRIBUTION_AMBIGUOUS");
    if (!ids.length) {
      if (!historyLoaded) return unknown("ORDER_NOT_FOUND", { needsHistory: true });
      if (!historyCovered) return unknown("HISTORY_WINDOW_INCOMPLETE", { needsDeepHistory: true });
      // Complete, covering reads without the order are still not proof.
      const settled = Number.isFinite(record.dispatchedAt) && now - record.dispatchedAt >= ABSENT_SETTLE_MS;
      return unknown(settled ? "ORDER_ABSENT_UNPROVEN" : "ORDER_NOT_FOUND");
    }
    orderId = ids[0];
  }
  if (foreign(orderId)) return unknown("ORDER_CLAIMED_BY_OTHER");
  const live = open.filter((row) => row.orderId === orderId);
  const past = history.filter((row) => row.orderId === orderId);
  if (live.length > 1 || past.length > 1) return unknown("ORDER_ROW_DUPLICATE", { orderId });
  const row = live[0] || past[0];
  if (!row) {
    if (!historyLoaded) return unknown("ORDER_TERMINAL_UNPROVEN", { orderId, needsHistory: true });
    if (!historyCovered) return unknown("HISTORY_WINDOW_INCOMPLETE", { orderId, needsDeepHistory: true });
    return unknown("ORDER_TERMINAL_UNPROVEN", { orderId });
  }
  // Every term of the row must be this intent's: an id is not enough.
  if (!terms(row)) return unknown("ORDER_MISMATCH", { orderId });
  const state = live.length ? "OPEN" : terminalOf(row.status);
  const filled = row.filledQuantity;
  if (!state || (state === "OPEN" && past.length)) return unknown("ORDER_STATUS_UNKNOWN", { orderId });
  if (filled == null || filled < 0 || filled > intent.quantity) return unknown("FILLED_QUANTITY_UNKNOWN", { orderId });
  const positions = account.positions;
  const base = { orderId, filledQuantity: filled, averagePrice: row.averagePrice ?? undefined };
  if (intent.kind === "EXIT") {
    const held = positions.find((item) => item.positionOrderId === intent.positionOrderId);
    const left = held ? held.quantity : 0;
    if (state === "OPEN") return { status: filled > 0 ? "PARTIAL" : "OPEN", ...base, remainingQuantity: row.remainingQuantity ?? undefined, positionOrderId: intent.positionOrderId };
    if (state === "REJECTED" && filled !== 0) return unknown("TERMINAL_FILL_CONFLICT", { orderId });
    if (state === "FILLED" && filled !== row.quantity) return unknown("FILLED_QUANTITY_UNKNOWN", { orderId });
    // The detail row must show exactly the unfilled remainder, unfrozen.
    if (left !== intent.quantity - filled || (held && held.frozenQuantity > 0)) return unknown("POSITION_UNVERIFIED", { orderId });
    return { status: state, ...base, remainingQuantity: 0, positionOrderId: intent.positionOrderId };
  }
  if (state === "REJECTED") return filled === 0 ? { status: "REJECTED", ...base, remainingQuantity: 0 } : unknown("TERMINAL_FILL_CONFLICT", { orderId });
  if (state === "FILLED" && filled !== row.quantity) return unknown("FILLED_QUANTITY_UNKNOWN", { orderId });
  if (filled === 0) {
    if (state === "OPEN") return { status: "OPEN", ...base, remainingQuantity: row.remainingQuantity ?? undefined };
    if (state === "CANCELLED") return { status: "CANCELLED", ...base, remainingQuantity: 0 };
    return unknown("FILLED_QUANTITY_UNKNOWN", { orderId });
  }
  // Positive fill: detail rows come only from explicit links, the order row's
  // own 持仓单号 and ids already proven for this write. Their held quantity
  // plus what this owner already exited must equal the cumulative fill.
  const ids = [...new Set([...(record?.positionOrderIds || []), ...splitIds(row.positionOrderId)])];
  if (!ids.length) return unknown("POSITION_LINK_MISSING", { orderId });
  if (ids.some(foreign)) return unknown("POSITION_CLAIMED_BY_OTHER", { orderId });
  const exited = opts.exited || new Map();
  let total = 0;
  for (const id of ids) {
    const held = positions.find((item) => item.positionOrderId === id);
    if (held && (held.side !== intent.side || !matchesInstrument(held, intent))) return unknown("POSITION_MISMATCH", { orderId });
    total += (held ? held.quantity : 0) + (exited.get(id) || 0);
  }
  if (total !== filled) return unknown("POSITION_UNVERIFIED", { orderId, filledQuantity: filled });
  const status = state === "OPEN" ? "PARTIAL" : state;
  return { status, ...base, remainingQuantity: state === "OPEN" ? row.remainingQuantity ?? undefined : 0,
    positionOrderId: ids.length === 1 ? ids[0] : undefined, positionOrderIds: ids };
}

function validIntent(intent, task, now) {
  if (!intent || typeof intent !== "object") return "INVALID_ARGUMENT";
  const { id, kind, side, price, quantity, symbol, expires } = intent;
  if (typeof id !== "string" || !id || id.length > 200 || !["ENTRY", "EXIT"].includes(kind) || !["BUY", "SELL"].includes(side)) return "INVALID_ARGUMENT";
  if (!(Number.isFinite(price) && price > 0) || !Number.isSafeInteger(quantity) || quantity <= 0) return "INVALID_ARGUMENT";
  if (symbol !== task.symbol) return "SYMBOL_MISMATCH";
  if (kind === "EXIT" && (typeof intent.positionOrderId !== "string" || !intent.positionOrderId)) return "INVALID_ARGUMENT";
  if (!Number.isFinite(expires) || expires <= now) return "INTENT_EXPIRED";
  if (kind === "ENTRY" && Number.isFinite(intent.entryMin) && Number.isFinite(intent.entryMax) && (price < intent.entryMin || price > intent.entryMax)) return "PRICE_OUTSIDE_PLAN";
  return "";
}

export async function createWorkflowBrowser({ task, lane, readOnly = false, emit = () => {}, diagnose = async () => {}, skills = new Map(), runner, now = Date.now, dataDir, lockWaitMs = 15000 } = {}) {
  // Lane 0 exists only as the read-only single analysis.
  if (!task || !Number.isSafeInteger(lane) || lane < 0 || (lane === 0 && readOnly !== true)) throw codeError("INVALID_ARGUMENT");
  const adapterId = task.target?.adapterId || "haohan-readonly";
  const adapter = getConnectorAdapter(adapterId);
  const site = SITES[adapterId];
  let target;
  try { target = new URL(task.target?.url || site?.targetUrl || ""); } catch { throw codeError("TARGET_NOT_APPROVED"); }
  if (!adapter || !site || adapter.reviewStatus !== "APPROVED" || target.protocol !== "https:" || target.hostname !== site.host || !adapter.match({ url: target.href })) {
    throw codeError("TARGET_NOT_APPROVED");
  }
  const loginUrl = new URL(adapter.login.entryUrl);
  if (loginUrl.protocol !== "https:" || loginUrl.hostname !== site.host) throw codeError("TARGET_NOT_APPROVED");
  const engine = runner || (defaultRunner ||= egoRunner());
  const credentialRef = String(task.target?.credentialRef || "");
  const accountKey = `${adapterId}:${credentialRef ? hash(credentialRef).slice(0, 24) : `task:${hash(task.id).slice(0, 24)}`}`;
  const shared = accountState(accountKey);
  const ledger = await openLedger(accountKey, { dataDir });
  const laneName = readOnly && lane === 0 ? "analysis" : `lane-${lane}`;
  const spaceName = `axiom-${hash(`${task.id}`).slice(0, 12)}-${laneName}`;
  const common = () => ({ space: spaceName, host: site.host, targetUrl: target.href, adapterId, accountHash: ledger.fingerprint });
  const owner = `${hash(task.id).slice(0, 16)}:${laneName}`;
  const owners = () => ledger.owners();
  // Other unresolved writes on this account with the same terms and no
  // proven order id: any of them could own a matching new row.
  const rivalsOf = (intent) => ledger.records().filter((item) => item.intentId !== intent.id && !item.closedAt && !item.orderId
    && item.kind === intent.kind && item.side === intent.side && item.symbol === intent.symbol && item.quantity === intent.quantity
    && samePrice(item.price, intent.price)).length;
  // Quantity this owner's own exits already filled, per detail id.
  const exitedBy = () => {
    const map = new Map();
    for (const item of ledger.records()) {
      if (item.owner !== owner || item.kind !== "EXIT" || !(item.filledQuantity > 0)) continue;
      map.set(item.positionOrderId, (map.get(item.positionOrderId) || 0) + item.filledQuantity);
    }
    return map;
  };
  let secrets = [];

  const redact = (text, limit = 240) => {
    let value = String(text ?? "");
    for (const secret of secrets) if (secret) value = value.split(secret).join("[redacted]");
    return value.replace(/\b1\d{10}\b/g, (match) => `${match.slice(0, 3)}****${match.slice(-4)}`).slice(0, limit);
  };
  const classify = (code) => FATAL.test(code) ? "fatal" : "retryable";
  async function persist() {
    try { await ledger.save(); return true; }
    catch { emit("browser_ledger", { lane, status: "persist_failed" }); return false; }
  }

  async function capture() {
    const file = path.join(os.tmpdir(), `axiom-diag-${hash(`${spaceName}${now()}${Math.random()}`).slice(0, 16)}.png`);
    try {
      const shot = await engine.run(buildEgoScript("diagnose", { ...common(), budgetMs: STEP_MS.diagnose, screenshotPath: file }), AbortSignal.timeout(STEP_MS.diagnose), STEP_MS.diagnose);
      if (!shot?.ok) return;
      if (shot.redacted) { emit("browser_diagnose", { lane, redacted: String(shot.redacted).slice(0, 40) }); return; }
      const image = await fs.readFile(shot.screenshot || file).catch(() => null);
      await diagnose({ screenshot: image ? image.toString("base64") : "", snapshot: redact(shot.snapshot, 60000) });
    } catch {}
    finally { await fs.rm(file, { force: true }).catch(() => {}); }
  }

  // One bounded ego round with structured events and failure diagnostics.
  async function step(op, args, signal) {
    signal?.throwIfAborted?.();
    const startedAt = now();
    emit("browser_step", { op, lane });
    let result;
    try { result = await engine.run(buildEgoScript(op, { ...common(), budgetMs: STEP_MS[op] - 1000, ...args }), signal, STEP_MS[op]); }
    catch (error) { result = { ok: false, code: /^[A-Z0-9_]{3,60}$/.test(String(error?.message)) ? error.message : "EGO_STEP_FAILED", interrupted: true }; }
    if (!result || typeof result !== "object") result = { ok: false, code: "EGO_NO_RESULT", interrupted: true };
    const code = result.ok ? "" : String(result.code || "EGO_STEP_FAILED");
    for (const event of result.events || []) {
      const data = { op, lane, type: String(event.type).slice(0, 40) };
      for (const key of ["stage", "kind", "accepted", "ok", "closed", "cancelled"]) if (event[key] !== undefined) data[key] = typeof event[key] === "string" ? event[key].slice(0, 40) : event[key];
      emit("browser_page_event", data);
    }
    emit("browser_result", { op, lane, status: result.ok ? "success" : classify(code), ...(code ? { code } : {}), ms: now() - startedAt });
    if (!result.ok && !["diagnose", "close"].includes(op) && code !== "EGO_USER_CONTROL" && code !== "ABORTED") await capture();
    return result;
  }
  const failed = (result) => ({ ok: false, code: String(result.code || "EGO_STEP_FAILED"), status: classify(String(result.code)) });

  // Bootstrap SKILL.md first, then the version-matched runtime guide the
  // fixed script depends on. Events carry only sizes and digests.
  let guideChecked = false;
  async function ensureGuide(signal) {
    if (guideChecked) return;
    const skill = skills?.get?.("ego-browser");
    if (skill?.load) {
      let text = "";
      try { text = String(await skill.load() ?? ""); } catch { text = ""; }
      if (!/ego-browser skill/.test(text)) throw codeError("EGO_SKILL_INVALID");
      emit("ego_skill_loaded", { name: "ego-browser", bytes: text.length, digest: hash(text).slice(0, 12) });
    } else emit("ego_skill_missing", { name: "ego-browser" });
    if (engine.guide) {
      const guide = await engine.guide(signal);
      emit("ego_guide", { version: String(guide.version).slice(0, 20), ...(guide.bytes ? { bytes: guide.bytes } : {}) });
    }
    guideChecked = true;
  }

  // Closes entry writes whose detail rows are all gone and terminal writes
  // without exposure, so a later account change is not blocked by them.
  function closeFinished(account) {
    if (!account.positionsVerified) return false;
    let changed = false;
    const present = new Set(account.positions.map((item) => item.positionOrderId));
    for (const item of ledger.records()) {
      if (item.closedAt || !TERMINAL.has(item.status)) continue;
      const held = item.kind === "ENTRY" ? item.positionOrderIds.some((id) => present.has(id)) : false;
      if (!held) { item.closedAt = now(); changed = true; }
    }
    return changed;
  }

  async function readAccount(signal, history = 0) {
    const raw = await step("account", { history: history > 0, historyPages: history || HISTORY_PAGES }, signal);
    if (!raw.ok) return { ok: false, code: raw.code };
    const tables = raw.tables || [];
    const parsed = parseHaohanAccount(String(raw.visibleText || ""), tables);
    const historyTables = tables.filter((table) => table.kind === "historyOrders");
    const account = normalizeAccount(parsed);
    if (closeFinished(account)) await persist();
    return { ok: true, raw, account,
      history: history ? parseOrderRows(historyTables) : [],
      historyVerified: history > 0 && historyTables.length > 0 && historyTables.every((table) => !table.loading),
      historyTruncated: historyTables.some((table) => table.truncated) };
  }

  // Account-scoped: only form writes run here, normally already ordered by
  // the caller's writeOrder queue. Waiting on an abandoned earlier write is
  // bounded and returns before anything is sent.
  async function serialized(signal, work) {
    const previous = shared.lock;
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    shared.lock = previous.then(() => mine);
    let timer, onAbort;
    try {
      const turn = await Promise.race([
        previous.then(() => "ready"),
        new Promise((resolve) => { timer = setTimeout(() => resolve("busy"), lockWaitMs); }),
        new Promise((resolve) => { onAbort = () => resolve("aborted"); signal?.addEventListener("abort", onAbort, { once: true }); if (signal?.aborted) onAbort(); }),
      ]);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (turn === "busy") return { ok: false, code: "ACCOUNT_WRITE_BUSY", definitelyNotSubmitted: true };
      if (turn === "aborted") return { ok: false, code: "ABORTED", definitelyNotSubmitted: true };
      return await work();
    } finally { clearTimeout(timer); release(); }
  }

  function verifiedHistory(read, record) {
    const pre = new Set(record?.preHistoryIds || []);
    // Newest-first pages: a capped read still covers every row since the
    // baseline once it reaches a row that existed before the write.
    const covered = read.historyVerified && (!read.historyTruncated || read.history.some((row) => pre.has(row.orderId)));
    return { historyLoaded: read.historyVerified, historyCovered: covered };
  }

  function evaluate(intent, record, read) {
    return reconcileEvidence(intent, record, { ...read.account, tables: read.raw.tables }, read.history, owners(), owner, {
      rivals: rivalsOf(intent), exited: exitedBy(), now: now(), ...verifiedHistory(read, record) });
  }

  // Fold proven ids into the durable record. Unknown evidence may carry only
  // an order id that passed every term check; never detail rows.
  function fold(intent, record, evidence) {
    if (!record) return;
    const map = owners();
    if (evidence.orderId && !record.orderId && (!map.has(evidence.orderId) || map.get(evidence.orderId) === owner)
      && !/MISMATCH|CLAIMED|CONFLICT|DUPLICATE/.test(evidence.code || "")) record.orderId = evidence.orderId;
    if (evidence.status === "UNKNOWN") return;
    for (const id of evidence.positionOrderIds || []) if (!record.positionOrderIds.includes(id)) record.positionOrderIds.push(id);
    if (Number.isFinite(evidence.filledQuantity) && evidence.filledQuantity >= (record.filledQuantity || 0)) record.filledQuantity = evidence.filledQuantity;
    record.status = evidence.status;
    if (TERMINAL.has(evidence.status) && (intent.kind === "EXIT" || !(record.filledQuantity > 0))) record.closedAt = now();
  }

  return {
    lane,
    readOnly: Boolean(readOnly),
    space: spaceName,
    async open(signal) {
      try { await ensureGuide(signal); } catch (error) { return { ok: false, code: error.code || "EGO_GUIDE_UNAVAILABLE", status: "fatal" }; }
      const result = await step("open", {}, signal);
      return result.ok ? { ok: true } : failed(result);
    },
    async login(signal) {
      await initVault();
      const ownerIds = [task.target?.credentialOwnerUserId, task.ownerUserId].filter(Boolean).map(String);
      const credential = credentialRef ? getCredential(credentialRef, { ownerUserIds: ownerIds }) : null;
      if (!credential) return { ok: false, code: "CREDENTIAL_REF_NOT_FOUND", status: "fatal" };
      if (credential.target?.url && !credentialTargetMatches(credential.target, { type: "website", url: target.href })) return { ok: false, code: "CREDENTIAL_TARGET_MISMATCH", status: "fatal" };
      if (credential.target?.adapterId && credential.target.adapterId !== adapterId) return { ok: false, code: "CREDENTIAL_TARGET_MISMATCH", status: "fatal" };
      secrets = [credential.username, credential.password];
      // A live session proves only whose it is. It is reused only when this
      // exact credential already signed in to that account; otherwise the
      // managed credential signs in again on this task's own page.
      const digest = hash(`axiom-login-binding\n${adapterId}\n${credential.username}\n${credential.password}`);
      const bound = ledger.binding;
      const trusted = Boolean(bound && bound.credential === digest && bound.fingerprint && bound.fingerprint === ledger.fingerprint);
      const signIn = (forceLogin) => step("login", {
        accountHash: "", forceLogin, loginUrl: loginUrl.href, username: credential.username, password: credential.password,
        usernameSelector: adapter.login.usernameSelector, passwordSelector: adapter.login.passwordSelector,
        consentSelector: adapter.login.consentSelector, successUrlPattern: adapter.login.successUrlPattern,
        successTimeoutMs: adapter.login.successTimeoutMs,
      }, signal);
      let result = await signIn(!trusted);
      if (!result.ok) return failed(result);
      // The site's own account id, hashed.
      if (!result.userId) return { ok: false, code: "ACCOUNT_UNVERIFIED", status: "retryable" };
      let fingerprint = hash(`${adapterId}:${result.userId}`);
      if (result.fresh !== true && !(trusted && fingerprint === bound.fingerprint)) {
        emit("browser_account", { lane, status: "reverify" });
        result = await signIn(true);
        if (!result.ok) return failed(result);
        if (!result.userId) return { ok: false, code: "ACCOUNT_UNVERIFIED", status: "retryable" };
        fingerprint = hash(`${adapterId}:${result.userId}`);
      }
      if (result.fresh !== true && !trusted) return { ok: false, code: "ACCOUNT_UNVERIFIED", status: "retryable" };
      // A different account behind the credential stops all work while any
      // write or holding is open; with nothing open it is adopted.
      if (ledger.fingerprint && ledger.fingerprint !== fingerprint) {
        if (ledger.outstanding()) return { ok: false, code: "ACCOUNT_MISMATCH", status: "fatal" };
        emit("browser_account", { lane, status: "changed" });
      }
      if (ledger.fingerprint !== fingerprint || bound?.credential !== digest || bound?.fingerprint !== fingerprint) {
        ledger.setFingerprint(fingerprint);
        ledger.setBinding({ credential: digest, fingerprint });
        if (!await persist()) return { ok: false, code: "LEDGER_PERSIST_FAILED", status: "retryable" };
      }
      return { ok: true };
    },
    async recover(signal) {
      const result = await step("recover", {}, signal);
      return result.ok ? { ok: true } : failed(result);
    },
    async close(signal) {
      const result = await step("close", {}, signal);
      return result.ok ? { ok: true } : failed(result);
    },
    async observe(signal) {
      const raw = await step("observe", { symbol: task.symbol, symbolName: String(task.target?.selectedSymbolName || task.symbolName || "") }, signal);
      if (!raw.ok) return failed(raw);
      // The page's own product evidence, never the task's symbol in its place.
      const shown = extractHaohanPageInstrument({ visibleText: raw.visibleText, title: raw.title });
      if (raw.instrument?.symbol !== task.symbol || shown.symbol !== task.symbol) return { ok: false, code: "PAGE_INSTRUMENT_UNVERIFIED", status: classify("PAGE_INSTRUMENT_UNVERIFIED") };
      const snapshot = { url: raw.url, title: raw.title, visibleText: raw.visibleText, tables: raw.tables || [], klines: raw.chart?.klines || [], capturedAt: raw.capturedAt };
      const market = parseHaohanPageSnapshot(snapshot, { symbol: task.symbol, timeframe: task.timeframe || "15m", now: now() });
      if (!market.ok) return { ok: false, code: market.code, status: classify(market.code) };
      return { ok: true, symbol: market.symbol, symbolName: market.symbolName, observedAt: market.observedAt, orderBook: market.pageView.orderBook,
        latest: market.quote, history: market.history, ticks: market.ticks, account: normalizeAccount(market.account) };
    },
    async submit(intent, signal) {
      if (readOnly) return { ok: false, code: "READ_ONLY", definitelyNotSubmitted: true };
      const invalid = validIntent(intent, task, now());
      if (invalid) return { ok: false, code: invalid, definitelyNotSubmitted: true };
      // A write that may have reached the site is never sent again; only reconcile.
      if (ledger.record(intent.id)) return { ok: false, code: "SUBMIT_ALREADY_DISPATCHED" };
      if (!ledger.fingerprint) return { ok: false, code: "ACCOUNT_UNVERIFIED", definitelyNotSubmitted: true };
      return serialized(signal, async () => {
        if (ledger.record(intent.id)) return { ok: false, code: "SUBMIT_ALREADY_DISPATCHED" };
        const before = await readAccount(signal, HISTORY_PAGES);
        if (!before.ok) return { ok: false, code: before.code, definitelyNotSubmitted: true };
        const { account } = before;
        if (!account.positionsVerified || !account.openOrdersVerified || !before.historyVerified) return { ok: false, code: "ACCOUNT_UNVERIFIED", definitelyNotSubmitted: true };
        const map = owners();
        if (intent.kind === "EXIT") {
          // Only a detail row this owner proved from its own entry.
          const row = account.positions.find((item) => item.positionOrderId === intent.positionOrderId);
          if (map.get(intent.positionOrderId) !== owner) return { ok: false, code: "POSITION_NOT_OWNED", definitelyNotSubmitted: true };
          if (!row || !matchesInstrument(row, intent) || !row.side || row.side === intent.side || row.quantity !== intent.quantity || (row.frozenQuantity || 0) !== 0) {
            return { ok: false, code: "POSITION_ROW_MISMATCH", definitelyNotSubmitted: true };
          }
          if (account.openOrders.some((order) => order.kind === "EXIT" && order.positionOrderId === intent.positionOrderId)) return { ok: false, code: "EXIT_ORDER_IN_FLIGHT", definitelyNotSubmitted: true };
        }
        if (now() >= intent.expires) return { ok: false, code: "INTENT_EXPIRED", definitelyNotSubmitted: true };
        if (signal?.aborted) return { ok: false, code: "ABORTED", definitelyNotSubmitted: true };
        const record = { intentId: intent.id, owner, lane, kind: intent.kind, side: intent.side, symbol: intent.symbol, price: intent.price,
          quantity: intent.quantity, positionOrderId: intent.positionOrderId || "", orderId: "", positionOrderIds: [], filledQuantity: 0,
          preOrderIds: account.openOrders.map((item) => item.orderId), prePositionIds: account.positions.map((item) => item.positionOrderId),
          preHistoryIds: before.history.map((item) => item.orderId), preHistoryTruncated: before.historyTruncated,
          state: "DISPATCHING", createdAt: now(), dispatchedAt: now(), status: "UNKNOWN" };
        // Durable before the round: a killed or timed-out round may have clicked.
        ledger.put(record);
        if (!await persist()) {
          ledger.put({ ...record, state: "NOT_SENT", closedAt: now() });
          await persist();
          return { ok: false, code: "LEDGER_PERSIST_FAILED", definitelyNotSubmitted: true };
        }
        const op = intent.kind === "EXIT" ? "exit" : "entry";
        const written = await step(op, { side: intent.side, price: intent.price, quantity: intent.quantity, symbol: intent.symbol,
          symbolName: intent.symbolName || "", positionOrderId: intent.positionOrderId || "", expires: intent.expires,
          entryMin: intent.entryMin, entryMax: intent.entryMax }, signal);
        if (!written.ok && written.dispatched === false) {
          Object.assign(record, { state: "NOT_SENT", status: "NOT_SENT", closedAt: now() });
          await persist();
          return { ok: false, code: written.code, definitelyNotSubmitted: true };
        }
        Object.assign(record, { state: "DISPATCHED", stage: String(written.stage || "UNKNOWN").slice(0, 20), outcome: written.ok ? "ACCEPTED" : "UNKNOWN" });
        await persist();
        emit("order_dispatched", { lane, intentId: intent.id, kind: intent.kind, stage: record.stage });
        // Attribute while still serialized: no other write can add rows now.
        let evidence = { status: "UNKNOWN", code: "SUBMIT_UNVERIFIED" };
        try {
          let after = await readAccount(signal, 0);
          if (after.ok && after.account.openOrdersVerified && after.account.positionsVerified) {
            evidence = evaluate(intent, record, after);
            if (evidence.needsHistory || evidence.needsDeepHistory) {
              after = await readAccount(signal, evidence.needsDeepHistory ? HISTORY_DEEP_PAGES : HISTORY_PAGES);
              if (after.ok && after.account.openOrdersVerified && after.account.positionsVerified && after.historyVerified) evidence = evaluate(intent, record, after);
            }
          }
        } catch {}
        fold(intent, record, evidence);
        await persist();
        const ids = { ...(record.orderId ? { orderId: record.orderId } : {}),
          ...(intent.kind === "EXIT" ? { positionOrderId: intent.positionOrderId } : evidence.positionOrderId ? { positionOrderId: evidence.positionOrderId } : {}) };
        return written.ok ? { ok: true, ...ids } : { ok: false, code: written.code || "SUBMIT_UNKNOWN", ...ids };
      });
    },
    async cancel(intent, signal) {
      if (readOnly) return { ok: false, code: "READ_ONLY", definitelyNotSubmitted: true };
      const record = intent?.id ? ledger.record(intent.id) : null;
      const orderId = intent?.orderId || record?.orderId;
      if (typeof orderId !== "string" || !orderId) return { ok: false, code: "ORDER_ID_REQUIRED", definitelyNotSubmitted: true };
      if (owners().get(orderId) !== owner) return { ok: false, code: "ORDER_NOT_OWNED", definitelyNotSubmitted: true };
      return serialized(signal, async () => {
        const result = await step("cancel", { orderId }, signal);
        if (!result.ok && result.dispatched === false) return { ok: false, code: result.code, definitelyNotSubmitted: true };
        if (record) { record.cancelRequestedAt = now(); await persist(); }
        return result.ok ? { ok: true, orderId } : { ok: false, code: result.code || "CANCEL_UNKNOWN", orderId };
      });
    },
    async reconcile(intent, signal) {
      if (!intent || typeof intent.id !== "string" || !["ENTRY", "EXIT"].includes(intent.kind) || !["BUY", "SELL"].includes(intent.side)) return { status: "UNKNOWN", code: "INVALID_ARGUMENT" };
      const record = ledger.record(intent.id);
      if (record && record.owner !== owner) return { status: "UNKNOWN", code: "INTENT_OWNED_BY_OTHER" };
      if (record?.state === "NOT_SENT" && !record.orderId) return { status: "REJECTED", filledQuantity: 0, remainingQuantity: 0, code: "NOT_DISPATCHED" };
      // Reads after the latest write: counts, terms and ids are fresh.
      const full = { ...intent, symbol: intent.symbol || record?.symbol, quantity: intent.quantity ?? record?.quantity, price: intent.price ?? record?.price,
        positionOrderId: intent.positionOrderId || record?.positionOrderId || "" };
      let read = await readAccount(signal, 0);
      if (!read.ok) return { status: "UNKNOWN", code: read.code };
      if (!read.account.positionsVerified || !read.account.openOrdersVerified) return { status: "UNKNOWN", code: "ACCOUNT_UNVERIFIED" };
      let evidence = evaluate(full, record, read);
      for (const pages of [HISTORY_PAGES, HISTORY_DEEP_PAGES]) {
        if (!(evidence.needsHistory || evidence.needsDeepHistory)) break;
        if (pages === HISTORY_PAGES && evidence.needsDeepHistory) continue;
        read = await readAccount(signal, pages);
        if (!read.ok) return { status: "UNKNOWN", code: read.code };
        if (!read.account.positionsVerified || !read.account.openOrdersVerified || !read.historyVerified) return { status: "UNKNOWN", code: "ACCOUNT_UNVERIFIED" };
        evidence = evaluate(full, record, read);
      }
      delete evidence.needsHistory;
      delete evidence.needsDeepHistory;
      if (evidence.status === "UNKNOWN") delete evidence.positionOrderIds;
      fold(full, record, evidence);
      if (record) await persist();
      emit("browser_reconcile", { lane, intentId: intent.id, status: evidence.status, ...(evidence.code ? { code: evidence.code } : {}) });
      return evidence;
    },
  };
}
