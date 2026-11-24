/**
 * PAMC Core Domain Types & Contracts
 * Personal AI Mission Control
 */

export type TaskStatus =
  | 'BACKLOG'
  | 'READY'
  | 'ASSIGNED'
  | 'IN_PROGRESS'
  | 'REVIEW'
  | 'VERIFIED'
  | 'DONE'
  | 'BLOCKED'
  | 'FAILED'
  | 'CANCELLED'
  | 'WAITING_FOR_HUMAN';

export type TaskPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type TaskRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';

export type FunctionalRole =
  | 'PRODUCT_ANALYST'
  | 'BUSINESS_ANALYST'
  | 'ARCHITECT'
  | 'PLANNER'
  | 'TECH_LEAD'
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

export type AgentProvider = 'cursor' | 'antigravity' | 'claude_code' | 'custom';

export type AgentRuntime = 'mcp' | 'acp' | 'pty' | 'cli' | 'adapter';

export type AgentStatus = 'IDLE' | 'BUSY' | 'OFFLINE' | 'ERROR' | 'UNRESPONSIVE';

export interface Agent {
  id: string;
  name: string;
  provider: AgentProvider;
  runtime: AgentRuntime;
  ideAssociation: 'cursor' | 'antigravity' | 'claude' | 'terminal';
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
  gitBranch?: string | null;
  workspacePath?: string | null;
  executionLogs: TaskLogEntry[];
  resolutionSummary?: string | null;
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

export interface Project {
  id: string;
  name: string;
  slug: string;
  description: string;
  repoPath: string;
  defaultBranch: string;
  qualityPolicy: ProjectQualityPolicy;
  createdAt: number;
  updatedAt: number;
}

export type QualityCheckType =
  | 'BUILD'
  | 'UNIT_TEST'
  | 'INTEGRATION_TEST'
  | 'E2E_TEST'
  | 'LINT'
  | 'TYPE_CHECK'
  | 'SECURITY_SCAN'
  | 'DIFF_INSPECTION'
  | 'SECRET_DETECTION';

export type QualityCheckStatus = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_APPLICABLE';

export interface QualityCheckResult {
  id: string;
  taskId: string;
  projectId: string;
  commitSha: string;
  checkType: QualityCheckType;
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
