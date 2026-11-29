/**
 * PAMC Mission Orchestration Engine (Section 6.1)
 * Coordinates high-level engineering missions, automated technical planning,
 * DAG task dependency progression, and overall delivery tracking.
 */

import type {
  MissionRepository,
  TaskRepository,
  ProjectRepository,
  AuditRepository
} from '../db/repositories.js';
import type {
  Mission,
  Task,
  TaskPriority,
  TaskRiskLevel
} from '../core/types.js';
import { technicalPlanner } from '../planning/planner.js';
import { loadProjectConventions } from '../planning/project-scanner.js';
import {
  buildInitialBrief,
  detectMissionComplexity,
  writeMissionBrief
} from './mission-brief.js';
import {
  formatProjectMemoryForPrompt,
  getProjectMemory,
  harvestProjectMemoryBaseline,
  isMemoryReadyForPlanning,
  memoryContentHash,
  refreshMemoryFreshness
} from '../memory/project-memory.js';
import { eventBus } from '../core/event-bus.js';
import type { BrainService } from '../brain/brain-service.js';
import { ensureMissionBrainContext } from '../brain/anti-brain.js';
import { resolveMissionPacketDir } from './mission-packet.js';

export class MissionEngine {
  constructor(
    private missionRepo: MissionRepository,
    private taskRepo: TaskRepository,
    private projectRepo: ProjectRepository,
    private auditRepo: AuditRepository,
    private brainService?: BrainService
  ) {}

  /**
   * Create a new engineering mission
   */
  async createMission(params: {
    projectId: string;
    title: string;
    description: string;
    priority?: TaskPriority;
    riskLevel?: TaskRiskLevel;
    acceptanceCriteria?: string[];
    gitBranch?: string;
    autoPlan?: boolean;
    context?: Record<string, unknown>;
  }): Promise<{ mission: Mission; tasks: Task[] }> {
    const project = this.projectRepo.findById(params.projectId);
    if (!project) {
      throw new Error(`Project ${params.projectId} not found`);
    }

    const initialContext = { ...(params.context || {}) };
    if (!initialContext.packetDir) {
      initialContext.packetDir = resolveMissionPacketDir(
        { id: 'pending', title: params.title, context: initialContext },
        project.repoPath
      ).relativeDir;
    }

    const mission = this.missionRepo.create({
      projectId: params.projectId,
      title: params.title,
      description: params.description,
      status: 'DRAFT',
      priority: params.priority || 'HIGH',
      riskLevel: params.riskLevel || 'MEDIUM',
      acceptanceCriteria: params.acceptanceCriteria || [],
      plannedTaskIds: [],
      gitBranch: params.gitBranch || `mission/${params.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}`,
      context: initialContext
    });
    // Anti = sole AI brain (Chief of Staff)
    if (this.brainService) {
      this.brainService.attachBrain(mission);
    } else {
      ensureMissionBrainContext(mission);
      this.missionRepo.update(mission);
    }

    this.auditRepo.log(
      'system',
      'SYSTEM',
      'CREATE_MISSION',
      'missions',
      mission.id,
      { title: mission.title, projectId: mission.projectId }
    );

    eventBus.publish('mission.created' as any, { mission });

    if (params.autoPlan !== false) {
      return this.planMission(mission.id);
    }

    return { mission, tasks: [] };
  }

  /**
   * Analyze project workspace and decompose mission into an executable task DAG
   */
  async planMission(missionId: string): Promise<{ mission: Mission; tasks: Task[] }> {
    const mission = this.missionRepo.findById(missionId);
    if (!mission) {
      throw new Error(`Mission ${missionId} not found`);
    }

    const project = this.projectRepo.findById(mission.projectId);
    if (!project) {
      throw new Error(`Project ${mission.projectId} not found`);
    }

    // 1. Analyze repository architecture (supporting targeted sub-app/module path)
    const targetRepoPath =
      typeof mission.context?.targetRepoPath === 'string' && mission.context.targetRepoPath.trim()
        ? mission.context.targetRepoPath.trim()
        : project.repoPath;
    const repoProfile = await technicalPlanner.analyzeRepository(targetRepoPath);

    // 1b. Project Memory (Cursor-owned understanding) — required spine for Anti↔Cursor continuity
    let memory = refreshMemoryFreshness(getProjectMemory(project), targetRepoPath);
    if (!isMemoryReadyForPlanning(memory)) {
      memory = await harvestProjectMemoryBaseline(targetRepoPath);
      this.projectRepo.updateProjectMemory(project.id, memory);
      project.projectMemory = memory;
    } else if (memory.status === 'STALE') {
      // Keep Cursor notes; refresh baseline rules digest/fingerprint only
      const baseline = await harvestProjectMemoryBaseline(targetRepoPath);
      memory = {
        ...memory,
        rulesFingerprint: baseline.rulesFingerprint,
        rulesDigest: baseline.rulesDigest || memory.rulesDigest,
        stack: memory.stack.length ? memory.stack : baseline.stack,
        frameworks: memory.frameworks.length ? memory.frameworks : baseline.frameworks,
        moduleMap: memory.moduleMap.length ? memory.moduleMap : baseline.moduleMap,
        status: memory.architectureNotes ? 'WARMED' : 'BASELINE',
        updatedAt: Date.now(),
        updatedBy: 'pamc_harvest'
      };
      this.projectRepo.updateProjectMemory(project.id, memory);
      project.projectMemory = memory;
    }

    // 1c. Seed Mission Brief from Project Memory (Anti reads this — not cold repo)
    const conventions = loadProjectConventions(targetRepoPath);
    const complexity = detectMissionComplexity(mission);
    const memoryDigest = formatProjectMemoryForPrompt(memory);
    const brief = buildInitialBrief({
      mission,
      project,
      repoPath: targetRepoPath,
      stack: memory.stack.length
        ? [...memory.stack, ...memory.frameworks]
        : [...repoProfile.languages, ...repoProfile.frameworks],
      conventions,
      projectMemoryDigest: memoryDigest,
      projectMemoryVersion: memory.version,
      projectMemoryHash: memoryContentHash(memory)
    });
    if (memory.architectureNotes && !brief.architectureNotes) {
      brief.architectureNotes = memory.architectureNotes.slice(0, 4000);
    }
    writeMissionBrief(mission, brief);

    // 2. Generate planned task definitions (SIMPLE → solo Anti; else full DAG)
    const plannedDefinitions = technicalPlanner.decomposeMission({
      mission,
      repoProfile
    });

    const createdTasks: Task[] = [];
    const taskIndexMap = new Map<number, string>(); // index -> taskId

    // 3. Persist tasks in dependency order
    for (let i = 0; i < plannedDefinitions.length; i++) {
      const def = plannedDefinitions[i];

      // Resolve dependency IDs from previous tasks
      const dependencyTaskIds = def.dependencyIndices
        .map((idx) => taskIndexMap.get(idx))
        .filter((id): id is string => Boolean(id));

      const isFirstTask = dependencyTaskIds.length === 0;

      const task = this.taskRepo.create({
        projectId: mission.projectId,
        missionId: mission.id,
        title: def.title,
        description: def.description,
        status: isFirstTask ? 'READY' : 'PLANNED',
        priority: def.priority,
        riskLevel: def.riskLevel,
        requiredRole: def.requiredRole,
        requiredSpecialization: def.requiredSpecialization,
        dependencies: dependencyTaskIds,
        acceptanceCriteria: def.acceptanceCriteria,
        filesAffected: def.filesAffected,
        scopePolicy: def.scopePolicy,
        gitBranch: mission.gitBranch,
        workspacePath: targetRepoPath
      });

      taskIndexMap.set(i, task.id);
      createdTasks.push(task);
    }

    // 4. Update mission with planned task IDs, brief, brain, and RUNNING status
    ensureMissionBrainContext(mission);
    mission.plannedTaskIds = createdTasks.map((t) => t.id);
    mission.status = 'RUNNING';
    this.missionRepo.update(mission);

    let brainDirective = null as null | { order: string; source: string; id: string };
    if (this.brainService) {
      const directive = this.brainService.ensureActiveDirective({
        mission,
        tasks: createdTasks,
        memory
      });
      brainDirective = { order: directive.order, source: directive.source, id: directive.id };
    }

    this.auditRepo.log(
      'system',
      'SYSTEM',
      'PLAN_MISSION',
      'missions',
      mission.id,
      {
        plannedTaskCount: createdTasks.length,
        taskIds: mission.plannedTaskIds,
        complexity,
        executionMode: brief.executionMode,
        projectMemoryStatus: memory.status,
        projectMemoryVersion: memory.version,
        brainProvider: 'antigravity',
        brainDirective
      }
    );

    eventBus.publish('mission.planned' as any, {
      missionId: mission.id,
      taskCount: createdTasks.length
    });

    return { mission, tasks: createdTasks };
  }

  /**
   * Synchronize mission status based on its underlying task DAG progression
   * Automatically advances dependent tasks when prerequisites are completed
   */
  syncMissionStatus(missionId: string): Mission {
    const mission = this.missionRepo.findById(missionId);
    if (!mission) {
      throw new Error(`Mission ${missionId} not found`);
    }

    const tasks = this.taskRepo.listByMission(missionId);
    if (tasks.length === 0) {
      return mission;
    }

    const completedTasks = new Set(
      tasks
        .filter((t) => t.status === 'DONE' || t.status === 'DELIVERED' || t.status === 'VERIFIED')
        .map((t) => t.id)
    );

    // Advance dependent tasks whose prerequisites are now complete
    for (const task of tasks) {
      if (task.status === 'PLANNED' || task.status === 'DRAFT') {
        const allDepsSatisfied = task.dependencies.every((depId) => completedTasks.has(depId));
        if (allDepsSatisfied) {
          this.taskRepo.updateStatus(task.id, 'READY');
          eventBus.publish('task.ready' as any, { taskId: task.id, missionId });
        }
      }
    }

    // Re-evaluate aggregate mission status
    const refreshedTasks = this.taskRepo.listByMission(missionId);
    const hasFailure = refreshedTasks.some((t) => t.status === 'FAILED' || t.status === 'REJECTED');
    const hasBlocked = refreshedTasks.some((t) => t.status === 'BLOCKED');
    const hasWaitingApproval = refreshedTasks.some((t) => t.status === 'WAITING_FOR_HUMAN');
    const allDone = refreshedTasks.every((t) => t.status === 'DONE' || t.status === 'DELIVERED');

    let newStatus = mission.status;
    if (allDone) {
      newStatus = 'COMPLETED';
    } else if (hasFailure) {
      newStatus = 'FAILED';
    } else if (hasBlocked) {
      newStatus = 'FAILED'; // Stop and notify on block
    } else if (hasWaitingApproval) {
      newStatus = 'WAITING_APPROVAL';
    } else {
      newStatus = 'RUNNING';
    }

    if (newStatus !== mission.status) {
      mission.status = newStatus;
      if (newStatus === 'COMPLETED') {
        mission.completedAt = Date.now();
      }
      this.missionRepo.update(mission);

      eventBus.publish('mission.status_changed' as any, {
        missionId: mission.id,
        status: newStatus
      });
    }

    return mission;
  }

  /**
   * Finalize mission delivery with verified Git commit and Pull Request URL
   */
  deliverMission(params: {
    missionId: string;
    deliveryUrl: string;
    prNumber?: number;
  }): Mission {
    const mission = this.missionRepo.findById(params.missionId);
    if (!mission) {
      throw new Error(`Mission ${params.missionId} not found`);
    }

    // Verify all planned tasks are actually completed before delivery (Mandate V3 truthfulness)
    const tasks = this.taskRepo.listByMission(params.missionId);
    const hasUnfinished = tasks.some((t) => t.status !== 'DONE' && t.status !== 'DELIVERED');
    if (hasUnfinished) {
      throw new Error(`Cannot deliver mission ${params.missionId}: All underlying tasks must be DONE or DELIVERED before final mission delivery.`);
    }

    mission.status = 'COMPLETED';
    mission.deliveryUrl = params.deliveryUrl;
    mission.prNumber = params.prNumber || null;
    mission.completedAt = Date.now();

    this.missionRepo.update(mission);

    this.auditRepo.log(
      'system',
      'SYSTEM',
      'DELIVER_MISSION',
      'missions',
      mission.id,
      { deliveryUrl: params.deliveryUrl, prNumber: params.prNumber }
    );

    eventBus.publish('mission.delivered' as any, {
      missionId: mission.id,
      deliveryUrl: params.deliveryUrl,
      prNumber: params.prNumber
    });

    return mission;
  }
}
