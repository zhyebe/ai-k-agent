// Replay lane rollouts and report prediction hit rates and realized PnL.
// Usage: node scripts/replay-agent.mjs [--mode LIVE|SHADOW|PAPER] <events.jsonl> [...]
import fs from "node:fs";
import { createInterface } from "node:readline";
import { evaluate } from "../server/agent/rollout.mjs";

const args = process.argv.slice(2);
let mode = null;
const files = [];
for (let index = 0; index < args.length; index++) {
  if (args[index] === "--mode") mode = args[++index];
  else files.push(args[index]);
}
if (!files.length) throw new Error("node scripts/replay-agent.mjs [--mode LIVE|SHADOW|PAPER] <events.jsonl> [...]");
const events = [];
let invalid = 0;
for (const file of files) {
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { invalid++; continue; }
    if (["round_started", "entry_plan", "entry_filled", "settled"].includes(event.type)) events.push({ ...event, roundId: file + ":" + event.roundId });
  }
}
events.sort((a, b) => a.at - b.at);
const report = mode ? evaluate(events, { mode }) : { all: evaluate(events), LIVE: evaluate(events, { mode: "LIVE" }), SHADOW: evaluate(events, { mode: "SHADOW" }) };
console.log(JSON.stringify({ ...report, invalidLines: invalid }, null, 2));
