/**
 * PAMC Domain Repositories
 * Clean data access layer implementing atomic operations, leases, and locking
 */

import { randomUUID } from 'node:crypto';
import type { IDatabase } from './database.js';
import type { Role, User } from '../security/auth.js';
import type {
  Project,
  Mission,
  MissionStatus,
  Task,
  Agent,
  QualityCheckResult,
  WorkspaceLock,
  WorkflowInstance,
  AuditLog,
  TaskStatus,
  TaskLogEntry,
  FunctionalRole,
  TechnicalSpecialization
} from '../core/types.js';
import type { ProjectMemory } from '../memory/project-memory.js';
import { emptyProjectMemory } from '../memory/project-memory.js';
import type { MissionDirective } from '../brain/anti-brain.js';

export class ProjectRepository {
  constructor(private db: IDatabase) {}

  create(project: Omit<Project, 'id' | 'createdAt' | 'updatedAt'>): Project {
    const id = randomUUID();
    const now = Date.now();
    const fullProject: Project = {
      ...project,
      id,
      createdAt: now,
      updatedAt: now
    };

    this.db.prepare(`
      INSERT INTO projects (id, name, slug, description, repo_path, default_branch, quality_policy, sub_projects, project_memory, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      fullProject.id,
      fullProject.name,
      fullProject.slug,
      fullProject.description,
      fullProject.repoPath,
      fullProject.defaultBranch,
      JSON.stringify(fullProject.qualityPolicy),
      JSON.stringify(fullProject.subProjects || []),
      JSON.stringify(fullProject.projectMemory || emptyProjectMemory(fullProject.repoPath)),
      fullProject.createdAt,
      fullProject.updatedAt
    );

    return fullProject;
  }

  findById(id: string): Project | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?;').get(id);
    return row ? this.mapRowToProject(row) : undefined;
  }

  findBySlug(slug: string): Project | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE slug = ?;').get(slug);
    return row ? this.mapRowToProject(row) : undefined;
  }

  findByRepoPath(repoPath: string): Project | undefined {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at DESC;').all();
    const normalized = repoPath.replace(/\/+$/, '');
    for (const row of rows) {
      const p = this.mapRowToProject(row);
      if (p.repoPath.replace(/\/+$/, '') === normalized) return p;
      const sub = (p.subProjects || []).find((s) => s.repoPath.replace(/\/+$/, '') === normalized);
      if (sub) return p;
    }
    return undefined;
  }

  list(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at DESC;').all();
    return rows.map((r) => this.mapRowToProject(r));
  }

  updateProjectMemory(projectId: string, memory: ProjectMemory): Project | undefined {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE projects SET project_memory = ?, updated_at = ? WHERE id = ?;
    `).run(JSON.stringify(memory), now, projectId);
    if (Number(result.changes) === 0) return undefined;
    return this.findById(projectId);
  }

  /**
   * Update project metadata (paths, branches, sub-modules). Used when repos move
   * (e.g. Mobile_ACFC monorepo → sibling Mobile_ACFC / dominos-app / PPApp).
   */
  updateMeta(
    projectId: string,
    patch: Partial<Pick<Project, 'name' | 'description' | 'repoPath' | 'defaultBranch' | 'subProjects' | 'qualityPolicy'>>
  ): Project | undefined {
    const existing = this.findById(projectId);
    if (!existing) return undefined;
    const now = Date.now();
    const next: Project = {
      ...existing,
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      repoPath: patch.repoPath ?? existing.repoPath,
      defaultBranch: patch.defaultBranch ?? existing.defaultBranch,
      subProjects: patch.subProjects !== undefined ? patch.subProjects : existing.subProjects,
      qualityPolicy: patch.qualityPolicy ?? existing.qualityPolicy,
      updatedAt: now
    };
    this.db.prepare(`
      UPDATE projects SET
        name = ?, description = ?, repo_path = ?, default_branch = ?,
        quality_policy = ?, sub_projects = ?, updated_at = ?
      WHERE id = ?;
    `).run(
      next.name,
      next.description,
      next.repoPath,
      next.defaultBranch,
      JSON.stringify(next.qualityPolicy),
      JSON.stringify(next.subProjects || []),
      next.updatedAt,
      projectId
    );
    return this.findById(projectId);
  }

  private mapRowToProject(row: Record<string, unknown>): Project {
    let projectMemory: ProjectMemory | null = null;
    try {
      const parsed = JSON.parse(String(row.project_memory || '{}'));
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
        projectMemory = parsed as ProjectMemory;
      }
    } catch {
      projectMemory = null;
    }
    return {
      id: String(row.id),
      name: String(row.name),
      slug: String(row.slug),
      description: String(row.description || ''),
      repoPath: String(row.repo_path),
      defaultBranch: String(row.default_branch),
      qualityPolicy: JSON.parse(String(row.quality_policy || '{}')),
      subProjects: JSON.parse(String(row.sub_projects || '[]')),
      projectMemory,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
}

export class TaskRepository {
  constructor(private db: IDatabase) {}

  create(task: Omit<Task, 'id' | 'createdAt' | 'updatedAt' | 'executionLogs'>): Task {
    const id = randomUUID();
    const now = Date.now();
    const fullTask: Task = {
      ...task,
      id,
      missionId: task.missionId || null,
      scopePolicy: task.scopePolicy || 'STRICT_ALLOWLIST',
      executionLogs: [],
      createdAt: now,
      updatedAt: now
    };

    this.db.prepare(`
      INSERT INTO tasks (
        id, project_id, mission_id, title, description, status, priority, risk_level,
        required_role, required_specialization, assigned_agent_id, lease_token,
        lease_expires_at, dependencies, acceptance_criteria, files_affected, scope_policy,
        git_branch, workspace_path, execution_logs, resolution_summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      fullTask.id,
      fullTask.projectId,
      fullTask.missionId || null,
      fullTask.title,
      fullTask.description,
      fullTask.status,
      fullTask.priority,
      fullTask.riskLevel,
      fullTask.requiredRole,
      fullTask.requiredSpecialization,
      fullTask.assignedAgentId || null,
      fullTask.leaseToken || null,
      fullTask.leaseExpiresAt || null,
      JSON.stringify(fullTask.dependencies),
      JSON.stringify(fullTask.acceptanceCriteria),
      JSON.stringify(fullTask.filesAffected),
      fullTask.scopePolicy || 'STRICT_ALLOWLIST',
      fullTask.gitBranch || null,
      fullTask.workspacePath || null,
      JSON.stringify(fullTask.executionLogs),
      fullTask.resolutionSummary || null,
      fullTask.createdAt,
      fullTask.updatedAt
    );

    return fullTask;
  }

  findById(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?;').get(id);
    return row ? this.mapRowToTask(row) : undefined;
  }

  list(filters?: { projectId?: string; status?: TaskStatus }): Task[] {
    let sql = 'SELECT * FROM tasks WHERE 1=1';
    const params: unknown[] = [];

    if (filters?.projectId) {
      sql += ' AND project_id = ?';
      params.push(filters.projectId);
    }
    if (filters?.status) {
      sql += ' AND status = ?';
      params.push(filters.status);
    }
    sql += ' ORDER BY created_at DESC;';

    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => this.mapRowToTask(r));
  }

  /**
   * Atomic Lease Claiming: Guarantees single-agent ownership with expiration
   */
  claimTaskAtomic(
    taskId: string,
    agentId: string,
    leaseDurationMs: number = 300_000
  ): { success: boolean; leaseToken?: string; task?: Task } {
    return this.db.transaction(() => {
      const now = Date.now();
      const expiresAt = now + leaseDurationMs;
      const token = randomUUID();

      // Only allow claiming if task is in READY or BACKLOG, or if existing lease has expired
      const result = this.db.prepare(`
        UPDATE tasks
        SET status = 'ASSIGNED',
            assigned_agent_id = ?,
            lease_token = ?,
            lease_expires_at = ?,
            updated_at = ?
        WHERE id = ?
          AND (
            status IN ('BACKLOG', 'READY')
            OR (lease_expires_at IS NOT NULL AND lease_expires_at < ?)
          );
      `).run(agentId, token, expiresAt, now, taskId, now);

      if (result.changes === 0) {
        return { success: false };
      }

      const updated = this.findById(taskId);
      return {
        success: true,
        leaseToken: token,
        task: updated
      };
    });
  }

  renewLease(taskId: string, leaseToken: string, extensionMs: number = 300_000): boolean {
    const now = Date.now();
    const expiresAt = now + extensionMs;

    const result = this.db.prepare(`
      UPDATE tasks
      SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND lease_token = ? AND lease_expires_at > ?;
    `).run(expiresAt, now, taskId, leaseToken, now);

    return result.changes > 0;
  }

  updateStatus(
    taskId: string,
    status: TaskStatus,
    resolutionSummary?: string,
    leaseTokenCheck?: string
  ): boolean {
    const now = Date.now();
    let sql = 'UPDATE tasks SET status = ?, updated_at = ?';
    const params: unknown[] = [status, now];

    if (resolutionSummary !== undefined) {
      sql += ', resolution_summary = ?';
      params.push(resolutionSummary);
    }

    if (['DONE', 'VERIFIED', 'FAILED', 'CANCELLED'].includes(status)) {
      sql += ', lease_token = NULL, lease_expires_at = NULL';
    }

    sql += ' WHERE id = ?';
    params.push(taskId);

    if (leaseTokenCheck) {
      sql += ' AND lease_token = ?';
      params.push(leaseTokenCheck);
    }

    const result = this.db.prepare(sql).run(...params);
    return result.changes > 0;
  }

  update(taskId: string, updates: Partial<Task>): boolean {
    const task = this.findById(taskId);
    if (!task) return false;
    const now = Date.now();
    let sql = 'UPDATE tasks SET updated_at = ?';
    const params: unknown[] = [now];
    if (updates.title !== undefined) { sql += ', title = ?'; params.push(updates.title); }
    if (updates.description !== undefined) { sql += ', description = ?'; params.push(updates.description); }
    if (updates.status !== undefined) { sql += ', status = ?'; params.push(updates.status); }
    if (updates.priority !== undefined) { sql += ', priority = ?'; params.push(updates.priority); }
    if (updates.riskLevel !== undefined) { sql += ', risk_level = ?'; params.push(updates.riskLevel); }
    if (updates.filesAffected !== undefined) { sql += ', files_affected = ?'; params.push(JSON.stringify(updates.filesAffected)); }
    if (updates.scopePolicy !== undefined) { sql += ', scope_policy = ?'; params.push(updates.scopePolicy); }
    if (updates.assignedAgentId !== undefined) { sql += ', assigned_agent_id = ?'; params.push(updates.assignedAgentId); }
    if (updates.leaseToken !== undefined) { sql += ', lease_token = ?'; params.push(updates.leaseToken); }
    if (updates.leaseExpiresAt !== undefined) { sql += ', lease_expires_at = ?'; params.push(updates.leaseExpiresAt); }
    if (updates.resolutionSummary !== undefined) { sql += ', resolution_summary = ?'; params.push(updates.resolutionSummary); }
    if (updates.gitBranch !== undefined) { sql += ', git_branch = ?'; params.push(updates.gitBranch); }
    if (updates.workspacePath !== undefined) { sql += ', workspace_path = ?'; params.push(updates.workspacePath); }
    if (updates.dependencies !== undefined) { sql += ', dependencies = ?'; params.push(JSON.stringify(updates.dependencies)); }
    if (updates.acceptanceCriteria !== undefined) { sql += ', acceptance_criteria = ?'; params.push(JSON.stringify(updates.acceptanceCriteria)); }
    if (updates.startedAt !== undefined) { sql += ', started_at = ?'; params.push(updates.startedAt); }
    if (updates.completedAt !== undefined) { sql += ', completed_at = ?'; params.push(updates.completedAt); }
    if (updates.tokensUsed !== undefined) { sql += ', tokens_used = ?'; params.push(updates.tokensUsed); }
    if (updates.costUsd !== undefined) { sql += ', cost_usd = ?'; params.push(updates.costUsd); }
    if (updates.costApiUsd !== undefined) { sql += ', cost_api_usd = ?'; params.push(updates.costApiUsd); }
    if (updates.costSubscriptionUsd !== undefined) {
      sql += ', cost_subscription_usd = ?';
      params.push(updates.costSubscriptionUsd);
    }
    if (updates.usageTelemetry !== undefined) {
      sql += ', usage_telemetry = ?';
      params.push(updates.usageTelemetry);
    }
    sql += ' WHERE id = ?;';
    params.push(taskId);
    const result = this.db.prepare(sql).run(...params);
    return result.changes > 0;
  }

  appendLog(taskId: string, entry: TaskLogEntry): void {
    const task = this.findById(taskId);
    if (!task) return;

    task.executionLogs.push(entry);
    const now = Date.now();

    this.db.prepare(`
      UPDATE tasks
      SET execution_logs = ?, updated_at = ?
      WHERE id = ?;
    `).run(JSON.stringify(task.executionLogs), now, taskId);
  }

  reclaimExpiredLeases(): number {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE tasks
      SET status = 'READY',
          assigned_agent_id = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = ?
      WHERE status IN ('ASSIGNED', 'IN_PROGRESS', 'RUNNING', 'DISPATCHING')
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ?;
    `).run(now, now);

    return Number(result.changes);
  }

  deleteByMission(missionId: string): number {
    const result = this.db.prepare('DELETE FROM tasks WHERE mission_id = ?;').run(missionId);
    return Number(result.changes);
  }

  listByMission(missionId: string): Task[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE mission_id = ? ORDER BY created_at ASC;').all(missionId);
    return rows.map((r) => this.mapRowToTask(r));
  }

  private mapRowToTask(row: Record<string, unknown>): Task {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      missionId: row.mission_id ? String(row.mission_id) : null,
      scopePolicy: (row.scope_policy ? String(row.scope_policy) : 'STRICT_ALLOWLIST') as any,
      title: String(row.title),
      description: String(row.description || ''),
      status: String(row.status) as TaskStatus,
      priority: String(row.priority) as any,
      riskLevel: String(row.risk_level) as any,
      requiredRole: String(row.required_role) as FunctionalRole,
      requiredSpecialization: String(row.required_specialization) as TechnicalSpecialization,
      assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
      leaseToken: row.lease_token ? String(row.lease_token) : null,
      leaseExpiresAt: row.lease_expires_at ? Number(row.lease_expires_at) : null,
      dependencies: JSON.parse(String(row.dependencies || '[]')),
      acceptanceCriteria: JSON.parse(String(row.acceptance_criteria || '[]')),
      filesAffected: JSON.parse(String(row.files_affected || '[]')),
      gitBranch: row.git_branch ? String(row.git_branch) : null,
      workspacePath: row.workspace_path ? String(row.workspace_path) : null,
      executionLogs: JSON.parse(String(row.execution_logs || '[]')),
      resolutionSummary: row.resolution_summary ? String(row.resolution_summary) : null,
      startedAt: row.started_at ? Number(row.started_at) : null,
      completedAt: row.completed_at ? Number(row.completed_at) : null,
      tokensUsed: row.tokens_used !== undefined && row.tokens_used !== null ? Number(row.tokens_used) : 0,
      costUsd: row.cost_usd !== undefined && row.cost_usd !== null ? Number(row.cost_usd) : 0,
      costApiUsd:
        row.cost_api_usd !== undefined && row.cost_api_usd !== null
          ? Number(row.cost_api_usd)
          : row.cost_usd !== undefined && row.cost_usd !== null
            ? Number(row.cost_usd)
            : 0,
      costSubscriptionUsd:
        row.cost_subscription_usd !== undefined && row.cost_subscription_usd !== null
          ? Number(row.cost_subscription_usd)
          : 0,
      usageTelemetry: row.usage_telemetry ? String(row.usage_telemetry) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
}

export class AgentRepository {
  constructor(private db: IDatabase) {}

  register(agent: Omit<Agent, 'createdAt' | 'updatedAt'>): Agent {
    const now = Date.now();
    const fullAgent: Agent = {
      ...agent,
      createdAt: now,
      updatedAt: now
    };

    this.db.prepare(`
      INSERT INTO agents (
        id, name, provider, runtime, ide_association, role,
        specializations, capabilities, status, permission_policy,
        last_heartbeat, current_task_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        provider = excluded.provider,
        runtime = excluded.runtime,
        ide_association = excluded.ide_association,
        role = excluded.role,
        specializations = excluded.specializations,
        capabilities = excluded.capabilities,
        status = excluded.status,
        permission_policy = excluded.permission_policy,
        last_heartbeat = excluded.last_heartbeat,
        updated_at = excluded.updated_at;
    `).run(
      fullAgent.id,
      fullAgent.name,
      fullAgent.provider,
      fullAgent.runtime,
      fullAgent.ideAssociation,
      fullAgent.role,
      JSON.stringify(fullAgent.specializations),
      JSON.stringify(fullAgent.capabilities),
      fullAgent.status,
      fullAgent.permissionPolicy,
      fullAgent.lastHeartbeat,
      fullAgent.currentTaskId || null,
      fullAgent.createdAt,
      fullAgent.updatedAt
    );

    return fullAgent;
  }

  findById(id: string): Agent | undefined {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?;').get(id);
    return row ? this.mapRowToAgent(row) : undefined;
  }

  list(): Agent[] {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY name ASC;').all();
    return rows.map((r) => this.mapRowToAgent(r));
  }

  recordHeartbeat(agentId: string, currentTaskId?: string | null): boolean {
    const now = Date.now();
    // Do not revive intentionally OFFLINE/ERROR agents (Anti/Claude fleet-off).
    const result = this.db.prepare(`
      UPDATE agents
      SET last_heartbeat = ?,
          current_task_id = ?,
          status = CASE WHEN status IN ('OFFLINE', 'ERROR') THEN status ELSE 'IDLE' END,
          updated_at = ?
      WHERE id = ?;
    `).run(now, currentTaskId || null, now, agentId);

    return result.changes > 0;
  }

  updateStatus(agentId: string, status: Agent['status'], currentTaskId?: string | null): boolean {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE agents
      SET status = ?, current_task_id = ?, updated_at = ?
      WHERE id = ?;
    `).run(status, currentTaskId !== undefined ? currentTaskId : null, now, agentId);

    return result.changes > 0;
  }

  markStaleAgentsOffline(staleThresholdMs: number = 60_000): number {
    const now = Date.now();
    const staleTime = now - staleThresholdMs;

    const result = this.db.prepare(`
      UPDATE agents
      SET status = 'OFFLINE', updated_at = ?
      WHERE status != 'OFFLINE' AND last_heartbeat < ?;
    `).run(now, staleTime);

    return Number(result.changes);
  }

  private mapRowToAgent(row: Record<string, unknown>): Agent {
    return {
      id: String(row.id),
      name: String(row.name),
      provider: String(row.provider) as any,
      runtime: String(row.runtime) as any,
      ideAssociation: String(row.ide_association) as any,
      role: String(row.role) as FunctionalRole,
      specializations: JSON.parse(String(row.specializations || '[]')),
      capabilities: JSON.parse(String(row.capabilities || '[]')),
      status: String(row.status) as any,
      permissionPolicy: String(row.permission_policy),
      lastHeartbeat: Number(row.last_heartbeat),
      currentTaskId: row.current_task_id ? String(row.current_task_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
}

export class WorkspaceLockRepository {
  constructor(private db: IDatabase) {}

  acquireLock(
    filePath: string,
    agentId: string,
    taskId: string,
    projectId: string,
    ttlMs: number = 120_000
  ): { success: boolean; holderAgentId?: string; expiresAt?: number } {
    return this.db.transaction(() => {
      const now = Date.now();
      const expiresAt = now + ttlMs;

      // Check existing lock
      const existing = this.db.prepare('SELECT * FROM workspace_locks WHERE file_path = ?;').get(filePath);

      if (existing) {
        const existingExpires = Number(existing.expires_at);
        const existingHolder = String(existing.agent_id);
        const existingTaskId = String(existing.task_id || '');

        if (existingExpires > now && existingHolder !== agentId) {
          // Stale lock after crash: holder IDLE/OFFLINE or lock task not active → steal
          const holder = this.db
            .prepare('SELECT status, current_task_id FROM agents WHERE id = ?;')
            .get(existingHolder) as { status?: string; current_task_id?: string } | undefined;
          const lockTask = existingTaskId
            ? (this.db.prepare('SELECT status FROM tasks WHERE id = ?;').get(existingTaskId) as
                | { status?: string }
                | undefined)
            : undefined;
          const holderUnavailable =
            !holder ||
            holder.status === 'OFFLINE' ||
            holder.status === 'ERROR' ||
            (holder.current_task_id && holder.current_task_id !== existingTaskId);
          const taskInactive =
            !lockTask ||
            ['DONE', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'PLANNED', 'READY'].includes(
              String(lockTask.status)
            );
          if (!(holderUnavailable || taskInactive)) {
            return {
              success: false,
              holderAgentId: existingHolder,
              expiresAt: existingExpires
            };
          }
          // fall through → replace stale lock
        }
      }

      // Insert or replace lock
      this.db.prepare(`
        INSERT INTO workspace_locks (file_path, agent_id, task_id, project_id, acquired_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          agent_id = excluded.agent_id,
          task_id = excluded.task_id,
          project_id = excluded.project_id,
          acquired_at = excluded.acquired_at,
          expires_at = excluded.expires_at;
      `).run(filePath, agentId, taskId, projectId, now, expiresAt);

      return {
        success: true,
        holderAgentId: agentId,
        expiresAt
      };
    });
  }

  releaseLock(filePath: string, agentId: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM workspace_locks WHERE file_path = ? AND agent_id = ?;
    `).run(filePath, agentId);

    return result.changes > 0;
  }

  releaseAllForTask(taskId: string): number {
    const result = this.db.prepare('DELETE FROM workspace_locks WHERE task_id = ?;').run(taskId);
    return Number(result.changes);
  }

  /** Drop expired + orphan locks (holder not BUSY on that task). */
  purgeStaleLocks(): number {
    const now = Date.now();
    const expired = Number(
      this.db.prepare('DELETE FROM workspace_locks WHERE expires_at <= ?;').run(now).changes
    );
    const rows = this.db.prepare('SELECT file_path, agent_id, task_id FROM workspace_locks;').all();
    let orphan = 0;
    for (const row of rows) {
      const agentId = String(row.agent_id);
      const taskId = String(row.task_id || '');
      const holder = this.db
        .prepare('SELECT status, current_task_id FROM agents WHERE id = ?;')
        .get(agentId) as { status?: string; current_task_id?: string } | undefined;
      const task = taskId
        ? (this.db.prepare('SELECT status FROM tasks WHERE id = ?;').get(taskId) as
            | { status?: string }
            | undefined)
        : undefined;
      const staleAgent =
        !holder ||
        holder.status !== 'BUSY' ||
        holder.current_task_id !== taskId;
      const staleTask =
        !task ||
        !['RUNNING', 'ASSIGNED', 'DISPATCHING', 'VERIFYING', 'REVIEWING', 'IN_PROGRESS'].includes(
          String(task.status)
        );
      if (staleAgent || staleTask) {
        orphan += Number(
          this.db.prepare('DELETE FROM workspace_locks WHERE file_path = ?;').run(String(row.file_path))
            .changes
        );
      }
    }
    return expired + orphan;
  }

  getLock(filePath: string): WorkspaceLock | undefined {
    const row = this.db.prepare('SELECT * FROM workspace_locks WHERE file_path = ?;').get(filePath);
    if (!row) return undefined;

    return {
      filePath: String(row.file_path),
      agentId: String(row.agent_id),
      taskId: String(row.task_id),
      projectId: String(row.project_id),
      acquiredAt: Number(row.acquired_at),
      expiresAt: Number(row.expires_at)
    };
  }

  listActive(): WorkspaceLock[] {
    const now = Date.now();
    const rows = this.db.prepare('SELECT * FROM workspace_locks WHERE expires_at > ?;').all(now);
    return rows.map((r) => ({
      filePath: String(r.file_path),
      agentId: String(r.agent_id),
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      acquiredAt: Number(r.acquired_at),
      expiresAt: Number(r.expires_at)
    }));
  }

  pruneExpired(): number {
    const now = Date.now();
    const result = this.db.prepare('DELETE FROM workspace_locks WHERE expires_at < ?;').run(now);
    return Number(result.changes);
  }
}

export class QualityRepository {
  constructor(private db: IDatabase) {}

  recordCheck(check: Omit<QualityCheckResult, 'id' | 'executedAt'>): QualityCheckResult {
    const id = randomUUID();
    const now = Date.now();
    const fullCheck: QualityCheckResult = {
      ...check,
      id,
      executedAt: now
    };

    this.db.prepare(`
      INSERT INTO quality_checks (
        id, task_id, project_id, commit_sha, check_type,
        status, command, exit_code, output_summary, evidence_path, executed_at, criterion
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      fullCheck.id,
      fullCheck.taskId,
      fullCheck.projectId,
      fullCheck.commitSha,
      fullCheck.checkType,
      fullCheck.status,
      fullCheck.command || null,
      fullCheck.exitCode,
      fullCheck.outputSummary,
      fullCheck.evidencePath || null,
      fullCheck.executedAt,
      fullCheck.criterion ?? null
    );

    return fullCheck;
  }

  beginVerification(taskId: string, projectId: string): QualityCheckResult {
    return this.db.transaction(() => {
      this.deleteByTask(taskId);
      return this.recordCheck({
        taskId, projectId, commitSha: 'pending', checkType: 'DIFF_INSPECTION',
        status: 'UNKNOWN', exitCode: -1, outputSummary: 'Verification has not completed.'
      });
    });
  }

  finishVerification(id: string): void {
    this.db.prepare('DELETE FROM quality_checks WHERE id = ?').run(id);
  }

  deleteByTask(taskId: string): void {
    this.db.prepare('DELETE FROM quality_checks WHERE task_id = ?;').run(taskId);
  }

  deleteByMissionTasks(taskIds: string[]): number {
    if (taskIds.length === 0) return 0;
    let n = 0;
    for (const id of taskIds) {
      n += Number(this.db.prepare('DELETE FROM quality_checks WHERE task_id = ?;').run(id).changes);
    }
    return n;
  }

  listByTask(taskId: string): QualityCheckResult[] {
    const rows = this.db.prepare('SELECT * FROM quality_checks WHERE task_id = ? ORDER BY executed_at DESC;').all(taskId);
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      commitSha: String(r.commit_sha),
      checkType: String(r.check_type) as any,
      criterion: r.criterion == null ? undefined : String(r.criterion),
      status: String(r.status) as any,
      command: r.command ? String(r.command) : undefined,
      exitCode: Number(r.exit_code),
      outputSummary: String(r.output_summary),
      evidencePath: r.evidence_path ? String(r.evidence_path) : undefined,
      executedAt: Number(r.executed_at)
    }));
  }
}

export class AuditRepository {
  constructor(private db: IDatabase) {}

  log(actorId: string, actorType: 'USER' | 'AGENT' | 'SYSTEM', action: string, resource: string, resourceId: string, details: Record<string, unknown>): void {
    const id = randomUUID();
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO audit_logs (id, actor_id, actor_type, action, resource, resource_id, details, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run(id, actorId, actorType, action, resource, resourceId, JSON.stringify(details), now);
  }

  list(limit: number = 100): AuditLog[] {
    const rows = this.db.prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?;').all(limit);
    return rows.map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      actorType: String(r.actor_type) as any,
      action: String(r.action),
      resource: String(r.resource),
      resourceId: String(r.resource_id),
      details: JSON.parse(String(r.details || '{}')),
      timestamp: Number(r.timestamp)
    }));
  }
}

export class WorkflowRepository {
  constructor(private db: IDatabase) {}

  create(wf: Omit<WorkflowInstance, 'id' | 'createdAt' | 'updatedAt'>): WorkflowInstance {
    const id = randomUUID();
    const now = Date.now();
    const instance: WorkflowInstance = {
      ...wf,
      id,
      createdAt: now,
      updatedAt: now
    };

    this.db.prepare(`
      INSERT INTO workflow_instances (id, project_id, name, status, current_step_index, steps, context, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      instance.id,
      instance.projectId,
      instance.name,
      instance.status,
      instance.currentStepIndex,
      JSON.stringify(instance.steps),
      JSON.stringify(instance.context),
      instance.createdAt,
      instance.updatedAt
    );

    return instance;
  }

  findById(id: string): WorkflowInstance | undefined {
    const row = this.db.prepare('SELECT * FROM workflow_instances WHERE id = ?;').get(id);
    if (!row) return undefined;

    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      status: String(row.status) as any,
      currentStepIndex: Number(row.current_step_index),
      steps: JSON.parse(String(row.steps || '[]')),
      context: JSON.parse(String(row.context || '{}')),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }

  update(wf: WorkflowInstance): boolean {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE workflow_instances
      SET status = ?, current_step_index = ?, steps = ?, context = ?, updated_at = ?
      WHERE id = ?;
    `).run(
      wf.status,
      wf.currentStepIndex,
      JSON.stringify(wf.steps),
      JSON.stringify(wf.context),
      now,
      wf.id
    );

    return result.changes > 0;
  }

  list(): WorkflowInstance[] {
    const rows = this.db.prepare('SELECT * FROM workflow_instances ORDER BY created_at DESC;').all();
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      status: String(r.status) as any,
      currentStepIndex: Number(r.current_step_index),
      steps: JSON.parse(String(r.steps || '[]')),
      context: JSON.parse(String(r.context || '{}')),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    }));
  }
}

export class MissionRepository {
  constructor(private db: IDatabase) {}

  create(mission: Omit<Mission, 'id' | 'createdAt' | 'updatedAt'>): Mission {
    const id = randomUUID();
    const now = Date.now();
    const fullMission: Mission = {
      ...mission,
      id,
      createdAt: now,
      updatedAt: now
    };

    this.db.prepare(`
      INSERT INTO missions (
        id, project_id, title, description, status, priority, risk_level,
        acceptance_criteria, planned_task_ids, git_branch, delivery_url,
        pr_number, context, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      fullMission.id,
      fullMission.projectId,
      fullMission.title,
      fullMission.description,
      fullMission.status,
      fullMission.priority,
      fullMission.riskLevel,
      JSON.stringify(fullMission.acceptanceCriteria),
      JSON.stringify(fullMission.plannedTaskIds),
      fullMission.gitBranch || null,
      fullMission.deliveryUrl || null,
      fullMission.prNumber || null,
      JSON.stringify(fullMission.context || {}),
      fullMission.createdAt,
      fullMission.updatedAt,
      fullMission.completedAt || null
    );

    return fullMission;
  }

  findById(id: string): Mission | undefined {
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?;').get(id);
    return row ? this.mapRowToMission(row) : undefined;
  }

  list(filters?: { projectId?: string; status?: MissionStatus }): Mission[] {
    let sql = 'SELECT * FROM missions WHERE 1=1';
    const params: unknown[] = [];
    if (filters?.projectId) {
      sql += ' AND project_id = ?';
      params.push(filters.projectId);
    }
    if (filters?.status) {
      sql += ' AND status = ?';
      params.push(filters.status);
    }
    sql += ' ORDER BY created_at DESC;';
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => this.mapRowToMission(r));
  }

  update(mission: Mission): boolean {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE missions
      SET title = ?, description = ?, status = ?, priority = ?, risk_level = ?,
          acceptance_criteria = ?, planned_task_ids = ?, git_branch = ?,
          delivery_url = ?, pr_number = ?, context = ?, updated_at = ?, completed_at = ?
      WHERE id = ?;
    `).run(
      mission.title,
      mission.description,
      mission.status,
      mission.priority,
      mission.riskLevel,
      JSON.stringify(mission.acceptanceCriteria),
      JSON.stringify(mission.plannedTaskIds),
      mission.gitBranch || null,
      mission.deliveryUrl || null,
      mission.prNumber || null,
      JSON.stringify(mission.context || {}),
      now,
      mission.completedAt || null,
      mission.id
    );
    return result.changes > 0;
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM missions WHERE id = ?;').run(id);
    return result.changes > 0;
  }

  updateStatus(id: string, status: MissionStatus, metadata?: { deliveryUrl?: string; prNumber?: number }): boolean {
    const now = Date.now();
    let sql = 'UPDATE missions SET status = ?, updated_at = ?';
    const params: unknown[] = [status, now];

    if (metadata?.deliveryUrl !== undefined) {
      sql += ', delivery_url = ?';
      params.push(metadata.deliveryUrl);
    }
    if (metadata?.prNumber !== undefined) {
      sql += ', pr_number = ?';
      params.push(metadata.prNumber);
    }
    if (status === 'COMPLETED') {
      sql += ', completed_at = ?';
      params.push(now);
    }

    sql += ' WHERE id = ?;';
    params.push(id);

    const result = this.db.prepare(sql).run(...params);
    return result.changes > 0;
  }

  private mapRowToMission(row: Record<string, unknown>): Mission {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      title: String(row.title),
      description: String(row.description || ''),
      status: String(row.status) as MissionStatus,
      priority: String(row.priority) as any,
      riskLevel: String(row.risk_level) as any,
      acceptanceCriteria: JSON.parse(String(row.acceptance_criteria || '[]')),
      plannedTaskIds: JSON.parse(String(row.planned_task_ids || '[]')),
      gitBranch: row.git_branch ? String(row.git_branch) : null,
      deliveryUrl: row.delivery_url ? String(row.delivery_url) : null,
      prNumber: row.pr_number ? Number(row.pr_number) : null,
      context: JSON.parse(String(row.context || '{}')),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: row.completed_at ? Number(row.completed_at) : null
    };
  }
}

export class UserRepository {
  constructor(private db: IDatabase) {}

  create(user: { id?: string; username: string; displayName: string; role: Role; passwordHash: string }): User {
    const id = user.id || `user-${randomUUID()}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO users (id, username, display_name, role, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?);
    `).run(id, user.username, user.displayName, user.role, user.passwordHash, now);

    return {
      id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      passwordHash: user.passwordHash,
      createdAt: now
    };
  }

  findByUsername(username: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?;').get(username);
    if (!row) return null;
    return this.mapRow(row as Record<string, unknown>);
  }

  findById(id: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?;').get(id);
    if (!row) return null;
    return this.mapRow(row as Record<string, unknown>);
  }

  list(): User[] {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC;').all();
    return rows.map((r: any) => this.mapRow(r as Record<string, unknown>));
  }

  updatePassword(username: string, newPasswordHash: string): boolean {
    const result = this.db.prepare('UPDATE users SET password_hash = ? WHERE username = ?;').run(newPasswordHash, username);
    return result.changes > 0;
  }

  delete(username: string): boolean {
    const result = this.db.prepare('DELETE FROM users WHERE username = ?;').run(username);
    return result.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): User {
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      role: String(row.role) as Role,
      passwordHash: String(row.password_hash),
      createdAt: Number(row.created_at)
    };
  }
}

export interface ChatMessage {
  id: string;
  missionId: string;
  taskId?: string | null;
  sender: 'USER' | 'AGENT' | 'SYSTEM';
  agentId?: string | null;
  content: string;
  filesChanged: string[];
  createdAt: number;
}

export class ChatRepository {
  constructor(private db: IDatabase) {}

  addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'>): ChatMessage {
    const id = randomUUID();
    const createdAt = Date.now();
    // Bound content size to keep SQLite lightweight
    const boundedContent = msg.content.length > 16000
      ? `${msg.content.slice(0, 15900)}\n...[truncated for lightweight DB storage]`
      : msg.content;

    this.db.prepare(`
      INSERT INTO chat_messages (id, mission_id, task_id, sender, agent_id, content, files_changed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      id,
      msg.missionId,
      msg.taskId || null,
      msg.sender,
      msg.agentId || null,
      boundedContent,
      JSON.stringify(msg.filesChanged || []),
      createdAt
    );

    // Keep at most 200 recent messages per mission
    this.db.prepare(`
      DELETE FROM chat_messages
      WHERE mission_id = ?
        AND id NOT IN (
          SELECT id FROM chat_messages
          WHERE mission_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 200
        );
    `).run(msg.missionId, msg.missionId);

    return {
      id,
      missionId: msg.missionId,
      taskId: msg.taskId || null,
      sender: msg.sender,
      agentId: msg.agentId || null,
      content: boundedContent,
      filesChanged: msg.filesChanged || [],
      createdAt
    };
  }

  listByMission(missionId: string, limit: number = 100): ChatMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT *, rowid AS sequence FROM chat_messages
        WHERE mission_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      ) ORDER BY created_at ASC, sequence ASC;
    `).all(missionId, limit);

    return rows.map((r) => ({
      id: String(r.id),
      missionId: String(r.mission_id),
      taskId: r.task_id ? String(r.task_id) : null,
      sender: String(r.sender) as any,
      agentId: r.agent_id ? String(r.agent_id) : null,
      content: String(r.content),
      filesChanged: JSON.parse(String(r.files_changed || '[]')),
      createdAt: Number(r.created_at)
    }));
  }

  clearByMission(missionId: string): void {
    this.db.prepare('DELETE FROM chat_messages WHERE mission_id = ?;').run(missionId);
  }
}

export interface ProjectChatMessage {
  id: string;
  projectId: string;
  sender: 'USER' | 'AGENT' | 'SYSTEM';
  agentId: string | null;
  content: string;
  filesChanged: string[];
  metadata: Record<string, unknown>;
  createdAt: number;
}

export class ProjectChatRepository {
  constructor(private db: IDatabase) {}

  addMessage(msg: {
    projectId: string;
    sender: 'USER' | 'AGENT' | 'SYSTEM';
    agentId?: string | null;
    content: string;
    filesChanged?: string[];
    metadata?: Record<string, unknown>;
    /** Original IDE timestamp for mirrored turns (default now) */
    createdAt?: number;
  }): ProjectChatMessage {
    const id = randomUUID();
    const createdAt =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) ? msg.createdAt : Date.now();
    const boundedContent = (msg.content || '').slice(0, 32_000);
    const metadata = msg.metadata || {};
    this.db.prepare(`
      INSERT INTO project_chat_messages (id, project_id, sender, agent_id, content, files_changed, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      id,
      msg.projectId,
      msg.sender,
      msg.agentId || null,
      boundedContent,
      JSON.stringify(msg.filesChanged || []),
      JSON.stringify(metadata),
      createdAt
    );

    this.db.prepare(`
      DELETE FROM project_chat_messages
      WHERE project_id = ?
        AND id NOT IN (
          SELECT id FROM project_chat_messages
          WHERE project_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 200
        );
    `).run(msg.projectId, msg.projectId);

    return {
      id,
      projectId: msg.projectId,
      sender: msg.sender,
      agentId: msg.agentId || null,
      content: boundedContent,
      filesChanged: msg.filesChanged || [],
      metadata,
      createdAt
    };
  }

  listByProject(projectId: string, limit: number = 100): ProjectChatMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT *, rowid AS sequence FROM project_chat_messages
        WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      ) ORDER BY created_at ASC, sequence ASC;
    `).all(projectId, limit);

    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      sender: String(r.sender) as any,
      agentId: r.agent_id ? String(r.agent_id) : null,
      content: String(r.content),
      filesChanged: JSON.parse(String(r.files_changed || '[]')),
      metadata: JSON.parse(String(r.metadata || '{}')),
      createdAt: Number(r.created_at)
    }));
  }

  clearByProject(projectId: string): void {
    this.db.prepare('DELETE FROM project_chat_messages WHERE project_id = ?;').run(projectId);
  }
}

export class MissionDirectiveRepository {
  constructor(private db: IDatabase) {}

  nextSeq(missionId: string): number {
    const row = this.db
      .prepare('SELECT MAX(seq) AS max_seq FROM mission_directives WHERE mission_id = ?;')
      .get(missionId);
    const max = row?.max_seq != null ? Number(row.max_seq) : 0;
    return max + 1;
  }

  supersedeActive(missionId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE mission_directives SET status = 'SUPERSEDED', updated_at = ?
         WHERE mission_id = ? AND status IN ('ACTIVE', 'PENDING');`
      )
      .run(now, missionId);
  }

  insert(directive: MissionDirective, options?: { supersedeActive?: boolean }): MissionDirective {
    if (options?.supersedeActive !== false) {
      this.supersedeActive(directive.missionId);
    }
    this.db
      .prepare(
        `INSERT INTO mission_directives (
          id, mission_id, seq, order_kind, executor, rationale, target_task_id,
          status, source, created_by, payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
      )
      .run(
        directive.id,
        directive.missionId,
        directive.seq,
        directive.order,
        directive.executor,
        directive.rationale,
        directive.targetTaskId || null,
        directive.status,
        directive.source,
        directive.createdBy,
        JSON.stringify(directive.payload || {}),
        directive.createdAt,
        directive.updatedAt
      );
    return directive;
  }

  markDone(id: string): boolean {
    const now = Date.now();
    const result = this.db
      .prepare(`UPDATE mission_directives SET status = 'DONE', updated_at = ? WHERE id = ?;`)
      .run(now, id);
    return result.changes > 0;
  }

  getActive(missionId: string): MissionDirective | null {
    const row = this.db
      .prepare(
        `SELECT * FROM mission_directives
         WHERE mission_id = ? AND status = 'ACTIVE'
         ORDER BY seq DESC LIMIT 1;`
      )
      .get(missionId);
    return row ? this.mapRow(row) : null;
  }

  listByMission(missionId: string, limit = 50): MissionDirective[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_directives
         WHERE mission_id = ?
         ORDER BY seq DESC LIMIT ?;`
      )
      .all(missionId, limit);
    return rows.map((r) => this.mapRow(r));
  }

  private mapRow(row: Record<string, unknown>): MissionDirective {
    return {
      id: String(row.id),
      missionId: String(row.mission_id),
      seq: Number(row.seq),
      order: String(row.order_kind) as MissionDirective['order'],
      executor: String(row.executor) as MissionDirective['executor'],
      rationale: String(row.rationale || ''),
      targetTaskId: row.target_task_id ? String(row.target_task_id) : null,
      status: String(row.status) as MissionDirective['status'],
      source: String(row.source) as MissionDirective['source'],
      createdBy: String(row.created_by || ''),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      payload: JSON.parse(String(row.payload || '{}'))
    };
  }
}

