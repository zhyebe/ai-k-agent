import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverSkills, instructionsFor, parsePrediction, runTurn } from "../server/agent/turn.mjs";
import { requestAgentStep } from "../server/provider.mjs";

const observedAt = "2026-12-17T01:00:00.000Z";
const buy = { action: "BUY", entryMin: 100, entryMax: 101, target: 104, stop: 99, hardStop: 98, invalidBelow: 97, invalidAbove: 103, ttlSec: 60, reason: "fixture" };

test("parsePrediction validates entry zone, direction and expiry from sampled data time", () => {
  const plan = parsePrediction(JSON.stringify(buy), null, observedAt);
  assert.equal(plan.expires, Date.parse(observedAt) + 60000);
  assert.equal(parsePrediction("```json\n{\"action\":\"WAIT\",\"reason\":\"x\"}\n```", null, observedAt).action, "WAIT");
  assert.throws(() => parsePrediction(JSON.stringify({ ...buy, target: 100.5 }), null, observedAt), /INVALID_DIRECTION/);
  assert.throws(() => parsePrediction(JSON.stringify({ ...buy, invalidBelow: 100 }), null, observedAt), /INVALID_ZONE/);
  assert.throws(() => parsePrediction(JSON.stringify({ ...buy, ttlSec: 0 }), null, observedAt), /INVALID_PLAN/);
  assert.throws(() => parsePrediction("not json", null, observedAt), /INVALID_MODEL_JSON/);
  const position = { side: "BUY" };
  assert.equal(parsePrediction(JSON.stringify({ action: "EXIT", reason: "r" }), position, observedAt).action, "EXIT");
  assert.equal(parsePrediction(JSON.stringify({ action: "UPDATE", target: 105, stop: 100, ttlSec: 30 }), position, observedAt).target, 105);
  assert.throws(() => parsePrediction(JSON.stringify({ action: "UPDATE", target: 99, stop: 100, ttlSec: 30 }), position, observedAt), /INVALID_EXIT/);
  // A holding lane may never receive a new entry action.
  assert.throws(() => parsePrediction(JSON.stringify(buy), position, observedAt), /INVALID_EXIT/);
});

test("runTurn loops tool calls, returns results under the original call id and parses the final plan", async () => {
  const seen = [];
  const events = [];
  const skills = new Map([["fixture-skill", { name: "fixture-skill", description: "d", load: async () => "skill body" }]]);
  let step = 0;
  const plan = await runTurn({
    skills, instructions: "i", context: { market: { observedAt }, position: null },
    readMarket: () => ({ symbol: "X", observedAt, latest: { price: 100 } }),
    emit: (type, data) => events.push(type),
    signal: new AbortController().signal,
    sample: async request => {
      seen.push(structuredClone(request.history));
      step++;
      if (step === 1) return { native: { id: "n1" }, calls: [{ id: "c1", name: "load_skill", args: { name: "fixture-skill" } }, { id: "c2", name: "read_market", args: "{}" }] };
      if (step === 2) return { native: { id: "n2" }, calls: [{ id: "c3", name: "place_order", args: {} }] };
      return { calls: [], text: JSON.stringify(buy) };
    },
  });
  assert.equal(plan.action, "BUY");
  assert.deepEqual(seen[1][0].outputs.map(item => [item.id, item.result.ok]), [["c1", true], ["c2", true]]);
  assert.equal(seen[1][0].outputs[0].result.value, "skill body");
  // Write tools are never model-visible.
  assert.deepEqual(seen[2][1].outputs[0], { id: "c3", name: "place_order", result: { ok: false, code: "UNKNOWN_TOOL", status: "fatal" } });
  assert.ok(events.includes("turn_complete"));
});

test("runTurn bounds a hung model by timeout and supports interruption", async () => {
  const base = { skills: new Map(), instructions: "", context: { market: { observedAt }, position: null }, readMarket: () => ({}), emit: () => {} };
  await assert.rejects(runTurn({ ...base, signal: new AbortController().signal, timeoutMs: 20, sample: () => new Promise(() => {}) }), /TOOL_TIMEOUT/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("STOP")), 10);
  await assert.rejects(runTurn({ ...base, signal: controller.signal, timeoutMs: 5000, sample: () => new Promise(() => {}) }), /STOP/);
});

test("runTurn compacts history by whole call/result groups", async () => {
  const events = [];
  let step = 0;
  const big = "x".repeat(60000);
  await runTurn({
    skills: new Map(), instructions: "", context: { market: { observedAt }, position: null }, signal: new AbortController().signal,
    readMarket: () => ({ indicators: big }), emit: type => events.push(type),
    sample: async request => {
      step++;
      if (step < 4) {
        for (const group of request.history) assert.ok(group.native && group.outputs.length);
        return { native: { step }, calls: [{ id: "c" + step, name: "read_market", args: {} }] };
      }
      return { calls: [], text: JSON.stringify({ action: "WAIT", reason: "" }) };
    },
  });
  assert.ok(events.includes("context_compacted"));
});

test("skills discovery injects metadata first and loads approved bodies on demand; AGENTS override wins per level", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-turn-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "agent-home-"));
  await fs.mkdir(path.join(root, "skills/one"), { recursive: true });
  await fs.writeFile(path.join(root, "skills/one/SKILL.md"), "---\nname: one\ndescription: first skill\n---\nBODY-ONE");
  await fs.mkdir(path.join(home, ".codex/skills/ego-browser"), { recursive: true });
  await fs.writeFile(path.join(home, ".codex/skills/ego-browser/SKILL.md"), "---\nname: ego-browser\ndescription: browser\n---\nEGO");
  await fs.writeFile(path.join(root, "AGENTS.md"), "ROOT-BASE");
  await fs.writeFile(path.join(root, "AGENTS.override.md"), "ROOT-OVERRIDE");
  await fs.mkdir(path.join(root, "server/agent"), { recursive: true });
  await fs.writeFile(path.join(root, "server/agent/AGENTS.md"), "AGENT-DIR");
  const skills = await discoverSkills(root, [{ id: "exp1", title: "experience", status: "APPROVED", content: "EXP" }, { id: "draft", status: "DRAFT", content: "NO" }], home);
  assert.deepEqual([...skills.keys()].sort(), ["ego-browser", "exp1", "one"]);
  assert.equal(await skills.get("one").load(), "---\nname: one\ndescription: first skill\n---\nBODY-ONE");
  const text = await instructionsFor(root, skills);
  assert.ok(text.includes("ROOT-OVERRIDE") && !text.includes("ROOT-BASE") && text.includes("AGENT-DIR"));
  assert.ok(!text.includes("BODY-ONE"), "skill bodies load only through load_skill");
});

function mockFetch(t, payloads) {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    bodies.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) });
    const next = payloads.shift();
    return new Response(JSON.stringify(next.body), { status: next.status || 200 });
  });
  return bodies;
}
const tools = [{ name: "read_market", description: "d", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } }];
const history = native => [{ native, outputs: [{ id: "call_1", name: "read_market", result: { ok: true, value: { p: 1 } } }] }];

test("requestAgentStep uses native Chat Completions tool calls and replays tool results", async t => {
  const native = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_market", arguments: "{}" } }] };
  const bodies = mockFetch(t, [{ body: { choices: [{ message: native }] } }, { body: { choices: [{ message: { content: "{\"action\":\"WAIT\"}" } }] } }]);
  const provider = { apiKey: "k", baseUrl: "https://chat.invalid/v1", model: "m", apiFormat: "chat" };
  const first = await requestAgentStep(provider, { instructions: "i", input: "x", history: [], tools });
  assert.deepEqual(first.calls, [{ id: "call_1", name: "read_market", args: "{}" }]);
  assert.equal(bodies[0].body.tools[0].function.name, "read_market");
  const second = await requestAgentStep(provider, { instructions: "i", input: "x", history: history(first.native), tools });
  assert.equal(second.text, "{\"action\":\"WAIT\"}");
  assert.deepEqual(bodies[1].body.messages.slice(2).map(m => m.role), ["assistant", "tool"]);
  assert.equal(bodies[1].body.messages[3].tool_call_id, "call_1");
});

test("requestAgentStep uses Responses function_call items with encrypted reasoning carried back", async t => {
  const output = [{ type: "reasoning", encrypted_content: "sig" }, { type: "function_call", call_id: "call_1", name: "read_market", arguments: "{}" }];
  const bodies = mockFetch(t, [{ body: { output } }, { body: { output_text: "{}" } }]);
  const provider = { apiKey: "k", baseUrl: "https://resp.invalid/v1/responses", model: "m", apiFormat: "responses" };
  const first = await requestAgentStep(provider, { instructions: "i", input: "x", history: [], tools });
  assert.deepEqual(first.calls.map(c => c.id), ["call_1"]);
  assert.deepEqual(bodies[0].body.include, ["reasoning.encrypted_content"]);
  await requestAgentStep(provider, { instructions: "i", input: "x", history: history(first.native), tools });
  const input = bodies[1].body.input;
  assert.equal(input.at(-3).type, "reasoning");
  assert.deepEqual(input.at(-1), { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ ok: true, value: { p: 1 } }) });
});

test("requestAgentStep uses Anthropic tool_use and tool_result blocks", async t => {
  const content = [{ type: "thinking", thinking: "t", signature: "s" }, { type: "tool_use", id: "call_1", name: "read_market", input: {} }];
  const bodies = mockFetch(t, [{ body: { content } }, { body: { content: [{ type: "text", text: "{}" }] } }]);
  const provider = { apiKey: "k", baseUrl: "https://anth.invalid/v1/messages", model: "m", apiFormat: "anthropic" };
  const first = await requestAgentStep(provider, { instructions: "i", input: "x", history: [], tools });
  assert.equal(bodies[0].body.tools[0].input_schema.type, "object");
  assert.equal(bodies[0].headers["x-api-key"], "k");
  await requestAgentStep(provider, { instructions: "i", input: "x", history: history(first.native), tools });
  const [assistant, user] = bodies[1].body.messages.slice(1);
  assert.deepEqual(assistant.content, content);
  assert.equal(user.content[0].type, "tool_result");
  assert.equal(user.content[0].tool_use_id, "call_1");
});

test("requestAgentStep uses Gemini functionCall parts and functionResponse with thought signatures intact", async t => {
  const native = { role: "model", parts: [{ functionCall: { id: "call_1", name: "read_market", args: {} }, thoughtSignature: "sig" }] };
  const bodies = mockFetch(t, [{ body: { candidates: [{ content: native }] } }, { body: { candidates: [{ content: { parts: [{ text: "{}" }] } }] } }]);
  const provider = { apiKey: "k", baseUrl: "https://gem.invalid/v1beta/models/m:generateContent", model: "m", apiFormat: "gemini" };
  const first = await requestAgentStep(provider, { instructions: "i", input: "x", history: [], tools });
  assert.ok(bodies[0].body.tools[0].functionDeclarations[0].parametersJsonSchema);
  await requestAgentStep(provider, { instructions: "i", input: "x", history: history(first.native), tools });
  const contents = bodies[1].body.contents;
  assert.equal(contents[1].parts[0].thoughtSignature, "sig");
  assert.deepEqual(contents[2].parts[0].functionResponse, { id: "call_1", name: "read_market", response: { ok: true, value: { p: 1 } } });
});

test("requestAgentStep reports rate limits and duplicate call ids as codes", async t => {
  mockFetch(t, [{ status: 429, body: {} }, { body: { choices: [{ message: { tool_calls: [
    { id: "d", function: { name: "read_market", arguments: "{}" } }, { id: "d", function: { name: "read_market", arguments: "{}" } }] } }] } }]);
  const provider = { apiKey: "k", baseUrl: "https://chat.invalid/v1", model: "m", apiFormat: "chat" };
  await assert.rejects(requestAgentStep(provider, { instructions: "", input: "", history: [], tools }), /PROVIDER_HTTP_429/);
  await assert.rejects(requestAgentStep(provider, { instructions: "", input: "", history: [], tools }), /INVALID_TOOL_CALL/);
});

test("legacy trading system skill and its exact bundled copies are not offered; edited experience and other skills stay", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-legacy-root-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "agent-legacy-home-"));
  const bundled = await fs.readFile(new URL("../skills/dgkz-dgjj-entry-exit-analysis/SKILL.md", import.meta.url), "utf8");
  await fs.mkdir(path.join(root, "skills/dgkz-dgjj-entry-exit-analysis"), { recursive: true });
  await fs.writeFile(path.join(root, "skills/dgkz-dgjj-entry-exit-analysis/SKILL.md"), bundled);
  await fs.mkdir(path.join(root, "skills/other"), { recursive: true });
  await fs.writeFile(path.join(root, "skills/other/SKILL.md"), "---\nname: other\ndescription: kept\n---\nBODY");
  const skipped = [];
  const approved = [
    { id: "skill_local_trading", status: "APPROVED", title: "内置副本", content: bundled.replace(/\n/g, "\r\n").trim() + "\n" },
    { id: "skill_04ef36d5-3002-40fd-b51f-3914867e29f1", status: "APPROVED", title: "旧版同内容", content: bundled },
    { id: "skill_edited", status: "APPROVED", title: "用户编辑", content: bundled + "\n用户经验：只做单边" },
  ];
  const skills = await discoverSkills(root, approved, home, info => skipped.push(info));
  assert.deepEqual([...skills.keys()].sort(), ["other", "skill_edited"]);
  assert.deepEqual(skipped.map(item => item.code), ["LEGACY_TRADING_SKILL", "LEGACY_TRADING_SKILL", "LEGACY_TRADING_SKILL"]);
  assert.equal(approved.length, 3, "records are untouched");
  const text = await instructionsFor(root, skills);
  assert.doesNotMatch(text, /ai-trading-decision/);
  // The real bundled root: the shipped legacy skill is never discovered.
  const shipped = await discoverSkills(path.resolve(new URL("..", import.meta.url).pathname), [], home);
  assert.equal([...shipped.keys()].includes("ai-trading-decision"), false);
});
