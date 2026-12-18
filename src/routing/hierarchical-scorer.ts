/**
 * PAGBR Phase 2-3: Hierarchical Empirical Bayes Scorer & Single Agent Selection
 * Uses 3-level shrinkage (L3_EXACT -> L2_STACK_TASK -> L1_PROVIDER_GLOBAL)
 * with Soft Role Prior and Contextual UCB1 exploration.
 */

import type { Agent } from '../core/types.js';
import { isRoleCompatible } from '../controlplane/role-matrix.js';
import { evaluateHardGates, type HardGateContext } from './hard-gates.js';
import type {
  AgentConfigVersion,
  HierarchicalStatsSnapshot,
  RouterMode,
  RouterPolicyConfig,
  ScoreBreakdown,
  TaskCapabilityProfile
} from './types.js';
import { DEFAULT_ROUTER_POLICY_CONFIG } from './versioning.js';

export function computeSoftRolePrior(agent: Agent, profile: TaskCapabilityProfile): number {
  const exactRole = agent.role === profile.preferredRolePrior;
  const compatRole = isRoleCompatible(agent.role, profile.preferredRolePrior);
  const exactSpec = (agent.specializations || []).includes(
    profile.specialization as Agent['specializations'][number]
  );

  let prior = 0.40; // soft floor — never zero, never hard-blocked by role
  if (exactRole && exactSpec) prior = 0.75;
  else if (compatRole && exactSpec) prior = 0.68;
  else if (exactRole || compatRole) prior = 0.58;
  else if (exactSpec) prior = 0.52;

  // Optional soft provider bias (does NOT short-circuit selection).
  // Role-split: PAMC_BRAIN_PROVIDER (plan/review/Push+MR = Grok Build / provider cursor)
  // + PAMC_CODE_PROVIDER (code/QA = Codex), fallback PAMC_PREFERRED_PROVIDER.
  // Optional PAMC_PREFERRED_PROVIDER_UNTIL=YYYY-MM-DD.
  return applyOptionalProviderSoftBias(agent, prior, profile.taskKind);
}

/** Plan / review / Push+MR (DELIVERY) → brain bay (Grok Build). */
const BRAIN_TASK_KINDS = new Set(['PLAN_ARCH', 'CODE_REVIEW', 'DELIVERY']);
/** Implementation / QA / DB → code bay (Codex). */
const CODE_TASK_KINDS = new Set(['CODE_EDIT', 'TEST_VERIFY', 'DB_INSPECT']);

function preferredProviderForTaskKind(taskKind?: string): string {
  const brain = String(process.env.PAMC_BRAIN_PROVIDER || '')
    .trim()
    .toLowerCase();
  const code = String(process.env.PAMC_CODE_PROVIDER || '')
    .trim()
    .toLowerCase();
  const legacy = String(process.env.PAMC_PREFERRED_PROVIDER || '')
    .trim()
    .toLowerCase();

  const kind = String(taskKind || '').toUpperCase();
  if (brain && BRAIN_TASK_KINDS.has(kind)) return brain;
  if (code && CODE_TASK_KINDS.has(kind)) return code;
  // No task kind (unit tests / legacy call) → prefer explicit split defaults then legacy
  if (!kind) return code || brain || legacy;
  return legacy;
}

/** Mild prior nudge only — quality/UCB/latency/cost still dominate. Auto-expires via UNTIL. */
export function applyOptionalProviderSoftBias(
  agent: Agent,
  softPrior: number,
  taskKind?: string
): number {
  const pref = preferredProviderForTaskKind(taskKind);
  if (!pref) return softPrior;

  const untilRaw = String(process.env.PAMC_PREFERRED_PROVIDER_UNTIL || '').trim();
  if (untilRaw) {
    const untilMs = Date.parse(untilRaw.includes('T') ? untilRaw : `${untilRaw}T23:59:59`);
    if (Number.isFinite(untilMs) && Date.now() > untilMs) return softPrior;
  }

  if (String(agent.provider || '').toLowerCase() !== pref) return softPrior;

  const boost = Number(process.env.PAMC_PREFERRED_PROVIDER_SOFT_BOOST || 0.06);
  const delta = Number.isFinite(boost) ? Math.max(0, Math.min(0.12, boost)) : 0.06;
  return Math.min(0.82, softPrior + delta);
}

export function computeHierarchicalPosterior(
  stats: HierarchicalStatsSnapshot,
  softPrior: number
): { qMean: number; nEff: number; globalN: number } {
  const m0 = 4.0;
  const m1 = 4.0;
  const m2 = 6.0;

  const alpha0 = softPrior * m0;
  const beta0 = (1 - softPrior) * m0;

  const g = stats.providerGlobal;
  const gAlpha = g ? g.alpha - 2.0 : 0; // subtract default neutral seed
  const gBeta = g ? g.beta - 1.0 : 0;
  const gN = g ? g.sampleCount : 0;
  const q1 = (alpha0 + Math.max(0, gAlpha)) / Math.max(1e-6, alpha0 + beta0 + Math.max(0, gAlpha) + Math.max(0, gBeta));

  const l2 = stats.roleSpec;
  const l2Alpha = l2 ? Math.max(0, l2.alpha - 2.0) : 0;
  const l2Beta = l2 ? Math.max(0, l2.beta - 1.0) : 0;
  const l2N = l2 ? l2.sampleCount : 0;
  const a2Eff = m1 * q1 + l2Alpha;
  const b2Eff = m1 * (1 - q1) + l2Beta;
  const q2 = a2Eff / Math.max(1e-6, a2Eff + b2Eff);

  const l3 = stats.exact;
  const l3Alpha = l3 ? Math.max(0, l3.alpha - 2.0) : 0;
  const l3Beta = l3 ? Math.max(0, l3.beta - 1.0) : 0;
  const l3N = l3 ? l3.sampleCount : 0;
  const a3Eff = m2 * q2 + l3Alpha;
  const b3Eff = m2 * (1 - q2) + l3Beta;
  const q3 = a3Eff / Math.max(1e-6, a3Eff + b3Eff);

  const nEff = l3N + 0.5 * l2N + 0.25 * gN;
  return { qMean: q3, nEff, globalN: gN };
}

export interface SingleSelectionResult {
  selected: Agent | null;
  propensity: number;
  ranked: ScoreBreakdown[];
  hardGateFiltered: Array<{ agentId: string; reasons: string[] }>;
}

export function selectSingleAgent(params: {
  profile: TaskCapabilityProfile;
  candidates: Agent[];
  statsByAgent: Map<string, { config: AgentConfigVersion; stats: HierarchicalStatsSnapshot }>;
  policy?: RouterPolicyConfig;
  mode?: RouterMode;
  baselineAgentId?: string | null;
  gateCtx?: HardGateContext;
  rng?: () => number;
}): SingleSelectionResult {
  const policy = params.policy || DEFAULT_ROUTER_POLICY_CONFIG;
  const mode = params.mode || 'ACTIVE';
  const rng = params.rng || Math.random;

  const eligible: Agent[] = [];
  const hardGateFiltered: Array<{ agentId: string; reasons: string[] }> = [];

  for (const agent of params.candidates) {
    const gate = evaluateHardGates(agent, params.profile, params.gateCtx);
    if (gate.eligible) {
      eligible.push(agent);
    } else {
      hardGateFiltered.push({ agentId: agent.id, reasons: gate.rejectionReasons });
    }
  }

  if (eligible.length === 0) {
    return { selected: null, propensity: 1.0, ranked: [], hardGateFiltered };
  }

  const isHighRisk =
    params.profile.riskLevel === 'HIGH' ||
    params.profile.riskLevel === 'CRITICAL' ||
    params.profile.riskLevel === 'EXTREME';
  const cExplore = isHighRisk ? policy.highRiskExplorationConstant : policy.explorationConstant;

  const pre = eligible.map((agent) => {
    const entry = params.statsByAgent.get(agent.id);
    const softPrior = computeSoftRolePrior(agent, params.profile);
    const stats: HierarchicalStatsSnapshot = entry?.stats || {
      exact: null,
      roleSpec: null,
      providerGlobal: null
    };
    const fp = entry?.config.configFingerprint || 'unregistered';
    const post = computeHierarchicalPosterior(stats, softPrior);
    const ewmaLat = stats.exact?.ewmaLatencyMs || stats.roleSpec?.ewmaLatencyMs || stats.providerGlobal?.ewmaLatencyMs || 0;
    const ewmaCost = stats.exact?.ewmaCostUsd || stats.roleSpec?.ewmaCostUsd || stats.providerGlobal?.ewmaCostUsd || 0;
    return { agent, fp, softPrior, post, ewmaLat, ewmaCost };
  });

  const totalBucketN = pre.reduce((acc, item) => acc + item.post.nEff, 0);
  const baseCostWeight = policy.costPenaltyWeight ?? 0.05;
  const effectiveCostWeight = isHighRisk ? Math.min(0.01, baseCostWeight) : baseCostWeight;

  const ranked: ScoreBreakdown[] = pre.map(({ agent, fp, softPrior, post, ewmaLat, ewmaCost }) => {
    const exploreBonus =
      isHighRisk && post.globalN < 3
        ? 0
        : cExplore * Math.sqrt(Math.log(Math.max(2, totalBucketN)) / (post.nEff + 1));

    const latencyPenalty = ewmaLat > 0 ? Math.min(1, ewmaLat / 180_000) : 0;
    const costPenalty = ewmaCost > 0 ? Math.min(1, ewmaCost / 0.25) : 0;
    const busyPenalty = agent.status === 'BUSY' ? policy.busyPenalty : 0;

    const finalUtility = Number(
      (
        policy.qualityWeight * post.qMean +
        policy.priorWeight * softPrior +
        exploreBonus -
        policy.latencyPenaltyWeight * latencyPenalty -
        effectiveCostWeight * costPenalty -
        busyPenalty
      ).toFixed(6)
    );

    return {
      agentId: agent.id,
      configFingerprint: fp,
      softRolePrior: softPrior,
      posteriorMeanQ: Number(post.qMean.toFixed(6)),
      ucbExplorationBonus: Number(exploreBonus.toFixed(6)),
      latencyPenalty: Number(latencyPenalty.toFixed(6)),
      costPenalty: Number(costPenalty.toFixed(6)),
      busyPenalty,
      finalUtility,
      effectiveSampleSize: Number(post.nEff.toFixed(3))
    };
  });

  ranked.sort((a, b) => b.finalUtility - a.finalUtility);

  let chosenIdx = 0;
  let propensity = 1.0;

  // BASELINE & SHADOW: execute ONLY baseline agent (when eligible) while keeping PAGBR's ranked scores for counterfactual logging.
  // Never silently fall back to PAGBR winner if baselineAgentId is null or ineligible.
  if (mode === 'BASELINE' || mode === 'SHADOW') {
    const baseIdx = params.baselineAgentId
      ? ranked.findIndex((r) => r.agentId === params.baselineAgentId)
      : -1;
    const chosenAgent =
      baseIdx >= 0 ? eligible.find((a) => a.id === ranked[baseIdx].agentId) || null : null;
    return {
      selected: chosenAgent,
      propensity: 1.0,
      ranked,
      hardGateFiltered
    };
  }

  if (mode === 'CANARY' && eligible.length > 1 && !isHighRisk && policy.canaryRate > 0) {
    const eps = Math.min(0.5, Math.max(0.01, policy.canaryRate));
    if (rng() < eps) {
      chosenIdx = Math.min(ranked.length - 1, Math.floor(rng() * ranked.length));
      propensity = eps / ranked.length + (chosenIdx === 0 ? 1 - eps : 0);
    } else {
      chosenIdx = 0;
      propensity = 1 - eps + eps / ranked.length;
    }
  }

  const chosenAgent = eligible.find((a) => a.id === ranked[chosenIdx].agentId) || eligible[0];
  return {
    selected: chosenAgent,
    propensity: Number(propensity.toFixed(6)),
    ranked,
    hardGateFiltered
  };
}
