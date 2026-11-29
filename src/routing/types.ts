/**
 * PAGBR Phase 0 Domain Types & Telemetry Contracts
 * Foundation only — does not alter MissionRunner or active dispatch behavior.
 */

export type RouterMode = 'BASELINE' | 'SHADOW' | 'CANARY' | 'ACTIVE';

export type SelectionKind =
  | 'SINGLE'
  | 'PARALLEL_INDEPENDENT'
  | 'INDEPENDENT_REVIEW'
  | 'HIGH_RISK_CONSENSUS';

export type OutcomeState = 'PENDING_HUMAN' | 'FINALIZED' | 'EXCLUDED';

export type HumanDecisionKind =
  | 'APPROVED'
  | 'REJECTED_AGENT_FAULT'
  | 'REJECTED_SPEC_CHANGE';

export type InfraFailureKind =
  | 'NONE'
  | 'QUOTA_EXHAUSTED'
  | 'TIMEOUT_ZOMBIE'
  | 'ADAPTER_CRASH'
  | 'WORKSPACE_LOCK'
  | 'USER_CANCELLED';

export interface RouterPolicyConfig {
  canaryRate: number; // 0..1 (0 in BASELINE/SHADOW)
  explorationConstant: number;
  highRiskExplorationConstant: number;
  ewmaDecay: number;
  qualityWeight: number;
  priorWeight: number;
  latencyPenaltyWeight: number;
  costPenaltyWeight?: number;
  busyPenalty: number;
  enforceIndependentReviewer: boolean;
}

export interface RouterConfigVersion {
  versionId: string;
  routerMode: RouterMode;
  policyVersion: string;
  policy: RouterPolicyConfig;
  isActive: boolean;
  createdBy: string;
  createdAt: number;
}

export interface AgentConfigFingerprintInput {
  agentId: string;
  provider: string;
  providerVersion?: string;
  modelId?: string;
  adapterVersion?: string;
  promptConfigHash: string;
  metadata?: Record<string, unknown>;
}

export interface AgentConfigVersion {
  configFingerprint: string;
  agentId: string;
  provider: string;
  providerVersion: string;
  modelId: string;
  adapterVersion: string;
  promptConfigHash: string;
  metadata: Record<string, unknown>;
  isActive: boolean;
  createdAt: number;
}

export interface ParallelConstraintChecks {
  dependencyReady: boolean;
  quotaOk: boolean;
  concurrencyOk: boolean;
  fileLeaseOk: boolean;
  resourceOk: boolean;
}

export interface RoutingDecisionInput {
  id?: string;
  missionId?: string | null;
  taskId: string;
  routerVersionId?: string | null;
  routingMode: RouterMode;
  selectionKind: SelectionKind;
  bucketKey: string;
  chosenAgentIds: string[];
  baselineAgentId?: string | null;
  authorAgentId?: string | null;
  propensity: number; // must be in (0, 1]
  parallelChecks?: ParallelConstraintChecks;
  hardGateFiltered?: Array<{ agentId: string; reasons: string[] }>;
  candidateScores?: Array<Record<string, unknown>>;
}

export interface RoutingDecisionRecord extends RoutingDecisionInput {
  id: string;
  createdAt: number;
}

export interface TaskOutcomeInput {
  id?: string;
  idempotencyKey: string;
  taskId: string;
  routingDecisionId?: string | null;
  agentId: string;
  configFingerprint: string;
  terminalStatus: string;
  outcomeState?: OutcomeState;
  humanDecision?: HumanDecisionKind | null;
  qualityScore?: number | null;
  riskScore?: number | null;
  policyCompliant?: boolean;
  infraFailureKind?: InfraFailureKind;
  rewardApplied?: boolean;
  rewardValue?: number | null;
  durationMs?: number;
  costUsd?: number;
}

export interface TaskOutcomeRecord {
  id: string;
  idempotencyKey: string;
  taskId: string;
  routingDecisionId: string | null;
  agentId: string;
  configFingerprint: string;
  outcomeState: OutcomeState;
  terminalStatus: string;
  humanDecision: HumanDecisionKind | null;
  qualityScore: number | null;
  riskScore: number | null;
  policyCompliant: boolean;
  infraFailureKind: InfraFailureKind;
  rewardApplied: boolean;
  rewardValue: number | null;
  durationMs: number;
  costUsd: number;
  createdAt: number;
  finalizedAt: number | null;
}

// --- PAGBR Phase 1-4 Types ---

export type TaskKind =
  | 'PLAN_ARCH'
  | 'CODE_EDIT'
  | 'DB_INSPECT'
  | 'TEST_VERIFY'
  | 'CODE_REVIEW'
  | 'DELIVERY';

export type HierarchyLevel = 'L3_EXACT' | 'L2_STACK_TASK' | 'L1_PROVIDER_GLOBAL';

export interface TaskCapabilityProfile {
  taskId: string;
  taskKind: TaskKind;
  specialization: string;
  riskLevel: string;
  complexity: 'SIMPLE' | 'STANDARD';
  /** Soft prior role — never used as a hard gate */
  preferredRolePrior: string;
  requiredCapabilities: string[];
  requiresHighPrivilege: boolean;
  filesAffected: string[];
  bucketKeyL3: string;
  bucketKeyL2: string;
}

export type HardGateRejectionReason =
  | 'OFFLINE_OR_ERROR'
  | 'QUOTA_COOLDOWN'
  | 'MISSING_VERIFIED_CAPABILITY'
  | 'PERMISSION_POLICY_DENIED'
  | 'WORKSPACE_ACCESS_DENIED'
  | 'FILE_LEASE_CONFLICT'
  | 'AGENT_BUSY_AT_CAPACITY';

export interface HardGateResult {
  eligible: boolean;
  rejectionReasons: HardGateRejectionReason[];
}

export interface BucketStatsEntry {
  alpha: number;
  beta: number;
  sampleCount: number;
  ewmaLatencyMs: number;
  ewmaCostUsd: number;
  infraFailCount: number;
  policyViolationCount: number;
}

export interface HierarchicalStatsSnapshot {
  exact: BucketStatsEntry | null;
  roleSpec: BucketStatsEntry | null;
  providerGlobal: BucketStatsEntry | null;
}

export interface ScoreBreakdown {
  agentId: string;
  configFingerprint: string;
  softRolePrior: number;
  posteriorMeanQ: number;
  ucbExplorationBonus: number;
  latencyPenalty: number;
  costPenalty?: number;
  busyPenalty: number;
  finalUtility: number;
  effectiveSampleSize: number;
}

export type TeamStrategy =
  | 'SINGLE'
  | 'PARALLEL_INDEPENDENT'
  | 'INDEPENDENT_REVIEW'
  | 'HIGH_RISK_CONSENSUS';

export interface TeamSelectionPlan {
  strategy: TeamStrategy;
  selectedAgentIds: string[];
  assignments: Array<{ taskId: string; agentId: string }>;
  propensity: number;
  maxParallelism: number;
  requiresFanInBarrier: boolean;
  consensusThreshold?: number;
  rationale: string;
}

export interface TaskRewardBreakdown {
  taskId: string;
  agentId: string;
  configFingerprint: string;
  shouldUpdateCapability: boolean;
  outcomeState: OutcomeState;
  qualityScore: number | null;
  riskScore: number | null;
  policyCompliant: boolean;
  infraFailure: InfraFailureKind;
  finalReward: number | null;
}

export interface WorkflowCheckpointRecord {
  checkpointId: string;
  missionId: string;
  superstepIndex: number;
  graphSignatureHash: string;
  state: Record<string, unknown>;
  createdAt: number;
}

export interface BenchmarkSummary {
  windowDays: number;
  totalDecisions: number;
  byMode: Record<string, { decisions: number; disagreementsWithBaseline: number }>;
  outcomesCount: number;
  verifiedPassRate: number | null;
  policyComplianceRate: number | null;
  infraFailureRate: number | null;
  avgDurationMs: number | null;
}
