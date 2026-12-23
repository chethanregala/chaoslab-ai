import { ceilings, completionAllowance, model, pipelineMs } from '../budget.ts';
import { decisions, protocolVersion, stages, type Mode, type Stage, type Verdict } from '../contracts.ts';

export const dashboardDefaults = {
  host: '127.0.0.1',
  port: 4173,
  fastRefreshMs: 1000,
  slowRefreshMs: 15000,
  accentHex: '#88D7DE',
  accentFallbackHex: '#8CD8DE',
} as const;

export const authoritativeConfig = {
  model,
  protocolVersion,
  pipelineMs,
  completionAllowance,
  ceilings,
  stages,
  decisions,
} as const;

export type AgentVisualState = 'pending' | 'active' | 'completed' | 'blocked' | 'interrupted' | 'unknown';
export type ActivePhase =
  | 'idle'
  | 'decision-requested'
  | 'decision-validated'
  | 'capability-executing'
  | 'capability-completed'
  | 'ack-requested'
  | 'completed'
  | 'blocked'
  | 'interrupted'
  | 'unknown';

export type JobState =
  | 'SCHEDULED'
  | 'WAITING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'DEFERRED'
  | 'SKIPPED'
  | 'BLOCKED'
  | 'INTERRUPTED'
  | 'CANCELLED';

export interface SanitizedDiagnostic {
  stage: string;
  phase: 'decision' | 'ack' | 'unknown';
  category: string;
  representation: string;
  length?: number;
  runId?: string;
  requestId?: string;
  at?: number;
  redacted?: boolean;
}

export interface StageEvidenceStatus {
  stage: Stage;
  state: AgentVisualState;
  phase: ActivePhase;
  decisionRequested: boolean;
  decisionValidated: boolean;
  capabilityIntent: boolean;
  capabilityCompleted: boolean;
  capabilityReceipt: boolean;
  ackRequested: boolean;
  ackValidated: boolean;
  stageReceiptSealed: boolean;
  decisionRunId: string | null;
  ackRunId: string | null;
  decisionDigest: string | null;
  ackDigest: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface MilestoneEvent {
  id: string;
  stage: Stage | 'Pipeline';
  label: string;
  completed: boolean;
  status: 'completed' | 'active' | 'blocked' | 'pending';
  at: string | null;
  source: string;
}

export interface DefectEvidenceView {
  available: boolean;
  integrityValid: boolean;
  seed: number | null;
  path: string | null;
  shrinks: number | null;
  runs: number | null;
  input: [number, number] | null;
  expected: number | null;
  actual: number | null;
  replays: number[] | null;
  baselineHash: string | null;
  testsHash: string | null;
  regressionHash: string | null;
  regressionVerifiedRed: boolean;
}

export interface RepairEvidenceView {
  available: boolean;
  integrityValid: boolean;
  intentPresent: boolean;
  receiptPresent: boolean;
  worker: 'offline fixture' | 'Tirion' | null;
  durationMs: number | null;
  beforeHash: string | null;
  afterHash: string | null;
  patchHash: string | null;
  patchText: string | null;
  scopeVerified: boolean | null;
  protectedFilesVerified: boolean | null;
}

export interface GuardianEvidenceView {
  status: 'not-started' | 'in-progress' | 'verified' | 'rejected' | 'blocked' | 'missing-evidence';
  integrityValid: boolean;
  verdict: Verdict | null;
  checks: string[];
  seeds: number[];
  propertyCases: number | null;
  compilationPassed: boolean | null;
  conventionalTestsPassed: boolean | null;
  regressionPassed: boolean | null;
  scopePassed: boolean | null;
  protectedFilesPassed: boolean | null;
}

export interface RunSummary {
  run: string;
  scheduleId: string | null;
  jobIndex: number | null;
  mode: Mode | 'UNKNOWN';
  protocolVersion: string;
  supported: boolean;
  verdict: Verdict | 'RUNNING' | 'UNKNOWN';
  completed: Stage[];
  activeStage: Stage | null;
  activePhase: ActivePhase;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  sortOrderMs: number;
  requests: number | null;
  tokens: number | null;
  repairCount: number;
  propertyCases: number | null;
  integrityValid: boolean;
  hasBlockedStage: boolean;
}

export interface RunDetail extends RunSummary {
  sourceHash: string | null;
  testsHash: string | null;
  stages: StageEvidenceStatus[];
  milestones: MilestoneEvent[];
  defect: DefectEvidenceView;
  repair: RepairEvidenceView;
  guardian: GuardianEvidenceView;
  diagnostic: SanitizedDiagnostic | null;
  providerFailures: string[];
}

export interface NightSlotView {
  index: number;
  due: number;
  started: number | null;
  finished: number | null;
  state: JobState;
  run: string | null;
  verdict: Verdict | null;
  attempts: number;
  recoveries: number;
  repairIntents: number;
  deferred: boolean;
  failure: string | null;
  requests: number | null;
  tokens: number | null;
  propertyCases: number | null;
}

export interface NightScheduleView {
  id: string;
  mode: Mode | 'UNKNOWN';
  state: JobState | 'UNKNOWN';
  start: number;
  plannedEnd: number;
  finished: number | null;
  plannedMs: number;
  elapsedMs: number;
  remainingMs: number;
  intervalMs: number;
  count: number;
  restarts: number;
  currentPipeline: string | null;
  activeStage: Stage | null;
  integrityValid: boolean;
  reportAvailable: boolean;
  activity: {
    scheduled: number;
    started: number;
    completed: number;
    pending: number;
    deferred: number;
    skipped: number;
    blocked: number;
    cancelled: number;
    interrupted: number;
    recovered: number;
  };
  discoveries: number;
  uniqueDefects: number;
  repairReceipts: number;
  providerFailures: string[];
  blockers: string[];
  action: string | null;
  slots: NightSlotView[];
}

export interface MorningReportView {
  nightId: string;
  available: boolean;
  integrityValid: boolean;
  jsonReport: Record<string, unknown> | null;
  markdownText: string | null;
  error: string | null;
}

export interface ResourceMonitorView {
  available: boolean;
  source: string;
  model: string;
  ceilings: typeof ceilings;
  admission: 'READY' | 'DEFERRED' | 'BLOCKED' | 'UNAVAILABLE';
  rollingMinute: { requests: number; tokens: number };
  rollingHour: { requests: number; tokens: number };
  rollingDay: { requests: number; tokens: number; remainingRequests: number };
  lifetime: {
    accountedRequests: number;
    successfulRequests: number;
    successfulTokens: number;
    settledFailures: number;
    settledFailureTokens: number;
    effectiveTokens: number;
    outstandingReservations: number;
    unresolvedRequests: number;
    reservedTokens: number;
    settlements: number;
    accountingEvents: number;
    protocolEvents: number;
    providerFailures: number;
  };
  historicalProviderQuota: {
    observedAt: string | null;
    requestsLeft: number | null;
    tokensLeft: number | null;
    tokenLimit: number | null;
    note: string;
  };
}

export interface SystemHealthView {
  evidenceRootConfigured: boolean;
  evidenceRootLabel: string;
  evidenceReadable: boolean;
  ledgerReadable: boolean;
  ledgerIntegrity: 'ok' | 'error' | 'unavailable';
  accountFence: { uncertain: number; reserved: number } | null;
  schedulerState: string;
  activeNightId: string | null;
  lockFilesPresent: { ownerLock: boolean; liveLock: boolean };
  stale: boolean;
  lastSuccessfulUpdate: string | null;
  readError: string | null;
  knownBlockers: string[];
}

export interface DashboardSnapshot {
  version: number;
  generatedAt: string;
  lastSuccessfulUpdate: string;
  stale: boolean;
  snapshotHash: string;
  config: typeof authoritativeConfig;
  activeMode: Mode | 'IDLE';
  activeRunId: string | null;
  selectedRun: RunDetail | null;
  selectedNight: NightScheduleView | null;
  runs: RunSummary[];
  nights: NightScheduleView[];
  resources: ResourceMonitorView;
  health: SystemHealthView;
}
