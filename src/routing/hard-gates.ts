/**
 * PAGBR Phase 1: Hard Gate Filter
 * Role is NEVER a hard restriction; only security, permissions, verified capabilities,
 * quota cooldown, provider health, capacity, and workspace/file-lease constraints are enforced.
 */

import type { Agent } from '../core/types.js';
import type {
  HardGateRejectionReason,
  HardGateResult,
  TaskCapabilityProfile
} from './types.js';

export interface HardGateContext {
  /** Agent IDs currently in quota cooldown (e.g. from QuotaGuard) */
  quotaCooldownAgentIds?: Set<string>;
  /** Verified capabilities map per agent (defaults to agent.capabilities if omitted) */
  verifiedCapabilitiesByAgent?: Map<string, Set<string>>;
  /** Agents denied access to the target workspace */
  deniedWorkspaceAgentIds?: Set<string>;
  /** Agents holding or blocked by conflicting file leases */
  conflictingLeaseAgentIds?: Set<string>;
  /** Allow selecting BUSY agents (with penalty in scorer) */
  allowBusy?: boolean;
  /** Optional heartbeat staleness threshold in ms (0 = disabled) */
  staleHeartbeatMs?: number;
  nowMs?: number;
}

export function evaluateHardGates(
  agent: Agent,
  profile: TaskCapabilityProfile,
  ctx: HardGateContext = {}
): HardGateResult {
  const reasons: HardGateRejectionReason[] = [];
  const now = ctx.nowMs ?? Date.now();

  // 1. Provider health & heartbeat
  if (agent.status === 'OFFLINE' || agent.status === 'ERROR') {
    reasons.push('OFFLINE_OR_ERROR');
  } else if (
    ctx.staleHeartbeatMs &&
    ctx.staleHeartbeatMs > 0 &&
    agent.lastHeartbeat > 0 &&
    now - agent.lastHeartbeat > ctx.staleHeartbeatMs
  ) {
    reasons.push('OFFLINE_OR_ERROR');
  }

  // 2. Quota availability
  if (ctx.quotaCooldownAgentIds?.has(agent.id)) {
    reasons.push('QUOTA_COOLDOWN');
  }

  // 3. Verified capabilities
  if (profile.requiredCapabilities.length > 0) {
    const verifiedSet =
      ctx.verifiedCapabilitiesByAgent?.get(agent.id) ||
      new Set((agent.capabilities || []).map((c) => c.toUpperCase()));
    const missing = profile.requiredCapabilities.some(
      (req) => !verifiedSet.has(req.toUpperCase())
    );
    if (missing) {
      reasons.push('MISSING_VERIFIED_CAPABILITY');
    }
  }

  // 4. Security & permission policy
  const policy = String(agent.permissionPolicy || 'standard').toLowerCase();
  if (profile.requiresHighPrivilege && (policy === 'restricted' || policy === 'readonly')) {
    reasons.push('PERMISSION_POLICY_DENIED');
  }

  // 5. Workspace access & file lease conflicts
  if (ctx.deniedWorkspaceAgentIds?.has(agent.id)) {
    reasons.push('WORKSPACE_ACCESS_DENIED');
  }
  if (ctx.conflictingLeaseAgentIds?.has(agent.id)) {
    reasons.push('FILE_LEASE_CONFLICT');
  }

  // 6. Capacity
  if (!ctx.allowBusy && agent.status === 'BUSY' && agent.currentTaskId && agent.currentTaskId !== profile.taskId) {
    reasons.push('AGENT_BUSY_AT_CAPACITY');
  }

  return {
    eligible: reasons.length === 0,
    rejectionReasons: reasons
  };
}
