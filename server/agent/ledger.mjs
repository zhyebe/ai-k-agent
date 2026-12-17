// Pure order, quote and ownership helpers for workflow lanes. No I/O here so
// every reconciliation rule can be exercised directly by fixtures.
import { summarizeOrderBook } from "../order-book.mjs";

export const TERMINAL = new Set(["FILLED", "CANCELLED", "REJECTED"]);
export const STATUSES = new Set(["UNKNOWN", "OPEN", "PARTIAL", ...TERMINAL]);
const finite = value => typeof value === "number" && Number.isFinite(value);

// Walk the side a market order would hit. BUY consumes asks, SELL consumes bids.
// Zero-volume levels are not executable and are skipped. Returns the worst
// level price needed for the full quantity inside `accept`.
export function walkBook(market, side, quantity, accept = () => true) {
  const book = summarizeOrderBook(market?.orderBook);
  const levels = (side === "BUY" ? book.asks : book.bids).filter(level => level.volume > 0);
  const best = levels[0]?.price ?? null;
  let depth = 0, worst = null, cost = 0;
  for (const level of levels) {
    if (!accept(level.price)) break;
    const take = Math.min(level.volume, quantity - depth);
    if (take <= 0) break;
    depth += take;
    cost += take * level.price;
    worst = level.price;
    if (depth >= quantity) break;
  }
  return { best, depth, price: depth >= quantity ? worst : null, average: depth ? cost / depth : null, status: book.status };
}

export function quoteAge(market, now) {
  const at = Date.parse(market?.observedAt || market?.orderBook?.observedAt || "");
  return Number.isFinite(at) ? now - at : Infinity;
}

// Why a quote cannot be acted on, or null. Fresh, not from the future, not
// crossed and with at least one executable level. `side` is the order side
// that would trade (BUY hits asks, SELL hits bids): a held position passes
// its exit side so a book with only the opposite side or zero depth is not
// treated as usable.
export function quoteProblem(market, now, maxAgeMs, futureToleranceMs = 1000, side = null) {
  const age = quoteAge(market, now);
  if (age < -futureToleranceMs) return "QUOTE_FUTURE";
  if (!(age <= maxAgeMs)) return "QUOTE_STALE";
  const book = summarizeOrderBook(market?.orderBook);
  const bids = book.bids.filter(level => level.volume > 0);
  const asks = book.asks.filter(level => level.volume > 0);
  if (!bids.length && !asks.length) return "BOOK_EMPTY";
  if (bids[0] && asks[0] && bids[0].price >= asks[0].price) return "QUOTE_CROSSED";
  if (side && !(side === "BUY" ? asks : bids).length) return "EXIT_SIDE_EMPTY";
  return null;
}
export function quoteUsable(market, now, maxAgeMs, futureToleranceMs = 1000, side = null) {
  return quoteProblem(market, now, maxAgeMs, futureToleranceMs, side) === null;
}

export function referencePrice(market) {
  const latest = market?.latest || market?.quote || {};
  const price = Number(latest.price ?? latest.last ?? latest.close);
  if (price > 0) return price;
  const book = summarizeOrderBook(market?.orderBook);
  return book.bestBid && book.bestAsk ? (book.bestBid + book.bestAsk) / 2 : null;
}

export function sameSymbol(market, symbol) {
  if (!symbol) return true;
  return [market?.symbol, market?.symbolName, market?.instrumentId].some(value => value && String(value) === String(symbol));
}

// Entry triggers only on an executable quote fully inside the planned zone
// with enough displayed depth for the configured quantity.
export function entryQuote(market, plan, quantity) {
  if (!(quantity > 0) || !(plan?.entryMin > 0) || !(plan?.entryMax >= plan.entryMin)) return null;
  const walk = walkBook(market, plan.action, quantity, price => price >= plan.entryMin && price <= plan.entryMax);
  if (walk.best === null || walk.best < plan.entryMin || walk.best > plan.entryMax || walk.price === null) return null;
  if (walk.price < plan.entryMin || walk.price > plan.entryMax) return null;
  return { price: walk.price, best: walk.best, depth: walk.depth };
}

export function opposite(side) { return side === "BUY" ? "SELL" : "BUY"; }

// Executable exit price for the open quantity. The trigger uses the best
// executable level; the order uses the worst level needed for the quantity.
export function exitQuote(market, position, quantity) {
  const walk = walkBook(market, opposite(position.side), quantity);
  if (walk.best === null) return null;
  return { best: walk.best, price: walk.price ?? walk.best, depth: walk.depth };
}

// A held position needs a plan with numeric stop and target (hardStop is
// optional). Missing or corrupt plans are exited at the executable book.
const price = value => finite(value) && value > 0;
export function exitPlanProblem(plan) {
  if (!plan || typeof plan !== "object") return "PLAN_MISSING";
  if (!price(plan.stop) || !price(plan.target) || (plan.hardStop != null && !price(plan.hardStop))) return "PLAN_INVALID";
  return null;
}

export function exitTrigger(position, plan, quote, now) {
  const problem = exitPlanProblem(plan);
  if (problem) return problem;
  if (plan.hardStop && (position.side === "BUY" ? quote.best <= plan.hardStop : quote.best >= plan.hardStop)) return "HARD_STOP";
  if (position.side === "BUY" ? quote.best <= plan.stop : quote.best >= plan.stop) return "STOP";
  if (position.side === "BUY" ? quote.best >= plan.target : quote.best <= plan.target) return "TARGET";
  if (finite(plan.deadline) && now >= plan.deadline) return "DEADLINE";
  if (finite(plan.expires) && now >= plan.expires) return "EXPIRED";
  return null;
}

// Fold one reconcile answer into an intent. Fill counts are cumulative per
// order and never decrease. Contradictory ids or quantities and terminal
// claims without a fill count are not evidence: the intent is left untouched
// and the answer is reported as UNKNOWN with a conflict code. An UNKNOWN
// answer is never evidence either: its order id, row ids and quantities are
// ignored so nothing is attributed from a guess.
export function applyReconcile(intent, result) {
  let status = STATUSES.has(result?.status) ? result.status : "UNKNOWN";
  if (status === "UNKNOWN") {
    intent.lastStatus = "UNKNOWN";
    return { status, delta: 0, terminal: false, zeroFill: false, code: result?.code };
  }
  const previous = intent.filledQuantity || 0;
  const filled = finite(result?.filledQuantity) && result.filledQuantity >= 0 ? result.filledQuantity : null;
  const remaining = finite(result?.remainingQuantity) && result.remainingQuantity >= 0 ? result.remainingQuantity : null;
  const ids = [...new Set([result?.positionOrderId, ...(Array.isArray(result?.positionOrderIds) ? result.positionOrderIds : [])].filter(Boolean).map(String))];
  let conflict = null;
  if (result?.orderId && intent.orderId && String(result.orderId) !== String(intent.orderId)) conflict = "ORDER_ID_CONFLICT";
  else if (intent.kind === "EXIT" && intent.positionOrderId && ids.some(id => id !== String(intent.positionOrderId))) conflict = "POSITION_ID_CONFLICT";
  else if (filled !== null && (filled > intent.quantity || filled < previous)) conflict = "FILL_QUANTITY_CONFLICT";
  else if (filled !== null && remaining !== null && filled + remaining > intent.quantity) conflict = "REMAINING_QUANTITY_CONFLICT";
  else if (status === "FILLED" && filled !== intent.quantity) conflict = filled === null ? "FILLED_QUANTITY_MISSING" : "FILLED_QUANTITY_CONFLICT";
  else if (status === "REJECTED" && filled !== null && filled > 0) conflict = "TERMINAL_FILL_CONFLICT";
  else if (status === "PARTIAL" && filled === 0) conflict = "PARTIAL_WITHOUT_FILL";
  if (conflict) {
    intent.lastStatus = "UNKNOWN";
    return { status: "UNKNOWN", delta: 0, terminal: false, zeroFill: false, conflict, code: conflict };
  }
  if (status === "OPEN" && filled > 0) status = "PARTIAL";
  if (result?.orderId && !intent.orderId) intent.orderId = String(result.orderId);
  if (intent.kind !== "EXIT" && ids.length) {
    intent.positionOrderIds = [...new Set([...(intent.positionOrderIds || []), ...ids])];
    if (!intent.positionOrderId && intent.positionOrderIds.length === 1) intent.positionOrderId = intent.positionOrderIds[0];
  }
  let delta = 0;
  if (filled !== null) {
    delta = filled - previous;
    // averagePrice is the order's cumulative average. A new fill without it
    // marks the value unknown; a later answer for the same cumulative
    // quantity may supply it. A missing price is never guessed.
    const price = finite(result.averagePrice) && result.averagePrice > 0 ? result.averagePrice : null;
    if (filled > 0 && price !== null) { intent.fillValue = price * filled; intent.priceUnknown = false; }
    else if (delta > 0) intent.priceUnknown = true;
    if (delta > 0) intent.filledQuantity = filled;
  }
  intent.lastStatus = status;
  // Zero fill is only proven by an explicit terminal answer reporting 0.
  const terminal = TERMINAL.has(status) && filled !== null;
  if (terminal) intent.status = status;
  else if (status !== "UNKNOWN" && ["SUBMITTING", "UNKNOWN"].includes(intent.status)) intent.status = "SUBMITTED";
  return { status, delta, terminal, zeroFill: terminal && (intent.filledQuantity || 0) === 0, code: result?.code };
}

export function averagePrice(intent) {
  if (intent.priceUnknown || !intent.filledQuantity || !finite(intent.fillValue)) return null;
  return intent.fillValue / intent.filledQuantity;
}

// Flat is proven only by a verified account that no longer shows any of
// these position rows (including frozen quantity) and none of this lane's orders.
export function verifiedFlat(account, positionOrderIds, orderIds = []) {
  if (account?.positionsVerified !== true || account?.openOrdersVerified !== true) return false;
  const rows = new Set((Array.isArray(positionOrderIds) ? positionOrderIds : [positionOrderIds]).filter(Boolean).map(String));
  if ((account.positions || []).some(item => rows.has(String(item.positionOrderId || "")) && (Number(item.quantity) > 0 || Number(item.frozenQuantity) > 0))) return false;
  const ids = new Set(orderIds.filter(Boolean).map(String));
  return !(account.openOrders || []).some(order => ids.has(String(order.orderId || "")));
}

// Account-scoped claims ensure a position row belongs to exactly one lane.
const claims = new Map();
export function claimPosition(accountKey, positionOrderId, owner) {
  const map = claims.get(accountKey) || new Map();
  claims.set(accountKey, map);
  const current = map.get(String(positionOrderId));
  if (current && current !== owner) return false;
  map.set(String(positionOrderId), owner);
  return true;
}
export function releasePosition(accountKey, positionOrderId, owner) {
  const map = claims.get(accountKey);
  if (map?.get(String(positionOrderId)) === owner) map.delete(String(positionOrderId));
}
export function resetClaims() { claims.clear(); }

// SHADOW and PAPER executor: fills against the lane's latest verified book at
// the intent limit. It never touches the browser's write methods.
export function simulatedExecutor(readMarket) {
  const orders = new Map();
  let sequence = 0;
  return {
    simulated: true,
    async submit(intent) {
      const orderId = "SIM-" + (++sequence) + "-" + intent.id.slice(0, 8);
      orders.set(intent.id, { orderId, status: "OPEN", filled: 0, price: intent.price, quantity: intent.quantity,
        side: intent.side, positionOrderId: intent.kind === "ENTRY" ? "SIMPOS-" + orderId : intent.positionOrderId });
      return { ok: true, orderId };
    },
    async cancel(intent) {
      const order = orders.get(intent.id);
      if (order && order.status === "OPEN") order.status = "CANCELLED";
      return { ok: true };
    },
    async reconcile(intent) {
      const order = orders.get(intent.id);
      if (!order) return { status: "REJECTED", filledQuantity: 0, code: "SIM_ORDER_MISSING" };
      if (order.status === "OPEN") {
        const walk = walkBook(readMarket(), order.side, order.quantity, price => order.side === "BUY" ? price <= order.price : price >= order.price);
        if (walk.price !== null) Object.assign(order, { status: "FILLED", filled: order.quantity, average: walk.average });
      }
      return { status: order.status, orderId: order.orderId, positionOrderId: order.positionOrderId,
        filledQuantity: order.filled, averagePrice: order.average, remainingQuantity: order.quantity - order.filled };
    },
  };
}
