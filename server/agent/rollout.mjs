import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";

export function recorder(directory, taskId, lane) {
  const task = createHash("sha256").update(taskId).digest("hex").slice(0, 20);
  const folder = path.join(directory, "rollouts", task, String(lane));
  const file = path.join(folder, "events.jsonl");
  let pending = Promise.resolve();
  let problem;
  function record(event) {
    const line = JSON.stringify(event) + "\n";
    pending = pending.then(async () => {
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      await fs.appendFile(file, line, { mode: 0o600 });
    }).catch(() => { problem = new Error("ROLLOUT_WRITE_FAILED"); });
  }
  return { record, file, folder,
    async flush() {
      await pending;
      if (problem) {
        const error = problem;
        problem = null;
        throw error;
      }
    },
    async diagnose({ screenshot, snapshot }) {
      // Encrypt with the existing local secret; loaded lazily so replay and
      // fixtures never initialize the key store.
      const { encryptSecret } = await import("../crypto.mjs");
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const prefix = path.join(folder, String(Date.now()));
      for (const [key, value] of Object.entries({ screenshot, snapshot })) {
        if (value) await fs.writeFile(prefix + "." + key + ".enc", encryptSecret(value), { mode: 0o600 });
      }
    },
  };
}

// Metrics over one or more lanes' rollouts. Pass mode to split SHADOW/PAPER
// simulations from LIVE fills; zero denominators return null.
export function evaluate(events, { mode = null } = {}) {
  let entries = 0, filled = 0, trades = 0, targets = 0;
  let grossPnl = 0, gains = 0, losses = 0, peak = 0, maxDrawdown = 0, unknownPnl = 0;
  const seen = new Set(), counted = new Set();
  const modes = new Map();
  for (const event of events) if (event.type === "round_started") modes.set(event.roundId, event.data?.mode);
  for (const { type, data = {}, roundId } of events) {
    const roundMode = data.mode || modes.get(roundId) || null;
    if (mode && roundMode && roundMode !== mode) continue;
    if (type === "entry_plan") entries++;
    // First positive fill per round counts once.
    if (type === "entry_filled" && !counted.has(roundId)) { counted.add(roundId); filled++; }
    if (type !== "settled" || seen.has(roundId)) continue;
    seen.add(roundId);
    trades++;
    if (data.hitTarget) targets++;
    if (!Number.isFinite(data.grossPnl)) { unknownPnl++; continue; }
    grossPnl += data.grossPnl;
    gains += Math.max(0, data.grossPnl);
    losses += Math.max(0, -data.grossPnl);
    peak = Math.max(peak, grossPnl);
    maxDrawdown = Math.max(maxDrawdown, peak - grossPnl);
  }
  return { entries, filled, trades, unknownPnl, entryHitRate: entries ? filled / entries : null,
    exitHitRate: trades ? targets / trades : null, grossPnl, profitFactor: losses ? gains / losses : null, maxDrawdown };
}
