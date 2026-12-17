import type { AgentOutputLine, AgentRun, EventItem, Provider, Skill, Task, Workspace, WorkspaceUser } from "../types";

const configuredApiBaseUrl = String((import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_API_BASE_URL || "").replace(/\/$/, "");
let apiBaseUrl = window.axiomDesktop?.apiBaseUrl || configuredApiBaseUrl;

function normalizeApiBaseUrl(value: string) {
  const input = String(value || "").trim();
  if (!input) throw new Error("API_URL_REQUIRED");
  let parsed: URL;
  try { parsed = new URL(input); } catch { throw new Error("API_URL_INVALID"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("API_URL_INVALID");
  parsed.hash = "";
  parsed.search = "";
  if (parsed.pathname === "/api" || parsed.pathname.endsWith("/api")) {
    parsed.pathname = parsed.pathname.replace(/\/api\/?$/, "") || "/";
  }
  return parsed.toString().replace(/\/$/, "");
}

export function getApiBaseUrl() {
  return apiBaseUrl;
}

function providerPreferenceKey(userId: string) {
  if (!userId) throw new Error("USER_AUTH_REQUIRED");
  return `axiom.provider:${JSON.stringify([window.axiomDesktop?.standalone ? "standalone" : apiBaseUrl || window.location.origin, userId])}`;
}

export function getLocalProviderId(userId: string) {
  return window.localStorage.getItem(providerPreferenceKey(userId)) || "";
}

export function setLocalProviderId(userId: string, providerId: string) {
  const key = providerPreferenceKey(userId);
  if (providerId) window.localStorage.setItem(key, providerId);
  else window.localStorage.removeItem(key);
}

const USER_TOKEN_KEY = "axiom.user.token";
const ADMIN_TOKEN_KEY = "axiom.admin.token";

export function getUserToken() {
  if (window.axiomDesktop?.standalone) return window.axiomDesktop.localToken || "";
  return window.localStorage.getItem(USER_TOKEN_KEY) || window.sessionStorage.getItem(USER_TOKEN_KEY) || "";
}

export function setUserToken(token: string) {
  const value = String(token || "").trim();
  if (!value) {
    clearUserToken();
    return;
  }
  if (value !== getUserToken()) invalidateSession();
  window.localStorage.setItem(USER_TOKEN_KEY, value);
  window.sessionStorage.removeItem(USER_TOKEN_KEY);
}

export function clearUserToken() {
  invalidateSession();
  window.localStorage.removeItem(USER_TOKEN_KEY);
  window.sessionStorage.removeItem(USER_TOKEN_KEY);
}

export async function configureApiBaseUrl(value: string) {
  if (window.axiomDesktop?.standalone) throw new Error("STANDALONE_API_FIXED");
  const next = normalizeApiBaseUrl(value);
  if (window.axiomDesktop?.api?.setBaseUrl) await window.axiomDesktop.api.setBaseUrl(next);
  if (next !== apiBaseUrl) {
    window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    clearUserToken();
  }
  apiBaseUrl = next;
  return apiBaseUrl;
}

function authHeaders(): Record<string, string> {
  const adminToken = window.axiomDesktop?.standalone ? null : window.sessionStorage.getItem(ADMIN_TOKEN_KEY);
  const userToken = getUserToken();
  return {
    ...(adminToken ? { "x-admin-token": adminToken } : {}),
    ...(userToken ? { "x-user-token": userToken } : {}),
  };
}

const mutatingInFlight = new Map<string, Promise<unknown>>();
const sessionRequests = new Set<AbortController>();
let sessionGeneration = 0;
export type RequestOptions = RequestInit & { background?: boolean };
let pendingRequests = 0;
const requestListeners = new Set<() => void>();

export const getPendingRequests = () => pendingRequests;
export function subscribeRequests(listener: () => void) {
  requestListeners.add(listener);
  return () => { requestListeners.delete(listener); };
}

function updatePendingRequests(change: number) {
  pendingRequests += change;
  requestListeners.forEach((listener) => listener());
}

function invalidateSession() {
  sessionGeneration += 1;
  for (const controller of sessionRequests) controller.abort(new DOMException("SESSION_ENDED", "AbortError"));
  sessionRequests.clear();
  mutatingInFlight.clear();
  updatePendingRequests(-pendingRequests);
}

function mutationKey(path: string, scope: string, options?: RequestInit) {
  const method = String(options?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return "";
  return `${scope} ${method} ${path} ${typeof options?.body === "string" ? options.body : ""}`;
}

async function request<T>(path: string, options?: RequestOptions, sessionBound = true): Promise<T> {
  const generation = sessionGeneration;
  const baseUrl = apiBaseUrl;
  const tokens = authHeaders();
  const scope = JSON.stringify([baseUrl, tokens]);
  const key = sessionBound ? mutationKey(path, scope, options) : "";
  const existing = key ? mutatingInFlight.get(key) : undefined;
  if (existing) return existing as Promise<T>;
  const headers = new Headers(tokens);
  new Headers(options?.headers).forEach((value, name) => headers.set(name, value));
  if (options?.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const { background = false, ...fetchOptions } = options || {};
  const controller = new AbortController();
  if (sessionBound) sessionRequests.add(controller);
  const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const assertCurrent = () => {
    if (sessionBound && (generation !== sessionGeneration || scope !== JSON.stringify([apiBaseUrl, authHeaders()]))) {
      throw new DOMException("SESSION_ENDED", "AbortError");
    }
    signal.throwIfAborted();
  };
  if (!background) updatePendingRequests(1);
  const pending = (async () => {
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        ...fetchOptions,
        headers,
        signal,
      });
      assertCurrent();
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        assertCurrent();
        throw new Error(body?.error || `HTTP ${response.status}`);
      }
      const result = await response.json() as T;
      assertCurrent();
      return result;
    } finally {
      sessionRequests.delete(controller);
      if (!background && generation === sessionGeneration) updatePendingRequests(-1);
    }
  })();
  if (key) {
    mutatingInFlight.set(key, pending);
    const cleanup = () => { if (mutatingInFlight.get(key) === pending) mutatingInFlight.delete(key); };
    void pending.then(cleanup, cleanup);
  }
  return pending;
}

export async function fetchApiHealth() {
  return request<{ ok: boolean; service: string; persistence?: { mode: string; available: boolean; detail?: string } }>("/api/health");
}

export async function adminLogin(username: string, password: string) {
  return request<{ token: string; username: string; expiresAt: string }>("/api/admin/login", { method: "POST", body: JSON.stringify({ username, password }) });
}

export async function adminSession() {
  return request<{ authenticated: boolean; username: string; expiresAt: string }>("/api/admin/session");
}

export async function adminLogout() {
  return request<{ ok: boolean }>("/api/admin/logout", { method: "POST", body: "{}" });
}

export async function userLogin(username: string, password: string) {
  return request<{ token: string; user: WorkspaceUser; expiresAt: string }>("/api/user/login", { method: "POST", body: JSON.stringify({ username, password }) });
}

export async function userSession() {
  return request<{ authenticated: boolean; user: WorkspaceUser; expiresAt: string }>("/api/user/session");
}

export async function userLogout() {
  const token = getUserToken();
  clearUserToken();
  return request<{ ok: boolean }>("/api/user/logout", {
    method: "POST", body: "{}", headers: { "x-user-token": token },
    background: true, signal: AbortSignal.timeout(15000),
  }, false);
}

export async function listAdminUsers() {
  return request<{ users: AdminAccount[] }>("/api/admin/users");
}

export type AdminAccount = { id: string; username: string; displayName: string; status: string; createdAt?: string; updatedAt?: string };
export type AdminSummary = {
  scope: "accounts_audit";
  users: number;
  activeUsers: number;
  disabledUsers: number;
  auditEvents: number;
  accounts: AdminAccount[];
  events: EventItem[];
  persistence: { mode: string; available: boolean; detail?: string };
};

export async function fetchAdminSummary(options?: RequestOptions): Promise<AdminSummary> {
  return request<AdminSummary>("/api/admin/summary", options);
}

export async function createAdminUser(payload: Record<string, unknown>) {
  return request<{ user: AdminAccount }>("/api/admin/users", { method: "POST", body: JSON.stringify(payload) });
}

export async function updateAdminUser(userId: string, payload: Record<string, unknown>) {
  return request<{ user: AdminAccount }>(`/api/admin/users/${userId}`, { method: "PATCH", body: JSON.stringify(payload) });
}

export async function deleteAdminUser(userId: string, username: string) {
  return request<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE", body: JSON.stringify({ username }) });
}

export async function fetchWorkspace(options?: RequestOptions): Promise<Workspace> {
  return request<Workspace>("/api/workspace", options);
}

export async function loadWorkspace(): Promise<Workspace> {
  return fetchWorkspace();
}

export async function startTask(taskId: string, providerId?: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/start`, { method: "POST", body: JSON.stringify(providerId ? { providerId } : {}) })).task;
}

export async function createTask(payload: Record<string, unknown>): Promise<Task> {
  return (await request<{ task: Task }>("/api/tasks", { method: "POST", body: JSON.stringify(payload) })).task;
}

export async function updateTask(taskId: string, payload: Record<string, unknown>): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}`, { method: "PATCH", body: JSON.stringify(payload) })).task;
}

export async function deleteTask(taskId: string) {
  return request<{ ok: boolean }>(`/api/tasks/${taskId}`, { method: "DELETE" });
}

// Omit lane to stop every lane. Stopping blocks new entries only; held positions keep being managed.
export async function stopTask(taskId: string, lane?: number): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/stop`, { method: "POST", body: JSON.stringify(lane === undefined ? {} : { lane }) })).task;
}

export async function claimManual(taskId: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/manual`, { method: "POST", body: "{}" })).task;
}

export async function autoJudge(taskId: string, providerId?: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/auto-judge`, { method: "POST", body: JSON.stringify(providerId ? { providerId } : {}) })).task;
}

export async function setAutoDecision(taskId: string, enabled: boolean, countdownSec?: number): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/auto-decision`, { method: "POST", body: JSON.stringify({ enabled, countdownSec }) })).task;
}

export async function setTaskProvider(taskId: string, providerId: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/provider`, { method: "POST", body: JSON.stringify({ providerId }) })).task;
}

export async function setTaskMarketSelection(taskId: string, selection: { symbol: string; symbolName?: string; instrumentId?: string }): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/market-selection`, { method: "POST", body: JSON.stringify(selection) })).task;
}

export async function setTaskMode(taskId: string, mode: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/mode`, { method: "POST", body: JSON.stringify({ mode }) })).task;
}

export async function confirmPendingAction(taskId: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/pending-action/confirm`, { method: "POST", body: "{}" })).task;
}

export async function cancelPendingAction(taskId: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/pending-action/cancel`, { method: "POST", body: "{}" })).task;
}

export async function takeoverPendingAction(taskId: string): Promise<Task> {
  return (await request<{ task: Task }>(`/api/tasks/${taskId}/pending-action/takeover`, { method: "POST", body: "{}" })).task;
}

export async function analyzeTask(taskId: string, providerId?: string) {
  return request<{ task: Task; run?: AgentRun | null; route?: string; code?: string; output?: AgentOutputLine[]; skipped?: boolean }>(`/api/tasks/${taskId}/analyze`, { method: "POST", body: JSON.stringify(providerId ? { providerId } : {}) });
}

export async function fetchAgentOutput(taskId: string, runId = "", options?: RequestOptions) {
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : "";
  return request<{ runs: AgentRun[]; output: AgentOutputLine[] }>(`/api/tasks/${taskId}/agent-output${query}`, options);
}

export function agentStreamUrl(taskId: string, runId = "") {
  const userToken = getUserToken();
  const params = new URLSearchParams();
  if (runId) params.set("runId", runId);
  if (userToken) params.set("userToken", userToken);
  return `${apiBaseUrl}/api/tasks/${taskId}/agent-stream?${params.toString()}`;
}

export async function testConnector(payload: Record<string, unknown>) {
  return request<{ ok: boolean; connectorId: string; type: "website" | "app"; name: string; target: string; adapterId: string; adapterVersion: string; connectionStatus: string; loginStatus: string; credentialStatus: string; credentialRef: string; accountLabel: string; observedUrl?: string; browserMode?: string; liveExecution: boolean; capabilities: string[]; executionModes: string[] }>("/api/connectors/test", { method: "POST", body: JSON.stringify(payload) });
}

export async function openTaskBrowser(taskId: string) {
  return request<{ ok: boolean; code?: string; message?: string }>(`/api/tasks/${taskId}/browser/open`, { method: "POST" });
}

export async function discoverConnector(payload: Record<string, unknown>) {
  return request<{ connectorId: string; type: string; target: string; name: string; adapterId: string; adapterVersion: string; status: string; discoveryStatus: string; adapterStatus: string; reviewStatus: string; capabilities: string[]; actionMapping: string; executionModes: string[]; liveExecution: boolean }>("/api/connectors/discover", { method: "POST", body: JSON.stringify(payload) });
}

export async function saveSkill(payload: Record<string, unknown>): Promise<Skill> {
  return (await request<{ skill: Skill }>("/api/skills", { method: "POST", body: JSON.stringify(payload) })).skill;
}

export async function approveSkill(skillId: string): Promise<Skill> {
  return (await request<{ skill: Skill }>(`/api/skills/${skillId}/approve`, { method: "POST", body: "{}" })).skill;
}

export async function deleteSkill(skillId: string) {
  return request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(skillId)}`, { method: "DELETE" });
}

export async function saveProvider(payload: Record<string, unknown>): Promise<Provider> {
  return (await request<{ provider: Provider }>("/api/providers", { method: "POST", body: JSON.stringify(payload) })).provider;
}

export type ProviderVerification = { ok: boolean; code: string; httpStatus?: number; message?: string };

export async function testProvider(providerId: string) {
  return request<{ provider: Provider; verification: ProviderVerification }>(`/api/providers/${encodeURIComponent(providerId)}/test`, { method: "POST", body: "{}" });
}

export async function syncProviderModels(providerId: string) {
  return request<{ provider: Provider; models: string[]; endpoint: string }>(`/api/providers/${encodeURIComponent(providerId)}/models`, { method: "POST", body: "{}" });
}

export async function deleteProvider(providerId: string) {
  return request<{ ok: boolean }>(`/api/providers/${encodeURIComponent(providerId)}`, { method: "DELETE" });
}
