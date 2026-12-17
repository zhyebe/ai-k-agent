// Durable per-account write ledger for the agent browser. Holds the account
// fingerprint, every write's pre-click baseline, dispatch state and the
// order and detail ids proven to belong to it. Encrypted with the existing
// local secret, one private file per account, never shown to model or UI.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const VERSION = 1;
const RETAIN_MS = 3 * 24 * 3600 * 1000;
const cache = new Map();

const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
function codeError(code) { return Object.assign(new Error(code), { code }); }

export function ledgerDirectory(dataDir) {
  return path.join(path.resolve(dataDir || process.env.AXIOM_DATA_DIR || path.join(os.homedir(), ".axiom-agent")), "agent-browser");
}

export function resetLedgerCache() { cache.clear(); }

// One ledger per account key and directory. Loading twice returns the same
// object so lanes of one process share state and write order.
export async function openLedger(accountKey, { dataDir } = {}) {
  const file = path.join(ledgerDirectory(dataDir), `${hash(accountKey).slice(0, 32)}.ledger.enc`);
  if (!cache.has(file)) {
    const loading = load(file);
    cache.set(file, loading);
    loading.catch(() => cache.delete(file));
  }
  return cache.get(file);
}

async function load(file) {
  const { decryptSecret, encryptSecret } = await import("../crypto.mjs");
  let data = { v: VERSION, fingerprint: "", records: {} };
  let source = null;
  try { source = await fs.readFile(file, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw codeError("LEDGER_UNREADABLE"); }
  if (source !== null) {
    const plain = decryptSecret(source.trim());
    let parsed = null;
    try { parsed = JSON.parse(plain); } catch {}
    // A ledger that exists but cannot be read is never treated as empty:
    // that would forget dispatched writes and their baselines.
    if (!parsed || parsed.v !== VERSION || typeof parsed.records !== "object") throw codeError("LEDGER_UNREADABLE");
    data = parsed;
  }
  let queue = Promise.resolve();
  const ledger = {
    file,
    get fingerprint() { return data.fingerprint || ""; },
    record: (id) => data.records[id] || null,
    records: () => Object.values(data.records),
    // Order or detail id to owner, derived from every kept record.
    owners() {
      const map = new Map();
      for (const item of Object.values(data.records)) {
        for (const id of [item.orderId, ...(item.positionOrderIds || [])]) if (id && !map.has(id)) map.set(id, item.owner);
      }
      return map;
    },
    // Unresolved writes or still-held positions bind the account identity.
    outstanding: () => Object.values(data.records).some((item) => !item.closedAt),
    setFingerprint(value) { data.fingerprint = value; },
    // Credential digest and the account fingerprint that credential signed
    // in to. A live session is reused only while both still match.
    get binding() { return data.binding && typeof data.binding === "object" ? { ...data.binding } : null; },
    setBinding(value) { data.binding = { credential: String(value.credential || ""), fingerprint: String(value.fingerprint || "") }; },
    put(item) { data.records[item.intentId] = item; },
    // Atomic write, awaited by callers before any click that relies on it.
    save() {
      const now = Date.now();
      for (const [id, item] of Object.entries(data.records)) if (item.closedAt && now - item.closedAt > RETAIN_MS) delete data.records[id];
      const payload = encryptSecret(JSON.stringify(data));
      const run = queue.then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        await fs.writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, file);
      });
      queue = run.catch(() => {});
      return run.catch(() => { throw codeError("LEDGER_PERSIST_FAILED"); });
    },
  };
  return ledger;
}
