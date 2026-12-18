/**
 * PAMC IT Department role matrix (Grok Build brain + Codex hands; Anti/Claude OFFLINE)
 * Maps logical engineering roles onto the physical agent fleet.
 */

import type { Agent, FunctionalRole } from '../core/types.js';

/** Architecture / coordination bay (Grok Build Brain — provider id cursor) */
const ARCHITECTURE_BAY: FunctionalRole[] = [
  'ARCHITECT',
  'PLANNER',
  'TECH_LEAD',
  'PRODUCT_ANALYST',
  'BUSINESS_ANALYST',
  'CODE_REVIEWER',
  'DOCS_ENG'
];

/** Engineering bay (Codex Hands) — implementation + DB + QA */
const ENGINEERING_BAY: FunctionalRole[] = [
  'SOFTWARE_ENGINEER',
  'FRONTEND_DEV',
  'BACKEND_DEV',
  'MOBILE_DEV',
  'DATABASE_ENG',
  'DEVOPS_ENG',
  'QA_ENG',
  'SECURITY_REVIEWER',
  'CODE_REVIEWER'
];

/**
 * Whether an agent's primary role can cover a task's required role
 * in the IT-department (two-bot) staffing model.
 */
export function isRoleCompatible(agentRole: FunctionalRole | string, requiredRole: FunctionalRole | string): boolean {
  if (agentRole === requiredRole) return true;

  if (agentRole === 'ARCHITECT' && ARCHITECTURE_BAY.includes(requiredRole as FunctionalRole)) {
    return true;
  }

  if (agentRole === 'SOFTWARE_ENGINEER' && ENGINEERING_BAY.includes(requiredRole as FunctionalRole)) {
    return true;
  }

  if (
    agentRole === 'QA_ENG' &&
    ['QA_ENG', 'CODE_REVIEWER', 'SECURITY_REVIEWER'].includes(requiredRole)
  ) {
    return true;
  }

  if (
    agentRole === 'TECH_LEAD' &&
    ['TECH_LEAD', 'ARCHITECT', 'PLANNER', 'CODE_REVIEWER'].includes(requiredRole)
  ) {
    return true;
  }

  return false;
}

/**
 * Provider-aware eligibility for the local IT department fleet.
 * Prefer matching bay, then fall back to specialization/capability checks.
 */
export function isAgentEligibleForDepartmentTask(agent: Agent, requiredRole: FunctionalRole, requiredSpecialization?: string): boolean {
  if (agent.status === 'OFFLINE' || agent.status === 'ERROR') {
    return false;
  }

  if (!isRoleCompatible(agent.role, requiredRole)) {
    return false;
  }

  if (!requiredSpecialization) {
    return true;
  }

  // Exact specialization preferred; engineering bay may still take unknown stacks.
  if (agent.specializations.includes(requiredSpecialization as Agent['specializations'][number])) {
    return true;
  }

  if (agent.role === 'SOFTWARE_ENGINEER' || agent.role === 'ARCHITECT') {
    return true;
  }

  if (
    requiredRole === 'DATABASE_ENG' &&
    (agent.capabilities.includes('DATABASE_INSPECTION') || agent.capabilities.includes('DBEAVER_DB_ACCESS'))
  ) {
    return true;
  }

  return false;
}

export const IT_DEPARTMENT_AGENT_IDS = {
  antigravity: 'agent-antigravity',
  cursor: 'agent-cursor',
  cursor1: 'agent-cursor-1',
  cursor2: 'agent-cursor-2',
  claude: 'agent-claude',
  codex: 'agent-codex'
} as const;

/** Agents kept in DB/schema but never shown in Mission Control UI / GET /api/agents */
export const HIDDEN_FLEET_AGENT_IDS = new Set<string>([
  'agent-cursor-1',
  'agent-cursor-2'
]);
