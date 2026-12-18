/**
 * PAGBR Phase 4: Multi-Agent Team Selection
 * Supports PARALLEL_INDEPENDENT, INDEPENDENT_REVIEW (never self-review),
 * HIGH_RISK_CONSENSUS (2/3 threshold), and SINGLE fallback.
 */

import type { Agent } from '../core/types.js';
import type { HardGateContext } from './hard-gates.js';
import { selectSingleAgent } from './hierarchical-scorer.js';
import type {
  AgentConfigVersion,
  HierarchicalStatsSnapshot,
  ParallelConstraintChecks,
  RouterMode,
  RouterPolicyConfig,
  TaskCapabilityProfile,
  TeamSelectionPlan
} from './types.js';

export function areFileScopesDisjoint(profiles: TaskCapabilityProfile[]): boolean {
  const seen = new Set<string>();
  for (const p of profiles) {
    if (!p.filesAffected || p.filesAffected.length === 0) return false;
    for (const raw of p.filesAffected) {
      const norm = raw.trim().replace(/\/+$/, '');
      if (!norm) continue;
      for (const existing of seen) {
        if (norm === existing || norm.startsWith(`${existing}/`) || existing.startsWith(`${norm}/`)) {
          return false;
        }
      }
    }
    for (const raw of p.filesAffected) {
      const norm = raw.trim().replace(/\/+$/, '');
      if (norm) seen.add(norm);
    }
  }
  return seen.size > 0;
}

export function selectAgentTeam(params: {
  readyProfiles: TaskCapabilityProfile[];
  candidates: Agent[];
  statsByAgent: Map<string, { config: AgentConfigVersion; stats: HierarchicalStatsSnapshot }>;
  policy?: RouterPolicyConfig;
  mode?: RouterMode;
  gateCtx?: HardGateContext;
  authorAgentId?: string | null;
  enableConsensusEnsemble?: boolean;
  parallelChecks?: ParallelConstraintChecks;
}): TeamSelectionPlan {
  const { readyProfiles, candidates, statsByAgent, policy, mode, gateCtx } = params;
  if (readyProfiles.length === 0) {
    throw new Error('selectAgentTeam requires at least one ready task profile');
  }

  // Case 1: Multiple READY tasks with disjoint file scopes & explicitly satisfied parallel constraints (fail-closed)
  const checks = params.parallelChecks;
  const allParallelSafe =
    readyProfiles.length > 1 &&
    areFileScopesDisjoint(readyProfiles) &&
    Boolean(
      checks &&
        checks.dependencyReady &&
        checks.quotaOk &&
        checks.concurrencyOk &&
        checks.fileLeaseOk &&
        checks.resourceOk
    );

  if (allParallelSafe && candidates.length >= 2) {
    const assignments: Array<{ taskId: string; agentId: string }> = [];
    const usedAgents = new Set<string>();

    for (const profile of readyProfiles) {
      const unused = candidates.filter((a) => !usedAgents.has(a.id));
      const pool = unused.length > 0 ? unused : candidates;
      const res = selectSingleAgent({ profile, candidates: pool, statsByAgent, policy, mode, gateCtx });
      if (res.selected) {
        assignments.push({ taskId: profile.taskId, agentId: res.selected.id });
        usedAgents.add(res.selected.id);
      }
    }

    if (assignments.length >= 2) {
      return {
        strategy: 'PARALLEL_INDEPENDENT',
        selectedAgentIds: [...new Set(assignments.map((a) => a.agentId))],
        assignments,
        propensity: 1.0,
        maxParallelism: assignments.length,
        requiresFanInBarrier: true,
        rationale: 'Disjoint filesAffected and satisfied parallel constraints — superstep fan-out + FanIn barrier'
      };
    }
  }

  const primaryProfile = readyProfiles[0];

  // Case 2: Independent Review — MUST NEVER assign authorAgentId as reviewer
  if (primaryProfile.taskKind === 'CODE_REVIEW' && params.authorAgentId) {
    const nonAuthorCandidates = candidates.filter((a) => a.id !== params.authorAgentId);
    const revRes = selectSingleAgent({
      profile: primaryProfile,
      candidates: nonAuthorCandidates,
      statsByAgent,
      policy,
      mode,
      gateCtx
    });

    if (!revRes.selected) {
      return {
        strategy: 'INDEPENDENT_REVIEW',
        selectedAgentIds: [],
        assignments: [],
        propensity: 1.0,
        maxParallelism: 0,
        requiresFanInBarrier: false,
        rationale: 'BLOCKED/WAITING_FOR_HUMAN: No eligible non-author independent reviewer available'
      };
    }

    return {
      strategy: 'INDEPENDENT_REVIEW',
      selectedAgentIds: [revRes.selected.id],
      assignments: [{ taskId: primaryProfile.taskId, agentId: revRes.selected.id }],
      propensity: revRes.propensity,
      maxParallelism: 1,
      requiresFanInBarrier: false,
      rationale: `Independent reviewer ${revRes.selected.id} selected (author ${params.authorAgentId} excluded)`
    };
  }

  // Case 3: Optional Consensus Ensemble (DyLAN 2/3 threshold)
  if (params.enableConsensusEnsemble && candidates.length >= 3) {
    const single = selectSingleAgent({
      profile: primaryProfile,
      candidates,
      statsByAgent,
      policy,
      mode: 'ACTIVE',
      gateCtx
    });
    const topIds = single.ranked.slice(0, 3).map((r) => r.agentId);
    if (topIds.length >= 3) {
      return {
        strategy: 'HIGH_RISK_CONSENSUS',
        selectedAgentIds: topIds,
        assignments: topIds.map((agentId) => ({ taskId: primaryProfile.taskId, agentId })),
        propensity: 1.0,
        maxParallelism: topIds.length,
        requiresFanInBarrier: true,
        consensusThreshold: Math.floor((2 * topIds.length) / 3) + 1,
        rationale: 'Consensus ensemble with 2/3 early-stopping threshold'
      };
    }
  }

  // Case 4: Standard Single Agent Selection
  const single = selectSingleAgent({
    profile: primaryProfile,
    candidates,
    statsByAgent,
    policy,
    mode,
    gateCtx
  });

  return {
    strategy: 'SINGLE',
    selectedAgentIds: single.selected ? [single.selected.id] : [],
    assignments: single.selected ? [{ taskId: primaryProfile.taskId, agentId: single.selected.id }] : [],
    propensity: single.propensity,
    maxParallelism: single.selected ? 1 : 0,
    requiresFanInBarrier: false,
    rationale: single.selected
      ? `Selected ${single.selected.id} (propensity=${single.propensity})`
      : 'No eligible agent passed HardGates'
  };
}
