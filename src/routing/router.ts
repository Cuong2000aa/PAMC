/**
 * PAGBR Adaptive Router Facade (Phases 1-4)
 * Coordinates CapabilityExtractor, HardGates, HierarchicalScorer, TeamSelector,
 * RewardClassifier, and RoutingTelemetryRepository.
 */

import type { Agent, Task } from '../core/types.js';
import type { VerificationReport } from '../quality/verification-engine.js';
import type { ReviewAssessment } from '../review/review-engine.js';
import { extractTaskCapabilityProfile } from './capability-extractor.js';
import type { HardGateContext } from './hard-gates.js';
import { selectSingleAgent, type SingleSelectionResult } from './hierarchical-scorer.js';
import { classifyTaskOutcome } from './reward-classifier.js';
import { selectAgentTeam } from './team-selector.js';
import { RoutingTelemetryRepository } from './telemetry-repo.js';
import type {
  AgentConfigVersion,
  HierarchicalStatsSnapshot,
  InfraFailureKind,
  ParallelConstraintChecks,
  RouterMode,
  RouterPolicyConfig,
  RoutingDecisionRecord,
  TaskCapabilityProfile,
  TeamSelectionPlan
} from './types.js';
import { loadRolePacks, resolveRolePackIdsForTask } from '../roles/role-packs.js';
import {
  DEFAULT_ROUTER_POLICY_CONFIG,
  DEFAULT_ROUTER_POLICY_VERSION,
  computePromptConfigHash
} from './versioning.js';

export class PagbrRouter {
  private mode: RouterMode;
  private policy: RouterPolicyConfig;

  constructor(
    private telemetryRepo: RoutingTelemetryRepository,
    options?: { mode?: RouterMode; policy?: Partial<RouterPolicyConfig> }
  ) {
    const envMode = (process.env.PAMC_ROUTING_MODE || '').toUpperCase();
    const initialMode: RouterMode =
      options?.mode ||
      (envMode === 'SHADOW' || envMode === 'CANARY' || envMode === 'ACTIVE'
        ? (envMode as RouterMode)
        : 'BASELINE');
    this.mode = initialMode;
    this.policy = { ...DEFAULT_ROUTER_POLICY_CONFIG, ...(options?.policy || {}) };
  }

  getMode(): RouterMode {
    return this.mode;
  }

  getPolicy(): RouterPolicyConfig {
    return { ...this.policy };
  }

  setQuotaCooldown(agentId: string, durationMs: number = 15 * 60_000, reason?: string): void {
    this.telemetryRepo.setQuotaCooldown(agentId, Date.now() + durationMs, reason);
  }

  clearQuotaCooldown(agentId: string): void {
    this.telemetryRepo.clearQuotaCooldown(agentId);
  }

  getActiveQuotaCooldownIds(extraExcludeIds?: Set<string>): Set<string> {
    const active = this.telemetryRepo.getActiveQuotaCooldowns();
    const set = new Set<string>(active.map((a) => a.agentId));
    if (extraExcludeIds) {
      for (const id of extraExcludeIds) set.add(id);
    }
    return set;
  }

  getActiveQuotaCooldownMap(): Map<string, { expiresAt: number; reason: string | null }> {
    const active = this.telemetryRepo.getActiveQuotaCooldowns();
    return new Map(active.map((a) => [a.agentId, { expiresAt: a.expiresAt, reason: a.reason }]));
  }

  getAgentPerformanceSummary(agents: Agent[]) {
    const cooldowns = this.getActiveQuotaCooldownMap();
    return agents.map((a) => {
      const stats = this.telemetryRepo.getAgentGlobalStats(a.id);
      const cd = cooldowns.get(a.id) || null;
      return {
        agentId: a.id,
        nEff: Number(stats.nEff.toFixed(1)),
        meanQ: Number(stats.meanQ.toFixed(3)),
        avgLatencyMs: Math.round(stats.avgLatencyMs),
        cooldownUntil: cd ? cd.expiresAt : null,
        cooldownReason: cd ? cd.reason : null
      };
    });
  }

  setMode(mode: RouterMode, canaryRate?: number, createdBy: string = 'operator'): void {
    this.mode = mode;
    if (typeof canaryRate === 'number' && canaryRate >= 0 && canaryRate <= 1) {
      this.policy = { ...this.policy, canaryRate };
    }
    this.telemetryRepo.registerRouterConfigVersion({
      routerMode: this.mode,
      policyVersion: DEFAULT_ROUTER_POLICY_VERSION,
      policy: this.policy,
      createdBy
    });
  }

  resolveTaskModelTier(task: Task): 'FAST' | 'BALANCED' | 'DEEP' {
    const risk = String(task.riskLevel || 'MEDIUM').toUpperCase();
    const title = task.title || '';
    if (
      risk === 'HIGH' ||
      risk === 'CRITICAL' ||
      risk === 'EXTREME' ||
      task.requiredRole === 'SECURITY_REVIEWER' ||
      task.requiredRole === 'ARCHITECT' ||
      task.requiredRole === 'TECH_LEAD' ||
      /phase 1\b|phase 4|architecture|code review|\breview\b/i.test(title)
    ) {
      return 'DEEP';
    }
    if (risk === 'LOW' && task.priority !== 'CRITICAL' && !/phase 2|implementation/i.test(title)) {
      return 'FAST';
    }
    return 'BALANCED';
  }

  /**
   * Map PAMC FAST/BALANCED/DEEP → real provider model ids.
   * Never return `tier:deep` etc. — Cursor CLI rejects those pseudo-ids.
   */
  resolveProviderModelForTier(
    provider: string,
    modelTier: 'FAST' | 'BALANCED' | 'DEEP'
  ): string {
    const providerKey = String(provider || 'agent').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const envTierModel = process.env[`PAMC_MODEL_${providerKey}_${modelTier}`]?.trim();
    if (envTierModel && !/^tier:/i.test(envTierModel)) return envTierModel;

    if (provider === 'cursor') {
      // Force Composer (Cursor Models pool). Bare `auto` currently routes to
      // API/Other Models and hits Spend Limit even when Composer still works.
      // Verified: `cursor agent --model composer-2.5` succeeds; `--model` omitted fails.
      return 'composer-2.5';
    }
    if (provider === 'antigravity') {
      if (modelTier === 'FAST') return 'flash';
      if (modelTier === 'DEEP') return 'claude-opus-4.6-thinking';
      return 'default';
    }
    return 'default';
  }

  resolveRecommendedModel(agent: Agent, task: Task): { modelTier: 'FAST' | 'BALANCED' | 'DEEP'; modelId: string } {
    const modelTier = this.resolveTaskModelTier(task);
    const rawExplicit =
      typeof (task as any).context?.model === 'string' &&
      (task as any).context.model.trim() &&
      (task as any).context.model.trim() !== 'auto'
        ? String((task as any).context.model).trim()
        : null;
    // Ignore stale pseudo ids saved as "tier:deep"
    const explicitTaskModel =
      rawExplicit && !/^tier:/i.test(rawExplicit) ? rawExplicit : null;
    if (explicitTaskModel) {
      return { modelTier, modelId: explicitTaskModel };
    }
    const metaTiers = (agent as any).metadata?.modelTiers;
    if (metaTiers && typeof metaTiers[modelTier] === 'string' && metaTiers[modelTier].trim()) {
      const metaId = metaTiers[modelTier].trim();
      if (!/^tier:/i.test(metaId)) {
        return { modelTier, modelId: metaId };
      }
    }
    return {
      modelTier,
      modelId: this.resolveProviderModelForTier(agent.provider, modelTier)
    };
  }

  private computeTaskPromptHash(task: Task): string {
    try {
      const ids = resolveRolePackIdsForTask(task);
      const packs = loadRolePacks();
      const contents = ids.map((id) => {
        const p = packs.get(id);
        return p ? `${p.id}:${p.body}` : id;
      });
      return computePromptConfigHash(contents.length > 0 ? contents : ['pamc-role-pack-v2']);
    } catch {
      return computePromptConfigHash(['pamc-role-pack-v2']);
    }
  }

  ensureAgentFingerprints(
    agents: Agent[],
    promptConfigHash?: string,
    modelIdByAgent?: Map<string, string>
  ): Map<string, AgentConfigVersion> {
    const hash = promptConfigHash || computePromptConfigHash(['pamc-role-pack-v2']);
    const map = new Map<string, AgentConfigVersion>();
    for (const agent of agents) {
      const targetModelId = modelIdByAgent?.get(agent.id) || 'default';
      const existing = this.telemetryRepo.getActiveAgentConfigVersion(agent.id);
      const active =
        existing && existing.modelId === targetModelId && existing.promptConfigHash === hash
          ? existing
          : this.telemetryRepo.registerAgentConfigVersion({
              agentId: agent.id,
              provider: agent.provider,
              providerVersion: 'local',
              modelId: targetModelId,
              adapterVersion: '1.1.0',
              promptConfigHash: hash
            });
      map.set(agent.id, active);
    }
    return map;
  }

  evaluateSingle(params: {
    task: Task;
    agents: Agent[];
    baselineAgentId?: string | null;
    gateCtx?: HardGateContext;
    recordTelemetry?: boolean;
  }): {
    profile: TaskCapabilityProfile;
    result: SingleSelectionResult;
    decision?: RoutingDecisionRecord;
    modelTier: 'FAST' | 'BALANCED' | 'DEEP';
    recommendedModelId: string | null;
  } {
    const profile = extractTaskCapabilityProfile(params.task);
    const modelTier = this.resolveTaskModelTier(params.task);
    const modelIdByAgent = new Map<string, string>();
    for (const agent of params.agents) {
      modelIdByAgent.set(agent.id, this.resolveRecommendedModel(agent, params.task).modelId);
    }
    const promptHash = this.computeTaskPromptHash(params.task);
    const configs = this.ensureAgentFingerprints(params.agents, promptHash, modelIdByAgent);
    const statsByAgent = new Map<string, { config: AgentConfigVersion; stats: HierarchicalStatsSnapshot }>();

    for (const agent of params.agents) {
      const cfg = configs.get(agent.id)!;
      const stats = this.telemetryRepo.getHierarchicalStats(
        agent.id,
        cfg.configFingerprint,
        profile.bucketKeyL3,
        profile.bucketKeyL2
      );
      statsByAgent.set(agent.id, { config: cfg, stats });
    }

    const result = selectSingleAgent({
      profile,
      candidates: params.agents,
      statsByAgent,
      policy: this.policy,
      mode: this.mode,
      baselineAgentId: params.baselineAgentId ?? null,
      gateCtx: params.gateCtx
    });

    let decision: RoutingDecisionRecord | undefined;
    if (params.recordTelemetry !== false && result.selected) {
      const activeVer = this.telemetryRepo.getActiveRouterConfigVersion();
      decision = this.telemetryRepo.recordRoutingDecision({
        missionId: params.task.missionId ?? null,
        taskId: params.task.id,
        routerVersionId: activeVer?.versionId ?? null,
        routingMode: this.mode,
        selectionKind: 'SINGLE',
        bucketKey: profile.bucketKeyL3,
        chosenAgentIds: [result.selected.id],
        baselineAgentId: params.baselineAgentId ?? null,
        propensity: result.propensity,
        hardGateFiltered: result.hardGateFiltered,
        candidateScores: result.ranked.map((r) => ({ ...r }))
      });
    }

    const selectedModel = result.selected ? modelIdByAgent.get(result.selected.id) || null : null;
    return {
      profile,
      result,
      decision,
      modelTier,
      recommendedModelId: selectedModel && !selectedModel.startsWith('tier:') ? selectedModel : null
    };
  }

  evaluateTeam(params: {
    readyTasks: Task[];
    agents: Agent[];
    gateCtx?: HardGateContext;
    authorAgentId?: string | null;
    enableConsensusEnsemble?: boolean;
    parallelChecks?: ParallelConstraintChecks;
  }): TeamSelectionPlan {
    const profiles = params.readyTasks.map((t) => extractTaskCapabilityProfile(t));
    const primaryTask = params.readyTasks[0];
    const modelIdByAgent = new Map<string, string>();
    for (const agent of params.agents) {
      modelIdByAgent.set(agent.id, this.resolveRecommendedModel(agent, primaryTask).modelId);
    }
    const promptHash = this.computeTaskPromptHash(primaryTask);
    const configs = this.ensureAgentFingerprints(params.agents, promptHash, modelIdByAgent);
    const statsByAgent = new Map<string, { config: AgentConfigVersion; stats: HierarchicalStatsSnapshot }>();

    for (const agent of params.agents) {
      const cfg = configs.get(agent.id)!;
      const stats = this.telemetryRepo.getHierarchicalStats(
        agent.id,
        cfg.configFingerprint,
        profiles[0].bucketKeyL3,
        profiles[0].bucketKeyL2
      );
      statsByAgent.set(agent.id, { config: cfg, stats });
    }

    return selectAgentTeam({
      readyProfiles: profiles,
      candidates: params.agents,
      statsByAgent,
      policy: this.policy,
      mode: this.mode,
      gateCtx: params.gateCtx,
      authorAgentId: params.authorAgentId,
      enableConsensusEnsemble: params.enableConsensusEnsemble,
      parallelChecks: params.parallelChecks
    });
  }

  recordOutcomeAndLearn(params: {
    task: Task;
    agent: Agent;
    attemptNo: number;
    terminalStatus: string;
    routingDecisionId?: string | null;
    verification?: Pick<VerificationReport, 'overallStatus'>;
    review?: Pick<ReviewAssessment, 'verdict' | 'riskScore' | 'reasons'>;
    infraFailure?: InfraFailureKind;
    durationMs?: number;
    costUsd?: number;
  }) {
    const profile = extractTaskCapabilityProfile(params.task);
    const resolvedModel = this.resolveRecommendedModel(params.agent, params.task).modelId;
    const cfg = this.ensureAgentFingerprints(
      [params.agent],
      undefined,
      new Map([[params.agent.id, resolvedModel]])
    ).get(params.agent.id)!;
    const reward = classifyTaskOutcome({
      taskId: params.task.id,
      agentId: params.agent.id,
      configFingerprint: cfg.configFingerprint,
      terminalStatus: params.terminalStatus,
      verification: params.verification,
      review: params.review,
      infraFailure: params.infraFailure,
      durationMs: params.durationMs
    });

    const idempotencyKey = `${params.task.id}:attempt-${params.attemptNo}:${params.terminalStatus}`;
    const stored = this.telemetryRepo.recordTaskOutcomeIdempotent({
      idempotencyKey,
      taskId: params.task.id,
      routingDecisionId: params.routingDecisionId ?? null,
      agentId: params.agent.id,
      configFingerprint: cfg.configFingerprint,
      terminalStatus: params.terminalStatus,
      outcomeState: reward.outcomeState,
      qualityScore: reward.qualityScore,
      riskScore: reward.riskScore,
      policyCompliant: reward.policyCompliant,
      infraFailureKind: reward.infraFailure,
      rewardApplied: false,
      rewardValue: reward.finalReward,
      durationMs: params.durationMs ?? 0,
      costUsd: params.costUsd ?? 0
    });

    if (stored.inserted && reward.shouldUpdateCapability && reward.finalReward !== null) {
      this.telemetryRepo.applyOutcomeRewardToStats({
        idempotencyKey,
        agentId: params.agent.id,
        configFingerprint: cfg.configFingerprint,
        bucketKeyL3: profile.bucketKeyL3,
        bucketKeyL2: profile.bucketKeyL2,
        rewardValue: reward.finalReward,
        policyCompliant: reward.policyCompliant,
        durationMs: params.durationMs ?? 0,
        costUsd: params.costUsd ?? 0,
        decay: this.policy.ewmaDecay
      });
    } else if (stored.inserted && reward.infraFailure !== 'NONE') {
      this.telemetryRepo.incrementInfraFailCount({
        agentId: params.agent.id,
        configFingerprint: cfg.configFingerprint,
        bucketKeyL3: profile.bucketKeyL3,
        bucketKeyL2: profile.bucketKeyL2
      });
    }

    return { reward, stored };
  }
}
