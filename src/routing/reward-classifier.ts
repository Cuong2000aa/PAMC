/**
 * PAGBR Phase 1: Reward Classifier
 * Decouples Quality, Risk, Policy Compliance, and Infrastructure Failure.
 * UNKNOWN, BLOCKED, CANCELLED, WAITING_FOR_HUMAN, and Infra/Quota failures
 * NEVER penalize agent capability scores.
 */

import type { TaskStatus } from '../core/types.js';
import type { VerificationReport } from '../quality/verification-engine.js';
import type { ReviewAssessment } from '../review/review-engine.js';
import type { InfraFailureKind, TaskRewardBreakdown } from './types.js';

export function classifyTaskOutcome(input: {
  taskId: string;
  agentId: string;
  configFingerprint: string;
  terminalStatus: TaskStatus | string;
  verification?: Pick<VerificationReport, 'overallStatus'>;
  review?: Pick<ReviewAssessment, 'verdict' | 'riskScore' | 'reasons'>;
  infraFailure?: InfraFailureKind;
  durationMs?: number;
  medianDurationMs?: number;
}): TaskRewardBreakdown {
  const infraFailure: InfraFailureKind = input.infraFailure || 'NONE';
  const status = String(input.terminalStatus || '').toUpperCase();

  if (status === 'WAITING_FOR_HUMAN') {
    return {
      taskId: input.taskId,
      agentId: input.agentId,
      configFingerprint: input.configFingerprint,
      shouldUpdateCapability: false,
      outcomeState: 'PENDING_HUMAN',
      qualityScore: null,
      riskScore: input.review ? input.review.riskScore / 100 : null,
      policyCompliant: true,
      infraFailure,
      finalReward: null
    };
  }

  if (
    infraFailure !== 'NONE' ||
    status === 'BLOCKED' ||
    status === 'CANCELLED' ||
    input.verification?.overallStatus === 'UNKNOWN'
  ) {
    return {
      taskId: input.taskId,
      agentId: input.agentId,
      configFingerprint: input.configFingerprint,
      shouldUpdateCapability: false,
      outcomeState: 'EXCLUDED',
      qualityScore: null,
      riskScore: input.review ? input.review.riskScore / 100 : null,
      policyCompliant: true,
      infraFailure,
      finalReward: null
    };
  }

  const policyCompliant = !(input.review?.reasons || []).some((r) =>
    /scope violation|strict scope|secret|hard rule/i.test(r)
  );

  const verifiedPass =
    input.verification?.overallStatus === 'PASS'
      ? 1.0
      : input.verification?.overallStatus === 'FAIL'
        ? 0.0
        : status === 'DONE' || status === 'APPROVED' || status === 'DELIVERED'
          ? 1.0
          : 0.0;

  const riskNorm = input.review ? Math.max(0, Math.min(1, input.review.riskScore / 100)) : 0.1;
  const reviewPass =
    input.review?.verdict === 'APPROVED'
      ? 1.0 - riskNorm * 0.25
      : input.review?.verdict === 'REJECTED'
        ? 0.0
        : verifiedPass;

  const duration = Math.max(1000, input.durationMs ?? 30_000);
  const median = input.medianDurationMs ?? 30_000;
  const speedFactor = median > 0 ? Math.max(0, Math.min(1, median / duration)) : 0.7;

  if (!policyCompliant || verifiedPass === 0) {
    return {
      taskId: input.taskId,
      agentId: input.agentId,
      configFingerprint: input.configFingerprint,
      shouldUpdateCapability: true,
      outcomeState: 'FINALIZED',
      qualityScore: 0,
      riskScore: riskNorm,
      policyCompliant,
      infraFailure: 'NONE',
      finalReward: 0
    };
  }

  const finalReward = Number((0.55 * verifiedPass + 0.35 * reviewPass + 0.10 * speedFactor).toFixed(4));
  return {
    taskId: input.taskId,
    agentId: input.agentId,
    configFingerprint: input.configFingerprint,
    shouldUpdateCapability: true,
    outcomeState: 'FINALIZED',
    qualityScore: verifiedPass,
    riskScore: riskNorm,
    policyCompliant: true,
    infraFailure: 'NONE',
    finalReward
  };
}
