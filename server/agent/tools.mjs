import { randomUUID } from "node:crypto";

export function failure(error) {
  const message = String(error?.message || "TOOL_FAILED");
  const code = error?.name === "TimeoutError" ? "TOOL_TIMEOUT"
    : /^[A-Z0-9_]{2,90}$/.test(message) ? message : "TOOL_FAILED";
  const fatal = /ACCOUNT_RESTRICTED|ACCOUNT_MISMATCH|NOT_AUTHORIZED|LOGIN_DENIED|UNKNOWN_TOOL|INVALID_ARGUMENT|EGO_USER_CONTROL|PROVIDER_HTTP_40[13]/.test(code);
  return { ok: false, code, status: fatal ? "fatal" : "retryable" };
}

// Bound even adapters that neglect their signal. The caller must reconcile a
// dispatched write before retrying. Timeout is never evidence of rejection.
export async function bounded(signal, ms, run) {
  const timer = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  combined.throwIfAborted();
  const deadline = setTimeout(() => timer.abort(new Error("TOOL_TIMEOUT")), ms);
  let onAbort;
  const interrupt = new Promise((_, reject) => {
    onAbort = () => reject(combined.reason);
    combined.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([run(combined), interrupt]); }
  finally {
    clearTimeout(deadline);
    combined.removeEventListener("abort", onAbort);
  }
}

export function toolRouter(registry, emit) {
  const tools = Object.entries(registry).filter(([, tool]) => tool.visible).map(([name, tool]) => ({
    name, description: tool.description,
    parameters: { type: "object", properties: tool.fields || {}, required: Object.keys(tool.fields || {}), additionalProperties: false },
  }));
  async function dispatch({ name, args = {}, id = randomUUID() }, signal, fromModel = false) {
    const tool = Object.hasOwn(registry, name) && registry[name];
    const trace = { name: tool ? name : "unknown", id: String(id).slice(0, 120) };
    emit("tool_start", trace);
    try {
      if (!tool || (fromModel && !tool.visible)) throw new Error("UNKNOWN_TOOL");
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { throw new Error("INVALID_ARGUMENT"); }
      }
      const fields = tool.fields || {};
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== Object.keys(fields).length
        || Object.entries(fields).some(([key, spec]) => typeof args[key] !== spec.type || (spec.enum && !spec.enum.includes(args[key])))) {
        throw new Error("INVALID_ARGUMENT");
      }
      const value = await bounded(signal, tool.timeout || 8000, abort => tool.run(args, abort));
      if (value?.ok === false) throw new Error(value.code || "TOOL_FAILED");
      emit("tool_result", { ...trace, status: "success" });
      return { ok: true, value };
    } catch (error) {
      const result = failure(error);
      emit("tool_result", { ...trace, ...result });
      signal?.throwIfAborted();
      return result;
    }
  }
  return { tools, dispatch };
}

const codeError = code => Object.assign(new Error(code), { code });

// One exclusive slot with priority order, bounded queue wait, bounded hold and
// optional preemption. Used for the account-scoped write queue and for each
// lane's browser tab so only one page-changing call runs at a time.
//
// - timeoutMs bounds the hold. On timeout (or the caller's abort) the
//   operation's signal aborts and the slot waits up to graceMs for it to
//   settle: an adapter that answers after the abort (for example a write that
//   reports definitelyNotSubmitted) is returned as its honest result. An
//   operation still running after the grace is released as wedged.
// - queueMs bounds the wait for the slot; the job is then rejected before it
//   ever runs (ORDER_QUEUE_TIMEOUT), so a caller knows nothing was dispatched.
// - A job with `preempts` aborts a running `preemptible` job of lower priority.
export function runExclusive(slot, options, operation) {
  const { priority = 1, signal = null, timeoutMs = 10000, graceMs = Math.min(2500, timeoutMs), preemptible = false, preempts = false,
    onWedged = null } = options || {};
  const queueMs = options?.queueMs ?? timeoutMs * 2 + graceMs;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const job = { priority, signal, operation, timeoutMs, graceMs, preemptible, onWedged, resolve, reject, started: false };
    function cancel() {
      if (job.started) return;
      const index = slot.jobs.indexOf(job);
      if (index >= 0) slot.jobs.splice(index, 1);
      job.cleanup();
      reject(signal?.aborted ? signal.reason : codeError("ORDER_QUEUE_TIMEOUT"));
    }
    const timer = setTimeout(cancel, queueMs);
    job.cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
    signal?.addEventListener("abort", cancel, { once: true });
    slot.jobs.push(job);
    slot.jobs.sort((a, b) => Number(b.priority) - Number(a.priority));
    const busy = slot.busy;
    if (preempts && busy?.preemptible && busy.priority < priority) busy.controller.abort(codeError("PREEMPTED"));
    void drain(slot);
  });
}

async function drain(slot) {
  if (slot.draining) return;
  slot.draining = true;
  try {
    while (slot.jobs.length) {
      const job = slot.jobs.shift();
      job.cleanup();
      job.started = true;
      const controller = new AbortController();
      const combined = job.signal ? AbortSignal.any([job.signal, controller.signal]) : controller.signal;
      slot.busy = { priority: job.priority, preemptible: job.preemptible, controller };
      const deadline = setTimeout(() => controller.abort(codeError("TOOL_TIMEOUT")), job.timeoutMs);
      const settled = Promise.resolve().then(() => {
        combined.throwIfAborted();
        return job.operation(combined);
      }).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
      let onAbort;
      const aborted = new Promise(resolve => {
        onAbort = () => resolve(null);
        if (combined.aborted) onAbort();
        else combined.addEventListener("abort", onAbort, { once: true });
      });
      let outcome = await Promise.race([settled, aborted]);
      clearTimeout(deadline);
      combined.removeEventListener("abort", onAbort);
      if (!outcome) {
        let grace;
        const late = await Promise.race([settled, new Promise(resolve => { grace = setTimeout(() => resolve(null), job.graceMs); })]);
        clearTimeout(grace);
        if (!late) { try { job.onWedged?.(); } catch {} }
        outcome = late?.ok ? late : { ok: false, error: combined.reason };
      }
      slot.busy = null;
      if (outcome.ok) job.resolve(outcome.value);
      else job.reject(outcome.error);
    }
  } finally { slot.draining = false; slot.onIdle?.(); }
}

// Only the form mutation runs inside this account-scoped queue. No sampling,
// monitoring, backoff or fill polling holds a slot. Exits rank above entries
// and preempt a running preemptible job (an entry cancel), so a slow cancel
// never keeps a stop loss waiting.
const queues = new Map();
export function writeOrder(key, priority, signal, operation, timeoutMs = 10000, options = {}) {
  signal.throwIfAborted();
  let slot = queues.get(key);
  if (!slot) {
    slot = { busy: null, jobs: [], draining: false };
    slot.onIdle = () => { if (!slot.jobs.length && queues.get(key) === slot) queues.delete(key); };
    queues.set(key, slot);
  }
  return runExclusive(slot, { priority, signal, timeoutMs, ...options }, operation);
}
