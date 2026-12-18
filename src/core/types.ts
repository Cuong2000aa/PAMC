/**
 * PAMC Core Domain Types & Contracts
 * Personal AI Mission Control
 */

export type TaskStatus =
  // Lifecycle progression (Section 6.2)
  | 'DRAFT'
  | 'PLANNED'
  | 'READY'
  | 'QUEUED'
  | 'ASSIGNED'
  | 'DISPATCHING'
  | 'RUNNING'
  | 'VERIFYING'
  | 'REVIEWING'
  | 'WAITING_FOR_HUMAN'
  | 'APPROVED'
  | 'COMMITTING'
  | 'PUSHING'
  | 'DELIVERED'
  // Terminal failure/exception states
  | 'FAILED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'REJECTED'
  // Backwards-compatible legacy aliases
  | 'BACKLOG'
  | 'IN_PROGRESS'
  | 'REVIEW'
  | 'VERIFIED'
  | 'DONE';

export type TaskPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type TaskRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'EXTREME';

export type MissionStatus =
  | 'DRAFT'
  | 'PLANNED'
  | 'RUNNING'
  | 'VERIFYING'
  | 'WAITING_APPROVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

/** How a mission is staffed across the IT-department bot fleet */
export type MissionExecutionMode = 'STANDARD' | 'SOLO_ANTIGRAVITY' | 'CURSOR_DUO';

/** Complexity routing used by the technical planner */
export type MissionComplexity = 'SIMPLE' | 'STANDARD';

/**
 * Shared handoff pack for Anti / Cursor / Claude — avoids re-reading full
 * source and project rules on every phase.
 */
export interface MissionBrief {
  version: number;
  updatedAt: number;
  updatedByAgentId?: string | null;
  repoPath: string;
  stack: string[];
  filesAllowlist: string[];
  rulesFingerprint: string;
  rulesDigest: string;
  architectureNotes: string;
  decisions: string[];
  openQuestions: string[];
  touchedFiles: string[];
  acStatus: Array<{ criterion: string; status: 'PENDING' | 'MET' | 'UNKNOWN' }>;
  lastHandoffSummary: string;
  complexity: MissionComplexity;
  executionMode: MissionExecutionMode;
  /** Snapshot of Project Memory at plan time — keeps Anti/Cursor aligned */
  projectMemoryVersion?: number;
  projectMemoryHash?: string;
  projectMemoryDigest?: string;
}

export interface Mission {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: MissionStatus;
  priority: TaskPriority;
  riskLevel: TaskRiskLevel;
  acceptanceCriteria: string[];
  plannedTaskIds: string[];
  gitBranch?: string | null;
  deliveryUrl?: string | null;
  prNumber?: number | null;
  context?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
}

export type FunctionalRole =
  | 'PRODUCT_ANALYST'
  | 'BUSINESS_ANALYST'
  | 'ARCHITECT'
  | 'PLANNER'
  | 'TECH_LEAD'
  | 'SOFTWARE_ENGINEER'
  | 'BACKEND_DEV'
  | 'FRONTEND_DEV'
  | 'MOBILE_DEV'
  | 'DATABASE_ENG'
  | 'QA_ENG'
  | 'SECURITY_REVIEWER'
  | 'CODE_REVIEWER'
  | 'DEVOPS_ENG'
  | 'DOCS_ENG';

export type TechnicalSpecialization =
  | 'DOTNET'
  | 'FLUTTER'
  | 'REACT'
  | 'NEXTJS'
  | 'NODEJS'
  | 'GO'
  | 'PYTHON'
  | 'SQL'
  | 'ORACLE'
  | 'POSTGRESQL'
  | 'REDIS'
  | 'MONGODB'
  | 'TYPESCRIPT'
  | 'RUST'
  | 'SYSTEMS';

export type AgentProvider = 'cursor' | 'antigravity' | 'claude_code' | 'codex' | 'custom';

export type AgentRuntime = 'mcp' | 'acp' | 'pty' | 'cli' | 'adapter';

export type AgentStatus = 'IDLE' | 'BUSY' | 'OFFLINE' | 'ERROR' | 'UNRESPONSIVE';

export interface Agent {
  id: string;
  name: string;
  provider: AgentProvider;
  runtime: AgentRuntime;
  ideAssociation: 'cursor' | 'antigravity' | 'claude' | 'codex' | 'terminal';
  role: FunctionalRole;
  specializations: TechnicalSpecialization[];
  capabilities: string[];
  status: AgentStatus;
  permissionPolicy: string;
  lastHeartbeat: number;
  currentTaskId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Task {
  id: string;
  projectId: string;
  missionId?: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  riskLevel: TaskRiskLevel;
  requiredRole: FunctionalRole;
  requiredSpecialization: TechnicalSpecialization;
  assignedAgentId?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: number | null;
  dependencies: string[]; // task IDs
  acceptanceCriteria: string[];
  filesAffected: string[];
  scopePolicy?: 'STRICT_ALLOWLIST' | 'OPEN_WORKSPACE';
  gitBranch?: string | null;
  workspacePath?: string | null;
  executionLogs: TaskLogEntry[];
  resolutionSummary?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  tokensUsed?: number;
  /** Primary / API list-price equivalent (USD) */
  costUsd?: number;
  /** Explicit API list-price column (mirrors costUsd for CEO dual reporting) */
  costApiUsd?: number;
  /** Amortized subscription cost for these tokens (USD) */
  costSubscriptionUsd?: number;
  /** JSON TaskCostQuote: usage breakdown + pricingVersion + MEASURED|ESTIMATED */
  usageTelemetry?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskLogEntry {
  timestamp: number;
  source: 'SYSTEM' | 'AGENT' | 'HUMAN' | 'USER' | 'QUALITY_GATE';
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  message: string;
  metadata?: Record<string, unknown>;
}

export interface ProjectQualityPolicy {
  requireLintPass: boolean;
  requireTypecheckPass: boolean;
  requireUnitTestPass: boolean;
  requireSecretScanPass: boolean;
  requireDiffInspectionPass: boolean;
  requireHumanSignoffOnHighRisk: boolean;
}

export interface ProjectSubModule {
  name: string;
  relativePath: string;
  repoPath: string;
  defaultBranch: string;
  remoteUrl?: string;
  stacks: string[];
  ruleFiles?: string[];
  skillFiles?: string[];
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  description: string;
  repoPath: string;
  defaultBranch: string;
  qualityPolicy: ProjectQualityPolicy;
  subProjects?: ProjectSubModule[];
  /** Cursor-warmed shared source understanding (see src/memory/project-memory.ts) */
  projectMemory?: import('../memory/project-memory.js').ProjectMemory | null;
  createdAt: number;
  updatedAt: number;
}

export type QualityCheckType =
  | 'BUILD'
  | 'UNIT_TEST'
  | 'ACCEPTANCE_TEST'
  | 'INTEGRATION_TEST'
  | 'E2E_TEST'
  | 'LINT'
  | 'TYPE_CHECK'
  | 'SECURITY_SCAN'
  | 'DIFF_INSPECTION'
  | 'SECRET_DETECTION';

export type QualityCheckStatus = 'PASS' | 'FAIL' | 'UNKNOWN' | 'SKIPPED' | 'NOT_APPLICABLE';

export interface QualityCheckResult {
  id: string;
  taskId: string;
  projectId: string;
  commitSha: string;
  checkType: QualityCheckType;
  criterion?: string;
  status: QualityCheckStatus;
  command?: string;
  exitCode: number;
  outputSummary: string;
  evidencePath?: string;
  executedAt: number;
}

export interface WorkspaceLock {
  filePath: string;
  agentId: string;
  taskId: string;
  projectId: string;
  acquiredAt: number;
  expiresAt: number;
}

export type WorkflowStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface WorkflowStep {
  id: string;
  name: string;
  role: FunctionalRole;
  specialization: TechnicalSpecialization;
  action: 'ANALYZE' | 'DESIGN' | 'IMPLEMENT' | 'TEST' | 'REVIEW' | 'APPROVAL' | 'DELIVERY';
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'SKIPPED';
  taskId?: string;
  requiresHumanApproval: boolean;
  output?: Record<string, unknown>;
}

export interface WorkflowInstance {
  id: string;
  projectId: string;
  name: string;
  status: WorkflowStatus;
  currentStepIndex: number;
  steps: WorkflowStep[];
  context: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface AuditLog {
  id: string;
  actorId: string;
  actorType: 'USER' | 'AGENT' | 'SYSTEM';
  action: string;
  resource: string;
  resourceId: string;
  details: Record<string, unknown>;
  timestamp: number;
}

export interface UserSession {
  userId: string;
  username: string;
  role: 'admin' | 'operator' | 'viewer';
  workspaceId: string;
  token: string;
  expiresAt: number;
}
