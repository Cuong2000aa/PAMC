/**
 * PAMC Phase SI-1: Skill Telemetry & Execution Instrumentation Repository
 * Persists skill_registry metadata and records actual skills loaded & executed per task attempt.
 */

import { randomUUID } from 'node:crypto';
import type { IDatabase } from '../db/database.js';
import type { SkillRegistryEntry } from './skill-registry.js';

export type SkillExecutionOutcome =
  | 'RUNNING'
  | 'DONE'
  | 'FAILED'
  | 'WAITING_FOR_HUMAN'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'INFRA_ERROR';

export interface SkillExecutionTaskContext {
  requiredRole: string;
  requiredSpecialization: string;
  riskLevel: string;
  taskKind: string;
  bucketKeyL3: string;
}

export interface SkillExecutionRecord {
  id: string;
  taskId: string;
  missionId: string | null;
  attemptNo: number;
  agentId: string;
  provider: string;
  modelId: string;
  configFingerprint: string;
  taskContext: SkillExecutionTaskContext;
  skillIds: string[];
  skillVersions: Record<string, string>;
  skillHashes: Record<string, string>;
  selectionRationale: string;
  executionOutcome: SkillExecutionOutcome;
  createdAt: number;
  completedAt: number | null;
}

export class SkillTelemetryRepository {
  constructor(private db: IDatabase) {}

  upsertRegistryEntries(entries: SkillRegistryEntry[], now = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO skill_registry (
        skill_id, version, content_hash, description,
        supported_roles_json, specializations_json, supported_task_types_json,
        required_capabilities_json, risk_constraints_json, dependencies_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(skill_id) DO UPDATE SET
        version = excluded.version,
        content_hash = excluded.content_hash,
        description = excluded.description,
        supported_roles_json = excluded.supported_roles_json,
        specializations_json = excluded.specializations_json,
        supported_task_types_json = excluded.supported_task_types_json,
        required_capabilities_json = excluded.required_capabilities_json,
        risk_constraints_json = excluded.risk_constraints_json,
        dependencies_json = excluded.dependencies_json,
        updated_at = excluded.updated_at
    `);

    this.db.transaction(() => {
      for (const e of entries) {
        stmt.run(
          e.skillId,
          e.version,
          e.contentHash,
          e.description,
          JSON.stringify(e.supportedRoles),
          JSON.stringify(e.technicalSpecializations),
          JSON.stringify(e.supportedTaskTypes),
          JSON.stringify(e.requiredCapabilities),
          JSON.stringify(e.riskConstraints),
          JSON.stringify(e.dependencies),
          now
        );
      }
    });
  }

  listRegistryEntries(): Array<SkillRegistryEntry & { updatedAt: number }> {
    const rows = this.db
      .prepare('SELECT * FROM skill_registry ORDER BY skill_id ASC')
      .all() as any[];
    return rows.map((r) => ({
      skillId: r.skill_id,
      name: `pamc-${r.skill_id}`,
      version: r.version,
      contentHash: r.content_hash,
      description: r.description,
      supportedRoles: JSON.parse(r.supported_roles_json || '[]'),
      technicalSpecializations: JSON.parse(r.specializations_json || '[]'),
      supportedTaskTypes: JSON.parse(r.supported_task_types_json || '[]'),
      requiredCapabilities: JSON.parse(r.required_capabilities_json || '[]'),
      riskConstraints: JSON.parse(r.risk_constraints_json || '[]'),
      dependencies: JSON.parse(r.dependencies_json || '[]'),
      filePath: '',
      updatedAt: Number(r.updated_at || 0)
    }));
  }

  recordSkillExecutionStart(params: {
    taskId: string;
    missionId?: string | null;
    attemptNo: number;
    agentId: string;
    provider: string;
    modelId: string;
    configFingerprint: string;
    taskContext: SkillExecutionTaskContext;
    skills: SkillRegistryEntry[];
    selectionRationale: string;
    createdAt?: number;
  }): SkillExecutionRecord {
    const id = `skex_${randomUUID().slice(0, 12)}`;
    const now = params.createdAt ?? Date.now();
    const skillIds = params.skills.map((s) => s.skillId);
    const skillVersions: Record<string, string> = {};
    const skillHashes: Record<string, string> = {};
    for (const s of params.skills) {
      skillVersions[s.skillId] = s.version;
      skillHashes[s.skillId] = s.contentHash;
    }

    this.db
      .prepare(
        `INSERT INTO skill_executions (
          id, task_id, mission_id, attempt_no, agent_id, provider, model_id, config_fingerprint,
          task_context_json, skill_ids_json, skill_versions_json, skill_hashes_json,
          selection_rationale, execution_outcome, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL)`
      )
      .run(
        id,
        params.taskId,
        params.missionId ?? null,
        params.attemptNo,
        params.agentId,
        params.provider,
        params.modelId,
        params.configFingerprint,
        JSON.stringify(params.taskContext),
        JSON.stringify(skillIds),
        JSON.stringify(skillVersions),
        JSON.stringify(skillHashes),
        params.selectionRationale,
        now
      );

    return {
      id,
      taskId: params.taskId,
      missionId: params.missionId ?? null,
      attemptNo: params.attemptNo,
      agentId: params.agentId,
      provider: params.provider,
      modelId: params.modelId,
      configFingerprint: params.configFingerprint,
      taskContext: params.taskContext,
      skillIds,
      skillVersions,
      skillHashes,
      selectionRationale: params.selectionRationale,
      executionOutcome: 'RUNNING',
      createdAt: now,
      completedAt: null
    };
  }

  finalizeSkillExecutionOutcome(
    executionId: string,
    outcome: Exclude<SkillExecutionOutcome, 'RUNNING'>,
    completedAt: number = Date.now()
  ): void {
    this.db
      .prepare('UPDATE skill_executions SET execution_outcome = ?, completed_at = ? WHERE id = ?')
      .run(outcome, completedAt, executionId);
  }

  listSkillExecutionsByTask(taskId: string): SkillExecutionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM skill_executions WHERE task_id = ? ORDER BY created_at DESC')
      .all(taskId) as any[];
    return rows.map(this.mapRow);
  }

  listRecentSkillExecutions(limit = 50): SkillExecutionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM skill_executions ORDER BY created_at DESC LIMIT ?')
      .all(limit) as any[];
    return rows.map(this.mapRow);
  }

  private mapRow(r: any): SkillExecutionRecord {
    return {
      id: r.id,
      taskId: r.task_id,
      missionId: r.mission_id ?? null,
      attemptNo: Number(r.attempt_no || 1),
      agentId: r.agent_id,
      provider: r.provider,
      modelId: r.model_id,
      configFingerprint: r.config_fingerprint,
      taskContext: JSON.parse(r.task_context_json || '{}'),
      skillIds: JSON.parse(r.skill_ids_json || '[]'),
      skillVersions: JSON.parse(r.skill_versions_json || '{}'),
      skillHashes: JSON.parse(r.skill_hashes_json || '{}'),
      selectionRationale: r.selection_rationale || '',
      executionOutcome: r.execution_outcome as SkillExecutionOutcome,
      createdAt: Number(r.created_at || 0),
      completedAt: r.completed_at != null ? Number(r.completed_at) : null
    };
  }
}
