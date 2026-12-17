import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  CirclePause,
  Clock3,
  Database,
  Download,
  Eye,
  FileText,
  Gauge,
  Globe2,
  History,
  KeyRound,
  Laptop,
  LayoutDashboard,
  ListChecks,
  LockKeyhole,
  Menu,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  ServerCog,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Upload,
  UserRound,
  Waypoints,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import {
  analyzeTask,
  approveSkill,
  autoJudge,
  agentStreamUrl,
  cancelPendingAction,
  confirmPendingAction,
  createTask,
  deleteProvider,
  deleteSkill,
  deleteTask,
  discoverConnector,
  fetchAgentOutput,
  fetchWorkspace,
  getApiBaseUrl,
  getLocalProviderId,
  getUserToken,
  openTaskBrowser,
  saveProvider,
  saveSkill,
  setAutoDecision,
  setTaskMode,
  setTaskMarketSelection,
  setTaskProvider,
  setLocalProviderId,
  startTask,
  stopTask,
  syncProviderModels,
  takeoverPendingAction,
  testConnector,
  testProvider,
  updateTask,
  userSession,
} from "./lib/api";
import type { AgentOutputLine, AgentRun, Decision, DesktopUpdateState, MarketCandle, MarketSnapshot, MarketTimeframe, PendingAction, Provider, Rule, SavedCredential, Skill, Task, TaskStatus, ViewKey, Workspace, WorkflowLane, WorkflowPlan, WorkspaceUser } from "./types";
import { version as appVersion } from "../package.json";
import { BusyIcon, DataSkeleton, LoadError, LoadingStatus } from "./components/Loading";

const navItems: Array<{ key: ViewKey; label: string; icon: typeof LayoutDashboard }> = [
  { key: "console", label: "任务控制台", icon: LayoutDashboard },
  { key: "workflows", label: "任务管理", icon: Workflow },
  { key: "skills", label: "经验与 Skills", icon: BookOpen },
  { key: "connectors", label: "连接器", icon: Waypoints },
  { key: "runs", label: "运行记录", icon: History },
];

const statusMeta: Record<TaskStatus, { label: string; tone: string; icon: typeof Activity }> = {
  READY: { label: "待启动", tone: "neutral", icon: CircleDashed },
  STARTING: { label: "启动检查中", tone: "blue", icon: RefreshCw },
  MONITORING: { label: "持续监控", tone: "green", icon: Activity },
  ANALYZING: { label: "正在分析", tone: "blue", icon: BarChart3 },
  RISK_CHECK: { label: "风控检查中", tone: "amber", icon: ShieldCheck },
  EXECUTING: { label: "执行动作中", tone: "green", icon: Zap },
  STOPPING: { label: "停止中", tone: "red", icon: Square },
  MANUAL_CONTROL: { label: "已停止", tone: "neutral", icon: Square },
  PAUSED: { label: "已暂停", tone: "amber", icon: CirclePause },
  BLOCKED: { label: "启动被阻断", tone: "red", icon: CircleAlert },
  ERROR: { label: "异常已保护", tone: "red", icon: AlertTriangle },
};
const statusMetaLabels: Record<string, string> = Object.fromEntries(Object.entries(statusMeta).map(([key, value]) => [key, value.label]));

const formatCurrency = (value: number) => `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const formatPercent = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
const actionLabels: Record<"BUY" | "SELL" | "HOLD", string> = { BUY: "买涨", SELL: "买跌", HOLD: "观望" };
const actionSuggestionLabels: Record<"BUY" | "SELL" | "HOLD", string> = { BUY: "建议买涨", SELL: "建议买跌", HOLD: "保持观望" };
const profitSignalLabels: Record<string, string> = { AI_RECOGNITION: "AI 趋势决策", ALGORITHM: "算法价格计划", EXPLORATORY: "试探提示", CAUTIOUS: "谨慎提示", STANDARD: "可交易提示", STRONG: "较强提示", VERY_STRONG: "强信号提示", HOLD: "观望" };
const modeLabels: Record<string, string> = { PAPER: "观察 / 建议", SHADOW: "影子记录", LIVE: "实盘（可自动下单）" };
const trendLabels: Record<string, string> = { up: "上行", down: "下行", range: "震荡", unknown: "未知" };
const stageLabels: Record<string, string> = { connect: "连接目标", login: "登录验证", collect: "数据采集", analyze: "趋势分析", rules: "规则裁决", action: "动作建议", system: "系统" };
const routeLabels: Record<string, string> = {
  ANALYSIS_FAILED: "模型分析未完成，继续监控",
  SUGGESTION_PENDING: "建议待确认",
  SUGGESTION_ONLY: "仅输出建议",
  BLOCKED: "已阻断",
  HOLD: "保持观望",
  HOLD_RULE: "规则要求观望",
  HOLD_DATA_QUALITY: "数据质量不足",
  HOLD_INVALID_EVIDENCE: "证据无效",
  HOLD_PROVIDER: "模型服务不可用",
  RISK_BLOCKED: "风控阻断",
  HUMAN_REVIEW_REQUIRED: "等待人工复核",
  AUTO_RULE_FAILED: "自动规则未通过",
  REAUTH_REQUIRED: "需要重新登录",
  CONNECT_FAILED: "连接失败",
  COLLECT_FAILED: "采集失败",
  CYCLE_IN_PROGRESS: "分析进行中",
  STOP_LOCKED: "停止锁定",
  TRADING_DISABLED: "交易动作已锁定",
  WAITING_FOR_CHANGE: "等待行情变化",
  WAITING_FOR_ENTRY: "等待入场条件",
  PENDING_USER_CONFIRM: "等待你确认",
};
const riskLabels: Record<string, string> = {
  NOT_ANALYZED: "尚未分析",
  REAUTH_REQUIRED: "登录已失效",
  STALE_MARKET_DATA: "行情已过期",
  MARKET_CLOSED: "当前已闭市",
  HISTORY_INSUFFICIENT: "历史数据不足",
  DATA_QUALITY_LIMITED: "数据质量受限",
  DECISION_EXPIRED: "建议已过期",
  RISK_LIMIT_EXCEEDED: "超过风险上限",
  INVALID_EVIDENCE_REFERENCE: "证据引用无效",
  PROVIDER_REQUEST_FAILED: "模型请求失败",
  PROVIDER_NOT_CONFIGURED: "模型尚未配置",
  PROVIDER_NOT_READY: "模型配置未就绪",
  EMPTY_MODEL_RESPONSE: "模型未返回结论",
  INVALID_MODEL_JSON: "模型结果格式无效",
  INCONSISTENT_ACTION_PROBABILITY: "AI概率与动作矛盾",
  ANALYSIS_INCOMPLETE: "模型分析未完成",
  MODEL_OUTPUT_LIMIT: "模型输出额度耗尽",
  TRADING_DISABLED: "交易动作已锁定",
  RED_LINE_TRIGGERED: "触发红线",
  HUMAN_REVIEW_REQUIRED: "需要人工复核",
  TARGET_BOARD_REQUIRED: "买卖建议未指定具体盘",
  TARGET_BOARD_NOT_MONITORED: "建议盘不在当前监控范围",
  BOARD_COVERAGE_INCOMPLETE: "部分盘口未采集完整",
  LOW_PROFIT_PROBABILITY: "历史概率提示",
  INCOMPLETE_DIRECTIONAL_PROBABILITIES: "概率未完整提供，仅供参考",
  RANGE_MARKET_NO_ENTRY: "旧版横盘限制（已取消）",
  ENTRY_MARKET_REGIME_UNKNOWN: "目标盘当前趋势字段不足，无法核实入场条件",
  EXIT_PROFIT_NOT_VERIFIED: "入场成本或可成交盈利未核实",
  AI_ENTRY_PLAN_REQUIRED: "旧版入场计划限制（已取消）",
  AI_ENTRY_ZONE_INVALID: "旧版入场区间限制（已取消）",
  AI_ENTRY_ANCHOR_UNVERIFIED: "旧版K线锚点限制（已取消）",
  AI_ENTRY_RISK_PLAN_PENDING: "入场预测风险计划待完善，持仓后独立请求，不阻止入场",
  AI_ENTRY_DECISION_EXPIRED: "AI入场授权已过期，正在重新分析",
  ENTRY_LIMIT_PRICE_REQUIRED: "AI限价单未给出明确价格",
  AI_PLAN_REQUIRED: "AI持仓计划缺失",
  AI_PLAN_PRICE_INVALID: "目标或止损价格不合理",
  AI_PLAN_RISK_INVALID: "AI风险参数不完整",
  AI_PLAN_EXPIRED: "AI计划已过期",
  AI_PLAN_PROTECTION_INVALID: "旧版利润保护门槛（已取消）",
  AI_PLAN_NET_PROFIT_INVALID: "旧版利润测算门槛（已取消）",
  TRADING_COSTS_REQUIRED: "旧版费用门槛（已取消）",
  AI_PROFIT_PROTECTION_UNAVAILABLE: "利润保护未启用，目标与止损仍有效",
  ENTRY_QUOTE_OR_DEPTH_UNVERIFIED: "入场报价或全部数量深度未核实",
  ENTRY_PRICE_OUTSIDE_AI_PLAN: "旧版参考区间限制（已取消）",
  ENTRY_RECHECK_FAILED: "提交前行情复核失败",
  ALGORITHM_HISTORY_INSUFFICIENT: "定 K 数据不足",
  ALGORITHM_TREND_UNCLEAR: "短线方向未形成",
  ALGORITHM_WAITING_ENTRY_ZONE: "等待相对高低位",
  ALGORITHM_PLAN_UNAVAILABLE: "暂无有效目标与止损",
  ALGORITHM_ENTRY_PRICE_MOVED: "报价已离开计划区间",
  ALGORITHM_ENTRY_EXPIRED: "入场计划已过期",
};
const reasonLabels: Record<string, string> = {
  SHORT_TREND_PULLBACK: "短线顺势回调",
  ALGORITHM_PRICE_PLAN: "历史路径估算目标和止损",
  EMA_SLOPE_POSITIVE: "EMA20 斜率为正",
  VOLUME_CONFIRMATION: "成交量确认突破",
  EMA_SLOPE_NEGATIVE: "EMA20 斜率为负",
  RSI_OVERBOUGHT: "RSI 处于超买区",
  RSI_OVERSOLD: "RSI 处于超卖区",
  BREAKOUT: "出现突破信号",
  BREAKDOWN: "出现跌破信号",
};
const connectionLabels: Record<string, string> = {
  connected: "登录已确认",
  readonly_ready: "只读已就绪",
  browser_ready: "浏览器已打开",
  credential_required: "待配置凭据",
  disconnected: "未连接",
  review_required: "待适配器审核",
  login_failed: "登录失败",
  connection_failed: "连接失败",
};
const providerStatusLabels: Record<string, string> = {
  PROVIDER_OK: "已验证",
  PROVIDER_NOT_READY: "未就绪",
  PROVIDER_NOT_CONFIGURED: "未配置",
  PROVIDER_AUTH_FAILED: "密钥无效",
  PROVIDER_HTTP_ERROR: "服务返回错误",
  PROVIDER_UNREACHABLE: "服务不可达",
};
const runStatusLabels: Record<string, string> = { running: "运行中", completed: "已完成", skipped: "已跳过", paused: "已暂停", error: "异常保护" };
const displayLabel = (value: string | null | undefined, labels: Record<string, string>, fallback: string) => {
  const normalized = String(value || "");
  return labels[normalized] || (normalized && /[\u4e00-\u9fff]/.test(normalized) ? normalized : fallback);
};
const displayAction = (value: string | null | undefined) => actionLabels[value as keyof typeof actionLabels] || "待确认";
const displaySuggestion = (value: string | null | undefined) => actionSuggestionLabels[value as keyof typeof actionSuggestionLabels] || "待确认";
const exitActionLabel = (action: string, exitType?: string | null) => exitType === "TAKE_PROFIT" || exitType === "STOP_LOSS" ? (action === "BUY" ? "转让回补" : "转让卖出") : action === "BUY" ? "买涨" : action === "SELL" ? "买跌" : "观望";
const operatorLikelihoodLabels: Record<string, string> = { UNKNOWN: "无法判断", LOW: "疑似较低", MEDIUM: "疑似中等", HIGH: "疑似较高" };
const operatorImpactLabels: Record<string, string> = { LOW: "影响较低", MEDIUM: "需关注", HIGH: "影响较高" };
const decisionTargetLabel = (value: Pick<Decision, "targetSymbol" | "targetSymbolName" | "targetInstrumentId"> | Pick<PendingAction, "targetSymbol" | "targetSymbolName" | "targetInstrumentId"> | null | undefined) => value?.targetSymbolName || value?.targetSymbol || value?.targetInstrumentId || "";
const formatTime = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "刚刚";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

const taskIsMonitoring = (task: Task | null | undefined) => Boolean(task && !task.stopLocked && (task.monitoringEnabled === true || (task.monitoringEnabled === undefined && ["STARTING", "MONITORING", "ANALYZING", "RISK_CHECK", "EXECUTING", "STOPPING"].includes(task.status))));
// Desktop workflow lanes: a lane can keep running after stop to reconcile and exit.
const lanesRunning = (task: Task | null | undefined) => (task?.workflowLanes || []).some((lane) => lane.running);
const laneExitOnly = (lane: WorkflowLane) => lane.stopRequested || lane.exitOnly === true;
const lanesAcceptingEntries = (task: Task | null | undefined) => (task?.workflowLanes || []).some((lane) => lane.running && !laneExitOnly(lane));
const laneHasPosition = (lane: WorkflowLane) => Number(lane.position?.quantity) > 0;
// Exposure = remaining position or an unresolved entry/exit order on this lane.
const laneExposed = (lane: WorkflowLane) => laneHasPosition(lane) || Boolean(lane.pending?.entry || lane.pending?.exit);
const intentStatusLabels: Record<string, string> = { PENDING: "待提交", SUBMITTING: "提交中", SUBMITTED: "已提交", OPEN: "挂单中", PARTIAL: "部分成交", UNKNOWN: "结果待核实" };
const laneIntentText = (lane: WorkflowLane) => [lane.pending?.entry && `入场${intentStatusLabels[lane.pending.entry.status] || lane.pending.entry.status}`,
  lane.pending?.exit && `离场${intentStatusLabels[lane.pending.exit.status] || lane.pending.exit.status}`].filter(Boolean).join(" · ");
const planText = (plan: WorkflowPlan | null | undefined) => !plan ? "" : plan.action === "WAIT" ? `观望${plan.reason ? `：${plan.reason}` : ""}`
  : `${plan.action === "BUY" ? "买涨" : plan.action === "SELL" ? "买跌" : plan.action} 入场 ${plan.entryMin === plan.entryMax ? formatLaneNumber(plan.entryMin) : `${formatLaneNumber(plan.entryMin)}–${formatLaneNumber(plan.entryMax)}`} · 目标 ${formatLaneNumber(plan.target)} · 止损 ${formatLaneNumber(plan.stop)}${plan.reason ? ` · ${plan.reason}` : ""}`;
// Old releases left unresolved submissions on pendingAction and the archived
// unsettledActions list; mirrors server/index.mjs legacyUnresolvedScope.
const legacyActionOpen = (item: PendingAction | null | undefined) => Boolean(item && (["UNVERIFIED", "SUBMITTING", "AWAITING_FILL"].includes(item.status)
  || (item.status === "WAITING" && (item.source || item.entrustedOrderIds?.length))));
const legacyPendingScope = (task: Task | null | undefined) => {
  const rows: Array<{ key: string; action: PendingAction }> = [];
  if (legacyActionOpen(task?.pendingAction)) rows.push({ key: task!.pendingAction!.id || "pending", action: task!.pendingAction! });
  (task?.unsettledActions || []).forEach((item, index) => { if (legacyActionOpen(item)) rows.push({ key: item.id || `unsettled:${index}`, action: item }); });
  return [...new Map(rows.map((row) => [row.key, row])).values()];
};
const legacyPendingUnresolved = (task: Task | null | undefined) => legacyPendingScope(task).length > 0;
const legacyActionLabel = (item: PendingAction) => `${item.exitType ? "离场" : item.action === "BUY" ? "买涨入场" : item.action === "SELL" ? "买跌入场" : item.action || "委托"}${item.suggestedQty ? ` ${item.suggestedQty} 手` : ""}${item.entrustedOrderIds?.length ? ` · 单号 ${item.entrustedOrderIds.join("、")}` : ""}（${item.status}）`;
const workflowErrorLabels: Record<string, string> = {
  TASK_HAS_EXPOSURE: "仍有持仓或未决委托，正在对账和离场，完成后才能修改、切换或删除",
  TASK_LEGACY_UNRESOLVED: "旧版提交结果未知，请先在目标页核对委托与持仓，再确认人工接管",
  TASK_LEGACY_SCOPE_CHANGED: "旧版未决委托已变化，请重新核对后再确认人工接管",
  TASK_DELETING: "任务正在删除，暂不能启动或修改",
  TASK_MUST_BE_STOPPED: "请先停止正在运行的任务",
  TASK_STOPPING: "已停止开新单，工作流退出后再删除",
  APP_EXIT_PENDING: "应用正在退出或安装更新，暂不启动新入场",
  CREDENTIAL_IN_USE: "该账号凭据正被运行中或有持仓的任务使用，不能改成其他账号",
  TASK_TARGET_CHANGED: "检查期间任务目标已变化，请重新检查连接",
  PROVIDER_NOT_READY: "请先选择本机使用的 AI Provider",
  LANE_NOT_FOUND: "该工作流不存在",
  CONCURRENCY_MUST_BE_POSITIVE_INTEGER: "并发数需为 1～20 的整数",
};
const errorLabel = (error: unknown, fallback: string) => error instanceof Error ? workflowErrorLabels[error.message] || error.message : fallback;
const lanePhaseLabels: Record<string, string> = {
  READ: "打开站点", LOGIN: "登录验证", COLLECT: "采集行情", PREDICT_ENTRY: "AI 预测入场", WAIT_ENTRY: "等待入场价",
  ENTRY_PENDING: "入场委托核对", HOLDING: "持仓管理", EXIT_PENDING: "离场委托核对", SETTLED: "本轮已结算",
  STOPPED: "已停止", BLOCKED: "阻塞重试中",
};
const formatLaneNumber = (value: unknown) => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? "--" : Number(value).toLocaleString("zh-CN", { maximumFractionDigits: 4 });
const laneErrorText = (value: unknown) => {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") { const record = value as Record<string, unknown>; return String(record.message || record.code || JSON.stringify(record)); }
  return String(value);
};
const standaloneStatusCopy = (task: Task) => {
  if (legacyPendingUnresolved(task)) return "旧版提交结果未知：请在目标页核对委托与持仓后确认人工接管";
  if (lanesRunning(task) && !lanesAcceptingEntries(task)) return "已停止开新单，继续对账并管理已有持仓离场";
  if (lanesRunning(task)) return task.mode === "LIVE" ? "AI 给出入场、目标与止损，程序按可成交价自动执行" : "影子记录：AI 计划和模拟成交只记录，不会下单";
  return task.nextTrigger || "任务未运行";
};
const openPositions = (task: Task | null | undefined) => (task?.market?.account?.positions || []).filter((item) => Number(item.quantity) > 0);
const consoleStatusCopy = (task: Task) => {
  if (window.axiomDesktop?.standalone === true) return standaloneStatusCopy(task);
  if (task.stopLocked || task.status === "MANUAL_CONTROL") return "任务已停止，自动交易未运行";
  const sourceLabel = task.decisionSource === "ALGORITHM" ? "算法" : "AI";
  const pending = task.pendingAction;
  if (pending?.status === "WAITING" && task.autoDecisionEnabled !== true && !pending.exitType) {
    if (task.mode !== "LIVE") return `${sourceLabel}建议待确认`;
    return pending.formFilled ? "已填表，请在目标页点击入场，成交后自动监控离场" : pending.message;
  }
  if (pending?.status === "SUBMITTING") return "正在目标页执行下单或离场";
  if (pending?.status === "AWAITING_FILL") return "成交后台核实，持续分析行情和持仓";
  if (pending?.status === "UNVERIFIED") return "交易页面结果未明确，继续监控持仓变化核实成交";
  if (pending?.status === "REJECTED") return `交易所拒绝请求，下一轮由${sourceLabel}重新判断`;
  if (task.monitoringEnabled) {
    if (task.status === "MONITORING") {
      return task.mode === "LIVE"
        ? (task.autoDecisionEnabled ? `${sourceLabel}按价格计划自动入场、止盈与风控` : `手动入场，程序执行${sourceLabel}目标、利润保护与止损`)
        : "Agent 正在持续读取行情，数据变化后启动新一轮分析";
    }
    return "本轮出现问题，Agent 将继续重试，不会因单轮失败结束";
  }
  if ((task.decision.riskFlags || []).includes("REAUTH_REQUIRED")) return "登录态失效，需要重新登录";
  return "当前任务需要你的注意";
};

function StatusBadge({ status, compact = false }: { status: TaskStatus; compact?: boolean }) {
  const meta = statusMeta[status] || statusMeta.ERROR;
  const Icon = meta.icon;
  return <span className={`status-badge tone-${meta.tone} ${compact ? "compact" : ""}`}><Icon size={compact ? 12 : 14} />{meta.label}</span>;
}

function IconButton({ label, children, onClick, disabled = false }: { label: string; children: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return <button className="icon-button" aria-label={label} title={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

function DesktopUpdateControl({ state, busy, onAction }: { state: DesktopUpdateState | null; busy: boolean; onAction: () => void }) {
  if (!state || ["disabled", "unsupported"].includes(state.status)) return null;
  const canInstall = state.status === "downloaded" || state.status === "installing" || Boolean(state.downloadedVersion);
  const actionLabel = state.status === "installing"
    ? "正在重启安装"
    : canInstall
    ? "重启并安装"
    : state.status === "available"
      ? "下载更新"
      : state.status === "downloading"
        ? `下载 ${state.progress}%`
        : state.status === "checking"
          ? "检查中"
          : state.status === "error"
            ? "重试更新"
            : state.status === "not-available"
              ? "已是最新"
              : "检查更新";
  const disabled = busy || ["checking", "installing"].includes(state.status);
  const title = [`桌面版 v${state.currentVersion}`, canInstall && state.downloadedVersion ? `已下载 v${state.downloadedVersion}` : "", state.error || actionLabel].filter(Boolean).join(" · ");
  return <button type="button" className={`update-control update-${canInstall ? "downloaded" : state.status}`} onClick={onAction} disabled={disabled} title={title}><Download size={14} /><span>{actionLabel}</span></button>;
}

const emptyWorkspace: Workspace = { tasks: [], skills: [], providers: [], events: [], runs: [], connectors: [], orders: [], agentRuns: [], credentials: [] };

function hostnameOf(url = "") {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function sameWorkspaceUser(left: WorkspaceUser | null | undefined, right: WorkspaceUser | null | undefined) {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.id === right.id && left.username === right.username && left.displayName === right.displayName;
}

function savedCredentialForTarget(credentials: SavedCredential[] = [], targetType: string, url: string, installPath: string) {
  return credentials.find((item) => {
    if (targetType === "app") return String(item.target?.installPath || "") === String(installPath || "");
    const savedHost = hostnameOf(item.target?.url || "");
    const nextHost = hostnameOf(url);
    return Boolean(savedHost && nextHost && savedHost === nextHost);
  }) || null;
}

function configuredProviders(providers: Provider[]) {
  return providers.filter((item) => item.configured);
}

function WindowControls() {
  const bridge = window.axiomDesktop?.window;
  if (!bridge || window.axiomDesktop?.platform === "darwin") return null;
  return (
    <div className="window-controls">
      <button type="button" className="window-control" aria-label="最小化" onClick={() => bridge.minimize()}><Minus size={12} /></button>
      <button type="button" className="window-control" aria-label="最大化" onClick={() => bridge.maximize()}><Square size={10} /></button>
      <button type="button" className="window-control window-close" aria-label="关闭" onClick={() => bridge.close()}><X size={12} /></button>
    </div>
  );
}

function WindowResizeHandles() {
  const bridge = window.axiomDesktop?.window;
  const resizing = useRef(false);
  useEffect(() => {
    if (!bridge) return;
    const move = () => { if (resizing.current) bridge.resizeMove(); };
    const end = () => { if (!resizing.current) return; resizing.current = false; bridge.endResize(); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [bridge]);
  if (!bridge) return null;
  return <>{["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((edge) => <div key={edge} className={`window-resize-handle resize-${edge}`} onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); resizing.current = true; bridge.startResize(edge); }} />)}</>;
}

function App() {
  const [workspace, setWorkspace] = useState<Workspace>(emptyWorkspace);
  const [view, setView] = useState<ViewKey>("console");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyLock = useRef(false);
  const [toast, setToast] = useState<string | null>(null);
  const [modal, setModal] = useState<"task" | "task-edit" | "skill" | "provider" | null>(null);
  const [editingProvider, setEditingProvider] = useState<Provider | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [startupError, setStartupError] = useState("");
  const [startupAttempt, setStartupAttempt] = useState(0);
  const [user, setUser] = useState<WorkspaceUser | null>(null);
  const [streamOpen, setStreamOpen] = useState(false);
  const [agentLines, setAgentLines] = useState<AgentOutputLine[]>([]);
  const [agentRuns, setAgentRuns] = useState<AgentRun[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [agentLoading, setAgentLoading] = useState(true);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentTaskId, setAgentTaskId] = useState("");
  const [agentRefreshVersion, setAgentRefreshVersion] = useState(0);
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [localProviderId, setLocalProviderIdState] = useState("");
  const syncedProviderSelection = useRef("");

  const task = workspace.tasks.find((item) => item.id === selectedTaskId) || workspace.tasks[0] || null;
  const isRunning = taskIsMonitoring(task) || lanesRunning(task);
  const currentProviderId = workspace.providers.some((item) => item.id === localProviderId && item.configured) ? localProviderId : "";
  const runningTask = workspace.tasks.find(item => item.decisionSource !== "ALGORITHM" && taskIsMonitoring(item));

  useEffect(() => {
    if (user) setLocalProviderIdState(getLocalProviderId(user.id));
  }, [user?.id]);

  useEffect(() => {
    if (!user || !workspaceReady || !currentProviderId || !runningTask) return;
    const selection = JSON.stringify([user.id, runningTask.id, currentProviderId]);
    if (runningTask.providerSelectionRequired !== true && syncedProviderSelection.current === selection) return;
    let active = true;
    setTaskProvider(runningTask.id, currentProviderId).then(() => {
      if (active) syncedProviderSelection.current = selection;
    }).catch((error) => {
      if (active) notify(`恢复本机模型选择失败：${error instanceof Error ? error.message : "请重新选择 Provider"}`);
    });
    return () => { active = false; };
  }, [user?.id, workspaceReady, currentProviderId, runningTask?.id, runningTask?.providerSelectionRequired]);

  useEffect(() => {
    let active = true;
    setAuthChecked(false);
    setStartupError("");
    if (!getUserToken()) {
      setStartupError("请打开 Axiom 桌面应用。单机工作区由应用自动启动，无需登录。");
      setAuthChecked(true);
      return;
    }
    userSession()
      .then((session) => { if (active) setUser(session.user); })
      .catch((error) => { if (active) setStartupError(`本机工作区无法打开：${error instanceof Error ? error.message : "请重启应用"}`); })
      .finally(() => { if (active) setAuthChecked(true); });
    return () => { active = false; };
  }, [startupAttempt]);

  useEffect(() => {
    const ai = window.axiomDesktop?.ai;
    if (!ai) return;
    if (!user) {
      ai.disconnect().catch(() => {});
      return;
    }
    const userToken = getUserToken();
    if (!userToken) return;
    ai.connect({ apiBaseUrl: getApiBaseUrl(), userToken }).then(result => { if (!result.ok) notify(`本机 AI 引擎连接失败：${result.error || "请重启应用"}`); }).catch(error => notify(`本机 AI 引擎连接失败：${error instanceof Error ? error.message : "请重启应用"}`));
    return () => { ai.disconnect().catch(() => {}); };
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    let timer: number;
    const controller = new AbortController();
    const refresh = async (background = false) => {
      setWorkspaceLoading(true);
      try {
        const next = await fetchWorkspace({ background, signal: controller.signal });
        if (!active) return;
        setWorkspace(next);
        const nextUser = next.auth?.user;
        if (nextUser) setUser((current) => (sameWorkspaceUser(current, nextUser) ? current : nextUser));
        setWorkspaceReady(true);
        setLoadError(null);
      } catch (error) {
        if (active) setLoadError(error instanceof Error ? error.message : "工作区加载失败");
      } finally {
        if (active) {
          setWorkspaceLoading(false);
          timer = window.setTimeout(() => void refresh(true), 5000);
        }
      }
    };
    void refresh();
    return () => { active = false; controller.abort(); window.clearTimeout(timer); };
  }, [user?.id, refreshVersion]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const bridge = window.axiomDesktop?.updates;
    if (!bridge) return;
    let active = true;
    const unsubscribe = bridge.onState((next) => { if (active) setUpdateState(next); });
    bridge.getState().then((next) => { if (active) setUpdateState(next); }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, []);

  useEffect(() => {
    if (!streamOpen || !task) return;
    let closed = false;
    let receivedStreamData = false;
    const controller = new AbortController();
    setAgentTaskId(task.id);
    setAgentLoading(true);
    setAgentError(null);
    setAgentRuns([]);
    setAgentLines([]);
    fetchAgentOutput(task.id, "", { signal: controller.signal }).then((result) => {
      if (closed || receivedStreamData) return;
      setAgentRuns(result.runs);
      setAgentLines(result.output);
    }).catch((error) => {
      if (!closed && !receivedStreamData) setAgentError(error instanceof Error ? error.message : "Agent 输出加载失败");
    }).finally(() => { if (!closed) setAgentLoading(false); });
    const source = new EventSource(agentStreamUrl(task.id));
    source.addEventListener("snapshot", (event) => {
      if (closed) return;
      const payload = JSON.parse((event as MessageEvent).data) as { runs?: AgentRun[]; output?: AgentOutputLine[] };
      receivedStreamData = true;
      setAgentLoading(false);
      setAgentError(null);
      setAgentRuns(payload.runs || []);
      setAgentLines(payload.output || []);
    });
    source.addEventListener("agent.output", (event) => {
      if (closed) return;
      const line = JSON.parse((event as MessageEvent).data) as AgentOutputLine;
      receivedStreamData = true;
      setAgentLoading(false);
      setAgentError(null);
      setAgentLines((current) => current.some((item) => item.id === line.id) ? current : [...current, line]);
    });
    source.addEventListener("agent.run.completed", (event) => {
      if (closed) return;
      const run = JSON.parse((event as MessageEvent).data) as AgentRun;
      setAgentRuns((current) => [run, ...current.filter((item) => item.id !== run.id)]);
    });
    return () => { closed = true; controller.abort(); source.close(); };
  }, [streamOpen, task?.id, agentRefreshVersion]);

  const notify = (message: string) => setToast(message);
  const replaceTask = (nextTask: Task) => setWorkspace((current) => ({ ...current, tasks: current.tasks.some((item) => item.id === nextTask.id) ? current.tasks.map((item) => item.id === nextTask.id ? nextTask : item) : [nextTask, ...current.tasks] }));

  function openAgentOutput() {
    if (!streamOpen) {
      setAgentLoading(true);
      setAgentError(null);
    }
    setStreamOpen(true);
  }

  async function withBusy(name: string, work: () => Promise<void>) {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusyAction(name);
    try {
      await work();
    } finally {
      busyLock.current = false;
      setBusyAction(null);
    }
  }

  async function handleUpdateAction() {
    const bridge = window.axiomDesktop?.updates;
    if (!bridge || !updateState) return;
    setUpdateBusy(true);
    try {
      const canInstall = updateState.status === "downloaded" || Boolean(updateState.downloadedVersion);
      const next = canInstall
        ? await bridge.install()
        : updateState.status === "available" || updateState.status === "downloading"
          ? await bridge.download()
          : await bridge.check();
      setUpdateState(next);
      if (next.status === "installing") notify("正在打开安装包并退出应用");
      else if (next.status === "error" && !next.downloadedVersion) notify(`更新失败：${next.error || "请稍后重试"}`);
      else if (next.error && canInstall) notify(`安装未完成：${next.error}。可再点一次「重启并安装」`);
    } catch (error) {
      notify(`更新失败：${error instanceof Error ? error.message : "请稍后重试"}`);
    } finally { setUpdateBusy(false); }
  }

  async function handleStart() {
    if (!task) return;
    const algorithm = task.decisionSource === "ALGORITHM";
    if (!algorithm && !currentProviderId) { notify("请先选择本机使用的 AI Provider"); return; }
    setBusyAction("start");
    try {
      const next = await startTask(task.id, algorithm ? undefined : currentProviderId);
      replaceTask(next);
      if (window.axiomDesktop?.standalone === true) notify(lanesRunning(next) ? `已启动 ${next.concurrency ?? 1} 条工作流${next.mode === "LIVE" ? "，按 AI 计划自动交易" : "，只记录不下单"}` : next.nextTrigger || "启动未通过，等待连接恢复");
      else notify(next.status === "MONITORING" ? `${algorithm ? "本机算法" : "Agent"} 已开始持续监控` : "启动未通过，等待连接恢复");
    } catch (error) {
      notify(error instanceof Error && error.message === "不在开盘期间，不能使用" ? error.message : `启动失败：${errorLabel(error, "请检查任务配置")}`);
    } finally { setBusyAction(null); }
  }

  async function handleStop(lane?: number) {
    if (!task) return;
    setBusyAction(lane === undefined ? "stop" : `stop-lane:${lane}`);
    try {
      const next = await stopTask(task.id, lane);
      replaceTask(next);
      if (window.axiomDesktop?.standalone !== true) notify("已停止自动运行，现有持仓保持不变");
      else {
        const target = lane === undefined ? "全部工作流" : `第 ${lane} 条工作流`;
        notify(lanesRunning(next) ? `${target}已停止开新单，继续对账并管理已有持仓离场` : `${target}已停止`);
      }
    } catch (error) {
      notify(`停止失败：${errorLabel(error, "请稍后重试")}`);
    } finally { setBusyAction(null); }
  }

  async function handleLegacyTakeover() {
    if (!task) return;
    const scope = legacyPendingScope(task);
    if (!scope.length) return;
    // Takeover covers every listed legacy row; workflow lanes keep their own reconciliation.
    if (!window.confirm(`以下 ${scope.length} 条旧版委托将一并标记为人工接管：\n${scope.map((row) => `· ${legacyActionLabel(row.action)}`).join("\n")}\n\n请确认已在目标页逐条核对委托与持仓。原始记录会保留；当前工作流持仓不受影响。确认后 Axiom 才允许重新启动此任务。`)) return;
    setBusyAction("takeover");
    try {
      const next = await takeoverPendingAction(task.id);
      replaceTask(next);
      notify(next.nextTrigger || "已人工接管旧版未决委托");
    } catch (error) {
      notify(`接管失败：${errorLabel(error, "请稍后重试")}`);
    } finally { setBusyAction(null); }
  }

  async function handleAutoJudge() {
    if (!task) return;
    const algorithm = task.decisionSource === "ALGORITHM";
    if (!algorithm && !currentProviderId) { notify("请先选择本机使用的 AI Provider"); return; }
    setBusyAction("judge");
    try {
      const next = await autoJudge(task.id, algorithm ? undefined : currentProviderId);
      replaceTask(next);
      notify("规则已确认，结果写入审计链");
    } catch (error) {
      notify(`确认失败：${error instanceof Error ? error.message : "请稍后重试"}`);
    } finally { setBusyAction(null); }
  }

  async function handleSelectProvider(providerId: string) {
    if (!user || !providerId) return;
    setBusyAction("provider");
    try {
      const provider = workspace.providers.find((item) => item.id === providerId && item.configured);
      if (!provider) throw new Error("PROVIDER_NOT_READY");
      if (task) await setTaskProvider(task.id, providerId);
      setLocalProviderId(user.id, providerId);
      setLocalProviderIdState(providerId);
      notify(provider ? `已切换到 ${provider.name}（${provider.model}）` : "已切换分析模型");
    } catch (error) {
      notify(`切换模型失败：${error instanceof Error ? error.message : "请选择已配置的 Provider"}`);
    } finally { setBusyAction(null); }
  }

  async function handleSelectMarket(selection: { symbol: string; symbolName?: string; instrumentId?: string }) {
    const nextSymbol = String(selection.symbol || selection.instrumentId || selection.symbolName || "").trim();
    if (!task || !nextSymbol) return;
    if (nextSymbol === (task.target.selectedSymbol || task.symbol) && String(selection.instrumentId || "") === String(task.target.selectedInstrumentId || "") && String(selection.symbolName || "") === String(task.target.selectedSymbolName || "")) return;
    setBusyAction("market-selection");
    try {
      const next = await setTaskMarketSelection(task.id, selection);
      replaceTask(next);
      notify(next.nextTrigger || `已切换监测盘口：${selection.symbolName || selection.symbol}`);
    } catch (error) {
      notify(`切换监测盘口失败：${errorLabel(error, "请稍后重试")}`);
    } finally { setBusyAction(null); }
  }

  async function handleSetMode(mode: string) {
    if (!task || !mode || mode === task.mode) return;
    setBusyAction("mode");
    try {
      const next = await setTaskMode(task.id, mode);
      replaceTask(next);
      notify(window.axiomDesktop?.standalone === true ? (next.mode === "LIVE" ? "已切换实盘：启动后按 AI 计划自动入场和离场" : "已切换为不下单模式") : next.mode === "LIVE" ? (next.autoDecisionEnabled ? "实盘自动入场、自动离场" : "实盘手动入场、自动离场") : "已切换为观察模式，确认后也不会提交实盘");
    } catch (error) {
      notify(`切换运行模式失败：${errorLabel(error, "请稍后重试")}`);
    } finally { setBusyAction(null); }
  }

  async function handleAutoDecisionToggle(enabled: boolean) {
    if (!task) return;
    setBusyAction("auto-decision");
    try {
      const next = await setAutoDecision(task.id, enabled, task.autoDecisionCountdownSec || 30);
      replaceTask(next);
      notify(next.mode === "LIVE" ? (next.autoDecisionEnabled ? "已开启自动入场；离场始终自动" : "已切换手动入场；离场始终自动")
        : next.autoDecisionEnabled ? "已打开自动确认，观察模式不会下单"
        : "已关闭自动确认，观察模式建议需确认");
    } catch (error) {
      notify(`自动决策切换失败：${error instanceof Error ? error.message : "请稍后重试"}`);
    } finally { setBusyAction(null); }
  }

  async function handleConfirmAction() {
    if (!task) return;
    setBusyAction("confirm");
    try {
      const next = await confirmPendingAction(task.id);
      replaceTask(next);
      notify(next.pendingAction?.message || (next.mode === "LIVE" ? "已确认并提交订单" : "已确认建议"));
    } catch (error) {
      if (error instanceof Error && error.message === "TRADE_SUBMIT_CANCELLED") return;
      notify(`确认失败：${error instanceof Error ? error.message : "没有待确认建议"}`);
    } finally { setBusyAction(null); }
  }

  async function handleCancelAction() {
    if (!task) return;
    setBusyAction("cancel");
    try {
      const next = await cancelPendingAction(task.id);
      replaceTask(next);
      notify(next.pendingAction?.message || "已取消本次建议，未下单");
    } catch (error) {
      notify(`取消失败：${error instanceof Error ? error.message : "没有待确认建议"}`);
    } finally { setBusyAction(null); }
  }

  async function handleAnalyze() {
    if (!task) return;
    const algorithm = task.decisionSource === "ALGORITHM";
    if (!algorithm && !currentProviderId) { notify("请先选择本机使用的 AI Provider"); return; }
    setBusyAction("analyze");
    openAgentOutput();
    try {
      const result = await analyzeTask(task.id, algorithm ? undefined : currentProviderId);
      replaceTask(result.task);
      if (result.output) setAgentLines(result.output);
      if (result.run) setAgentRuns((current) => [result.run!, ...current.filter((item) => item.id !== result.run!.id)]);
      const flags = result.task.decision.riskFlags || [];
      const plan = (result as { plan?: WorkflowPlan | null }).plan;
      if (result.code) notify(`分析失败：${errorLabel(new Error(result.code), "请检查目标连接与模型配置")}`);
      else if (result.skipped) notify("上一轮分析仍在进行，已跳过本次触发");
      else if (result.route === "AGENT_ANALYSIS") notify(plan ? `单次分析（不下单）：${planText(plan)}` : "单次分析未返回计划");
      else if (result.route === "SUGGESTION_PENDING") {
        const target = decisionTargetLabel(result.task.decision);
        notify(`${target ? `${target} ` : ""}已生成${algorithm ? "算法" : "AI"}建议`);
      }
      else if (result.task.status === "PAUSED" || result.task.status === "BLOCKED") notify(`分析暂停：${displayLabel(flags[0] || result.route || result.task.status, { ...riskLabels, ...routeLabels, ...statusMetaLabels }, "需要处理")}`);
      else notify(`分析完成：${decisionTargetLabel(result.task.decision) ? `${decisionTargetLabel(result.task.decision)} · ` : ""}${displaySuggestion(result.task.decision.action)}`);
    } catch (error) {
      notify(error instanceof Error && error.message === "不在开盘期间，不能使用" ? error.message : `分析失败：${errorLabel(error, "请检查目标连接与模型配置")}`);
    } finally { setBusyAction(null); }
  }

  function updateTarget(result: Partial<Task["target"]>) {
    if (!task) return;
    replaceTask({ ...task, target: { ...task.target, ...result } });
  }

  async function handleConnectorTest(payload: Record<string, unknown>) {
    if (!task) return;
    setBusyAction("connector");
    try {
      const result = await testConnector({ ...payload, taskId: task.id });
      const { credentialRef: _credentialRef, ...safeResult } = result;
      const targetType = safeResult.type || (payload.type === "app" ? "app" : "website");
      const targetValue = safeResult.target || String(payload.url || payload.installPath || "");
      updateTarget({ ...safeResult, type: targetType, name: safeResult.name || String(payload.name || task.target.name), url: targetType === "website" ? targetValue : "", installPath: targetType === "app" ? targetValue : "" });
      if (safeResult.loginStatus === "authenticated" && safeResult.ok) notify("目标登录态已确认，可进行只读分析");
      else if (safeResult.loginStatus === "reauth_required") notify("登录未确认，请重新检查账号和密码");
      else if (safeResult.loginStatus === "adapter_review_required") notify("目标已发现，等待适配器审核");
      else if (safeResult.connectionStatus === "readonly_ready") notify("只读适配器已就绪，登录态尚未确认");
      else notify("连接检查未完成，当前不会执行买卖");
    } catch (error) {
      notify(`连接测试未完成：${error instanceof Error ? error.message : "请检查目标配置"}`);
    } finally { setBusyAction(null); }
  }

  async function handleConnectorDiscover(payload: Record<string, unknown>) {
    if (!task) return;
    setBusyAction("discover");
    try {
      const result = await discoverConnector({ ...payload, taskId: task.id });
      const targetChanged = task.target.connectorId !== result.connectorId;
      replaceTask({ ...task, target: { ...task.target, type: result.type === "app" ? "app" : "website", name: result.name, url: result.type === "website" ? result.target : "", installPath: result.type === "app" ? result.target : "", connectorId: result.connectorId, adapterId: result.adapterId, adapterVersion: result.adapterVersion, discoveryStatus: result.discoveryStatus, adapterStatus: result.adapterStatus, connectionStatus: result.reviewStatus === "APPROVED" ? (result.adapterId === "haohan-readonly" ? "readonly_ready" : "disconnected") : "review_required", loginStatus: result.reviewStatus === "APPROVED" ? "credential_required" : "adapter_review_required", executionModes: result.executionModes, ...(targetChanged ? { credentialRef: "", accountLabel: "未配置", credentialStatus: "未配置", browserSessionId: undefined } : {}) } });
      notify(`目标已发现：${result.capabilities.length} 项能力，${result.reviewStatus === "APPROVED" ? "可进入凭据测试" : "等待适配器审核"}`);
    } catch (error) {
      notify(`目标发现失败：${error instanceof Error ? error.message : "请检查地址或安装路径"}`);
    } finally { setBusyAction(null); }
  }

  async function handleSkillSave(payload: Record<string, unknown>) {
    await withBusy("skill-save", async () => {
      try {
        const skill = await saveSkill(payload);
    setWorkspace((current) => ({ ...current, skills: [skill, ...current.skills] }));
    setModal(null);
    setView("skills");
    notify("已建立草稿 Skill，审核前不会影响自动裁决");
      } catch (error) {
        notify(`保存失败：${error instanceof Error ? error.message : "请稍后重试"}`);
        throw error;
      }
    });
  }

  async function handleSkillApprove(skill: Skill) {
    await withBusy(`skill-approve:${skill.id}`, async () => {
      try {
        const next = await approveSkill(skill.id);
    setWorkspace((current) => ({ ...current, skills: current.skills.map((item) => item.id === next.id ? next : item) }));
    notify(`${next.title} 已发布到 RAG 索引`);
      } catch (error) {
        notify(`发布失败：${error instanceof Error ? error.message : "请重试保存"}`);
      }
    });
  }

  async function handleSkillDelete(skill: Skill) {
    if (!skill.owned || !window.confirm(`确定删除“${skill.title}”吗？删除后不会再参与 AI 分析，且无法恢复。`)) return;
    await withBusy(`skill-delete:${skill.id}`, async () => {
      try {
        await deleteSkill(skill.id);
        setWorkspace((current) => ({
          ...current,
          skills: current.skills.filter((item) => item.id !== skill.id),
          rag: current.rag ? { ...current.rag, indexedChunks: Math.max(0, current.rag.indexedChunks - skill.chunks) } : current.rag,
        }));
        notify(`已删除 ${skill.title}，并从 AI 经验索引移除`);
      } catch (error) {
        notify(`删除失败：${errorLabel(error, "请稍后重试")}`);
      }
    });
  }

  async function handleProviderSave(payload: Record<string, unknown>) {
    await withBusy("provider-save", async () => {
      try {
        const editing = Boolean(payload.id);
        const provider = await saveProvider(payload);
    setWorkspace((current) => ({ ...current, providers: [...current.providers.filter((item) => item.id !== provider.id), provider] }));
    setModal(null);
        setEditingProvider(null);
        if (!editing && user) {
          if (task) await setTaskProvider(task.id, provider.id);
          setLocalProviderId(user.id, provider.id);
          setLocalProviderIdState(provider.id);
        }
        notify(editing ? `${provider.name} 已更新` : task ? `${provider.name} 已保存，并设为当前分析模型` : "AI 已保存到本机，可创建任务开始使用");
      } catch (error) {
        notify(`保存失败：${error instanceof Error ? error.message : "请检查接口地址、模型和密钥"}`);
        throw error;
      }
    });
  }

  async function handleProviderTest(provider: Provider) {
    await withBusy(`provider-test:${provider.id}`, async () => {
      try {
        const { provider: next, verification } = await testProvider(provider.id);
    setWorkspace((current) => ({ ...current, providers: current.providers.map((item) => item.id === next.id ? next : item) }));
        notify(`${next.name}：${displayLabel(next.status, providerStatusLabels, "待确认")}${verification.message ? `；${verification.message}` : ""}`);
      } catch (error) {
        notify(`验证失败：${error instanceof Error ? error.message : "请检查接口地址和密钥"}`);
      }
    });
  }

  async function handleProviderModels(provider: Provider) {
    await withBusy(`provider-models:${provider.id}`, async () => {
      try {
        const result = await syncProviderModels(provider.id);
        setWorkspace((current) => ({ ...current, providers: current.providers.map((item) => item.id === result.provider.id ? result.provider : item) }));
        notify(`${provider.name}：已同步 ${result.models.length} 个模型`);
      } catch (error) {
        notify(`同步失败：${error instanceof Error ? error.message : "该 Provider 未提供模型列表，可手动编辑模型 ID"}`);
      }
    });
  }

  async function handleProviderDelete(provider: Provider) {
    if (!provider.owned || !window.confirm(`确定删除“${provider.name}”吗？关联任务将取消使用该 Provider，此操作无法恢复。`)) return;
    await withBusy(`provider-delete:${provider.id}`, async () => {
      try {
        await deleteProvider(provider.id);
        setWorkspace((current) => ({ ...current, providers: current.providers.filter((item) => item.id !== provider.id) }));
        if (user && localProviderId === provider.id) {
          setLocalProviderId(user.id, "");
          setLocalProviderIdState("");
        }
        notify(`已删除 ${provider.name}`);
      } catch (error) {
        notify(`删除失败：${error instanceof Error ? error.message : "请稍后重试"}`);
      }
    });
  }

  async function handleTaskCreate(payload: Record<string, unknown>) {
    await withBusy("task-create", async () => {
      try {
        const created = await createTask(payload);
        try {
          const next = await fetchWorkspace();
          setWorkspace(next);
          const nextUser = next.auth?.user;
        if (nextUser) setUser((current) => (sameWorkspaceUser(current, nextUser) ? current : nextUser));
        } catch {
    setWorkspace((current) => ({ ...current, tasks: [created, ...current.tasks] }));
        }
        setSelectedTaskId(created.id);
    setModal(null);
    setView("console");
        notify(created.target.credentialStatus === "已托管" ? `任务已创建，目标网站凭据已加密保存到本机：${created.name}` : `任务已创建：${created.name}`);
      } catch (error) {
        notify(`创建失败：${error instanceof Error ? error.message : "请检查目标地址"}`);
        throw error;
      }
    });
  }

  async function handleTaskUpdate(payload: Record<string, unknown>) {
    if (!task) return;
    await withBusy(`task-update:${task.id}`, async () => {
      try {
        const updated = await updateTask(task.id, payload);
        replaceTask(updated);
        setModal(null);
        notify(`任务已更新：${updated.name}`);
      } catch (error) {
        notify(`更新失败：${errorLabel(error, "请稍后重试")}`);
        throw error;
      }
    });
  }

  async function handleTaskDelete(target: Task) {
    const running = taskIsMonitoring(target) || lanesRunning(target);
    if (window.axiomDesktop?.standalone === true && ((target.workflowLanes || []).some(laneExposed) || legacyPendingUnresolved(target))) {
      notify(`删除失败：${workflowErrorLabels.TASK_HAS_EXPOSURE}`);
      return;
    }
    if (!window.confirm(`确定删除“${target.name}”吗？${running ? "运行会立即停止，" : ""}该任务的分析、运行和订单记录会一并永久删除。`)) return;
    await withBusy(`task-delete:${target.id}`, async () => {
      try {
        await deleteTask(target.id);
        setWorkspace((current) => ({ ...current, tasks: current.tasks.filter((item) => item.id !== target.id), runs: current.runs.filter((item) => item.taskId !== target.id), analyses: (current.analyses || []).filter((item) => String(item.taskId || "") !== target.id), agentRuns: (current.agentRuns || []).filter((item) => item.taskId !== target.id), agentOutput: (current.agentOutput || []).filter((item) => item.taskId !== target.id), orders: (current.orders || []).filter((item) => item.taskId !== target.id) }));
        if (selectedTaskId === target.id || task?.id === target.id) {
          setSelectedTaskId(workspace.tasks.find((item) => item.id !== target.id)?.id || "");
          setStreamOpen(false);
        }
        notify(`任务已删除：${target.name}`);
      } catch (error) {
        notify(`删除失败：${errorLabel(error, "请稍后重试")}`);
      }
    });
  }

  if (!authChecked) return <><WindowResizeHandles /><div className="auth-screen"><div className="auth-panel auth-loading-panel"><LoadingStatus label="正在打开本机工作区" /></div></div></>;
  if (!user) return <><WindowResizeHandles /><div className="auth-screen"><div className="auth-window-controls"><WindowControls /></div><div className="auth-panel"><LoadError title="本机工作区未就绪" message={startupError} onRetry={() => setStartupAttempt(value => value + 1)} /></div></div></>;

  return (
    <div className={["app-shell", window.axiomDesktop ? "is-desktop" : "", window.axiomDesktop?.platform ? `platform-${window.axiomDesktop.platform}` : ""].filter(Boolean).join(" ")}>
      <WindowResizeHandles />
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true"><span /><span /><span /><span /></div>
          <div><strong>axiom</strong><small>agent workspace</small></div>
        </div>
        <div className="workspace-switcher"><div className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</div><div><b>{user.displayName || user.username}</b><span>{workspaceReady ? `${workspace.tasks.length} 个自建任务` : loadError ? "加载失败" : "正在加载任务"}</span></div></div>
        <div className="nav-label">工作区</div>
        <nav className="primary-nav" aria-label="主导航">
          {navItems.map(({ key, label, icon: Icon }) => <button key={key} className={view === key ? "nav-item active" : "nav-item"} aria-label={label} title={label} onClick={() => { setView(key); setSidebarOpen(false); }}><Icon size={17} /><span>{label}</span>{key === "skills" && workspace.skills.some((skill) => skill.status === "REVIEW") && <em>{workspace.skills.filter((skill) => skill.status === "REVIEW").length}</em>}</button>)}
        </nav>
        <div className="sidebar-divider" />
        <div className="nav-label">系统</div>
        <button className="nav-item" aria-label="连接器" title="连接器" onClick={() => { setView("connectors"); setSidebarOpen(false); }}><Settings2 size={17} /><span>连接器</span></button>
        <div className="sidebar-bottom">
          <div className="service-card" role="status" aria-label={`单机模式 · v${appVersion}`} title="数据保存在本机 · 无需登录"><span className="online-dot" /><div><b>单机模式 · v{appVersion}</b><span>数据保存在本机 · 无需登录</span></div></div>
          <button type="button" className="nav-item" aria-label="配置 AI" title="配置 AI" onClick={() => { setEditingProvider(null); setModal("provider"); }}><Bot size={17} /><span>配置 AI</span></button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <IconButton label="打开导航" onClick={() => setSidebarOpen((value) => !value)}><Menu size={18} /></IconButton>
          <div className="breadcrumbs"><span>Axiom</span><span>/</span><b>{view === "console" ? "任务控制台" : navItems.find((item) => item.key === view)?.label}</b></div>
          <div className="topbar-drag-region" aria-hidden="true" />
          <div className="topbar-actions">
            <button type="button" className="command-button" onClick={() => task && openAgentOutput()} disabled={!task}><Terminal size={15} /><span>查看 Agent 输出流</span></button>
            <DesktopUpdateControl state={updateState} busy={updateBusy} onAction={handleUpdateAction} />
            <WindowControls />
          </div>
        </header>

        <div className={`content-scroll ${view === "console" ? "console-content" : ""}`}>
          {loadError && <LoadError title={workspaceReady ? "同步失败，当前显示上次数据" : "工作区加载失败"} message={loadError} busy={workspaceLoading} onRetry={() => setRefreshVersion((value) => value + 1)} />}
          {workspace.health?.dbAvailable === false && <LoadError title="本机数据保存失败" message="请检查磁盘空间和数据目录权限；未成功保存的修改需重新提交。" onRetry={() => setRefreshVersion(value => value + 1)} />}
          {!workspaceReady && !loadError && <DataSkeleton label="正在加载工作区" layout={view === "console" ? "dashboard" : "list"} />}
          {workspaceReady && <>
          {view === "console" && (task ? <ConsoleView task={task} currentProviderId={currentProviderId} workspace={workspace} isRunning={isRunning} busyAction={busyAction} onStart={handleStart} onStop={() => handleStop()} onAutoJudge={handleAutoJudge} onAnalyze={handleAnalyze} onOpenStream={openAgentOutput} onConnectorTest={handleConnectorTest} onToggleAutoDecision={handleAutoDecisionToggle} onSelectProvider={handleSelectProvider} onSelectMarket={handleSelectMarket} onSetMode={handleSetMode} onStopLane={handleStop} onLegacyTakeover={handleLegacyTakeover} /> : <EmptyTaskState onCreate={() => setModal("task")} />)}
          {view === "workflows" && (task ? <WorkflowsView tasks={workspace.tasks} task={task} onSelect={setSelectedTaskId} onCreate={() => setModal("task")} onEdit={() => setModal("task-edit")} onDelete={handleTaskDelete} onRun={handleStart} onStop={() => handleStop()} busyAction={busyAction} /> : <EmptyTaskState onCreate={() => setModal("task")} />)}
          {view === "skills" && <SkillsView skills={workspace.skills} rag={workspace.rag} onCreate={() => setModal("skill")} onApprove={handleSkillApprove} onDelete={handleSkillDelete} busyAction={busyAction} />}
          {view === "connectors" && <ConnectorsView task={task} currentProviderId={currentProviderId} providers={workspace.providers} onConnectorTest={handleConnectorTest} onConnectorDiscover={handleConnectorDiscover} onProviderCreate={() => { setEditingProvider(null); setModal("provider"); }} onProviderEdit={(provider) => { setEditingProvider(provider); setModal("provider"); }} onProviderTest={handleProviderTest} onProviderModels={handleProviderModels} onProviderDelete={handleProviderDelete} onSelectProvider={handleSelectProvider} onCreateTask={() => setModal("task")} busyAction={busyAction} />}
          {view === "runs" && <RunsView runs={workspace.runs} agentRuns={workspace.agentRuns || []} orders={workspace.orders || []} />}
          </>}
        </div>
      </main>

      {streamOpen && task && <AgentOutputDrawer task={task} lines={agentLines} runs={agentRuns} loading={agentLoading || agentTaskId !== task.id} error={agentError} onRetry={() => setAgentRefreshVersion((value) => value + 1)} onClose={() => setStreamOpen(false)} />}
      {!window.axiomDesktop?.standalone && task?.pendingAction && task.mode !== "LIVE" && task.autoDecisionEnabled !== true && (task.pendingAction.status === "WAITING" || task.pendingAction.status === "SUBMITTING") && (
        <TradeConfirmModal task={task} pending={task.pendingAction} busyAction={busyAction} onConfirm={handleConfirmAction} onCancel={handleCancelAction} />
      )}
      {modal === "task" && <TaskModal onClose={() => setModal(null)} onCreate={handleTaskCreate} savedCredentials={workspace.credentials || []} />}
      {modal === "task-edit" && task && <TaskEditModal task={task} onClose={() => setModal(null)} onSave={handleTaskUpdate} />}
      {modal === "skill" && <SkillModal onClose={() => setModal(null)} onSave={handleSkillSave} />}
      {modal === "provider" && <ProviderModal provider={editingProvider} onClose={() => { setModal(null); setEditingProvider(null); }} onSave={handleProviderSave} />}
      {toast && <div className="toast" role="status"><CheckCircle2 size={16} /><span>{toast}</span><button aria-label="关闭提示" onClick={() => setToast(null)}><X size={14} /></button></div>}
    </div>
  );
}

function ConsoleView({ task, currentProviderId, workspace, isRunning, busyAction, onStart, onStop, onAutoJudge, onAnalyze, onOpenStream, onConnectorTest, onToggleAutoDecision, onSelectProvider, onSelectMarket, onSetMode, onStopLane, onLegacyTakeover }: { task: Task; currentProviderId: string; workspace: Workspace; isRunning: boolean; busyAction: string | null; onStart: () => void; onStop: () => void; onStopLane: (lane: number) => void; onLegacyTakeover: () => void; onAutoJudge: () => void; onAnalyze: () => void; onOpenStream: () => void; onConnectorTest: (payload: Record<string, unknown>) => void; onToggleAutoDecision: (enabled: boolean) => void; onSelectProvider: (providerId: string) => void; onSelectMarket: (selection: { symbol: string; symbolName?: string; instrumentId?: string }) => void; onSetMode: (mode: string) => void }) {
  const standalone = window.axiomDesktop?.standalone === true;
  const automaticTrading = standalone && task.mode === "LIVE";
  // After stop, lanes may keep running only to reconcile and exit existing positions.
  const exitOnly = standalone && lanesRunning(task) && !lanesAcceptingEntries(task);
  const pendingReview = !standalone && task.mode !== "LIVE" && task.autoDecisionEnabled !== true && task.rules.some((rule) => rule.status === "pending" && rule.mode === "REVIEW");
  const providers = configuredProviders(workspace.providers);
  const positions = openPositions(task);
  const openQty = positions.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  return <>
    <section className="page-heading console-heading">
      <div><div className="eyebrow"><span className="eyebrow-line" />实时任务</div><h1>任务工作台</h1><p>{task.name} <span className="heading-separator">·</span> {displayLabel(task.mode, modeLabels, "观察模式")} <span className="heading-separator">·</span> {task.timeframe} 周期</p></div>
      <div className="heading-controls">
        <div className="last-sync"><span className="online-dot" />{task.market ? `${task.market.source} · ${formatTime(task.market.observedAt)}` : "等待数据采集"}</div>
        <button className="button button-quiet" onClick={onOpenStream}><Terminal size={15} />输出流</button>
        <button className="button button-secondary" onClick={onAnalyze} disabled={busyAction !== null}><BusyIcon busy={busyAction === "analyze"}><BarChart3 size={15} /></BusyIcon>{busyAction === "analyze" ? "分析中" : "立即分析"}</button>
        {isRunning && !exitOnly
          ? <button className="button button-danger" onClick={onStop} disabled={busyAction !== null}><BusyIcon busy={busyAction === "stop"}><Square size={15} /></BusyIcon>{busyAction === "stop" ? "正在停止" : standalone ? "全部停止（持仓继续管理）" : automaticTrading ? "停止自动交易" : "停止观察"}</button>
          : <button className="button button-primary" onClick={onStart} disabled={busyAction !== null || (standalone && legacyPendingUnresolved(task))}><BusyIcon busy={busyAction === "start"}><Play size={15} /></BusyIcon>{busyAction === "start" ? "检查中" : automaticTrading ? "开始自动交易" : "开始观察"}</button>}
      </div>
    </section>
    <section className="status-strip">
      <div className="status-main"><StatusBadge status={task.status} />{taskIsMonitoring(task) && <span className="monitoring-intent"><Activity size={13} />持续监测中</span>}<span className="status-copy">{consoleStatusCopy(task)}</span></div>
      <div className="status-meta">
        <label className="provider-switch"><select aria-label="运行模式" value={task.mode} disabled={busyAction !== null} onChange={(event) => onSetMode(event.target.value)}><option value="PAPER">观察 / 建议</option><option value="SHADOW">影子记录</option><option value="LIVE">实盘（可自动下单）</option></select></label>
        {task.decisionSource !== "ALGORITHM" && <label className="provider-switch"><Bot size={13} /><select aria-label="分析模型" value={currentProviderId} disabled={busyAction !== null || providers.length === 0} onChange={(event) => onSelectProvider(event.target.value)}><option value="">选择本机 AI Provider</option>{providers.length ? providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>) : <option value="">未配置 Provider</option>}</select></label>}
        {!standalone && <label className={`auto-decision-switch ${task.autoDecisionEnabled ? "on" : ""}`}><input type="checkbox" aria-label={task.mode === "LIVE" ? "自动入场" : "自动确认"} checked={task.autoDecisionEnabled === true} disabled={busyAction !== null || task.pendingAction?.status === "SUBMITTING"} onChange={(event) => onToggleAutoDecision(event.target.checked)} /><span>{task.mode === "LIVE" ? (task.autoDecisionEnabled ? "自动入场" : "手动入场") : `自动确认 ${task.autoDecisionEnabled ? "开" : "关"}`}</span></label>}
        <span>单笔下单量 {task.entryQuantity ?? 1}</span>{standalone && <span>并发 {task.concurrency ?? 1} 条</span>}<span>停盘 {formatShanghaiMinute(task.tradingSession?.closesAt)}</span><span><LockKeyhole size={13} />{standalone ? (task.mode === "LIVE" ? "AI 计划 · 程序自动入场离场" : "下单 已禁止") : task.mode === "LIVE" ? (task.autoDecisionEnabled ? "入场 自动 · 离场 自动" : "入场 手动 · 离场 自动") : "下单 已禁止"}</span><span><Clock3 size={13} />下次检查 {task.nextPollAt ? formatTime(task.nextPollAt) : "等待安排"}</span>
        {task.decisionSource !== "ALGORITHM" && <span><Database size={13} />{workspace.rag?.mode === "direct-ai" ? "经验直传 AI" : `${workspace.rag?.indexedChunks || 0} 个索引切片`}</span>}
      </div>
    </section>
    {standalone && legacyPendingUnresolved(task) && <div className="decision-safe lane-legacy" role="alert"><AlertTriangle size={14} /><span>旧版提交结果未知 {legacyPendingScope(task).length} 条：{legacyPendingScope(task).map((row) => legacyActionLabel(row.action)).join("；")}。请先在目标页核对委托与持仓，接管将覆盖以上全部条目。</span><button type="button" className="button button-small button-secondary" onClick={onLegacyTakeover} disabled={busyAction !== null}><BusyIcon busy={busyAction === "takeover"}><Check size={13} /></BusyIcon>已核对，人工接管</button></div>}
    {standalone && <WorkflowLanesPanel task={task} busyAction={busyAction} onStopLane={onStopLane} />}
    <div className="console-grid"><DecisionPanel task={task} pendingReview={pendingReview} onAutoJudge={onAutoJudge} busyAction={busyAction} /><MarketPanel task={task} onSelectMarket={onSelectMarket} busyAction={busyAction} /></div>
    <div className="metrics-grid"><MetricCard label="账户权益" value={task.metrics.equity ? formatCurrency(task.metrics.equity) : "--"} detail={task.market?.account?.availableFunds != null ? `可用 ${formatCurrency(Number(task.market.account.availableFunds))}` : "以目标页面为准"} change={task.metrics.equity ? formatPercent(task.metrics.dayPnlPct) : "未采集"} tone="green" icon={<WalletIcon />} /><MetricCard label="今日盈亏" value={task.metrics.equity ? formatCurrency(task.metrics.dayPnl) : "--"} detail={positions.length ? `${positions.length} 笔持仓` : "只读"} change={displayLabel(task.market?.trend, trendLabels, "未知")} tone="green" icon={<ArrowUpRight size={16} />} /><MetricCard label="当前敞口" value={`${task.metrics.exposurePct}%`} detail="上限 30%" change={openQty ? `持仓 ${openQty}` : "观察"} tone="blue" icon={<Gauge size={16} />} /><MetricCard label="风险预算" value={`${task.metrics.riskBudgetPct}%`} detail="剩余可用" change={displayAction(task.decision.action)} tone="amber" icon={<ShieldCheck size={16} />} /></div>
    <WorkflowPanel task={task} onConnectorTest={onConnectorTest} busyAction={busyAction} />
    {task.exitMonitor && <div className="decision-safe" role={task.exitMonitor.status === "ERROR" ? "alert" : "status"}><Clock3 size={14} /><span>{task.exitMonitor.message}</span></div>}
    {!standalone && <RulesPanel rules={task.rules} sourceLabel={task.decisionSource === "ALGORITHM" ? "算法" : "AI"} automatic={task.mode === "LIVE" || task.autoDecisionEnabled === true} pendingReview={pendingReview} onAutoJudge={onAutoJudge} busyAction={busyAction} />}
  </>;
}

function WorkflowLanesPanel({ task, busyAction, onStopLane }: { task: Task; busyAction: string | null; onStopLane: (lane: number) => void }) {
  const lanes = task.workflowLanes || [];
  return <section className="panel lanes-panel" aria-label="并发工作流">
    <div className="panel-header"><div><div className="panel-kicker"><Workflow size={14} />并发工作流</div><h2>{lanes.length || task.concurrency || 1} 条 · 每条独立入场、持仓与离场</h2>{Number(task.retiredGrossPnl) !== 0 && Number.isFinite(Number(task.retiredGrossPnl)) && <small className="tabular">并发下调前已结算盈亏 {formatLaneNumber(task.retiredGrossPnl)}</small>}</div></div>
    {lanes.length === 0
      ? <p className="lanes-empty">启动后每条工作流在这里显示本轮状态、AI 计划、持仓和盈亏。</p>
      : <div className="lane-table" role="table" aria-label="工作流状态">
        <div className="lane-row lane-head" role="row">{["工作流", "状态", "AI 入场区间", "离场目标", "止损", "持仓", "盈亏", "重试", "最近错误", ""].map((label, index) => <span role="columnheader" key={index}>{label}</span>)}</div>
        {lanes.map((lane) => {
          const plan = lane.plan;
          const entry = plan?.entryMin == null && plan?.entryMax == null ? "--" : plan?.entryMin === plan?.entryMax ? formatLaneNumber(plan?.entryMin) : `${formatLaneNumber(plan?.entryMin)} – ${formatLaneNumber(plan?.entryMax)}`;
          const side = String(lane.position?.side || "");
          const position = laneHasPosition(lane) ? `${["BUY", "LONG"].includes(side) ? "多" : ["SELL", "SHORT"].includes(side) ? "空" : side} ${formatLaneNumber(lane.position?.quantity)} @ ${formatLaneNumber(lane.position?.entryPrice)}` : "空仓";
          const partial = Number(lane.position?.exitedQuantity) > 0 ? `已平 ${formatLaneNumber(lane.position?.exitedQuantity)} / ${formatLaneNumber(lane.position?.entryQuantity)}` : "";
          const intents = laneIntentText(lane);
          const pnl = Number(lane.grossPnl);
          const error = laneErrorText(lane.lastError);
          const managing = lane.running && laneExitOnly(lane);
          const stopping = busyAction === `stop-lane:${lane.lane}`;
          return <div className={`lane-row ${managing ? "lane-exit-only" : ""}`} role="row" key={lane.lane}>
            <span role="cell"><b>第 {lane.lane} 条</b>{lane.roundId && <small className="tabular">{lane.roundId.slice(-8)}</small>}</span>
            <span role="cell"><b>{lanePhaseLabels[lane.phase] || lane.phase || (lane.running ? "运行中" : "未运行")}</b>{managing && <small>已停止开仓 · 继续管理持仓</small>}{intents && <small>{intents}</small>}</span>
            <span role="cell" className="tabular">{entry}{plan?.action && ["BUY", "SELL"].includes(plan.action) && <small>{plan.action === "BUY" ? "买涨" : "买跌"}</small>}</span>
            <span role="cell" className="tabular">{formatLaneNumber(plan?.target)}</span>
            <span role="cell" className="tabular">{formatLaneNumber(plan?.stop)}{plan?.hardStop != null && <small>硬止损 {formatLaneNumber(plan.hardStop)}</small>}</span>
            <span role="cell" className="tabular">{position}{partial && <small>{partial}</small>}</span>
            <span role="cell" className={`tabular ${Number.isFinite(pnl) && lane.grossPnl !== null ? (pnl > 0 ? "text-green" : pnl < 0 ? "text-red" : "") : ""}`}>{lane.grossPnl === null ? "--" : formatLaneNumber(lane.grossPnl)}</span>
            <span role="cell" className="tabular">{lane.exitRetryCount || 0}</span>
            <span role="cell" className="lane-error" title={error}>{error || "—"}</span>
            <span role="cell">{lane.running && !laneExitOnly(lane) && <button type="button" className="button button-small button-quiet" aria-label={`停止第 ${lane.lane} 条（持仓继续管理）`} onClick={() => onStopLane(lane.lane)} disabled={busyAction !== null}><BusyIcon busy={stopping}><Square size={12} /></BusyIcon>{stopping ? "停止中" : "停止此条"}</button>}</span>
          </div>;
        })}
      </div>}
    <p className="lanes-note"><ShieldCheck size={13} />停止只禁止新入场。已有持仓和未决委托继续对账，并按目标、止损和期限离场，完成后才停止。</p>
  </section>;
}

function MetricCard({ label, value, detail, change, tone, icon }: { label: string; value: string; detail: string; change: string; tone: string; icon: React.ReactNode }) {
  return <article className="metric-card"><div className={`metric-icon metric-${tone}`}>{icon}</div><div className="metric-copy"><span>{label}</span><strong className="tabular">{value}</strong><small>{detail} <b className={`text-${tone}`}>{change}</b></small></div></article>;
}

const timeframeLabels: Record<string, string> = { fs: "分时", "1m": "1 分", "3m": "3 分", "5m": "5 分", "10m": "10 分", "15m": "15 分", "30m": "30 分", "1h": "60 分", "2h": "2 小时", "4h": "4 小时", "1d": "日线", "1w": "周线", "1mo": "月线" };
const marketNumber = (value: number | null | undefined, digits = 2) => typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits }) : "--";
const profitProbabilityLabel = (value: number) => {
  const probability = Math.max(0, Math.min(1, Number(value || 0)));
  return (Math.floor(probability * 10000) / 100).toFixed(2).replace(/\.?0+$/, "");
};

type BoardIdentity = { instrumentId?: string | null; symbol?: string; symbolName?: string };

function boardTokens(book: BoardIdentity | null | undefined) {
  return [book?.instrumentId, book?.symbol, book?.symbolName].map((value) => String(value || "").trim().toLowerCase().replace(/[\s_./\\-]+/g, "")).filter(Boolean);
}

function sameBoard(left: BoardIdentity | null | undefined, right: BoardIdentity | null | undefined) {
  const leftTokens = boardTokens(left);
  const rightTokens = boardTokens(right);
  return Boolean(leftTokens.length && rightTokens.length && leftTokens.some((token) => rightTokens.includes(token)));
}

function boardLabel(book: BoardIdentity | null | undefined, fallback = "") {
  return String(book?.symbolName || book?.symbol || book?.instrumentId || fallback);
}

function CandleChart({ candles }: { candles: MarketCandle[] }) {
  const complete = candles.filter((candle) => [candle.open, candle.high, candle.low, candle.close].every((value) => typeof value === "number" && Number.isFinite(value) && value > 0));
  const visible = complete.slice(-120);
  if (!visible.length) return <div className="chart-empty">当前周期没有完整 OHLC 数据，保留原始缺失标记</div>;
  const width = 760;
  const height = 250;
  const left = 12;
  const right = 12;
  const top = 12;
  const priceBottom = 182;
  const volumeTop = 198;
  const maxPrice = Math.max(...visible.map((candle) => candle.high as number));
  const minPrice = Math.min(...visible.map((candle) => candle.low as number));
  const range = Math.max(0.000001, maxPrice - minPrice);
  const maxVolume = Math.max(1, ...visible.map((candle) => candle.volume || 0));
  const step = (width - left - right) / visible.length;
  const candleWidth = Math.max(2, Math.min(10, step * 0.62));
  const y = (value: number) => top + ((maxPrice - value) / range) * (priceBottom - top);
  const x = (index: number) => left + step * index + step / 2;
  const first = visible[0];
  const last = visible[visible.length - 1];
  return <div className="market-chart"><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="真实历史 K 线图" preserveAspectRatio="none"><line x1={left} y1={priceBottom} x2={width - right} y2={priceBottom} className="chart-grid-line" />{visible.map((candle, index) => { const open = candle.open as number; const close = candle.close as number; const high = candle.high as number; const low = candle.low as number; const rising = close >= open; const bodyTop = y(Math.max(open, close)); const bodyHeight = Math.max(1, Math.abs(y(open) - y(close))); const volumeHeight = ((candle.volume || 0) / maxVolume) * 38; return <g key={`${candle.timestamp}-${index}`} className={rising ? "candle candle-up" : "candle candle-down"}><title>{new Date(candle.timestamp).toLocaleString("zh-CN")} 开 {marketNumber(open)} 高 {marketNumber(high)} 低 {marketNumber(low)} 收 {marketNumber(close)} 量 {marketNumber(candle.volume, 0)}</title><line x1={x(index)} y1={y(high)} x2={x(index)} y2={y(low)} /><rect x={x(index) - candleWidth / 2} y={bodyTop} width={candleWidth} height={bodyHeight} /><rect className="candle-volume" x={x(index) - candleWidth / 2} y={volumeTop + 38 - volumeHeight} width={candleWidth} height={Math.max(1, volumeHeight)} /></g>; })}</svg><div className="chart-axis"><span>{first ? new Date(first.timestamp).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) : "--"}</span><span>显示最近 {visible.length} 根</span><span>{last ? new Date(last.timestamp).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) : "--"}</span></div></div>;
}

function MarketPanel({ task, onSelectMarket, busyAction }: { task: Task; onSelectMarket: (selection: { symbol: string; symbolName?: string; instrumentId?: string }) => void; busyAction: string | null }) {
  const [browserOpening, setBrowserOpening] = useState(false);
  const [browserError, setBrowserError] = useState("");
  const showBrowser = async () => {
    setBrowserOpening(true);
    setBrowserError("");
    try {
      const result = await openTaskBrowser(task.id);
      if (!result.ok) throw new Error(result.message || result.code || "浏览器未就绪");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setBrowserError(message === "DESKTOP_BROWSER_UPDATE_REQUIRED" ? "请更新桌面端后打开交易浏览器" : message === "DESKTOP_BROWSER_OFFLINE" ? "请先连接桌面端" : message);
    } finally { setBrowserOpening(false); }
  };
  const market = task.market;
  const books = market?.books?.length ? market.books : market ? [market] : [];
  const boardOptions = market?.availableBoards?.length ? market.availableBoards : books;
  const missingBoards = market?.boardCoverage?.missing || [];
  const boardKey = (book: BoardIdentity | null | undefined) => book ? `${book.instrumentId || ""}|${book.symbol || ""}|${book.symbolName || ""}` : "";
  const taskSelection: BoardIdentity = { symbol: task.target.selectedSymbol || task.symbol, symbolName: task.target.selectedSymbolName, instrumentId: task.target.selectedInstrumentId };
  const [selectedBoard, setSelectedBoard] = useState<BoardIdentity>(taskSelection);
  const [selectedTimeframe, setSelectedTimeframe] = useState(task.timeframe);
  useEffect(() => setSelectedBoard({ symbol: task.target.selectedSymbol || task.symbol, symbolName: task.target.selectedSymbolName, instrumentId: task.target.selectedInstrumentId }), [task.target.selectedSymbol, task.target.selectedSymbolName, task.target.selectedInstrumentId, task.symbol]);
  useEffect(() => setSelectedTimeframe(task.timeframe), [task.timeframe]);
  const selectedOption = boardOptions.find((book) => sameBoard(book, selectedBoard)) || books.find((book) => sameBoard(book, selectedBoard)) || selectedBoard;
  const selectedBook = books.find((book) => sameBoard(book, selectedOption)) || (sameBoard(market, selectedOption) ? market : undefined);
  const timeframes = selectedBook?.timeframes || {};
  const timeframeKeys = Object.keys(timeframes).length ? Object.keys(timeframes) : [task.timeframe];
  const selected: MarketTimeframe | null = timeframes[selectedTimeframe] || timeframes[task.timeframe] || null;
  const candles = selected?.history || selectedBook?.history || [];
  const price = selectedBook?.latest?.price;
  const change = selectedBook?.changePct;
  const indicators = selected?.indicators || selectedBook?.indicators;
  const indicatorNumber = (key: string) => typeof indicators?.[key as keyof typeof indicators] === "number" ? indicators[key as keyof typeof indicators] as number : null;
  const quality = selectedBook?.dataQuality || "未知";
  const title = boardLabel(selectedOption, task.symbol);
  return (
    <section className="panel market-panel">
      <div className="panel-header">
        <div><div className="panel-kicker"><BarChart3 size={14} />市场状态</div><h2>{title}</h2></div>
        <div className="market-header-actions">
          <button type="button" className="icon-button" title="打开客户端交易浏览器" aria-label="打开客户端交易浏览器" disabled={browserOpening} onClick={showBrowser}><BusyIcon busy={browserOpening}><Globe2 size={16} /></BusyIcon></button>
          <span className={`market-quality ${quality === "VERIFIED" && market?.boardCoverage?.complete !== false ? "quality-ok" : "quality-limited"}`}>{market?.boardCoverage?.complete === false ? "盘口覆盖不完整" : quality === "VERIFIED" ? "数据完整" : "数据受限"}</span>
          <span className="market-meta">{selectedBook?.source || market?.source || "未采集"}</span>
        </div>
      </div>
      <div className="market-quote">
        <div>
          <strong className="quote-price tabular">{marketNumber(price, 4)}</strong>
          {change !== null && change !== undefined ? <span className={`quote-change ${change >= 0 ? "positive" : "negative"}`}>{change >= 0 ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />} {change >= 0 ? "+" : ""}{change.toFixed(2)}%</span> : null}
        </div>
        <span className="quote-time">{market ? `${market.source} · ${books.length}/${market.expectedBookCount || books.length} 个盘 · ${formatTime(market.observedAt)}` : "等待首次只读采集"}</span>
      </div>
      {boardOptions.length + missingBoards.length > 1 ? (
        <div className="market-timeframe-tabs" role="tablist" aria-label="监测盘口">
          {boardOptions.map((book) => <button type="button" role="tab" aria-selected={sameBoard(book, selectedOption)} className={sameBoard(book, selectedOption) ? "active" : ""} key={boardKey(book)} disabled={busyAction !== null} onClick={() => { const collected = books.find((item) => sameBoard(item, book)) || book; const next = { symbol: collected.symbol || book.symbol || collected.instrumentId || book.instrumentId || collected.symbolName || book.symbolName || "", symbolName: collected.symbolName || book.symbolName, instrumentId: collected.instrumentId || book.instrumentId || "" }; setSelectedBoard(next); setSelectedTimeframe(task.timeframe); onSelectMarket(next); }}>{boardLabel(book)}</button>)}
          {missingBoards.map((book) => <button type="button" disabled className="missing-board" key={`missing-${book.instrumentId || book.symbol || book.symbolName}`}>{book.symbolName || book.symbol || book.instrumentId} · 未采集</button>)}
        </div>
      ) : null}
      <div className="market-timeframe-tabs" role="tablist" aria-label="分析周期">
        {timeframeKeys.map((key) => <button type="button" role="tab" aria-selected={selectedTimeframe === key} className={selectedTimeframe === key ? "active" : ""} key={key} onClick={() => setSelectedTimeframe(key)}>{timeframes[key]?.label || timeframeLabels[key] || key}</button>)}
      </div>
      <CandleChart candles={candles} />
      {browserError && <p role="alert" className="browser-error">{browserError}</p>}
      <div className="chart-summary">
        <span>{selected?.historyCount || selectedBook?.historyCount || 0} 根 {selected?.label || timeframeLabels[selectedTimeframe] || selectedTimeframe} K 线</span>
        <span>完整 OHLC {selected?.completeHistoryCount || selectedBook?.completeHistoryCount || 0}</span>
        <span>分时 {selectedBook?.ticks?.length || 0} 条</span>
        <span>趋势 {displayLabel(selected?.trend || selectedBook?.trend, trendLabels, "未知")}</span>
      </div>
      <div className="indicator-row">
        <Indicator label="EMA 20" value={marketNumber(indicatorNumber("ema20"))} tone="blue" />
        <Indicator label="RSI 14" value={marketNumber(indicatorNumber("rsi14"), 1)} tone="amber" />
        <Indicator label="ATR" value={marketNumber(indicatorNumber("atr14"))} tone="muted" />
        <Indicator label="量能比" value={indicatorNumber("volumeRatio") === null ? "--" : `${marketNumber(indicatorNumber("volumeRatio"), 2)}x`} tone="green" />
      </div>
      <OrderBookPanel market={selectedBook} />
    </section>
  );
}

function OrderBookPanel({ market }: { market: MarketSnapshot | null | undefined }) {
  const book = market?.orderBook;
  const rows = Array.from({ length: Math.max(5, book?.asks?.length || 0, book?.bids?.length || 0) }, (_, index) => ({ bid: book?.bids?.[index], ask: book?.asks?.[index] }));
  return <div className="order-book-panel">
    <div className="order-book-heading"><strong>买卖盘口</strong><span>{book?.observedAt ? formatTime(book.observedAt) : "尚未采集"}</span></div>
    {!book || book.status === "MISSING" ? <div className="order-book-empty">暂无可用买卖档位</div> : <>
      {book.status !== "AVAILABLE" && <p className="order-book-warning">{book.status === "PARTIAL" ? "盘口数据不完整" : "买卖报价交叉"}</p>}
      <table className="order-book-table"><thead><tr><th>买量</th><th>买价</th><th>档位</th><th>卖价</th><th>卖量</th></tr></thead><tbody>{rows.map(({ bid, ask }, index) => <tr key={index}><td>{marketNumber(bid?.volume, 0)}</td><td className="bid-price">{marketNumber(bid?.price, 2)}</td><td>{index + 1}</td><td className="ask-price">{marketNumber(ask?.price, 2)}</td><td>{marketNumber(ask?.volume, 0)}</td></tr>)}</tbody></table>
      <div className="order-book-totals"><span>价差 <b>{marketNumber(book.spread, 2)}</b></span><span>挂单失衡 <b>{book.imbalance === null ? "--" : `${(book.imbalance * 100).toFixed(1)}%`}</b></span><span>买 / 卖量 <b>{marketNumber(book.bidVolume, 0)} / {marketNumber(book.askVolume, 0)}</b></span></div>
    </>}
  </div>;
}

function Indicator({ label, value, tone }: { label: string; value: string; tone: string }) { return <div className="indicator"><span><i className={`indicator-dot ${tone}`} />{label}</span><b className="tabular">{value}</b></div>; }

function remainingSeconds(deadlineAt?: string | null) {
  if (!deadlineAt) return 0;
  const value = Math.ceil((new Date(deadlineAt).getTime() - Date.now()) / 1000);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function PendingActionCard({ pending }: { pending: PendingAction }) {
  const [remain, setRemain] = useState(() => remainingSeconds(pending.deadlineAt));
  useEffect(() => {
    setRemain(remainingSeconds(pending.deadlineAt));
    if (pending.status !== "WAITING" || !pending.deadlineAt) return;
    const timer = window.setInterval(() => setRemain(remainingSeconds(pending.deadlineAt)), 250);
    return () => window.clearInterval(timer);
  }, [pending.id, pending.status, pending.deadlineAt]);
  const waiting = pending.status === "WAITING";
  const actionText = exitActionLabel(pending.action, pending.exitType);
  const target = decisionTargetLabel(pending);
  const signalLabel = profitSignalLabels[pending.signalTier || ""] || "风险提示";
  const probability = Number(pending.profitProbability ?? 0);
  return (
    <div className={`pending-action-card ${waiting ? "waiting" : ""}`}>
      <div className="pending-action-head">
        <strong>{waiting ? `${target ? `${target} · ` : ""}${actionText}建议 · ${signalLabel}` : pending.message}</strong>
        {waiting && pending.deadlineAt ? <span className="countdown-display tabular">{remain}s</span> : null}
      </div>
      <p>{pending.message}</p>
      <div className="pending-action-meta">
        <span>{signalLabel} {profitProbabilityLabel(probability)}%</span>
        <span>目标盘 {target || "--"}</span>
        <span>建议价 {pending.suggestedPrice ?? "--"}</span>
        <span>建议量 {pending.suggestedQty ?? "--"}</span>
        <span>{pending.formFilled ? "表单已填写" : "表单未填写"}</span>
      </div>
      {pending.entryPrice ? <div className="pending-action-meta"><span>AI 入场 {pending.entryPrice}</span></div> : null}
      {waiting ? <p className="pending-action-hint">等待确认后执行。</p> : null}
    </div>
  );
}

function DecisionPanel({ task, pendingReview, onAutoJudge, busyAction }: { task: Task; pendingReview: boolean; onAutoJudge: () => void; busyAction: string | null }) {
  const decision = task.decision;
  const algorithm = task.decisionSource === "ALGORITHM";
  const sourceLabel = algorithm ? "算法" : "AI";
  const projection = decision.algorithmForecast;
  const analyzed = !decision.riskFlags.includes("NOT_ANALYZED");
  const confidenceLabel = decision.confidence != null && Number.isFinite(decision.confidence) ? `${Math.round(decision.confidence * 100)}% 置信度` : "置信度未提供";
  const analysisFailure = decision.riskFlags.find((flag) => ["PROVIDER_NOT_CONFIGURED", "PROVIDER_NOT_READY", "PROVIDER_REQUEST_FAILED", "EMPTY_MODEL_RESPONSE", "INVALID_MODEL_JSON", "INCONSISTENT_ACTION_PROBABILITY", "ANALYSIS_INCOMPLETE"].includes(flag));
  const actionText = analysisFailure ? displayLabel(analysisFailure, riskLabels, "分析未完成") : analyzed ? exitActionLabel(decision.action, decision.exitType) : "尚未分析";
  const bullishProbability = Number(decision.bullishProfitProbability ?? 0);
  const bearishProbability = Number(decision.bearishProfitProbability ?? 0);
  const probabilitiesProvided = decision.directionalProbabilitiesComplete !== false;
  const profitProbability = decision.action === "BUY"
    ? bullishProbability
    : decision.action === "SELL"
      ? bearishProbability
      : Number(decision.profitProbability ?? 0);
  const target = decisionTargetLabel(decision);
  const entryBlockReason = decision.entryBlock?.reason;
  const forecasts = [
    { label: "下一 K", value: decision.forecastHorizon?.nextK },
    { label: "随后 1～3 根 K", value: decision.forecastHorizon?.next3K },
    ...(decision.forecastHorizon?.next10K ? [{ label: "旧版预测：约 10 K", value: decision.forecastHorizon.next10K }] : []),
  ];
  const latestPending = task.pendingAction?.status === "TAKEN_OVER" ? null : task.pendingAction;
  const isCurrentPending = latestPending && (latestPending.status === "WAITING" || (latestPending.decisionRunId && decision.runId
    ? latestPending.decisionRunId === decision.runId
    : !latestPending.createdAt || !decision.createdAt || Date.parse(latestPending.createdAt) >= Date.parse(decision.createdAt)));
  const pending = isCurrentPending ? latestPending : null;
  const historicalRequests = [...new Map([
    ...(!isCurrentPending && latestPending && ["SUBMITTING", "AWAITING_FILL", "UNVERIFIED"].includes(latestPending.status) ? [latestPending] : []),
    ...(task.unsettledActions || []),
  ].map((item) => [item.id, item])).values()];
  return (
    <section className="panel decision-panel">
      <div className="panel-header">
        <div><div className="panel-kicker"><Bot size={14} />Agent 判断</div><h2>当前建议</h2></div>
        <span className="decision-age"><span className="online-dot" />{analyzed ? decision.analysisDurationMs != null ? `${sourceLabel} ${Math.round(decision.analysisDurationMs / 1000)} 秒 · 数据 ${decision.observedAt ? formatTime(decision.observedAt) : "--"}` : `有效期 ${decision.ttlSec} 秒` : "未分析"}</span>
      </div>
      <div className={`decision-action action-${decision.action.toLowerCase()}`}>
        <div className="decision-symbol">{decision.action === "BUY" ? <ArrowUpRight size={24} /> : decision.action === "SELL" ? <ArrowDownRight size={24} /> : <Pause size={22} />}</div>
        <div><strong>{target && decision.action !== "HOLD" ? `${target} · ${actionText}` : actionText}{analyzed && decision.action !== "HOLD" ? ` · ${profitSignalLabels[decision.signalTier || ""] || "风险提示"}` : ""}</strong><span>{!analyzed ? "点击「立即分析」读取目标并给出建议" : algorithm ? "本机算法 · 1 分钟 K" : analysisFailure ? `监控范围 ${task.market?.books?.length || 1}/${task.market?.expectedBookCount || task.market?.books?.length || 1} 个盘 · 未获得有效模型结果` : `监控范围 ${task.market?.books?.length || 1}/${task.market?.expectedBookCount || task.market?.books?.length || 1} 个盘${decision.action !== "HOLD" ? probabilitiesProvided ? ` · 所选方向 ${profitProbabilityLabel(profitProbability)}%（仅参考）` : " · 概率未完整提供，不影响AI决定" : ""} · ${confidenceLabel}`}</span></div>
        <span className="decision-time">{analyzed ? formatTime(decision.createdAt) : "--"}</span>
      </div>
      {analyzed && !algorithm ? <div className="direction-probabilities"><div className="direction-long"><span>多 — 上涨</span><b className="tabular">{analysisFailure || !probabilitiesProvided ? "--" : `${profitProbabilityLabel(bullishProbability)}%`}</b></div><div className="direction-short"><span>空 — 下跌</span><b className="tabular">{analysisFailure || !probabilitiesProvided ? "--" : `${profitProbabilityLabel(bearishProbability)}%`}</b></div></div> : null}
      {analyzed ? <div className="decision-forecast" aria-label="判断与未来预测">
        {algorithm
          ? <p><strong>本轮规则</strong>短线相对低位买涨、相对高位买跌。成交后用新定 K 更新各持仓的离场价。盘口到价自动离场，闪 K 等正常定价后重判。</p>
          : <p><strong>本轮规则</strong>AI 按短线相对低位买涨、相对高位买跌，预测未来盈利离场 K。定价检查与执行由算法负责；闪 K 或未定价期间进出场均等待，所有止损和目标都在真实定 K 后按最新可成交报价重判，恢复则不离场，AI 不能绕过。保留 AI 入场方向，概率、形态、参考区间、计划格式及费用不拦截。正常持仓跟随原始目标，不因浮盈、只走一根 K 或复核到期提前退出。真实定 K 证明预测明显失效才允许 AI 提前离场。同有多空时按合计盈利全平、未盈利先退亏损侧处理；亏损侧确认清除后，盈利侧最多观察 60 秒，回落或到目标提前兑现，同样等待真实定价。</p>}
        {task.summaryExitBatch && <p><strong>离场批次</strong>{({ EXIT_ALL: "合计盈利，全仓离场", EXIT_LOSERS: "多空持仓，先退亏损侧", WATCH_WINNERS: "亏损侧已离场，观察盈利侧", EXIT_WINNERS: "盈利侧离场中", COMPLETE: "批次已核实结束", INVALIDATED: "持仓变化，重新核对" })[task.summaryExitBatch.phase]}{task.summaryExitBatch.winnerDeadlineAt ? ` · 盈利侧最晚提交 ${formatTime(task.summaryExitBatch.winnerDeadlineAt)}` : ""}{task.summaryExitBatch.lastWinnerProfit !== undefined ? ` · 当前保留价差合计 ${task.summaryExitBatch.lastWinnerProfit}` : ""}</p>}
        {decision.tradePlan ? <p><strong>{sourceLabel}入场计划</strong>区间 {decision.tradePlan.entryZone.min}～{decision.tradePlan.entryZone.max} · 目标 {decision.tradePlan.takeProfitPrice} · 止损 {decision.tradePlan.stopLossPrice} · 硬止损 {decision.tradePlan.hardStopPrice}</p> : projection ? <p><strong>候选入场区间</strong>{projection.entryZone.min}～{projection.entryZone.max}</p> : null}
        {algorithm && projection?.matchedPaths !== undefined && <div className="forecast-row"><strong>相似历史路径</strong>
          <p>{projection.matchedPaths} 段匹配 · {projection.targetHits ?? 0} 段先到目标 · 入场 {projection.expectedEntryBars === 0 ? "当前" : projection.expectedEntryBars == null ? "时机待定" : `约 ${projection.expectedEntryBars} 根 K 后`} · 离场 {projection.expectedExitBars == null ? "时机待定" : `入场后约 ${projection.expectedExitBars} 根 K`}</p>
          {projection.historicalExpectedPoints != null && <span>样本内平均价差 {projection.historicalExpectedPoints} 点</span>}
        </div>}
        {task.entryForecast?.planError ? <p role="alert"><strong>入场风险计划未启用</strong>{task.entryForecast.planError}{algorithm ? "，等待核实持仓计划" : "；正在请求 AI 修正，不能将入场预测视为已执行止损"}</p> : null}
        {task.summaryTradingPlans?.map(record => {
          const forecast = record.algorithmExitForecast;
          const label = forecast && { PROFIT: "预计止盈", REDUCE_LOSS: "预计回弹减亏", STOP: "止损触发位", KEEP: "沿用当前目标", INSUFFICIENT: "样本不足，沿用当前目标" }[forecast.kind];
          return <div className="forecast-row" key={record.key}>
            <strong>{record.key} · 离场计划</strong>
            {forecast && <p>{label} {forecast.targetPrice} · {forecast.matchedPaths} 段相似路径{forecast.targetHits != null ? `，${forecast.targetHits} 段到价` : ""}{forecast.expectedAt ? ` · 预计 ${formatTime(forecast.expectedAt)}` : ""}{forecast.deadlineAt ? ` · 减亏等待至 ${formatTime(forecast.deadlineAt)}` : ""}</p>}
            <p>止盈 {record.plan.takeProfitPrice} · 普通止损 {record.plan.stopLossPrice}（{record.plan.stopConfirmationSec === null ? "等待补充确认时间" : `确认 ${record.plan.stopConfirmationSec} 秒`}）· 硬止损 {record.plan.hardStopPrice}</p>
            <p>{record.profitProtectionEnabled === false ? "利润保护未启用" : <>利润保护 {record.profitArmed ? "已启动" : `到 ${record.plan.profitProtection.activationPrice} 启动`} · 允许回撤 {record.plan.profitProtection.trailingDistance} 点</>} · 最好可成交价 {record.bestPrice} · 最晚离场 {record.maxHoldAt ? formatTime(record.maxHoldAt) : "等待补充"}</p>
            {record.riskComplete === false && <p>目标与硬止损持续执行，普通止损在确认时间明确后执行。</p>}
            {!forecast && <span>{record.plan.rationale}</span>}
          </div>;
        })}
        {task.summaryExitPriceWaits?.map(wait => <p key={wait.key} role="status"><strong>{wait.key} · 等待真实定 K</strong>持续观察真实报价风险，闪 K 暂不离场、不抬高保护峰值；定价后按最新报价重判。</p>)}
        {task.summaryLossObservations?.map(observation => <p key={observation.key}><strong>{observation.key}</strong> 止损观察 {Math.floor((observation.lastObservedAt - observation.startedAt) / 1000)}/{observation.confirmationSec ?? "待补充"} 秒 · 仅累计真实定价后的连续报价；闪 K 等待定 K 后重判。</p>)}
        {task.summaryExitReviews?.map(review => <p key={review.id}><strong>{review.key}</strong> {review.pnlPoints} 点 · {review.status === "REQUESTING" ? "AI 正在判断" : review.status === "FAILED" ? "判断失败，继续请求" : review.decision === "EXIT" ? "AI 决定离场" : "AI 决定继续持仓"}{review.rationale ? `：${review.rationale}` : ""}</p>)}
        {entryBlockReason ? <p className="entry-block" role="status">{decision.entryBlock ? `AI ${displaySuggestion(decision.entryBlock.requestedAction)}；` : ""}入场拦截：{displayLabel(entryBlockReason, riskLabels, entryBlockReason)}</p> : null}
        <p><strong>{decision.action === "HOLD" ? "观望依据" : "主判断"}</strong>{decision.analysisSummary || "本轮未提供判断说明"}</p>
        {!algorithm && forecasts.map(({ label, value }) => <div className="forecast-row" key={label}>
          <strong>{label} · {displayLabel(value?.direction || "UNKNOWN", { UP: "偏涨", DOWN: "偏跌", RANGE: "震荡", UNKNOWN: "未知" }, value?.direction || "未知")}</strong>
          <p>{value?.path || "本轮未提供预测路径"}</p>
          {value?.invalidation ? <span>预测失效位：{value.invalidation}</span> : null}
        </div>)}
        {decision.watchConditions?.length ? <div className="forecast-row"><strong>候选价位与时机</strong>{decision.watchConditions.map((item, index) => <p key={index}>{typeof item === "string" ? item : JSON.stringify(item)}</p>)}</div> : null}
        {decision.holdingPlan?.rationale ? <div className="forecast-row"><strong>持仓计划</strong><p>{decision.holdingPlan.rationale}</p></div> : null}
        {task.exitOutcomes?.slice(-5).reverse().map(outcome => <p key={outcome.pendingId}><strong>离场后观测 {formatTime(outcome.confirmedAt)}</strong>3 分钟：{outcome.after3Minutes?.status === "OBSERVED" ? `若仍持有，毛点差 ${outcome.after3Minutes.hypotheticalGrossPoints}` : outcome.after3Minutes ? "无有效报价" : "待观察"}；5 分钟：{outcome.after5Minutes?.status === "OBSERVED" ? `若仍持有，毛点差 ${outcome.after5Minutes.hypotheticalGrossPoints}` : outcome.after5Minutes ? "无有效报价" : "待观察"}。观测不代表实际成交收益。</p>)}
      </div> : null}
      {decision.invalidation ? <div className="invalidation"><AlertTriangle size={18} /><span>趋势失效位：{decision.invalidation}</span></div> : null}
      {task.stopLocked ? <div className="decision-safe decision-stopped"><Square size={14} /><span>任务已停止，自动交易未运行</span></div> : task.mode === "LIVE" ? <div className="decision-safe" role={pending?.status === "WAITING" && !pending.exitType && !task.autoDecisionEnabled ? "alert" : "status"}><Activity size={16} /><span>{pending?.status === "WAITING" && !pending.exitType && !task.autoDecisionEnabled ? (pending.formFilled ? `已填表，请在目标页点击${pending.action === "SELL" ? "卖出订立" : "买入订立"}，程序随后确认并监控离场` : pending.message) : pending?.message || (window.axiomDesktop?.standalone === true ? "AI 给出入场区间、目标与止损，程序按可成交价执行并管理离场" : task.autoDecisionEnabled ? `${sourceLabel}决定入场，程序持续监控离场` : "手动入场，程序持续监控离场")}</span></div> : pending && !(task.autoDecisionEnabled && pending.status === "WAITING") ? <PendingActionCard pending={pending} /> : pendingReview ? <div className="decision-actions"><button className="button button-primary button-full" onClick={onAutoJudge} disabled={busyAction !== null}><BusyIcon busy={busyAction === "judge"}><Check size={15} /></BusyIcon>{busyAction === "judge" ? "记录中" : "确认规则并继续"}</button></div> : <div className="decision-safe"><ShieldCheck size={14} /><span>{task.autoDecisionEnabled ? "全自动确认建议，观察模式不会下单" : "观察模式只记录建议，确认后也不会提交实盘"}</span></div>}
      {historicalRequests.length ? <div className="decision-safe" role="status"><Activity size={14} /><span>后台核实 {historicalRequests.length} 笔历史请求</span></div> : null}
      <details className="decision-details">
        <summary>分析依据与各盘详情</summary>
        {historicalRequests.length ? <div className="reason-block"><span className="block-label">历史请求核实</span>{historicalRequests.map((item) => <div className="reason-row" key={item.id}>{decisionTargetLabel(item)} · {exitActionLabel(item.action, item.exitType)} · {formatTime(item.createdAt)} · {item.message}</div>)}</div> : null}
        <div className="decision-stats"><div><span>目标仓位</span><b className="tabular">{decision.targetPositionPct}%</b></div><div><span>单笔上限</span><b className="tabular">{decision.maxOrderValuePct}%</b></div><div><span>证据</span><b className="tabular">{decision.evidenceIds.length} 条</b></div></div>
        {decision.boardAssessments?.length ? <div className="board-assessment-list"><span className="block-label">各盘判断</span>{decision.boardAssessments.map((item, index) => <div className="board-assessment-row" key={`${item.instrumentId || item.symbol || item.symbolName}-${index}`}><strong>{item.symbolName || item.symbol || item.instrumentId}</strong><span>{displaySuggestion(item.action)} · 多 上涨 {profitProbabilityLabel(Number(item.bullishProfitProbability ?? 0))}% · 空 下跌 {profitProbabilityLabel(Number(item.bearishProfitProbability ?? 0))}%</span></div>)}</div> : null}
        {decision.operatorAssessment ? <div className="operator-assessment"><div><span className="block-label">操盘手行为</span><strong>{operatorLikelihoodLabels[decision.operatorAssessment.likelihood] || "无法判断"} · {operatorImpactLabels[decision.operatorAssessment.impact] || "影响较低"}</strong></div><span>{decision.operatorAssessment.evidence.length ? decision.operatorAssessment.evidence.join("；") : "当前行为样本不足，未确认自动化或 AI 操盘"}</span></div> : null}
        <div className="reason-block">
          <span className="block-label">机器可验证依据</span>
          {decision.reasonCodes.length ? decision.reasonCodes.map((code) => <div className="reason-row" key={code}><CheckCircle2 size={14} /><span>{displayLabel(code, reasonLabels, "其他分析依据")}</span></div>) : <div className="reason-row"><CircleDashed size={14} /><span>还没有可引用的理由码</span></div>}
        </div>
      </details>
    </section>
  );
}

function WorkflowPanel({ task, onConnectorTest, busyAction }: { task: Task; onConnectorTest: (payload: Record<string, unknown>) => void; busyAction: string | null }) {
  return <section className="panel workflow-panel"><div className="panel-header"><div><div className="panel-kicker"><Workflow size={14} />工作流进度</div><h2>从连接到动作</h2></div><button className="text-button" onClick={() => onConnectorTest({ taskId: task.id, connectorId: task.target.connectorId, type: task.target.type, name: task.target.name, url: task.target.url, appId: task.target.appId, installPath: task.target.installPath })} disabled={busyAction !== null || !task.target.connectorId}><RefreshCw size={14} />重新测试连接</button></div><div className="workflow-rail">{task.workflow.map((step, index) => <div className={`workflow-step ${step.status}`} key={step.key}><div className="workflow-node">{step.status === "complete" ? <Check size={14} /> : step.status === "active" ? <span className="node-pulse" /> : <span>{index + 1}</span>}</div><div className="workflow-copy"><strong>{step.label}</strong><span>{step.detail}</span></div>{index < task.workflow.length - 1 && <div className={`workflow-connector ${step.status === "complete" ? "complete" : ""}`} />}</div>)}</div></section>;
}

function RulesPanel({ rules, sourceLabel, automatic, pendingReview, onAutoJudge, busyAction }: { rules: Rule[]; sourceLabel: string; automatic: boolean; pendingReview: boolean; onAutoJudge: () => void; busyAction: string | null }) {
  return <section className="panel rules-panel">
    <div className="panel-header"><div><div className="panel-kicker"><ListChecks size={14} />规则裁决</div><h2>{automatic ? "策略参考" : "执行前检查"}</h2></div><span className="count-badge">{rules.filter((rule) => rule.status === "passed").length}/{rules.length} 已通过</span></div>
    <div className="rule-list">{rules.map((rule) => <div className="rule-row" key={rule.id}>
      <span className={`rule-order rule-${rule.mode.toLowerCase()}`}>{String(rule.order).padStart(2, "0")}</span>
      <div className="rule-copy"><strong>{automatic && rule.mode === "REVIEW" ? `${sourceLabel}策略复核` : automatic && rule.mode === "BLOCK" ? "异常波动参考" : rule.name}</strong><span>{automatic && rule.mode !== "AUTO" ? (rule.status === "pending" ? `标记已记录，${sourceLabel}判断入场，程序监控汇总离场` : "未触发") : rule.detail}</span></div>
      <span className={`rule-mode mode-${rule.mode.toLowerCase()}`}>{automatic ? "参考" : rule.mode === "AUTO" ? "自动" : rule.mode === "REVIEW" ? "人工" : "红线"}</span>
      <span className={`rule-status status-${rule.status}`}>{rule.status === "passed" ? <CheckCircle2 size={15} /> : rule.status === "pending" ? <AlertTriangle size={15} /> : <CircleDashed size={15} />}</span>
    </div>)}</div>
    {pendingReview && <div className="review-callout"><div><AlertTriangle size={16} /><span>规则 3 需要人工判断，当前动作已暂停</span></div><button className="button button-small button-primary" onClick={onAutoJudge} disabled={busyAction !== null}><Check size={14} />确认</button></div>}
  </section>;
}

function WalletIcon() { return <span className="wallet-icon">¥</span>; }

function EmptyTaskState({ onCreate }: { onCreate: () => void }) {
  return <section className="panel empty-task"><div className="panel-kicker"><Workflow size={14} />还没有任务</div><h2>创建你的第一个任务</h2><p>任务仅属于本机。创建后可连接目标网站、托管凭据，并基于实时数据进行分析。</p><button type="button" className="button button-primary" onClick={onCreate}><Plus size={16} />新建任务</button></section>;
}

function AgentOutputDrawer({ task, lines, runs, loading, error, onRetry, onClose }: { task: Task; lines: AgentOutputLine[]; runs: AgentRun[]; loading: boolean; error: string | null; onRetry: () => void; onClose: () => void }) {
  const listRef = useRef<HTMLDivElement>(null);
  const current = runs[0];
  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [lines]);
  return (
    <div className="agent-drawer-backdrop" role="presentation">
      <aside className="agent-drawer" role="dialog" aria-label="Agent 输出流">
        <div className="panel-header">
          <div>
            <div className="panel-kicker"><Terminal size={14} />工作流输出</div>
            <h2>{task.name}</h2>
          </div>
          <IconButton label="关闭输出流" onClick={onClose}><X size={17} /></IconButton>
        </div>
        {!loading && !error && <div className="agent-run-meta">
          <span>{current ? `${displayLabel(current.status, runStatusLabels, "待确认")} · ${displayLabel(current.currentStage, stageLabels, "其他阶段")}` : "等待开始"}</span>
          <span>{current?.finalAction ? displaySuggestion(current.finalAction) : displayAction(task.decision.action)}</span>
          <span>{displayLabel(current?.route, routeLabels, "仅输出建议")}</span>
        </div>}
        <div className="agent-output-list" ref={listRef}>
          {loading ? <DataSkeleton label="正在加载 Agent 输出" layout="output" /> : error ? <LoadError title="Agent 输出加载失败" message={error} onRetry={onRetry} /> : lines.length ? lines.map((line) => (
            <div className={`agent-line level-${line.level}`} key={line.id}>
              <span className="agent-time tabular">{formatTime(line.createdAt)}</span>
              <span className="agent-stage">{displayLabel(line.stage, stageLabels, "其他阶段")}</span>
              <span className="agent-message">{line.message}</span>
            </div>
          )) : <div className="empty-state"><CircleDashed size={16} />还没有输出。点击「立即分析」开始。</div>}
        </div>
      </aside>
    </div>
  );
}

function formatShanghaiMinute(value?: string) {
  return (shanghaiInputValue(value) || defaultSessionInputs().closesAt).replace("T", " ");
}

function shanghaiInputValue(iso?: string) {
  if (!iso) return "";
  const shifted = new Date(new Date(iso).getTime() + 8 * 3600000);
  return Number.isNaN(shifted.getTime()) ? "" : shifted.toISOString().slice(0, 16);
}

function defaultSessionInputs(now = Date.now()) {
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const openDay = now < Date.parse(`${today}T16:00:00+08:00`)
    ? new Date(Date.parse(`${today}T00:00:00+08:00`) - 86400000 + 8 * 3600000).toISOString().slice(0, 10)
    : today;
  const closeDay = new Date(Date.parse(`${openDay}T00:00:00+08:00`) + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
  return { opensAt: `${openDay}T18:30`, closesAt: `${closeDay}T16:00` };
}

function WorkflowsView({ tasks, task, onSelect, onCreate, onEdit, onDelete, onRun, onStop, busyAction }: { tasks: Task[]; task: Task; onSelect: (taskId: string) => void; onCreate: () => void; onEdit: () => void; onDelete: (task: Task) => void; onRun: () => void; onStop: () => void; busyAction: string | null }) {
  const isRunning = taskIsMonitoring(task) || lanesAcceptingEntries(task);
  return <>
    <section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />我的任务</div><h1>任务管理</h1><p>在本机创建、切换、编辑和删除任务。</p></div><button className="button button-primary" onClick={onCreate}><Plus size={16} />新建任务</button></section>
    <div className="task-management-grid">
      <section className="panel task-list-panel">
        <div className="panel-header"><div><div className="panel-kicker"><ListChecks size={14} />任务列表</div><h2>{tasks.length} 个任务</h2></div></div>
        <div className="owned-task-list">{tasks.map((item) => <div className={`owned-task-row ${item.id === task.id ? "active" : ""}`} key={item.id}><button type="button" className="owned-task-select" title={item.name} onClick={() => onSelect(item.id)}><span><strong>{item.name}</strong><small>{item.symbol} · {item.timeframe} · {displayLabel(item.mode, modeLabels, "观察模式")}</small></span><StatusBadge status={item.status} compact /></button><div className="owned-task-actions"><IconButton label={`编辑 ${item.name}`} onClick={() => { onSelect(item.id); onEdit(); }} disabled={busyAction !== null}><Pencil size={13} /></IconButton><IconButton label={`删除 ${item.name}`} onClick={() => onDelete(item)} disabled={busyAction !== null}>{busyAction === `task-delete:${item.id}` ? <RefreshCw size={13} /> : <Trash2 size={13} />}</IconButton></div></div>)}</div>
      </section>
      <section className="workflow-overview">
      <div className="workflow-overview-main">
        <div className="panel-kicker"><Workflow size={14} />当前工作流</div>
        <div className="overview-title-row"><h2>{task.name}</h2><StatusBadge status={task.status} />{taskIsMonitoring(task) && <span className="monitoring-intent"><Activity size={13} />后台持续监测</span>}</div>
        <p className="overview-description">{task.target.type === "website" ? "网站连接" : "桌面 App 连接"} · {task.target.name} · {task.symbol} · {task.timeframe} · {displayLabel(task.mode, modeLabels, "观察模式")}</p>
        <div className="large-flow">{task.workflow.map((step, index) => <div className={`large-step ${step.status}`} key={step.key}><div className="large-step-number">{step.status === "complete" ? <Check size={15} /> : index + 1}</div><div><strong>{step.label}</strong><span>{step.detail}</span></div>{index < task.workflow.length - 1 && <div className="large-step-line" />}</div>)}</div>
        <div className="overview-actions"><button className={`button ${isRunning ? "button-danger" : "button-primary"}`} onClick={isRunning ? onStop : onRun} disabled={busyAction !== null}>{isRunning ? <><BusyIcon busy={busyAction === "stop"}><Square size={15} /></BusyIcon>{busyAction === "stop" ? "正在停止" : window.axiomDesktop?.standalone === true ? "全部停止（持仓继续管理）" : "停止观察"}</> : <><BusyIcon busy={busyAction === "start"}><Play size={15} /></BusyIcon>{busyAction === "start" ? "检查中" : "运行任务"}</>}</button><button type="button" className="button button-secondary" onClick={onEdit} disabled={busyAction !== null}><Pencil size={14} />编辑</button><button type="button" className="button button-danger" onClick={() => onDelete(task)} disabled={busyAction !== null}><Trash2 size={14} />删除</button></div>
      </div>
      <aside className="workflow-side"><div className="side-stat"><span>任务状态</span><strong>{statusMeta[task.status]?.label || "待确认"}</strong><small>{task.nextTrigger || "等待启动"}</small></div><div className="side-stat"><span>当前建议</span><strong className="tabular">{task.decision.riskFlags.includes("NOT_ANALYZED") ? "--" : displayAction(task.decision.action)}</strong><small>{task.mode === "LIVE" ? (window.axiomDesktop?.standalone === true || task.autoDecisionEnabled ? "自动入场 · 自动离场" : "手动入场 · 自动离场") : "观察模式不下单"}</small></div><div className="side-stat"><span>风险标记</span><strong className="tabular">{task.decision.riskFlags.length}</strong><small>{task.decision.riskFlags[0] ? displayLabel(task.decision.riskFlags[0], riskLabels, "待确认") : "无"}</small></div><div className="side-note"><ShieldCheck size={16} /><div><b>自动执行边界</b><span>{window.axiomDesktop?.standalone === true ? (task.mode === "LIVE" ? `${task.concurrency ?? 1} 条工作流按 AI 计划自动入场、监控与离场；停止后继续管理已有持仓` : "AI 计划只记录或模拟，不提交实盘") : task.mode === "LIVE" ? (task.autoDecisionEnabled ? "AI 自动入场、监控与离场" : "用户点击入场，AI 自动确认、监控与离场") : "只给出买卖建议，不提交实盘"}</span></div></div></aside>
      </section>
    </div>
  </>;
}

function SkillsView({ skills, rag, onCreate, onApprove, onDelete, busyAction }: { skills: Skill[]; rag?: Workspace["rag"]; onCreate: () => void; onApprove: (skill: Skill) => void; onDelete: (skill: Skill) => void; busyAction: string | null }) {
  const [query, setQuery] = useState("");
  const approved = skills.filter((skill) => skill.status === "APPROVED").length;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredSkills = normalizedQuery
    ? skills.filter((skill) => [skill.title, skill.summary, skill.source, ...skill.tags].join(" ").toLocaleLowerCase().includes(normalizedQuery))
    : skills;
  return <><section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />知识与约束</div><h1>经验与 Skills</h1><p>经验与 Skills 保存在本机；审核后参与 AI 分析，可随时管理或删除。</p></div><button className="button button-primary" onClick={onCreate} disabled={busyAction !== null}><Upload size={16} />导入经验</button></section><div className="skill-summary"><SummaryTile label="已发布 Skills" value={String(approved)} icon={<BookOpen size={17} />} tone="green" /><SummaryTile label="待审核" value={String(skills.length - approved)} icon={<CirclePause size={17} />} tone="amber" /><SummaryTile label={rag?.mode === "direct-ai" ? "经验传输" : "RAG 切片"} value={rag?.mode === "direct-ai" ? "直传 AI" : String(rag?.indexedChunks || 0)} icon={<Database size={17} />} tone="blue" /><SummaryTile label="检索模式" value={rag?.mode === "direct-ai" ? "分析提示词" : "本机知识库"} icon={<Search size={17} />} tone="muted" /></div><section className="panel skills-panel"><div className="panel-header"><div><div className="panel-kicker"><FileText size={14} />知识库版本</div><h2>本机 Skills</h2></div><div className="panel-header-tools"><div className="search-field"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="筛选标题或标签" aria-label="筛选标题或标签" /></div></div></div><div className="skill-table"><div className="table-head"><span>名称</span><span>类型</span><span>来源与标签</span><span>版本</span><span>状态</span><span>操作</span></div>{filteredSkills.length ? filteredSkills.map((skill) => <SkillRow key={skill.id} skill={skill} onApprove={onApprove} onDelete={onDelete} busyAction={busyAction} directAi={rag?.mode === "direct-ai"} />) : <div className="empty-state"><CircleDashed size={16} />{normalizedQuery ? "没有匹配的经验" : "本机知识库还没有经验；AI 会仅根据本轮实时实盘数据自主分析。"}</div>}</div></section></>;
}

function SummaryTile({ label, value, icon, tone }: { label: string; value: string; icon: React.ReactNode; tone: string }) { return <article className="summary-tile"><span className={`summary-icon ${tone}`}>{icon}</span><div><span>{label}</span><strong className="tabular">{value}</strong></div></article>; }
function SkillRow({ skill, onApprove, onDelete, busyAction, directAi }: { skill: Skill; onApprove: (skill: Skill) => void; onDelete: (skill: Skill) => void; busyAction: string | null; directAi?: boolean }) { const kind = skill.kind === "guardrail" ? "红线" : skill.kind === "rule" ? "规则" : "专家经验"; const deleting = busyAction === `skill-delete:${skill.id}`; return <div className="skill-row"><div className="skill-name"><span className={`skill-file ${skill.kind}`}><FileText size={16} /></span><div><strong>{skill.title}</strong><span>{skill.summary}</span></div></div><span className={`kind-label kind-${skill.kind}`}>{kind}</span><div className="skill-source"><span>{skill.source}</span><div className="tag-list">{skill.tags.slice(0, 3).map((tag) => <em key={tag}>{tag}</em>)}</div></div><span className="version-label tabular">{skill.version}<small>{directAi ? "直传 AI" : `${skill.chunks} 个切片`}</small></span><div>{skill.status === "APPROVED" ? <span className="approval-label"><CheckCircle2 size={14} />已发布</span> : skill.owned ? <button className="button button-small button-review" disabled={busyAction !== null} onClick={() => onApprove(skill)}><ShieldCheck size={13} />审核发布</button> : <span className="approval-label"><CirclePause size={14} />待审核</span>}</div>{skill.owned && <IconButton label={deleting ? "删除中" : `删除 ${skill.title}`} disabled={busyAction !== null} onClick={() => onDelete(skill)}>{deleting ? <RefreshCw size={13} /> : <Trash2 size={13} />}</IconButton>}</div>; }

function ConnectorsView({ task, currentProviderId, providers, onConnectorTest, onConnectorDiscover, onProviderCreate, onProviderEdit, onProviderTest, onProviderModels, onProviderDelete, onSelectProvider, onCreateTask, busyAction }: { task: Task | null; currentProviderId: string; providers: Provider[]; onConnectorTest: (payload: Record<string, unknown>) => void; onConnectorDiscover: (payload: Record<string, unknown>) => void; onProviderCreate: () => void; onProviderEdit: (provider: Provider) => void; onProviderTest: (provider: Provider) => void; onProviderModels: (provider: Provider) => void; onProviderDelete: (provider: Provider) => void; onSelectProvider: (providerId: string) => void; onCreateTask: () => void; busyAction: string | null }) {
  return <><section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />外部能力</div><h1>连接器</h1><p>配置 AI 和目标网站，模型选择与目标凭据保存在本机。</p></div><button className="button button-primary" onClick={onProviderCreate} disabled={busyAction !== null}><Plus size={16} />添加 Provider</button></section><div className="connector-grid">{task ? <TargetConnector task={task} onTest={onConnectorTest} onDiscover={onConnectorDiscover} busyAction={busyAction} /> : <section className="panel target-panel"><div className="panel-header"><div><div className="panel-kicker"><Waypoints size={14} />目标连接</div><h2>网站 / 桌面 App</h2></div></div><div className="empty-state"><CircleDashed size={16} />还没有任务。可先添加本机 AI Provider，再<button type="button" className="text-button" onClick={onCreateTask}>新建任务</button>连接目标。</div></section>}<section className="panel provider-panel"><div className="panel-header"><div><div className="panel-kicker"><Bot size={14} />模型接入</div><h2>AI Provider</h2></div><span className="secure-label"><LockKeyhole size={13} />本机配置 · 密钥加密</span></div><div className="provider-list">{providers.length ? providers.map((provider) => <ProviderRow key={provider.id} provider={provider} selected={currentProviderId === provider.id} onEdit={onProviderEdit} onTest={onProviderTest} onModels={onProviderModels} onDelete={onProviderDelete} onSelect={onSelectProvider} canSelect={true} busy={busyAction !== null} testing={busyAction === `provider-test:${provider.id}`} syncing={busyAction === `provider-models:${provider.id}`} />) : <div className="empty-state"><CircleDashed size={16} />还没有本机 Provider。添加后本机任务可使用。</div>}</div><div className="provider-note"><ShieldCheck size={15} /><span>Provider 可供本机任务使用，可随时编辑、验证、同步模型或删除。密钥加密保存，页面只显示掩码。</span></div></section></div>{task && <section className="panel permissions-panel"><div className="panel-header"><div><div className="panel-kicker"><KeyRound size={14} />权限边界</div><h2>当前任务授权</h2></div><span className="mode-chip">{task.mode === "LIVE" ? (window.axiomDesktop?.standalone === true || task.autoDecisionEnabled ? "实盘自动入场" : "实盘手动入场") : task.mode === "SHADOW" ? "影子记录" : "观察 / 建议"}</span></div><div className="permission-grid"><PermissionItem icon={<EyeIcon />} label="读取行情与历史数据" status="允许" tone="green" /><PermissionItem icon={<UserRound size={16} />} label="读取账户与持仓" status="允许" tone="green" /><PermissionItem icon={<ListChecks size={16} />} label="提出交易计划" status="受控" tone="amber" /><PermissionItem icon={<LockKeyhole size={16} />} label="提交订单" status={task.mode !== "LIVE" ? "禁止" : window.axiomDesktop?.standalone === true ? "启动后入场自动 · 离场自动" : task.autoDecisionEnabled ? "入场自动 · 离场自动" : "入场手动 · 离场自动"} tone={task.mode === "LIVE" ? "amber" : "red"} /><PermissionItem icon={<LockKeyhole size={16} />} label="修改风控与资金" status="禁止" tone="red" /></div></section>}</>;
}

function TargetConnector({ task, onTest, onDiscover, busyAction }: { task: Task; onTest: (payload: Record<string, unknown>) => void; onDiscover: (payload: Record<string, unknown>) => void; busyAction: string | null }) {
  const [type, setType] = useState<"website" | "app">(task.target.type);
  const [name, setName] = useState(task.target.name);
  const [url, setUrl] = useState(task.target.url || "");
  const [appId, setAppId] = useState(task.target.appId || "");
  const [installPath, setInstallPath] = useState(task.target.installPath || "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const hosted = task.target.credentialStatus === "已托管";
  function submit(event: FormEvent) {
    event.preventDefault();
    const payload: Record<string, unknown> = { taskId: task.id, connectorId: task.target.connectorId, type, name, url, appId, installPath };
    if (password) {
      payload.username = username;
      payload.password = password;
    } else if (!hosted && username) {
      payload.username = username;
    }
    onTest(payload);
    setPassword("");
  }
  const connectionReady = ["connected", "readonly_ready", "browser_ready"].includes(task.target.connectionStatus);
  const connectionLabel = displayLabel(task.target.connectionStatus, connectionLabels, "待确认");
  return <section className="panel target-panel"><div className="panel-header"><div><div className="panel-kicker"><Waypoints size={14} />目标连接</div><h2>网站 / 桌面 App</h2></div><span className={`connection-state ${connectionReady ? "connected" : ""}`}><span />{connectionLabel}</span></div><div className="segmented-control"><button type="button" className={type === "website" ? "selected" : ""} onClick={() => setType("website")}><Globe2 size={14} />网站</button><button type="button" className={type === "app" ? "selected" : ""} onClick={() => setType("app")}><Laptop size={14} />桌面 App</button></div><form className="connector-form" onSubmit={submit}><label>目标名称<input value={name} onChange={(event) => setName(event.target.value)} /></label>{type === "website" ? <label>网站地址<input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" type="url" /></label> : <><label>安装路径<input value={installPath} onChange={(event) => setInstallPath(event.target.value)} placeholder="/Applications/App.app 或 C:\\Program Files\\App" /></label><label>应用标识<input value={appId} onChange={(event) => setAppId(event.target.value)} placeholder="应用名称或 Bundle ID（可选）" /></label></>}<div className="target-discovery"><div><span className={`discovery-dot ${task.target.discoveryStatus === "已发现" ? "ready" : ""}`} /><div><b>{task.target.discoveryStatus || "未发现"}</b><small>{task.target.adapterStatus || "输入目标后自动发现连接器"}</small></div></div><button type="button" className="button button-small button-quiet" onClick={() => onDiscover({ taskId: task.id, type, name, url, installPath, appId })} disabled={busyAction !== null || (type === "website" ? !url : !installPath && !appId)}>{busyAction === "discover" ? "发现中" : "自动发现"}</button></div><label>登录账号<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" placeholder={hosted ? `已托管 ${task.target.accountLabel}，留空复用` : "本机的目标登录名"} /></label><label>登录密码<input value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" type="password" placeholder={hosted ? "已托管，留空以复用本机凭据" : "写入本机的加密托管"} /></label><div className="credential-note"><LockKeyhole size={14} /><span>这是目标网站的登录凭据，加密保存在本机；同一网站的任务可复用。Axiom 本身无需登录。</span></div><button className="button button-secondary button-full" type="submit" disabled={busyAction !== null}><BusyIcon busy={busyAction === "connector"}><RefreshCw size={15} /></BusyIcon>{busyAction === "connector" ? "测试中" : "测试登录与连接"}</button></form></section>;
}

function ProviderRow({ provider, selected, onEdit, onTest, onModels, onDelete, onSelect, canSelect, busy, testing, syncing }: { provider: Provider; selected: boolean; onEdit: (provider: Provider) => void; onTest: (provider: Provider) => void; onModels: (provider: Provider) => void; onDelete: (provider: Provider) => void; onSelect: (providerId: string) => void; canSelect: boolean; busy: boolean; testing: boolean; syncing: boolean }) { const status = displayLabel(provider.status, providerStatusLabels, provider.configured ? "已配置" : "未配置"); return <div className={`provider-row ${selected ? "selected" : ""}`}><span className="provider-logo">{provider.name.slice(0, 1)}</span><div className="provider-copy"><strong>{provider.name}</strong><span>{provider.model} <i>·</i> {provider.baseUrl || "未设置接口地址"}</span></div><span className={`provider-status ${provider.status === "模型可用" ? "configured" : ""}`}><span />{status}</span><span className="key-preview"><KeyRound size={13} />{provider.keyPreview || "未配置密钥"}</span><div className="provider-actions"><button type="button" className={`button button-small ${selected ? "button-primary" : "button-quiet"}`} disabled={busy || !provider.configured || !canSelect} onClick={() => onSelect(provider.id)}>{selected ? "使用中" : "使用"}</button>{provider.owned ? <><button type="button" className="button button-small button-quiet" disabled={busy} onClick={() => onEdit(provider)}><Pencil size={13} />编辑</button><button type="button" className="button button-small button-quiet" disabled={busy || !provider.configured} onClick={() => onModels(provider)}><BusyIcon busy={syncing}><Download size={13} /></BusyIcon>{syncing ? "同步中" : "模型"}</button><button type="button" className="button button-small button-quiet" disabled={busy || !provider.configured} onClick={() => onTest(provider)}><BusyIcon busy={testing}><RefreshCw size={13} /></BusyIcon>{testing ? "推理中" : "验证"}</button><button type="button" className="button button-small button-quiet" disabled={busy} onClick={() => onDelete(provider)}><Trash2 size={13} />删除</button></> : <span className="provider-shared-label">共享只读</span>}</div></div>; }
function PermissionItem({ icon, label, status, tone }: { icon: React.ReactNode; label: string; status: string; tone: string }) { return <div className="permission-item"><span className={`permission-icon ${tone}`}>{icon}</span><span>{label}</span><b className={`text-${tone}`}>{status}</b></div>; }
function EyeIcon() { return <Eye size={16} />; }

function RunsView({ runs, agentRuns, orders = [] }: { runs: Workspace["runs"]; agentRuns: AgentRun[]; orders?: Workspace["orders"] }) {
  return <><section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />可观测性</div><h1>运行记录</h1><p>每一轮分析、规则裁决和建议结果均可回放。</p></div></section><div className="run-summary"><SummaryTile label="Agent 运行" value={String(agentRuns.length)} icon={<Activity size={17} />} tone="green" /><SummaryTile label="总决策" value={runs.reduce((sum, run) => sum + run.decisions, 0).toString()} icon={<Bot size={17} />} tone="blue" /><SummaryTile label="交易订单" value={String(orders?.length || 0)} icon={<BarChart3 size={17} />} tone="muted" /><SummaryTile label="规则拦截" value={runs.reduce((sum, run) => sum + run.blocked, 0).toString()} icon={<ShieldCheck size={17} />} tone="amber" /></div><section className="panel runs-panel"><div className="panel-header"><div><div className="panel-kicker"><History size={14} />任务运行</div><h2>运行实例</h2></div></div><div className="run-table"><div className="table-head"><span>运行 ID</span><span>阶段</span><span>开始时间</span><span>建议</span><span>路由</span><span>状态</span></div>{agentRuns.length ? agentRuns.map((run) => <div className="run-row" key={run.id}><span className="run-id tabular">{run.id}</span><span>{displayLabel(run.currentStage, stageLabels, "其他阶段")}</span><span className="tabular">{formatTime(run.startedAt)}</span><span className="tabular">{run.finalAction ? displaySuggestion(run.finalAction) : "--"}</span><span className="tabular">{displayLabel(run.route, routeLabels, "仅输出建议")}</span><span className="approval-label">{displayLabel(run.status, runStatusLabels, "待确认")}</span></div>) : <div className="empty-state"><CircleDashed size={16} />还没有分析运行</div>}</div></section></>;
}

function TaskEditModal({ task, onClose, onSave }: { task: Task; onClose: () => void; onSave: (payload: Record<string, unknown>) => Promise<void> }) {
  const standalone = window.axiomDesktop?.standalone === true;
  const [name, setName] = useState(task.name);
  const [symbol, setSymbol] = useState(task.symbol);
  const [timeframe, setTimeframe] = useState(task.timeframe);
  const [mode, setMode] = useState<string>(task.mode);
  const [decisionSource, setDecisionSource] = useState<string>(task.decisionSource || "AI");
  const [entryQuantity, setEntryQuantity] = useState(String(task.entryQuantity ?? 1));
  const [concurrency, setConcurrency] = useState(String(task.concurrency ?? 1));
  const [opensAt] = useState(shanghaiInputValue(task.tradingSession?.opensAt) || defaultSessionInputs().opensAt);
  const [closesAt] = useState(shanghaiInputValue(task.tradingSession?.closesAt) || defaultSessionInputs().closesAt);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !name.trim() || !symbol.trim() || !Number.isSafeInteger(Number(entryQuantity)) || Number(entryQuantity) < 1) return;
    if (standalone && (!Number.isSafeInteger(Number(concurrency)) || Number(concurrency) < 1 || Number(concurrency) > 20)) return;
    lock.current = true;
    setBusy(true);
    try {
      await onSave({ name, symbol, timeframe, mode, ...(!standalone && { decisionSource }), ...(standalone && { concurrency: Number(concurrency) }), entryQuantity: Number(entryQuantity) });
    } catch {
      lock.current = false;
      setBusy(false);
    }
  }
  return <ModalShell title="编辑任务" subtitle={standalone ? "修改任务参数。运行中或仍有持仓、未决委托时不能修改。" : "修改任务名称和分析参数。运行中的任务请先停止后再编辑。"} onClose={busy ? () => {} : onClose}><form className="modal-form" onSubmit={submit}>
    <label>任务名称<input value={name} onChange={(event) => setName(event.target.value)} autoFocus required disabled={busy} /></label>
    <div className="form-row"><label>交易品种<input value={symbol} onChange={(event) => setSymbol(event.target.value)} required disabled={busy} /></label><label>分析周期<select value={timeframe} onChange={(event) => setTimeframe(event.target.value)} disabled={busy}><option value="15m">15 分钟</option><option value="1m">1 分钟</option><option value="1h">1 小时</option><option value="4h">4 小时</option></select></label></div>
    {standalone
      ? <div className="form-row"><label>单笔下单量<input type="number" min="1" step="1" required value={entryQuantity} onChange={(event) => setEntryQuantity(event.target.value)} disabled={busy} /></label><label>并发数<input type="number" min="1" max="20" step="1" required value={concurrency} onChange={(event) => setConcurrency(event.target.value)} disabled={busy} /></label></div>
      : <label>单笔下单量<input type="number" min="1" step="1" required value={entryQuantity} onChange={(event) => setEntryQuantity(event.target.value)} disabled={busy} /></label>}
    {!standalone && <label>决策方式<select value={decisionSource} onChange={event => { setDecisionSource(event.target.value); if (event.target.value === "ALGORITHM") setMode("SHADOW"); }} disabled={busy}><option value="AI">AI 模型</option><option value="ALGORITHM">本机算法</option></select></label>}
    <div className="form-row"><label>开盘时间<input type="datetime-local" aria-label="开盘时间" step={60} value={opensAt} readOnly disabled /></label><label>停盘时间<input type="datetime-local" aria-label="停盘时间" step={60} value={closesAt} readOnly disabled /></label></div>
    <label>运行模式<select value={mode} onChange={(event) => setMode(event.target.value)} disabled={busy}><option value="PAPER">观察 / 建议</option><option value="SHADOW">影子记录</option><option value="LIVE">实盘（可自动下单）</option></select></label>
    <div className="modal-actions"><button type="button" className="button button-quiet" onClick={onClose} disabled={busy}>取消</button><button type="submit" className="button button-primary" disabled={busy || !name.trim() || !symbol.trim()}><BusyIcon busy={busy}><Pencil size={14} /></BusyIcon>{busy ? "保存中" : "保存修改"}</button></div>
  </form></ModalShell>;
}

function TaskModal({ onClose, onCreate, savedCredentials = [] }: { onClose: () => void; onCreate: (payload: Record<string, unknown>) => Promise<void>; savedCredentials?: SavedCredential[] }) {
  const standalone = window.axiomDesktop?.standalone === true;
  const [name, setName] = useState("浩瀚数贸观察任务");
  const [targetType, setTargetType] = useState("website");
  const [targetName, setTargetName] = useState("浩瀚数贸");
  const [url, setUrl] = useState("https://smyw.haohandahan.cn/client/#/transcc");
  const [installPath, setInstallPath] = useState("");
  const [appId, setAppId] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [analysisName, setAnalysisName] = useState("行情分析端");
  const [analysisUrl, setAnalysisUrl] = useState("");
  const [analysisUsername, setAnalysisUsername] = useState("");
  const [analysisPassword, setAnalysisPassword] = useState("");
  const [symbol, setSymbol] = useState("DGJJ");
  const [timeframe, setTimeframe] = useState("15m");
  const [mode, setMode] = useState(standalone ? "SHADOW" : "LIVE");
  const [decisionSource, setDecisionSource] = useState("AI");
  const [entryQuantity, setEntryQuantity] = useState("1");
  const [concurrency, setConcurrency] = useState("1");
  const initialSession = defaultSessionInputs();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const saved = savedCredentialForTarget(savedCredentials, targetType, url, installPath);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !Number.isSafeInteger(Number(entryQuantity)) || Number(entryQuantity) < 1) return;
    if (standalone && (!Number.isSafeInteger(Number(concurrency)) || Number(concurrency) < 1 || Number(concurrency) > 20)) return;
    if (!saved && (!username.trim() || !password)) return;
    lock.current = true;
    setBusy(true);
    try {
      await onCreate({ name, targetType, targetName, url, installPath, appId, username, password, symbol, timeframe, mode, ...(!standalone && { decisionSource }), ...(standalone && { concurrency: Number(concurrency) }), entryQuantity: Number(entryQuantity), analysisName, analysisUrl, analysisUsername, analysisPassword });
    } catch {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <ModalShell title="创建任务" subtitle="目标网站凭据加密保存在本机。" onClose={busy ? () => {} : onClose}>
      <form className="modal-form" onSubmit={submit}>
        <label>任务名称<input value={name} onChange={(event) => setName(event.target.value)} autoFocus /></label>
        <div className="form-row">
          <label>目标类型<select value={targetType} onChange={(event) => setTargetType(event.target.value)}><option value="website">网站</option><option value="app">桌面 App</option></select></label>
          <label>运行模式<select value={mode} onChange={(event) => setMode(event.target.value)}><option value="PAPER">观察 / 建议</option><option value="SHADOW">影子记录</option><option value="LIVE">实盘（可自动下单）</option></select></label>
        </div>
        <label>目标名称<input value={targetName} onChange={(event) => setTargetName(event.target.value)} /></label>
        {!standalone && <label>决策方式<select value={decisionSource} onChange={event => { setDecisionSource(event.target.value); if (event.target.value === "ALGORITHM") setMode("SHADOW"); }} disabled={busy}><option value="AI">AI 模型</option><option value="ALGORITHM">本机算法</option></select></label>}
        {standalone
          ? <div className="form-row"><label>单笔下单量<input type="number" min="1" step="1" required value={entryQuantity} onChange={(event) => setEntryQuantity(event.target.value)} disabled={busy} /></label><label>并发数<input type="number" min="1" max="20" step="1" required value={concurrency} onChange={(event) => setConcurrency(event.target.value)} disabled={busy} /></label></div>
          : <label>单笔下单量<input type="number" min="1" step="1" required value={entryQuantity} onChange={(event) => setEntryQuantity(event.target.value)} disabled={busy} /></label>}
        {standalone && <div className="modal-footnote"><Bot size={14} />AI 给出入场区间、目标和止损，每条工作流独立管理一笔持仓。默认影子记录，不会下单。</div>}
        <div className="form-row"><label>开盘时间<input type="datetime-local" aria-label="开盘时间" step={60} value={initialSession.opensAt} readOnly disabled /></label><label>停盘时间<input type="datetime-local" aria-label="停盘时间" step={60} value={initialSession.closesAt} readOnly disabled /></label></div>
        {targetType === "website"
          ? <label>网站地址<input value={url} onChange={(event) => setUrl(event.target.value)} type="url" placeholder="https://" /></label>
          : <><label>App 安装路径<input value={installPath} onChange={(event) => setInstallPath(event.target.value)} placeholder="/Applications/App.app 或 C:\\Program Files\\App" /></label><label>应用标识<input value={appId} onChange={(event) => setAppId(event.target.value)} placeholder="应用名称或 Bundle ID（可选）" /></label></>}
        <div className="form-row">
          <label>交易品种<input value={symbol} onChange={(event) => setSymbol(event.target.value)} /></label>
          <label>分析周期<select value={timeframe} onChange={(event) => setTimeframe(event.target.value)}><option value="15m">15 分钟</option><option value="1m">1 分钟</option><option value="1h">1 小时</option><option value="4h">4 小时</option></select></label>
        </div>
        <label>登录账号<input value={username} onChange={(event) => setUsername(event.target.value)} placeholder={saved ? `已保存 ${saved.accountLabel}，留空则复用` : "目标网站登录名"} autoComplete="username" required={!saved} /></label>
        <label>登录密码<input value={password} onChange={(event) => setPassword(event.target.value)} placeholder={saved ? "已保存到本机，留空则复用" : "加密保存到本机"} autoComplete="new-password" type="password" required={!saved} /></label>
        <div className="form-section-label">行情分析端（可选）</div>
        <label>分析端名称<input value={analysisName} onChange={(event) => setAnalysisName(event.target.value)} placeholder="行情分析端" /></label>
        <label>分析端 Web 地址<input value={analysisUrl} onChange={(event) => setAnalysisUrl(event.target.value)} type="url" placeholder="https://analysis.example.com" /></label>
        {analysisUrl ? <><label>分析端账号<input value={analysisUsername} onChange={(event) => setAnalysisUsername(event.target.value)} autoComplete="username" placeholder="行情分析端账号" /></label><label>分析端密码<input value={analysisPassword} onChange={(event) => setAnalysisPassword(event.target.value)} autoComplete="new-password" type="password" placeholder="加密保存到本机" /></label></> : null}
        <div className="modal-footnote"><Globe2 size={14} />分析端独立于交易端，当前先保存地址和账号凭据，后续适配器可读取其指标数据并合并分析。</div>
        <div className="modal-footnote"><LockKeyhole size={14} />{saved ? "本机已有该网站凭据，密码留空会自动复用。" : "目标网站账号密码加密保存在本机，下次打开应用可复用。"}</div>
        <div className="modal-actions">
          <button type="button" className="button button-quiet" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="button button-primary" disabled={busy}><BusyIcon busy={busy}><Plus size={15} /></BusyIcon>{busy ? "创建中" : "创建任务"}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function SkillModal({ onClose, onSave }: { onClose: () => void; onSave: (payload: Record<string, unknown>) => Promise<void> }) { const [title, setTitle] = useState(""); const [kind, setKind] = useState("expert"); const [tags, setTags] = useState("BTC/USDT,15m"); const [content, setContent] = useState(""); const [filename, setFilename] = useState("手动输入"); const [busy, setBusy] = useState(false); const lock = useRef(false); function chooseFile(event: ChangeEvent<HTMLInputElement>) { const file = event.target.files?.[0]; if (!file) return; setFilename(file.name); file.text().then(setContent); if (!title) setTitle(file.name.replace(/\.[^.]+$/, "")); } async function submit(event: FormEvent) { event.preventDefault(); if (lock.current) return; lock.current = true; setBusy(true); try { await onSave({ title: title || filename, kind, tags, content, filename }); } catch { lock.current = false; setBusy(false); } } return <ModalShell title="导入专家经验" subtitle="文件或文本会保存为待审核草稿，不会立即影响决策。" onClose={busy ? () => {} : onClose}><form className="modal-form" onSubmit={submit}><div className="upload-drop"><Upload size={20} /><div><strong>拖入 Markdown / TXT</strong><span>或点击选择本地文件</span></div><input type="file" accept=".md,.txt,.markdown,.json" onChange={chooseFile} aria-label="选择经验文件" /></div><label>Skill 标题<input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：趋势突破与回撤红线" /></label><div className="form-row"><label>知识类型<select value={kind} onChange={(event) => setKind(event.target.value)}><option value="expert">专家经验</option><option value="rule">规则</option><option value="redline">红线</option></select></label><label>适用标签<input value={tags} onChange={(event) => setTags(event.target.value)} /></label></div><label>内容<textarea value={content} onChange={(event) => setContent(event.target.value)} placeholder="输入触发条件、建议动作、禁止动作、失效条件和证据来源..." rows={7} /></label><div className="modal-footnote"><ShieldCheck size={14} />审核发布后，本机任务的 AI 分析可使用该经验。</div><div className="modal-actions"><button type="button" className="button button-quiet" onClick={onClose} disabled={busy}>取消</button><button type="submit" className="button button-primary" disabled={busy || !content.trim()}><BusyIcon busy={busy}><FileText size={15} /></BusyIcon>{busy ? "保存中" : "保存草稿"}</button></div></form></ModalShell>; }

function ProviderModal({ provider, onClose, onSave }: { provider: Provider | null; onClose: () => void; onSave: (payload: Record<string, unknown>) => Promise<void> }) {
  const [name, setName] = useState(provider?.name || "");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl || "");
  const [model, setModel] = useState(provider?.model || "");
  const [models, setModels] = useState((provider?.models || []).filter((item) => item !== provider?.model).join("\n"));
  const [modelsUrl, setModelsUrl] = useState(provider?.modelsUrl || "");
  const [apiKey, setApiKey] = useState("");
  const [apiFormat, setApiFormat] = useState(provider?.apiFormat || "auto");
  const [fullUrlMode, setFullUrlMode] = useState(provider?.fullUrlMode === true);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        ...(provider ? { id: provider.id } : {}),
        name: name.trim() || "我的 Provider",
        baseUrl,
        model,
        models,
        modelsUrl,
        fullUrlMode,
        apiFormat: apiFormat === "auto" ? undefined : apiFormat,
      };
      if (apiKey.trim()) payload.apiKey = apiKey;
      await onSave(payload);
    } catch {
      lock.current = false;
      setBusy(false);
    }
  }
  const knownModels = [...new Set([model, ...(provider?.models || []), ...models.split(/[\n,]/)].map((item) => item.trim()).filter(Boolean))];
  return <ModalShell title={provider ? "编辑 AI Provider" : "添加 AI Provider"} subtitle="配置 AI 接口、模型与 API Key，密钥加密保存在本机，无需平台账号。" onClose={busy ? () => {} : onClose}><form className="modal-form" onSubmit={submit}><label>名称<input value={name} onChange={(event) => setName(event.target.value)} autoFocus placeholder="例如：自建网关" disabled={busy} /></label><label>{fullUrlMode ? "完整模型请求 URL" : "接口根地址"}<input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={fullUrlMode ? "https://api.example.com/v1/chat/completions" : "https://api.example.com/v1"} type="url" required disabled={busy} /></label><label className="checkbox-label"><input type="checkbox" checked={fullUrlMode} onChange={(event) => setFullUrlMode(event.target.checked)} disabled={busy} /><span>完整 URL 模式（不自动拼接请求路径）</span></label><div className="form-row"><label>默认模型<input value={model} onChange={(event) => setModel(event.target.value)} list={`provider-models-${provider?.id || "new"}`} placeholder="任意模型 ID" required disabled={busy} /><datalist id={`provider-models-${provider?.id || "new"}`}>{knownModels.map((item) => <option value={item} key={item} />)}</datalist></label><label>协议<select value={apiFormat} onChange={(event) => setApiFormat(event.target.value)} disabled={busy}><option value="auto">自动识别</option><option value="responses">OpenAI Responses</option><option value="chat">OpenAI Chat Completions</option><option value="anthropic">Anthropic Messages</option><option value="gemini">Google Gemini</option></select></label></div><label>其他可用模型（可选，每行一个）<textarea value={models} onChange={(event) => setModels(event.target.value)} placeholder="deepseek-chat&#10;deepseek-reasoner" rows={3} disabled={busy} /></label><label>模型列表 URL（可选）<input value={modelsUrl} onChange={(event) => setModelsUrl(event.target.value)} placeholder="留空时根据协议自动推导 /models" type="url" disabled={busy} /></label><label>API Key<input value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={provider ? "留空保持原密钥不变" : "加密保存在本机"} type="password" autoComplete="new-password" required={!provider} disabled={busy} /></label><div className="modal-footnote"><LockKeyhole size={14} />模型 ID 不设白名单。保存后可点「模型」从 Provider 同步列表，点「验证」会调用当前模型完成一次真实推理，不再只检查 /models。</div><div className="modal-actions"><button type="button" className="button button-quiet" onClick={onClose} disabled={busy}>取消</button><button type="submit" className="button button-primary" disabled={busy}><BusyIcon busy={busy}><KeyRound size={15} /></BusyIcon>{busy ? "保存中" : provider ? "保存修改" : "保存配置"}</button></div></form></ModalShell>;
}

function TradeConfirmModal({ task, pending, busyAction, onConfirm, onCancel }: { task: Task; pending: PendingAction; busyAction: string | null; onConfirm: () => void; onCancel: () => void }) {
  const live = task.mode === "LIVE";
  const actionText = exitActionLabel(pending.action, pending.exitType);
  const target = decisionTargetLabel(pending);
  const submitting = pending.status === "SUBMITTING" || busyAction === "confirm";
  const signalLabel = profitSignalLabels[pending.signalTier || ""] || "风险提示";
  return (
    <div className="modal-backdrop trade-confirm-backdrop" role="presentation">
      <section className="modal-shell trade-confirm-shell" role="alertdialog" aria-modal="true" aria-labelledby="trade-confirm-title">
        <div className="modal-header">
          <div>
            <h2 id="trade-confirm-title">确认{actionText}建议</h2>
            <p>{live ? "AI 已准备目标页表单。请核对方向、价格和数量，并亲自点击目标页提交按钮。" : "观察模式只确认这条建议，不会提交实盘订单。"}</p>
          </div>
        </div>
        <div className="trade-confirm-facts">
          <div><span>目标盘</span><b>{target || task.market?.symbol || task.symbol}</b></div>
          <div><span>方向</span><b>{actionText}</b></div>
          <div><span>风险提示</span><b>{signalLabel} · {Math.round(Number(pending.profitProbability ?? 0) * 100)}%</b></div>
          <div><span>建议价</span><b className="tabular">{pending.suggestedPrice ?? "--"}</b></div>
          <div><span>建议量</span><b className="tabular">{pending.suggestedQty ?? "--"}</b></div>
        </div>
        {live ? <div className="invalidation trade-confirm-warn"><AlertTriangle size={14} /><span>手动模式由你点击入场按钮；AI 通过持仓变化识别成交，随后自动监控并离场。</span></div> : null}
        <p className="trade-confirm-message">{pending.message}</p>
        <div className="modal-actions trade-confirm-actions">
          <button type="button" className="button button-quiet" onClick={onCancel} disabled={busyAction === "cancel"}>{busyAction === "cancel" ? "取消中" : "暂不下单"}</button>
          <button type="button" className="button button-primary" onClick={onConfirm} disabled={busyAction !== null}>
            <BusyIcon busy={submitting}><Check size={15} /></BusyIcon>{submitting ? "记录中" : live ? "已在目标页提交" : `确认${actionText}建议`}
          </button>
        </div>
      </section>
    </div>
  );
}

function ModalShell({ title, subtitle, onClose, children }: { title: string; subtitle: string; onClose: () => void; children: React.ReactNode }) { return <div className="modal-backdrop" role="presentation"><section className="modal-shell" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div className="modal-header"><div><h2 id="modal-title">{title}</h2><p>{subtitle}</p></div><IconButton label="关闭" onClick={onClose}><X size={17} /></IconButton></div>{children}</section></div>; }

export default App;
