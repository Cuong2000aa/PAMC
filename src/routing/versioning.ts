/**
 * PAGBR Phase 0 Config, Policy & Agent Fingerprint Versioning
 * Pure deterministic hashing using Node built-in crypto (zero external deps).
 */

import { createHash } from 'node:crypto';
import type {
  AgentConfigFingerprintInput,
  RouterMode,
  RouterPolicyConfig
} from './types.js';

export const DEFAULT_ROUTER_POLICY_VERSION = 'pagbr-policy-v2';

export const DEFAULT_ROUTER_POLICY_CONFIG: RouterPolicyConfig = {
  canaryRate: 0,
  explorationConstant: 0.40,
  highRiskExplorationConstant: 0.15,
  ewmaDecay: 0.96,
  qualityWeight: 0.78, // Priority 1: Accuracy
  priorWeight: 0.08, // Priority 2: Low role lock for flexible routing
  latencyPenaltyWeight: 0.18, // Priority 1: Speed
  costPenaltyWeight: 0.05, // Priority 3: Gentle token/cost savings tie-breaker
  busyPenalty: 0.22, // Priority 2: Load balancing across idle agents
  enforceIndependentReviewer: true
};

/** Recursively canonicalize JSON object keys for deterministic hashing. */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

/**
 * Deterministic 16-char version ID for router mode + policy version + policy config.
 */
export function computeRouterConfigVersionId(
  routerMode: RouterMode,
  policyVersion: string,
  policy: RouterPolicyConfig
): string {
  const payload = canonicalStringify({
    routerMode,
    policyVersion: policyVersion.trim(),
    policy
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Deterministic 16-char hash of role packs / prompt templates.
 */
export function computePromptConfigHash(parts: string[]): string {
  const normalized = parts.map((p) => p.trim()).join('\n---\n');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Deterministic 16-char fingerprint for an agent's execution configuration.
 * Isolates capability stats across provider upgrades, model switches, adapter versions, and prompt changes.
 */
export function computeAgentConfigFingerprint(input: AgentConfigFingerprintInput): string {
  const canonical = [
    input.agentId.trim(),
    input.provider.trim().toLowerCase(),
    (input.providerVersion || 'unknown').trim(),
    (input.modelId || 'default').trim(),
    (input.adapterVersion || '1.0.0').trim(),
    input.promptConfigHash.trim()
  ].join('|');

  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
