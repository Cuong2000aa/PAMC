/**
 * PAGBR Phase 0 Telemetry & Config Versioning Repository
 * Enforces idempotency, canary propensity bounds, non-self-review, and pending human outcome invariants.
 */

import { randomUUID } from 'node:crypto';
import type { IDatabase } from '../db/database.js';
import type {
  AgentConfigFingerprintInput,
  AgentConfigVersion,
  BenchmarkSummary,
  BucketStatsEntry,
  HierarchicalStatsSnapshot,
  HierarchyLevel,
  HumanDecisionKind,
  OutcomeState,
  ParallelConstraintChecks,
  RouterConfigVersion,
  RouterMode,
  RouterPolicyConfig,
  RoutingDecisionInput,
  RoutingDecisionRecord,
  TaskOutcomeInput,
  TaskOutcomeRecord,
  WorkflowCheckpointRecord
} from './types.js';
import {
  canonicalStringify,
  computeAgentConfigFingerprint,
  computeRouterConfigVersionId
} from './versioning.js';

export class RoutingTelemetryRepository {
  constructor(private db: IDatabase) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_quota_cooldowns (
        agent_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        reason TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  setQuotaCooldown(agentId: string, expiresAt: number, reason?: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_quota_cooldowns (agent_id, expires_at, reason, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           expires_at = excluded.expires_at,
           reason = excluded.reason,
           updated_at = excluded.updated_at;`
      )
      .run(agentId, expiresAt, reason || null, now);
  }

  clearQuotaCooldown(agentId: string): void {
    this.db.prepare('DELETE FROM agent_quota_cooldowns WHERE agent_id = ?;').run(agentId);
  }

  getActiveQuotaCooldowns(nowMs: number = Date.now()): Array<{ agentId: string; expiresAt: number; reason: string | null }> {
    this.db.prepare('DELETE FROM agent_quota_cooldowns WHERE expires_at <= ?;').run(nowMs);
    const rows = this.db
      .prepare('SELECT agent_id, expires_at, reason FROM agent_quota_cooldowns WHERE expires_at > ?;')
      .all(nowMs) as Array<{ agent_id: string; expires_at: number; reason: string | null }>;
    return rows.map((r) => ({
      agentId: String(r.agent_id),
      expiresAt: Number(r.expires_at),
      reason: r.reason ? String(r.reason) : null
    }));
  }

  getAgentGlobalStats(agentId: string): { nEff: number; meanQ: number; avgLatencyMs: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(sample_count), 0) AS n_eff,
                CASE WHEN COALESCE(SUM(alpha + beta), 0) > 0
                  THEN SUM(alpha) / SUM(alpha + beta)
                  ELSE 0.5 END AS mean_q,
                CASE WHEN COUNT(*) > 0
                  THEN AVG(ewma_latency_ms)
                  ELSE 0 END AS avg_latency_ms
         FROM agent_capability_stats
         WHERE agent_id = ?;`
      )
      .get(agentId) as { n_eff: number; mean_q: number; avg_latency_ms: number } | undefined;
    return {
      nEff: Number(row?.n_eff || 0),
      meanQ: Number(row?.mean_q ?? 0.5),
      avgLatencyMs: Number(row?.avg_latency_ms || 0)
    };
  }

  /**
   * Register a router config + policy version and mark it active (idempotent by versionId).
   */
  registerRouterConfigVersion(params: {
    routerMode: RouterMode;
    policyVersion: string;
    policy: RouterPolicyConfig;
    createdBy?: string;
    activate?: boolean;
  }): RouterConfigVersion {
    const versionId = computeRouterConfigVersionId(
      params.routerMode,
      params.policyVersion,
      params.policy
    );
    const now = Date.now();
    const activate = params.activate !== false;

    return this.db.transaction(() => {
      if (activate) {
        this.db.prepare('UPDATE router_config_versions SET is_active = 0 WHERE is_active = 1;').run();
      }
      const existing = this.db
        .prepare('SELECT * FROM router_config_versions WHERE version_id = ?;')
        .get(versionId);

      if (existing) {
        if (activate) {
          this.db
            .prepare('UPDATE router_config_versions SET is_active = 1 WHERE version_id = ?;')
            .run(versionId);
        }
        return this.mapRouterConfigRow({ ...existing, is_active: activate ? 1 : existing.is_active });
      }

      this.db
        .prepare(
          `INSERT INTO router_config_versions
           (version_id, router_mode, policy_version, policy_json, is_active, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?);`
        )
        .run(
          versionId,
          params.routerMode,
          params.policyVersion,
          canonicalStringify(params.policy),
          activate ? 1 : 0,
          params.createdBy || 'system',
          now
        );

      const inserted = this.db
        .prepare('SELECT * FROM router_config_versions WHERE version_id = ?;')
        .get(versionId);
      return this.mapRouterConfigRow(inserted!);
    });
  }

  getActiveRouterConfigVersion(): RouterConfigVersion | undefined {
    const row = this.db
      .prepare('SELECT * FROM router_config_versions WHERE is_active = 1 ORDER BY created_at DESC LIMIT 1;')
      .get();
    return row ? this.mapRouterConfigRow(row) : undefined;
  }

  listRouterConfigVersions(): RouterConfigVersion[] {
    return this.db
      .prepare('SELECT * FROM router_config_versions ORDER BY created_at DESC;')
      .all()
      .map((r) => this.mapRouterConfigRow(r));
  }

  /**
   * Register an agent configuration fingerprint and mark it active for that agent.
   * Preserves historical versions for audit/telemetry isolation.
   */
  registerAgentConfigVersion(
    input: AgentConfigFingerprintInput,
    options?: { activate?: boolean }
  ): AgentConfigVersion {
    const configFingerprint = computeAgentConfigFingerprint(input);
    const now = Date.now();
    const activate = options?.activate !== false;

    return this.db.transaction(() => {
      if (activate) {
        this.db
          .prepare('UPDATE agent_capability_versions SET is_active = 0 WHERE agent_id = ? AND is_active = 1;')
          .run(input.agentId);
      }
      const existing = this.db
        .prepare('SELECT * FROM agent_capability_versions WHERE config_fingerprint = ?;')
        .get(configFingerprint);

      if (existing) {
        if (activate) {
          this.db
            .prepare('UPDATE agent_capability_versions SET is_active = 1 WHERE config_fingerprint = ?;')
            .run(configFingerprint);
        }
        return this.mapAgentConfigRow({ ...existing, is_active: activate ? 1 : existing.is_active });
      }

      this.db
        .prepare(
          `INSERT INTO agent_capability_versions
           (config_fingerprint, agent_id, provider, provider_version, model_id, adapter_version, prompt_config_hash, metadata_json, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        )
        .run(
          configFingerprint,
          input.agentId,
          input.provider.trim().toLowerCase(),
          (input.providerVersion || 'unknown').trim(),
          (input.modelId || 'default').trim(),
          (input.adapterVersion || '1.0.0').trim(),
          input.promptConfigHash.trim(),
          JSON.stringify(input.metadata || {}),
          activate ? 1 : 0,
          now
        );

      const inserted = this.db
        .prepare('SELECT * FROM agent_capability_versions WHERE config_fingerprint = ?;')
        .get(configFingerprint);
      return this.mapAgentConfigRow(inserted!);
    });
  }

  getActiveAgentConfigVersion(agentId: string): AgentConfigVersion | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM agent_capability_versions WHERE agent_id = ? AND is_active = 1 ORDER BY created_at DESC LIMIT 1;'
      )
      .get(agentId);
    return row ? this.mapAgentConfigRow(row) : undefined;
  }

  listAgentConfigVersions(agentId: string): AgentConfigVersion[] {
    return this.db
      .prepare('SELECT * FROM agent_capability_versions WHERE agent_id = ? ORDER BY created_at DESC;')
      .all(agentId)
      .map((r) => this.mapAgentConfigRow(r));
  }

  /**
   * Record routing decision telemetry while enforcing structural invariants:
   * - Propensity must be in (0, 1]
   * - INDEPENDENT_REVIEW must never assign authorAgentId as reviewer
   * - PARALLEL_INDEPENDENT must record parallel constraint checks
   */
  recordRoutingDecision(input: RoutingDecisionInput): RoutingDecisionRecord {
    if (!(input.propensity > 0 && input.propensity <= 1)) {
      throw new Error(`Invalid routing propensity=${input.propensity}; must be in (0, 1]`);
    }
    if (
      input.selectionKind === 'INDEPENDENT_REVIEW' &&
      input.authorAgentId &&
      input.chosenAgentIds.includes(input.authorAgentId)
    ) {
      throw new Error(
        `Invariant violation: authorAgentId (${input.authorAgentId}) cannot act as INDEPENDENT_REVIEW reviewer`
      );
    }
    if (input.selectionKind === 'PARALLEL_INDEPENDENT' && !input.parallelChecks) {
      throw new Error(
        'Invariant violation: PARALLEL_INDEPENDENT decision must include parallelChecks telemetry'
      );
    }

    const id = input.id || randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO routing_decisions
         (id, mission_id, task_id, router_version_id, routing_mode, selection_kind, bucket_key,
          chosen_agent_ids, baseline_agent_id, author_agent_id, propensity, parallel_checks_json,
          hard_gate_filtered, candidate_scores, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
      )
      .run(
        id,
        input.missionId ?? null,
        input.taskId,
        input.routerVersionId ?? null,
        input.routingMode,
        input.selectionKind,
        input.bucketKey,
        JSON.stringify(input.chosenAgentIds),
        input.baselineAgentId ?? null,
        input.authorAgentId ?? null,
        input.propensity,
        JSON.stringify(input.parallelChecks || {}),
        JSON.stringify(input.hardGateFiltered || []),
        JSON.stringify(input.candidateScores || []),
        now
      );

    return {
      ...input,
      id,
      createdAt: now
    };
  }

  listRoutingDecisionsByTask(taskId: string): RoutingDecisionRecord[] {
    return this.db
      .prepare('SELECT * FROM routing_decisions WHERE task_id = ? ORDER BY created_at DESC;')
      .all(taskId)
      .map((r) => this.mapDecisionRow(r));
  }

  /**
   * Idempotently record a task outcome telemetry row.
   * - Duplicate idempotencyKey returns { inserted: false, record } without mutating state.
   * - WAITING_FOR_HUMAN is always stored as PENDING_HUMAN with rewardApplied = false.
   */
  recordTaskOutcomeIdempotent(input: TaskOutcomeInput): {
    inserted: boolean;
    record: TaskOutcomeRecord;
  } {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM task_outcomes WHERE idempotency_key = ?;')
        .get(input.idempotencyKey);
      if (existing) {
        return { inserted: false, record: this.mapOutcomeRow(existing) };
      }

      const id = input.id || randomUUID();
      const now = Date.now();
      const isPendingHuman = input.terminalStatus === 'WAITING_FOR_HUMAN';
      const outcomeState: OutcomeState = isPendingHuman
        ? 'PENDING_HUMAN'
        : input.outcomeState || 'FINALIZED';
      const rewardApplied = isPendingHuman ? 0 : input.rewardApplied ? 1 : 0;
      const rewardValue = isPendingHuman ? null : (input.rewardValue ?? null);
      const finalizedAt = outcomeState === 'FINALIZED' ? now : null;

      this.db
        .prepare(
          `INSERT INTO task_outcomes
           (id, idempotency_key, task_id, routing_decision_id, agent_id, config_fingerprint,
            outcome_state, terminal_status, human_decision, quality_score, risk_score,
            policy_compliant, infra_failure_kind, reward_applied, reward_value,
            duration_ms, cost_usd, created_at, finalized_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        )
        .run(
          id,
          input.idempotencyKey,
          input.taskId,
          input.routingDecisionId ?? null,
          input.agentId,
          input.configFingerprint,
          outcomeState,
          input.terminalStatus,
          input.humanDecision ?? null,
          input.qualityScore ?? null,
          input.riskScore ?? null,
          input.policyCompliant === false ? 0 : 1,
          input.infraFailureKind || 'NONE',
          rewardApplied,
          rewardValue,
          input.durationMs ?? 0,
          input.costUsd ?? 0,
          now,
          finalizedAt
        );

      const inserted = this.db
        .prepare('SELECT * FROM task_outcomes WHERE id = ?;')
        .get(id);
      return { inserted: true, record: this.mapOutcomeRow(inserted!) };
    });
  }

  /**
   * Resolve a PENDING_HUMAN outcome exactly once after human decision.
   * Spec-change rejections are marked EXCLUDED with rewardApplied = false.
   */
  resolvePendingHumanOutcome(params: {
    idempotencyKey: string;
    humanDecision: HumanDecisionKind;
    rewardValue: number | null;
  }): { updated: boolean; record?: TaskOutcomeRecord } {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM task_outcomes WHERE idempotency_key = ?;')
        .get(params.idempotencyKey);
      if (!existing) return { updated: false };

      if (existing.outcome_state !== 'PENDING_HUMAN' || Number(existing.reward_applied) !== 0) {
        return { updated: false, record: this.mapOutcomeRow(existing) };
      }

      const now = Date.now();
      const isSpecChange = params.humanDecision === 'REJECTED_SPEC_CHANGE';
      const nextState: OutcomeState = isSpecChange ? 'EXCLUDED' : 'FINALIZED';
      const rewardApplied = isSpecChange || params.rewardValue === null ? 0 : 1;
      const finalReward = isSpecChange ? null : params.rewardValue;

      const res = this.db
        .prepare(
          `UPDATE task_outcomes
           SET outcome_state = ?, human_decision = ?, reward_applied = ?, reward_value = ?, finalized_at = ?
           WHERE idempotency_key = ? AND outcome_state = 'PENDING_HUMAN' AND reward_applied = 0;`
        )
        .run(
          nextState,
          params.humanDecision,
          rewardApplied,
          finalReward,
          now,
          params.idempotencyKey
        );

      const updatedRow = this.db
        .prepare('SELECT * FROM task_outcomes WHERE idempotency_key = ?;')
        .get(params.idempotencyKey);
      return {
        updated: Number(res.changes) === 1,
        record: updatedRow ? this.mapOutcomeRow(updatedRow) : undefined
      };
    });
  }

  getTaskOutcomeByIdempotencyKey(idempotencyKey: string): TaskOutcomeRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_outcomes WHERE idempotency_key = ?;')
      .get(idempotencyKey);
    return row ? this.mapOutcomeRow(row) : undefined;
  }

  listTaskOutcomesByTask(taskId: string): TaskOutcomeRecord[] {
    return this.db
      .prepare('SELECT * FROM task_outcomes WHERE task_id = ? ORDER BY created_at DESC;')
      .all(taskId)
      .map((r) => this.mapOutcomeRow(r));
  }

  listRecentDecisions(limit: number = 50): RoutingDecisionRecord[] {
    return this.db
      .prepare('SELECT * FROM routing_decisions ORDER BY created_at DESC LIMIT ?;')
      .all(limit)
      .map((r) => this.mapDecisionRow(r));
  }

  getHierarchicalStats(
    agentId: string,
    configFingerprint: string,
    bucketKeyL3: string,
    bucketKeyL2: string
  ): HierarchicalStatsSnapshot {
    const fetchOne = (level: HierarchyLevel, bucketKey: string): BucketStatsEntry | null => {
      const row = this.db
        .prepare(
          `SELECT * FROM agent_capability_stats
           WHERE agent_id = ? AND config_fingerprint = ? AND hierarchy_level = ? AND bucket_key = ?;`
        )
        .get(agentId, configFingerprint, level, bucketKey);
      if (!row) return null;
      return {
        alpha: Number(row.alpha),
        beta: Number(row.beta),
        sampleCount: Number(row.sample_count),
        ewmaLatencyMs: Number(row.ewma_latency_ms),
        ewmaCostUsd: Number(row.ewma_cost_usd),
        infraFailCount: Number(row.infra_fail_count),
        policyViolationCount: Number(row.policy_violation_count)
      };
    };

    return {
      exact: fetchOne('L3_EXACT', bucketKeyL3),
      roleSpec: fetchOne('L2_STACK_TASK', bucketKeyL2),
      providerGlobal: fetchOne('L1_PROVIDER_GLOBAL', 'GLOBAL')
    };
  }

  listCapabilityStats(agentId?: string): Array<Record<string, unknown>> {
    if (agentId) {
      return this.db
        .prepare('SELECT * FROM agent_capability_stats WHERE agent_id = ? ORDER BY last_updated_at DESC;')
        .all(agentId);
    }
    return this.db
      .prepare('SELECT * FROM agent_capability_stats ORDER BY last_updated_at DESC LIMIT 200;')
      .all();
  }

  /**
   * Atomically mark outcome reward_applied = 1 and update L3/L2/L1 Beta posteriors (EWMA).
   * Guaranteed idempotent: if reward_applied is already 1, returns false without mutating stats.
   */
  applyOutcomeRewardToStats(params: {
    idempotencyKey: string;
    agentId: string;
    configFingerprint: string;
    bucketKeyL3: string;
    bucketKeyL2: string;
    rewardValue: number;
    policyCompliant: boolean;
    durationMs: number;
    costUsd: number;
    decay?: number;
  }): boolean {
    const decay = params.decay ?? 0.96;
    const now = Date.now();

    return this.db.transaction(() => {
      const claim = this.db
        .prepare(
          `UPDATE task_outcomes
           SET reward_applied = 1, reward_value = ?, finalized_at = COALESCE(finalized_at, ?)
           WHERE idempotency_key = ? AND reward_applied = 0 AND outcome_state = 'FINALIZED';`
        )
        .run(params.rewardValue, now, params.idempotencyKey);

      if (Number(claim.changes) !== 1) {
        return false;
      }

      const levels: Array<{ level: HierarchyLevel; key: string }> = [
        { level: 'L3_EXACT', key: params.bucketKeyL3 },
        { level: 'L2_STACK_TASK', key: params.bucketKeyL2 },
        { level: 'L1_PROVIDER_GLOBAL', key: 'GLOBAL' }
      ];

      for (const { level, key } of levels) {
        const existing = this.db
          .prepare(
            `SELECT * FROM agent_capability_stats
             WHERE agent_id = ? AND config_fingerprint = ? AND hierarchy_level = ? AND bucket_key = ?;`
          )
          .get(params.agentId, params.configFingerprint, level, key);

        if (existing) {
          const nextAlpha = decay * Number(existing.alpha) + params.rewardValue;
          const nextBeta = decay * Number(existing.beta) + (1 - params.rewardValue);
          const nextCount = Number(existing.sample_count) + 1;
          const nextLat =
            Number(existing.ewma_latency_ms) > 0
              ? decay * Number(existing.ewma_latency_ms) + (1 - decay) * params.durationMs
              : params.durationMs;
          const nextCost =
            Number(existing.ewma_cost_usd) > 0
              ? decay * Number(existing.ewma_cost_usd) + (1 - decay) * params.costUsd
              : params.costUsd;
          const nextViol = Number(existing.policy_violation_count) + (params.policyCompliant ? 0 : 1);

          this.db
            .prepare(
              `UPDATE agent_capability_stats
               SET alpha = ?, beta = ?, sample_count = ?, ewma_latency_ms = ?, ewma_cost_usd = ?,
                   policy_violation_count = ?, last_updated_at = ?
               WHERE id = ?;`
            )
            .run(nextAlpha, nextBeta, nextCount, nextLat, nextCost, nextViol, now, String(existing.id));
        } else {
          this.db
            .prepare(
              `INSERT INTO agent_capability_stats
               (id, agent_id, config_fingerprint, hierarchy_level, bucket_key, alpha, beta, sample_count,
                ewma_latency_ms, ewma_cost_usd, infra_fail_count, policy_violation_count, last_updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?);`
            )
            .run(
              randomUUID(),
              params.agentId,
              params.configFingerprint,
              level,
              key,
              2.0 + params.rewardValue,
              1.0 + (1 - params.rewardValue),
              1,
              params.durationMs,
              params.costUsd,
              params.policyCompliant ? 0 : 1,
              now
            );
        }
      }

      return true;
    });
  }

  incrementInfraFailCount(params: {
    agentId: string;
    configFingerprint: string;
    bucketKeyL3: string;
    bucketKeyL2: string;
  }): void {
    const now = Date.now();
    const levels: Array<{ level: HierarchyLevel; key: string }> = [
      { level: 'L3_EXACT', key: params.bucketKeyL3 },
      { level: 'L2_STACK_TASK', key: params.bucketKeyL2 },
      { level: 'L1_PROVIDER_GLOBAL', key: 'GLOBAL' }
    ];
    this.db.transaction(() => {
      for (const { level, key } of levels) {
        const existing = this.db
          .prepare(
            `SELECT id, infra_fail_count FROM agent_capability_stats
             WHERE agent_id = ? AND config_fingerprint = ? AND hierarchy_level = ? AND bucket_key = ?;`
          )
          .get(params.agentId, params.configFingerprint, level, key);
        if (existing) {
          this.db
            .prepare('UPDATE agent_capability_stats SET infra_fail_count = ?, last_updated_at = ? WHERE id = ?;')
            .run(Number(existing.infra_fail_count) + 1, now, String(existing.id));
        } else {
          this.db
            .prepare(
              `INSERT INTO agent_capability_stats
               (id, agent_id, config_fingerprint, hierarchy_level, bucket_key, alpha, beta, sample_count,
                ewma_latency_ms, ewma_cost_usd, infra_fail_count, policy_violation_count, last_updated_at)
               VALUES (?, ?, ?, ?, ?, 2.0, 1.0, 0, 0, 0, 1, 0, ?);`
            )
            .run(randomUUID(), params.agentId, params.configFingerprint, level, key, now);
        }
      }
    });
  }

  saveWorkflowCheckpoint(params: {
    missionId: string;
    superstepIndex: number;
    graphSignatureHash: string;
    state: Record<string, unknown>;
  }): WorkflowCheckpointRecord {
    const checkpointId = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO workflow_checkpoints
         (checkpoint_id, mission_id, superstep_index, graph_signature_hash, state_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?);`
      )
      .run(
        checkpointId,
        params.missionId,
        params.superstepIndex,
        params.graphSignatureHash,
        JSON.stringify(params.state),
        now
      );
    return {
      checkpointId,
      missionId: params.missionId,
      superstepIndex: params.superstepIndex,
      graphSignatureHash: params.graphSignatureHash,
      state: params.state,
      createdAt: now
    };
  }

  getLatestWorkflowCheckpoint(missionId: string): WorkflowCheckpointRecord | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM workflow_checkpoints WHERE mission_id = ? ORDER BY superstep_index DESC, created_at DESC LIMIT 1;'
      )
      .get(missionId);
    if (!row) return undefined;
    return {
      checkpointId: String(row.checkpoint_id),
      missionId: String(row.mission_id),
      superstepIndex: Number(row.superstep_index),
      graphSignatureHash: String(row.graph_signature_hash),
      state: JSON.parse(String(row.state_json || '{}')) as Record<string, unknown>,
      createdAt: Number(row.created_at)
    };
  }

  getBenchmarkSummary(windowDays: number = 14): BenchmarkSummary {
    const since = Date.now() - Math.max(1, windowDays) * 86_400_000;
    const decisions = this.db
      .prepare('SELECT routing_mode, chosen_agent_ids, baseline_agent_id FROM routing_decisions WHERE created_at >= ?;')
      .all(since);

    const byMode: Record<string, { decisions: number; disagreementsWithBaseline: number }> = {};
    for (const d of decisions) {
      const mode = String(d.routing_mode || 'BASELINE');
      if (!byMode[mode]) byMode[mode] = { decisions: 0, disagreementsWithBaseline: 0 };
      byMode[mode].decisions += 1;
      const chosen = JSON.parse(String(d.chosen_agent_ids || '[]')) as string[];
      if (d.baseline_agent_id && chosen[0] && chosen[0] !== String(d.baseline_agent_id)) {
        byMode[mode].disagreementsWithBaseline += 1;
      }
    }

    const outcomes = this.db
      .prepare(
        'SELECT outcome_state, quality_score, policy_compliant, infra_failure_kind, duration_ms FROM task_outcomes WHERE created_at >= ?;'
      )
      .all(since);

    const finalized = outcomes.filter((o) => o.outcome_state === 'FINALIZED');
    const verifiedPassRate = finalized.length
      ? finalized.filter((o) => Number(o.quality_score ?? 0) >= 0.99).length / finalized.length
      : null;
    const policyComplianceRate = finalized.length
      ? finalized.filter((o) => Number(o.policy_compliant) === 1).length / finalized.length
      : null;
    const infraFailureRate = outcomes.length
      ? outcomes.filter((o) => String(o.infra_failure_kind) !== 'NONE').length / outcomes.length
      : null;
    const avgDurationMs = outcomes.length
      ? outcomes.reduce((s, o) => s + Number(o.duration_ms || 0), 0) / outcomes.length
      : null;

    return {
      windowDays,
      totalDecisions: decisions.length,
      byMode,
      outcomesCount: outcomes.length,
      verifiedPassRate,
      policyComplianceRate,
      infraFailureRate,
      avgDurationMs
    };
  }

  private mapRouterConfigRow(row: Record<string, unknown>): RouterConfigVersion {
    return {
      versionId: String(row.version_id),
      routerMode: String(row.router_mode) as RouterMode,
      policyVersion: String(row.policy_version),
      policy: JSON.parse(String(row.policy_json)) as RouterPolicyConfig,
      isActive: Number(row.is_active) === 1,
      createdBy: String(row.created_by),
      createdAt: Number(row.created_at)
    };
  }

  private mapAgentConfigRow(row: Record<string, unknown>): AgentConfigVersion {
    return {
      configFingerprint: String(row.config_fingerprint),
      agentId: String(row.agent_id),
      provider: String(row.provider),
      providerVersion: String(row.provider_version),
      modelId: String(row.model_id),
      adapterVersion: String(row.adapter_version),
      promptConfigHash: String(row.prompt_config_hash),
      metadata: JSON.parse(String(row.metadata_json || '{}')) as Record<string, unknown>,
      isActive: Number(row.is_active) === 1,
      createdAt: Number(row.created_at)
    };
  }

  private mapDecisionRow(row: Record<string, unknown>): RoutingDecisionRecord {
    const parsedChecks = JSON.parse(String(row.parallel_checks_json || '{}'));
    return {
      id: String(row.id),
      missionId: row.mission_id ? String(row.mission_id) : null,
      taskId: String(row.task_id),
      routerVersionId: row.router_version_id ? String(row.router_version_id) : null,
      routingMode: String(row.routing_mode) as RouterMode,
      selectionKind: String(row.selection_kind) as RoutingDecisionRecord['selectionKind'],
      bucketKey: String(row.bucket_key),
      chosenAgentIds: JSON.parse(String(row.chosen_agent_ids || '[]')) as string[],
      baselineAgentId: row.baseline_agent_id ? String(row.baseline_agent_id) : null,
      authorAgentId: row.author_agent_id ? String(row.author_agent_id) : null,
      propensity: Number(row.propensity),
      parallelChecks: Object.keys(parsedChecks).length
        ? (parsedChecks as ParallelConstraintChecks)
        : undefined,
      hardGateFiltered: JSON.parse(String(row.hard_gate_filtered || '[]')),
      candidateScores: JSON.parse(String(row.candidate_scores || '[]')),
      createdAt: Number(row.created_at)
    };
  }

  private mapOutcomeRow(row: Record<string, unknown>): TaskOutcomeRecord {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      taskId: String(row.task_id),
      routingDecisionId: row.routing_decision_id ? String(row.routing_decision_id) : null,
      agentId: String(row.agent_id),
      configFingerprint: String(row.config_fingerprint),
      outcomeState: String(row.outcome_state) as OutcomeState,
      terminalStatus: String(row.terminal_status),
      humanDecision: row.human_decision ? (String(row.human_decision) as HumanDecisionKind) : null,
      qualityScore: row.quality_score === null || row.quality_score === undefined ? null : Number(row.quality_score),
      riskScore: row.risk_score === null || row.risk_score === undefined ? null : Number(row.risk_score),
      policyCompliant: Number(row.policy_compliant) === 1,
      infraFailureKind: String(row.infra_failure_kind) as TaskOutcomeRecord['infraFailureKind'],
      rewardApplied: Number(row.reward_applied) === 1,
      rewardValue: row.reward_value === null || row.reward_value === undefined ? null : Number(row.reward_value),
      durationMs: Number(row.duration_ms),
      costUsd: Number(row.cost_usd),
      createdAt: Number(row.created_at),
      finalizedAt: row.finalized_at === null || row.finalized_at === undefined ? null : Number(row.finalized_at)
    };
  }
}
