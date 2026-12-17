export type ViewKey = "console" | "workflows" | "skills" | "connectors" | "runs";

export type DesktopUpdateStatus = "disabled" | "unsupported" | "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "not-available" | "error";

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  downloadedVersion: string | null;
  progress: number;
  error: string | null;
}

export interface DesktopUpdateBridge {
  getState: () => Promise<DesktopUpdateState>;
  check: () => Promise<DesktopUpdateState>;
  download: () => Promise<DesktopUpdateState>;
  install: () => Promise<DesktopUpdateState>;
  onState: (listener: (state: DesktopUpdateState) => void) => () => void;
}

export interface DesktopWindowBridge {
  minimize: () => Promise<void>;
  maximize: () => Promise<boolean>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  startResize: (edge: string) => void;
  resizeMove: () => void;
  endResize: () => void;
}

export interface DesktopApiBridge {
  getBaseUrl: () => Promise<string>;
  setBaseUrl: (value: string) => Promise<string>;
}

export interface DesktopAiBridge {
  connect: (session: { apiBaseUrl: string; userToken: string }) => Promise<{ ok: boolean; error?: string }>;
  disconnect: () => Promise<{ ok: boolean }>;
}

declare global {
  interface Window {
    axiomDesktop?: {
      platform: string;
      isDesktop: boolean;
      standalone?: boolean;
      localToken?: string;
      version?: string;
      apiBaseUrl: string;
      api?: DesktopApiBridge;
      ai?: DesktopAiBridge;
      updates?: DesktopUpdateBridge;
      window?: DesktopWindowBridge;
    };
  }
}

export type TaskStatus =
  | "READY"
  | "STARTING"
  | "MONITORING"
  | "ANALYZING"
  | "RISK_CHECK"
  | "EXECUTING"
  | "STOPPING"
  | "MANUAL_CONTROL"
  | "PAUSED"
  | "BLOCKED"
  | "ERROR";

export interface WorkflowStep {
  key: string;
  label: string;
  status: "complete" | "active" | "pending";
  detail: string;
}

export interface Rule {
  id: string;
  order: number;
  name: string;
  mode: "AUTO" | "REVIEW" | "BLOCK";
  status: "passed" | "pending" | "standby";
  detail: string;
}

export type DecisionSource = "AI" | "ALGORITHM";

export interface PendingAction {
  decisionSource?: DecisionSource;
  entryPurpose?: "NORMAL" | "RESCUE";
  rescuePositionIds?: string[];
  marketRegime?: "UP" | "DOWN" | "RANGE" | "UNKNOWN";
  id: string;
  decisionRunId?: string | null;
  action: "BUY" | "SELL";
  orderType?: "MARKET" | "LIMIT";
  exitType?: "TAKE_PROFIT" | "STOP_LOSS" | "SCHEDULED_CLOSE" | null;
  targetPositionIds?: string[];
  targetSymbol?: string;
  targetSymbolName?: string;
  targetInstrumentId?: string;
  targetPrice?: number | null;
  entryPrice?: number | null;
  takeProfitPrice?: number | null;
  stopLossPrice?: number | null;
  profitProbability?: number;
  directionalProbabilitiesComplete?: boolean;
  bullishProfitProbability?: number;
  bearishProfitProbability?: number;
  signalTier?: "AI_RECOGNITION" | "ALGORITHM" | "EXPLORATORY" | "CAUTIOUS" | "STANDARD" | "STRONG" | "VERY_STRONG" | "HOLD";
  status: "WAITING" | "SUBMITTING" | "AWAITING_FILL" | "UNVERIFIED" | "REJECTED" | "CONFIRMED" | "TAKEN_OVER" | "CANCELLED" | "RECONCILED";
  baselinePositionQty?: number;
  source?: "manual_confirm" | "auto_timeout" | "manual_takeover" | "manual_cancel" | "restart_reconciliation" | null;
  entrustedOrderIds?: string[];
  // Kept on desktop legacy takeover as the row's original evidence.
  previousStatus?: PendingAction["status"];
  previousSource?: string | null;
  suggestedQty: number | null;
  quantityLimitApplied?: boolean;
  suggestedPrice: number | null;
  formFilled: boolean;
  formSubmitBlocked: boolean;
  createdAt: string;
  deadlineAt?: string | null;
  countdownSec: number;
  resolvedAt?: string | null;
  message: string;
}

export interface Forecast {
  direction: string;
  probability?: number;
  expectedMovePct?: number | null;
  path?: string;
  invalidation?: string;
}

export interface TradingPlan {
  setup: string;
  entryZone: { min: number; max: number };
  anchorPrice: number | null;
  anchorTimestamp: string;
  takeProfitPrice: number;
  stopLossPrice: number;
  hardStopPrice: number;
  stopConfirmationSec: number | null;
  validForSec: number | null;
  maxHoldSec: number | null;
  profitProtection: { activationPrice: number | null; floorPrice: number | null; trailingDistance: number | null };
  rationale: string;
  invalidation: string;
}

export interface Decision {
  decisionSource?: DecisionSource;
  algorithmForecast?: { entryZone: { min: number; max: number }; expectedEntryBars?: number | null; expectedExitBars?: number | null;
    matchedPaths?: number; targetHits?: number; historicalExpectedPoints?: number | null } | null;
  tradePlan?: TradingPlan | null;
  entryPurpose?: "NORMAL" | "RESCUE";
  rescuePositionIds?: string[];
  runId?: string;
  observedAt?: string | null;
  analysisDurationMs?: number | null;
  collectionDurationMs?: number | null;
  action: "BUY" | "SELL" | "HOLD";
  orderType?: "MARKET" | "LIMIT";
  exitType?: "TAKE_PROFIT" | "STOP_LOSS" | "SCHEDULED_CLOSE" | null;
  targetPositionIds?: string[];
  targetSymbol?: string;
  targetSymbolName?: string;
  targetInstrumentId?: string;
  targetPrice?: number | null;
  entryPrice?: number | null;
  takeProfitPrice?: number | null;
  stopLossPrice?: number | null;
  confidence: number | null;
  profitProbability?: number;
  directionalProbabilitiesComplete?: boolean;
  bullishProfitProbability?: number;
  bearishProfitProbability?: number;
  signalTier?: "AI_RECOGNITION" | "ALGORITHM" | "EXPLORATORY" | "CAUTIOUS" | "STANDARD" | "STRONG" | "VERY_STRONG" | "HOLD";
  targetPositionPct: number;
  maxOrderValuePct: number;
  reasonCodes: string[];
  evidenceIds: string[];
  invalidation: string;
  riskFlags: string[];
  createdAt: string;
  ttlSec: number;
  marketRegime?: "UP" | "DOWN" | "RANGE" | "UNKNOWN";
  entryBlock?: { requestedAction: "BUY" | "SELL"; reason: string } | null;
  forecastHorizon?: { nextK?: Forecast | null; next3K?: Forecast | null; next10K?: Forecast | null } | null;
  holdingPlan?: { rationale?: string } | null;
  analysisSummary?: string;
  timeframeConsistency?: string;
  keyLevels?: unknown[];
  watchConditions?: unknown[];
  boardAssessments?: Array<{
    symbol: string;
    symbolName?: string;
    instrumentId?: string;
    action: "BUY" | "SELL" | "HOLD";
    marketRegime?: "UP" | "DOWN" | "RANGE" | "UNKNOWN";
    confidence: number | null;
    profitProbability?: number;
    bullishProfitProbability?: number;
    bearishProfitProbability?: number;
    summary?: string;
  }>;
  operatorAssessment?: {
    likelihood: "UNKNOWN" | "LOW" | "MEDIUM" | "HIGH";
    confidence: number;
    evidence: string[];
    limitations: string[];
    impact: "LOW" | "MEDIUM" | "HIGH";
  };
}

export interface MarketCandle {
  timestamp: number;
  previousClose?: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  amount?: number | null;
  inventory?: number | null;
  partial?: boolean;
}

export interface MarketTimeframe {
  ok: boolean;
  code: string;
  message?: string;
  timeframe: string;
  label: string;
  kind: "kline";
  period: number | null;
  source: string;
  endpoint?: string;
  responseCount: number;
  requestedCount: number;
  history: MarketCandle[];
  historyCount: number;
  completeHistoryCount: number;
  firstTimestamp?: number | null;
  lastTimestamp?: number | null;
  dataAt?: string | null;
  indicators: Record<string, unknown>;
  trend: string;
  anomaly: boolean;
  missingFields: string[];
  dataQuality: string;
  ticks: MarketTick[];
  rawData?: unknown[];
}

export interface MarketTick {
  timestamp: number;
  price: number;
  volume: number;
  referencePrice?: number | null;
  averagePrice?: number | null;
  flag?: string;
}

export interface OrderBook {
  bids: Array<{ level: number; price: number; volume: number }>;
  asks: Array<{ level: number; price: number; volume: number }>;
  spread: number | null;
  imbalance: number | null;
  bidVolume: number;
  askVolume: number;
  status: "AVAILABLE" | "PARTIAL" | "MISSING" | "CROSSED";
  observedAt: string | null;
}

export interface MarketSnapshot {
  ok?: boolean;
  code?: string;
  message?: string;
  source: string;
  sourceKind?: string;
  symbol: string;
  symbolName?: string;
  instrumentId?: string | null;
  instrument?: Record<string, unknown> | null;
  executionEnabled?: boolean;
  timeframe: string;
  historyCount: number;
  completeHistoryCount?: number;
  latest: { price: number | null; open: number | null; high: number | null; low: number | null; volume: number | null; settlement?: number | null; inventory?: number | null; positionChange?: number | null };
  changePct: number | null;
  indicators: { ema20: number | null; ema50?: number | null; sma20?: number | null; rsi14: number | null; atr14: number | null; volumeRatio: number | null; macd?: Record<string, number | null>; bollinger?: Record<string, number | null> };
  trend: string;
  anomaly: boolean;
  freshnessSec: number | null;
  evidenceId: string;
  fingerprint?: string;
  observedAt: string;
  accountObservedAt?: string;
  dataAt?: string | null;
  dataQuality?: string;
  missingFields?: string[];
  marketClosed?: boolean;
  history: MarketCandle[];
  ticks: MarketTick[];
  timeframes?: Record<string, MarketTimeframe>;
  availableTimeframes?: string[];
  timeline?: { kind: string; source?: string; ticks: MarketTick[]; tickCount: number; dataAt?: string | null };
  page?: Record<string, unknown> | null;
  raw?: unknown;
  account?: {
    availableFunds?: number | null;
    equity?: number | null;
    riskRate?: number | null;
    dayPnl?: number | null;
    maxOrderQty?: number | null;
    exposurePct?: number | null;
    positionEmpty?: boolean;
    positions?: Array<{
      symbol?: string;
      symbolName?: string;
      side?: string;
      orderPrice?: number | null;
      takeProfitPrice?: number | null;
      stopLossPrice?: number | null;
      quantity?: number | null;
      frozenQuantity?: number | null;
      orderDeposit?: number | null;
      orderTime?: string;
      positionOrderId?: string;
    }>;
  };
  pageView?: Record<string, unknown> | null;
  positions?: Array<Record<string, unknown>>;
  orderBook?: OrderBook | null;
  books?: MarketSnapshot[];
  availableBoards?: Array<{ symbol?: string; symbolName?: string; instrumentId?: string }>;
  bookCount?: number;
  expectedBookCount?: number;
  boardCoverage?: {
    expected: number;
    collected: number;
    complete: boolean;
    missing: Array<{ symbol?: string; symbolName?: string; instrumentId?: string }>;
  } | null;
}

export interface TradingSession {
  opensAt: string;
  closesAt: string;
}

export interface WorkflowPlan {
  action?: "BUY" | "SELL" | "WAIT" | "UPDATE" | "EXIT";
  entryMin?: number | null;
  entryMax?: number | null;
  target?: number | null;
  stop?: number | null;
  hardStop?: number | null;
  invalidBelow?: number | null;
  invalidAbove?: number | null;
  ttlSec?: number | null;
  expires?: number | null;
  reason?: string;
}

export interface WorkflowIntent {
  kind?: "ENTRY" | "EXIT";
  status: string;
  side?: string;
  price?: number | null;
  quantity?: number | null;
  filledQuantity: number;
}

export interface WorkflowLane {
  lane: number;
  roundId: string;
  phase: string;
  running: boolean;
  stopRequested: boolean;
  exitOnly?: boolean;
  plan: WorkflowPlan | null;
  // quantity is the remainder still held; entryQuantity the original fill.
  position: { side?: string; quantity?: number; entryQuantity?: number; exitedQuantity?: number; entryPrice?: number; positionOrderId?: string } | null;
  pending?: { entry: WorkflowIntent | null; exit: WorkflowIntent | null } | null;
  exitReason?: string | null;
  grossPnl: number | null;
  exitRetryCount: number;
  lastError: unknown;
  updatedAt?: string | null;
}

export interface Task {
  summaryExitBatch?: { id: string; phase: "EXIT_ALL" | "EXIT_LOSERS" | "WATCH_WINNERS" | "EXIT_WINNERS" | "COMPLETE" | "INVALIDATED";
    triggerPnl: number; winnerDeadlineAt?: string; lastWinnerProfit?: number; reason?: string } | null;
  entryForecast?: { tradePlan?: TradingPlan; forecastHorizon?: Decision["forecastHorizon"]; planError?: string | null };
  summaryTradingPlans?: Array<{ id: string; key: string; origin?: string; summary: { averagePrice: number; quantity: number }; plan: TradingPlan;
    algorithmExitForecast?: { kind: "PROFIT" | "REDUCE_LOSS" | "STOP" | "KEEP" | "INSUFFICIENT"; targetPrice: number; matchedPaths: number;
      targetHits?: number; expectedBars?: number | null; expectedAt?: string | null; deadlineAt?: string };
    profitProtectionEnabled?: boolean; riskComplete?: boolean; bestPrice: number; profitArmed: boolean; expiresAt: string | null; maxHoldAt: string | null }>;
  exitOutcomes?: Array<{ pendingId: string; confirmedAt: string; exitReason?: string;
    after3Minutes?: { status: string; hypotheticalGrossPoints?: number } | null;
    after5Minutes?: { status: string; hypotheticalGrossPoints?: number } | null }>;
  summaryLossObservations?: Array<{ key: string; signature: string; startedAt: number; lastObservedAt: number; confirmationSec: number | null }>;
  summaryExitPriceWaits?: Array<{ key: string; signature: string; observedAt: string }>;
  summaryExitReviews?: Array<{ id: string; key: string; pnlPoints: number; status: "REQUESTING" | "REVIEWED" | "FAILED"; decision?: "EXIT" | "HOLD"; rationale?: string }>;
  id: string;
  name: string;
  status: TaskStatus;
  mode: "PAPER" | "SHADOW" | "LIVE";
  decisionSource?: DecisionSource;
  symbol: string;
  timeframe: string;
  target: {
    type: "website" | "app";
    name: string;
    url?: string;
    appId?: string;
    installPath?: string;
    connectorId?: string;
    adapterId?: string;
    adapterVersion?: string;
    credentialRef?: string;
    accountLabel: string;
    credentialStatus: string;
    connectionStatus: string;
    loginStatus?: string;
    executionModes?: string[];
    adapterStatus?: string;
    discoveryStatus?: string;
    browserSessionId?: string;
    selectedSymbol?: string;
    selectedSymbolName?: string;
    selectedInstrumentId?: string;
    marketAnalysis?: {
      enabled: boolean;
      name: string;
      url: string;
      accountLabel: string;
      credentialStatus: string;
      connectionStatus: string;
    };
  };
  monitorAllBoards?: boolean;
  automationAuthorized?: boolean;
  autoDecisionEnabled?: boolean;
  sessionClose?: { leadMinutes: number; timezone: "Asia/Shanghai" };
  tradingSession?: TradingSession;
  sessionCloseState?: { date: string; closesAt: string; status: string; remainingPositions: number | null; remainingOrders?: number; checkedAt: string } | null;
  exitMonitor?: { status: string; checkedAt: string; message: string } | null;
  exitPlans?: Array<{ positionId: string; heldSide: "LONG" | "SHORT"; quantity: number; takeProfitPrice: number | null; stopLossPrice: number | null; realtimeTakeProfit?: { valueAbove: number; takeProfitPrice: number } | null; expiresAt: string; status: string }>;
  entryQuantity?: number;
  concurrency?: number;
  workflowLanes?: WorkflowLane[];
  retiredGrossPnl?: number;
  autoDecisionCountdownSec?: number;
  providerId?: string;
  providerSelectionRequired?: boolean;
  pendingAction?: PendingAction | null;
  unsettledActions?: PendingAction[];
  activeRunId?: string | null;
  riskProfile: string;
  workflow: WorkflowStep[];
  rules: Rule[];
  decision: Decision;
  metrics: { equity: number; dayPnl: number; dayPnlPct: number; exposurePct: number; riskBudgetPct: number };
  nextTrigger: string;
  updatedAt: string;
  stopLocked: boolean;
  monitoringEnabled?: boolean;
  monitorGeneration?: number;
  monitoringRound?: number;
  monitorFailureCount?: number;
  lastObservedFingerprint?: string;
  lastAnalyzedFingerprint?: string;
  lastAnalysisSucceeded?: boolean;
  lastPolledAt?: string | null;
  lastCycleAt?: string | null;
  nextPollAt?: string | null;
  analysisCoverage?: {
    mode: string;
    fingerprint?: string;
    estimatedDirectBytes?: number;
    totalSegments: number;
    totalKlineRows: number;
    totalLiveTickRows: number;
    reviewedSegments: number;
    failedSegments: Array<Record<string, unknown>>;
    complete: boolean;
  } | null;
  lastAnalysisAt?: string | null;
  lastHeartbeatEventAt?: string | null;
  heartbeatAt?: string;
  leaseExpiresAt?: string;
  market?: MarketSnapshot;
}

export interface Skill {
  id: string;
  title: string;
  kind: "expert" | "rule" | "guardrail";
  source: string;
  status: "APPROVED" | "REVIEW" | "ARCHIVED";
  version: string;
  tags: string[];
  chunks: number;
  updatedAt: string;
  summary: string;
  content: string;
  owned?: boolean;
}

export interface Provider {
  id: string;
  name: string;
  model: string;
  models?: string[];
  baseUrl: string;
  apiFormat?: string;
  fullUrlMode?: boolean;
  modelsUrl?: string;
  configured: boolean;
  keyPreview: string;
  status: string;
  owned?: boolean;
}

export interface EventItem {
  id: string;
  type: string;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface RunItem {
  id: string;
  taskId: string;
  status: string;
  startedAt: string;
  decisions: number;
  orders: number;
  blocked: number;
}

export interface ConnectorProfile {
  connectorId: string;
  type: "website" | "app";
  target: string;
  name: string;
  adapterId: string;
  adapterVersion: string;
  status: string;
  discoveryStatus: string;
  adapterStatus: string;
  reviewStatus: string;
  capabilities: string[];
  actionMapping: string;
  executionModes: string[];
  liveExecution: boolean;
  pathStatus?: string;
  discoveredAt: string;
}

export interface OrderItem {
  id: string;
  idempotencyKey: string;
  taskId: string;
  symbol: string;
  action: "BUY" | "SELL";
  exitType?: "TAKE_PROFIT" | "STOP_LOSS" | null;
  mode: "PAPER" | "SHADOW" | "LIVE";
  status: string;
  targetPositionPct: number;
  maxOrderValuePct: number;
  suggestedPrice?: number | null;
  submittedPrice?: number | null;
  suggestedQty?: number | null;
  entryPrice?: number | null;
  takeProfitPrice?: number | null;
  stopLossPrice?: number | null;
  bullishProfitProbability?: number;
  bearishProfitProbability?: number;
  submitted?: boolean;
  source?: string;
  message?: string;
  createdAt: string;
}

export interface AgentRun {
  id: string;
  taskId: string;
  status: string;
  trigger: string;
  currentStage: string;
  lineCount: number;
  finalAction: string | null;
  route: string | null;
  code?: string;
  startedAt: string;
  completedAt: string | null;
}

export interface AgentOutputLine {
  id: string;
  taskId: string;
  runId: string;
  sequence: number;
  stage: string;
  kind: string;
  level: string;
  message: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

export interface WorkspaceUser {
  id: string;
  username: string;
  displayName: string;
}

export interface SavedCredential {
  accountLabel: string;
  target?: {
    type?: string;
    url?: string;
    installPath?: string;
    adapterId?: string;
  };
  createdAt?: string;
  updatedAt?: string;
}

export interface Workspace {
  tasks: Task[];
  skills: Skill[];
  providers: Provider[];
  events: EventItem[];
  runs: RunItem[];
  connectors?: ConnectorProfile[];
  orders?: OrderItem[];
  analyses?: Array<Record<string, unknown>>;
  agentRuns?: AgentRun[];
  agentOutput?: AgentOutputLine[];
  credentials?: SavedCredential[];
  health?: { db: string; dbAvailable: boolean; persistentSecret: boolean };
  rag?: { indexedChunks: number; mode: string; vectorProvider: string };
  auth?: { type: "user" | "admin"; user?: WorkspaceUser; username?: string } | null;
}
