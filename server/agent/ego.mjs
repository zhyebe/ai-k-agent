import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";

export const RESULT_MARK = "@@AXIOM_RESULT@@ ";
const GUIDE_END = "[ego-browser:skill] end of guide";
// APIs the fixed workflow script relies on. A guide without them is a
// different contract; refuse instead of guessing.
const REQUIRED_API = ["createTaskSpace", "useTaskSpace", "listTaskSpaces", "waitForFunction", "waitForEvent", "finish", "handOff",
  "receipt.dialog", "receipt.popups", "dismissDialog", "acceptDialog", "snapshot", "user_control"];

// GUI apps on macOS start with a minimal PATH that lacks the installer's
// ~/.local/bin. Order: explicit injection, AXIOM_EGO_BROWSER, PATH, then the
// known install locations. Returns an absolute path or the bare name.
export function resolveEgoCommand({ command, env = process.env, home = os.homedir(), platform = process.platform, exists } = {}) {
  if (command) return command;
  const executable = exists || ((file) => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
  const name = platform === "win32" ? "ego-browser.exe" : "ego-browser";
  const configured = String(env.AXIOM_EGO_BROWSER || "").trim();
  if (configured && path.isAbsolute(configured) && executable(configured)) return configured;
  const dirs = String(env.PATH || "").split(path.delimiter).filter((item) => item && path.isAbsolute(item));
  if (platform === "darwin" || platform === "linux") dirs.push(path.join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin");
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (executable(file)) return file;
  }
  return name;
}

function codeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// One ego-browser CLI call. Script text goes through stdin only; nothing
// sensitive is placed in argv or the environment.
function execute(spawnProcess, command, args, input, signal, timeoutMs, maxOutput) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnProcess(command, args, { stdio: ["pipe", "pipe", "pipe"], shell: false }); }
    catch (error) { resolve({ error }); return; }
    let stdout = "", stderr = "", settled = false, reason = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    let killer;
    const stop = (why) => {
      reason ||= why;
      try { child.kill("SIGTERM"); } catch {}
      killer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000);
    };
    const onAbort = () => stop("ABORTED");
    const timer = setTimeout(() => stop("STEP_TIMEOUT"), timeoutMs);
    if (signal?.aborted) stop("ABORTED");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => { if (stdout.length < maxOutput) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < maxOutput) stderr += chunk; });
    child.on("error", (error) => finish({ error, stdout, stderr, reason }));
    child.on("close", (exitCode) => finish({ exitCode, stdout, stderr, reason }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export function parseEgoOutput(stdout = "") {
  const lines = String(stdout).split(/\r?\n/).filter((line) => line.trim());
  const marked = lines.filter((line) => line.startsWith(RESULT_MARK)).at(-1);
  let result = null;
  if (marked) {
    try { result = JSON.parse(marked.slice(RESULT_MARK.length)); } catch {}
  }
  // The guide's last-line status report marks spaces the user controls.
  const status = lines.filter((line) => /^\[\d+ ".*\]$/.test(line.trim())).at(-1) || "";
  return { result, userControl: /\buser_control\b/.test(status) };
}

export function egoRunner({ command, spawnProcess = spawn, maxOutput = 4 << 20, env, home, platform, exists } = {}) {
  let guide = null;
  const resolved = () => resolveEgoCommand({ command, env, home, platform, exists });
  return {
    kind: "ego-cli",
    get command() { return resolved(); },
    guide(signal) {
      guide ||= execute(spawnProcess, resolved(), ["skill"], "", signal, 20000, maxOutput).then((run) => {
        if (run.error?.code === "ENOENT") throw codeError("EGO_NOT_INSTALLED");
        if (run.reason) throw codeError(run.reason);
        const version = String(run.stdout).match(/usage guide v([\d.]+)/)?.[1];
        if (run.error || !version || !run.stdout.includes(GUIDE_END)) throw codeError("EGO_GUIDE_UNAVAILABLE");
        if (REQUIRED_API.some((name) => !run.stdout.includes(name))) throw codeError("EGO_GUIDE_INCOMPATIBLE");
        // Only the guide's length and digest are kept; the text itself is the
        // runtime contract the fixed script was written against.
        return { version, bytes: run.stdout.length };
      });
      guide.catch(() => { guide = null; });
      return guide;
    },
    async run(source, signal, timeoutMs) {
      const run = await execute(spawnProcess, resolved(), ["nodejs"], source, signal, timeoutMs, maxOutput);
      if (run.error?.code === "ENOENT") return { ok: false, code: "EGO_NOT_INSTALLED" };
      // An interrupted round may have acted on the page. Callers treat it as unknown.
      if (run.reason) return { ok: false, code: run.reason, interrupted: true };
      // ego-browser 0.6 prints script console output on stderr when piped.
      const { result, userControl } = parseEgoOutput(`${run.stdout}\n${run.stderr}`);
      if (userControl) return { ok: false, code: "EGO_USER_CONTROL", ...(result ? { result } : {}) };
      if (!result) return { ok: false, code: run.exitCode ? "EGO_SCRIPT_FAILED" : "EGO_NO_RESULT", interrupted: true };
      return result;
    },
  };
}
