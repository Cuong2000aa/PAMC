/**
 * PAMC Autonomous Mission Runner
 * Coordinates autonomous DAG execution, workspace file lease mutual exclusion,
 * agent dispatching, quality gate enforcement, independent code reviews,
 * and delivery progression until mission completion.
 */

import type {
  MissionRepository,
  TaskRepository,
  ProjectRepository,
  AgentRepository,
  AuditRepository,
  QualityRepository
} from '../db/repositories.js';
import type {
  Mission,
  Task,
  Project,
  Agent,
  TaskStatus
} from '../core/types.js';
import { MissionEngine } from './mission-engine.js';
import { TaskDispatcher } from '../controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../controlplane/task-lifecycle.js';
import { WorkspaceManager, type WorkspaceSnapshot, type WorkspaceDelta } from '../workspace/workspace-manager.js';
import { QualityVerificationEngine, type VerificationReport } from '../quality/verification-engine.js';
import { ReviewEngine, type ReviewAssessment } from '../review/review-engine.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { GitManager } from '../git/git-manager.js';
import { isRoleCompatible as isDepartmentRoleCompatible } from '../controlplane/role-matrix.js';
import {
  appendHandoff,
  buildInitialBrief,
  formatBriefForPrompt,
  readMissionBrief,
  resolveConventionsForTask,
  writeMissionBrief
} from './mission-brief.js';
import {
  formatProjectMemoryForPrompt,
  getProjectMemory,
  memoryContentHash,
  refreshMemoryFreshness
} from '../memory/project-memory.js';
import {
  formatRolePacksForPrompt,
  resolveRolePackIdsForTask
} from '../roles/role-packs.js';
import { eventBus } from '../core/event-bus.js';
import type { BrainService } from '../brain/brain-service.js';
import {
  formatAntiBrainPrompt,
  isTaskAllowedByDirective,
  preferredProviderForDirective
} from '../brain/anti-brain.js';

export interface MissionRunOptions {
  maxConcurrency?: number;
  autoDeliver?: boolean;
  preferredAgentId?: string;
  requireHumanSignoffOnHighRisk?: boolean;
  commands?: {
    testCommand?: string;
    lintCommand?: string;
    buildCommand?: string;
  };
}

export interface TaskExecutionSummary {
  taskId: string;
  taskTitle: string;
  agentId: string;
  status: TaskStatus;
  durationMs: number;
  filesModified: string[];
  qualityPassed: boolean;
  reviewVerdict: string;
  error?: string;
}

export interface MissionRunResult {
  missionId: string;
  status: 'COMPLETED' | 'WAITING_APPROVAL' | 'FAILED' | 'PAUSED';
  completedTasks: TaskExecutionSummary[];
  failedTask?: TaskExecutionSummary;
  pausedTaskId?: string;
  deliveryUrl?: string;
  prNumber?: number | null;
  message: string;
}

export class MissionRunner {
  private activeRuns = new Map<string, boolean>(); // missionId -> isRunning

  constructor(
    private missionRepo: MissionRepository,
    private taskRepo: TaskRepository,
    private projectRepo: ProjectRepository,
    private agentRepo: AgentRepository,
    private qualityRepo: QualityRepository,
    private auditRepo: AuditRepository,
    private missionEngine: MissionEngine,
    private dispatcher: TaskDispatcher,
    private lifecycle: TaskLifecycleManager,
    private workspaceManager: WorkspaceManager,
    private qualityEngine: QualityVerificationEngine,
    private reviewEngine: ReviewEngine,
    private adapterRegistry: AdapterRegistry,
    private gitManager: GitManager = new GitManager(),
    private brainService?: BrainService
  ) {}

  /**
   * Execute an engineering mission DAG autonomously to completion or human checkpoint
   */
  async executeMission(
    missionId: string,
    options: MissionRunOptions = {}
  ): Promise<MissionRunResult> {
    const mission = this.missionRepo.findById(missionId);
    if (!mission) {
      throw new Error(`Mission ${missionId} not found`);
    }

    const project = this.projectRepo.findById(mission.projectId);
    if (!project) {
      throw new Error(`Project ${mission.projectId} not found`);
    }

    if (this.activeRuns.get(missionId)) {
      return {
        missionId,
        status: 'PAUSED',
        completedTasks: [],
        message: `Mission ${missionId} is already running an active execution loop.`
      };
    }

    this.activeRuns.set(missionId, true);
    const completedTasks: TaskExecutionSummary[] = [];
    let lastFailedTaskId: string | null = null;

    // Attach Anti brain + seed directive before DAG loop
    if (this.brainService) {
      this.brainService.attachBrain(mission);
      const mem = refreshMemoryFreshness(getProjectMemory(project), project.repoPath);
      const directive = this.brainService.ensureActiveDirective({
        mission,
        tasks: this.taskRepo.listByMission(missionId),
        memory: mem,
        requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
      });
      this.auditRepo.log('system', 'SYSTEM', 'BRAIN_DIRECTIVE', 'missions', missionId, {
        order: directive.order,
        executor: directive.executor,
        source: directive.source,
        rationale: directive.rationale
      });
    }

    this.auditRepo.log(
      'system',
      'SYSTEM',
      'START_MISSION_EXECUTION',
      'missions',
      missionId,
      { options, brainProvider: 'antigravity' }
    );

    eventBus.publish('mission.execution_started' as any, {
      missionId,
      timestamp: Date.now()
    });

    try {
      // Main autonomous DAG traversal loop
      while (this.activeRuns.get(missionId)) {
        // 1. Synchronize DAG dependency states
        this.missionEngine.syncMissionStatus(missionId);
        const currentMission = this.missionRepo.findById(missionId)!;

        // Check terminal or paused conditions
        if (currentMission.status === 'COMPLETED') {
          return {
            missionId,
            status: 'COMPLETED',
            completedTasks,
            deliveryUrl: currentMission.deliveryUrl || undefined,
            prNumber: currentMission.prNumber,
            message: 'All tasks in mission DAG completed and verified successfully.'
          };
        }

        if (currentMission.status === 'WAITING_APPROVAL') {
          const pausedTask = this.taskRepo.listByMission(missionId).find((t) => t.status === 'WAITING_FOR_HUMAN');
          return {
            missionId,
            status: 'WAITING_APPROVAL',
            completedTasks,
            pausedTaskId: pausedTask?.id,
            message: `Mission paused at task "${pausedTask?.title || 'Unknown'}" awaiting human signoff.`
          };
        }

        if (currentMission.status === 'FAILED') {
          const failedTask = this.taskRepo.listByMission(missionId).find((t) => t.status === 'FAILED' || t.status === 'REJECTED');
          return {
            missionId,
            status: 'FAILED',
            completedTasks,
            failedTask: failedTask
              ? {
                  taskId: failedTask.id,
                  taskTitle: failedTask.title,
                  agentId: failedTask.assignedAgentId || 'UNKNOWN',
                  status: failedTask.status,
                  durationMs: 0,
                  filesModified: [],
                  qualityPassed: false,
                  reviewVerdict: 'REJECTED',
                  error: 'Task failed during execution or review.'
                }
              : undefined,
            message: `Mission failed at task "${failedTask?.title || 'Unknown'}".`
          };
        }

        // 2. Fetch tasks ready for execution
        const allTasks = this.taskRepo.listByMission(missionId);
        const readyTasks = allTasks.filter((t) => t.status === 'READY');

        if (readyTasks.length === 0) {
          // If no tasks are READY, check if any are RUNNING or if all are DONE
          const runningTasks = allTasks.filter((t) => t.status === 'RUNNING');
          const allFinished = allTasks.every((t) => t.status === 'DONE' || t.status === 'DELIVERED');

          if (allFinished) {
            // Trigger mission delivery
            return await this.finalizeDelivery(mission, project, completedTasks, options);
          }

          if (runningTasks.length > 0) {
            // Wait for in-flight tasks
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }

          // Neither ready nor running, but not all finished: check blocked/deadlock
          const plannedTasks = allTasks.filter((t) => t.status === 'PLANNED' || t.status === 'DRAFT');
          if (plannedTasks.length > 0) {
            throw new Error(
              `DAG deadlock detected: ${plannedTasks.length} tasks remain unstarted, but no tasks are ready. Check task dependencies.`
            );
          }

          break;
        }

        // 3. Consult Anti Brain directive before dispatch
        let runOptions = { ...options };
        if (this.brainService) {
          const mem = refreshMemoryFreshness(getProjectMemory(project), project.repoPath);
          const directive = this.brainService.ensureActiveDirective({
            mission: currentMission,
            tasks: allTasks,
            memory: mem,
            lastFailedTaskId,
            requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
          });

          if (directive.order === 'ESCALATE_HUMAN') {
            return {
              missionId,
              status: 'WAITING_APPROVAL',
              completedTasks,
              pausedTaskId: directive.targetTaskId || readyTasks[0]?.id,
              message: `Anti Brain escalated to human: ${directive.rationale}`
            };
          }
          if (directive.order === 'COMPLETE') {
            return await this.finalizeDelivery(mission, project, completedTasks, options);
          }

          const preferred = preferredProviderForDirective(directive);
          if (preferred) {
            const preferredAgent = this.agentRepo
              .list()
              .find((a) => a.provider === preferred && a.status !== 'OFFLINE' && a.status !== 'ERROR');
            if (preferredAgent) {
              runOptions = { ...runOptions, preferredAgentId: preferredAgent.id };
            }
          }
        }

        // 4. Process the next ready task allowed by brain
        let task = readyTasks[0];
        if (this.brainService) {
          const active = this.brainService.getStatus({
            mission: currentMission,
            tasks: allTasks,
            memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          }).active;
          const allowed = readyTasks.find((t) => isTaskAllowedByDirective(t, active));
          if (!allowed) {
            // Brain order does not match READY set yet — refresh and wait briefly
            this.brainService.refreshAfterTask({
              mission: currentMission,
              tasks: allTasks,
              memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath),
              lastFailedTaskId,
              requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
            });
            await new Promise((resolve) => setTimeout(resolve, 200));
            continue;
          }
          task = allowed;
        }

        const taskResult = await this.executeSingleTask(task, project, runOptions);

        if (taskResult.status === 'DONE' || taskResult.status === 'VERIFIED') {
          completedTasks.push(taskResult);
          lastFailedTaskId = null;
          if (this.brainService) {
            this.brainService.refreshAfterTask({
              mission: this.missionRepo.findById(missionId)!,
              tasks: this.taskRepo.listByMission(missionId),
              memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath),
              requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
            });
          }
        } else if (taskResult.status === 'WAITING_FOR_HUMAN') {
          return {
            missionId,
            status: 'WAITING_APPROVAL',
            completedTasks,
            pausedTaskId: task.id,
            message: `Task "${task.title}" requires human signoff. Execution paused.`
          };
        } else {
          lastFailedTaskId = task.id;
          if (this.brainService) {
            const rework = this.brainService.refreshAfterTask({
              mission: this.missionRepo.findById(missionId)!,
              tasks: this.taskRepo.listByMission(missionId),
              memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath),
              lastFailedTaskId,
              requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
            });
            if (rework.order === 'REWORK') {
              // Stay in loop: policy will prefer Cursor rework; mark task READY again if FAILED
              if (taskResult.status === 'FAILED') {
                this.taskRepo.updateStatus(task.id, 'READY');
                continue;
              }
            }
          }
          return {
            missionId,
            status: 'FAILED',
            completedTasks,
            failedTask: taskResult,
            message: `Task "${task.title}" failed: ${taskResult.error || 'Execution failure'}`
          };
        }
      }

      return {
        missionId,
        status: 'PAUSED',
        completedTasks,
        message: 'Mission execution loop stopped.'
      };
    } finally {
      this.activeRuns.delete(missionId);
    }
  }

  /**
   * Execute a single task end-to-end within the mission workflow
   */
  private async executeSingleTask(
    task: Task,
    project: Project,
    options: MissionRunOptions
  ): Promise<TaskExecutionSummary> {
    const startTime = Date.now();
    const mission = task.missionId ? this.missionRepo.findById(task.missionId) : undefined;
    const repoPath =
      task.workspacePath ||
      (typeof mission?.context?.targetRepoPath === 'string' ? mission.context.targetRepoPath : '') ||
      project.repoPath;
    let agent: Agent | null = null;
    let preSnapshot: WorkspaceSnapshot | null = null;
    let filesModified: string[] = [];
    let briefPromptLen = 0;
    const filesToLock = task.filesAffected && task.filesAffected.length > 0
      ? task.filesAffected
      : ['src']; // Default lock boundary

    try {
      // 1. Select eligible agent
      agent = this.resolveAgent(task, options.preferredAgentId);
      if (!agent) {
        throw new Error(`No eligible agent found for role "${task.requiredRole}" and specialization "${task.requiredSpecialization}"`);
      }

      // 2. Acquire workspace file locks (Decision Q7)
      for (const filePath of filesToLock) {
        this.workspaceManager.acquireLock(filePath, agent.id, task.id, project.id, 300_000);
      }

      // 3. Dispatch & lease task
      const dispatchResult = this.dispatcher.pushTask(task.id, agent.id, 300_000);
      if (!dispatchResult.success) {
        throw new Error(`Failed to dispatch task ${task.id}: ${dispatchResult.error}`);
      }

      // 4. Capture pre-execution workspace snapshot (Attribution tracking)
      preSnapshot = await this.workspaceManager.takeSnapshot(repoPath);

      // 5. Transition to RUNNING
      this.lifecycle.transitionTask(task.id, 'RUNNING', project, {
        actorId: agent.id,
        actorType: 'AGENT',
        leaseToken: dispatchResult.leaseToken
      });
      this.taskRepo.update(task.id, { startedAt: startTime });

      // 6. Execute task on agent adapter — Mission Brief continuity (no full rule reload)
      const adapter = this.adapterRegistry.getByProvider(agent.provider);
      if (!adapter) {
        throw new Error(`Adapter for provider "${agent.provider}" is not registered`);
      }

      let brief =
        (mission && readMissionBrief(mission)) ||
        buildInitialBrief({
          mission: mission || ({
            id: task.missionId || task.id,
            projectId: project.id,
            title: task.title,
            description: task.description || '',
            status: 'RUNNING',
            priority: task.priority,
            riskLevel: task.riskLevel,
            acceptanceCriteria: task.acceptanceCriteria || [],
            plannedTaskIds: [],
            context: {},
            createdAt: Date.now(),
            updatedAt: Date.now()
          } as Mission),
          project,
          repoPath,
          stack: []
        });

      const resolved = resolveConventionsForTask({
        brief,
        repoPath
      });
      brief = resolved.brief;

      // Keep Project Memory (Cursor understanding) fresh across phases
      const liveProject = this.projectRepo.findById(project.id) || project;
      let memory = refreshMemoryFreshness(getProjectMemory(liveProject), repoPath);
      const memHash = memoryContentHash(memory);
      if (
        memory.status !== 'EMPTY' &&
        (brief.projectMemoryVersion !== memory.version || brief.projectMemoryHash !== memHash)
      ) {
        brief = {
          ...brief,
          projectMemoryVersion: memory.version,
          projectMemoryHash: memHash,
          projectMemoryDigest: formatProjectMemoryForPrompt(memory),
          rulesDigest: memory.rulesDigest || brief.rulesDigest,
          updatedAt: Date.now()
        };
        if (memory.architectureNotes && !brief.architectureNotes) {
          brief.architectureNotes = memory.architectureNotes.slice(0, 4000);
        }
      }

      if (mission) {
        writeMissionBrief(mission, brief);
        this.missionRepo.update(mission);
      }

      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message:
          `ProjectMemory=${memory.status}/v${memory.version}; ` +
          (resolved.reloaded
            ? `Brief rules reloaded (fp → ${brief.rulesFingerprint})`
            : `Brief reuse (fp ${brief.rulesFingerprint})`)
      });

      const briefBlock = formatBriefForPrompt(brief);
      const rolePackIds = resolveRolePackIdsForTask(task);
      const rolePackBlock = formatRolePacksForPrompt(rolePackIds);
      let brainBlock = '';
      if (this.brainService && mission && agent.provider === 'antigravity') {
        const memForBrain = refreshMemoryFreshness(getProjectMemory(project), repoPath);
        brainBlock = this.brainService.formatPrompt({
          mission,
          tasks: this.taskRepo.listByMission(mission.id),
          memory: memForBrain
        });
      } else if (mission && agent.provider === 'antigravity') {
        brainBlock = formatAntiBrainPrompt({
          mission,
          memory: refreshMemoryFreshness(getProjectMemory(project), repoPath),
          active: null,
          recent: [],
          tasks: this.taskRepo.listByMission(mission.id)
        });
      }
      briefPromptLen = briefBlock.length + rolePackBlock.length + brainBlock.length;

      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message: `Role packs active: ${rolePackIds.join(', ')}${brainBlock ? '; Anti Brain prompt attached' : ''}`
      });

      const session = await adapter.createSession(agent.id, repoPath);

      const handle = await adapter.sendTask(session.sessionId, {
        taskId: task.id,
        title: task.title,
        prompt: `${brainBlock}${task.description}\n${rolePackBlock}\n${briefBlock}`,
        workspacePath: repoPath,
        filesAllowed:
          brief.filesAllowlist.length > 0
            ? Array.from(new Set([...task.filesAffected, ...brief.filesAllowlist]))
            : task.filesAffected
      });

      // Await task execution completion or check status
      if (handle.status === 'FAILED') {
        throw new Error('Agent execution handle reported task failure');
      }

      // 7. Capture post-execution workspace snapshot and compute delta
      const postSnapshot = await this.workspaceManager.takeSnapshot(repoPath);
      const delta: WorkspaceDelta = this.workspaceManager.computeDelta(preSnapshot, postSnapshot);
      filesModified = [...delta.created, ...delta.modified];

      // 8. Enforce file scope policy (Decision Q9)
      if (task.scopePolicy === 'STRICT_ALLOWLIST' && task.filesAffected.length > 0) {
        const unauthorizedFiles = filesModified.filter((file) =>
          !task.filesAffected.some((allowed) => file === allowed || file.startsWith(allowed))
        );
        if (unauthorizedFiles.length > 0) {
          throw new Error(
            `Strict scope violation: Agent modified files outside authorized scope: ${unauthorizedFiles.join(', ')}`
          );
        }
      }

      // 9. Transition to VERIFYING & Execute Quality Verification (Decision Q3, Q10)
      this.lifecycle.transitionTask(task.id, 'VERIFYING', project, {
        actorId: agent.id,
        actorType: 'AGENT'
      });

      const verificationReport = await this.qualityEngine.verifyTask({
        task,
        project,
        commitSha: 'HEAD',
        commands: options.commands
      });

      if (verificationReport.overallStatus !== 'PASS') {
        throw new Error(`Quality verification failed: ${verificationReport.reasons.join('; ')}`);
      }

      // 10. Transition to REVIEWING & Evaluate Independent Review (Section 10)
      this.lifecycle.transitionTask(task.id, 'REVIEWING', project, {
        actorId: 'system',
        actorType: 'SYSTEM'
      });

      const reviewAssessment: ReviewAssessment = await this.reviewEngine.evaluateTaskReview({
        task,
        project,
        verificationReport,
        modifiedFiles: filesModified,
        diffContent: ''
      });

      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'QUALITY_GATE',
        level: 'INFO',
        message: `Auto-review verdict: ${reviewAssessment.verdict} (risk: ${reviewAssessment.riskScore ?? 'N/A'})`,
        metadata: {
          type: 'AUTO_REVIEW',
          verdict: reviewAssessment.verdict,
          reasons: reviewAssessment.reasons,
          filesModified
        }
      });

      // Estimate token/cost telemetry if adapter did not supply explicit billing
      const promptChars = (task.description || '').length + briefPromptLen;
      const estimatedTokens = Math.max(250, Math.round(promptChars / 3.5) + 450);
      const estimatedCostUsd = Number(((estimatedTokens / 1_000_000) * 3.0).toFixed(5));

      const persistBriefHandoff = (resolutionSummary: string, qualityPassed: boolean) => {
        if (!mission || !agent) return;
        const current = this.missionRepo.findById(mission.id) || mission;
        let nextBrief = readMissionBrief(current) || brief;
        nextBrief = appendHandoff(nextBrief, {
          agentId: agent.id,
          task,
          filesModified,
          resolutionSummary,
          qualityPassed
        });
        writeMissionBrief(current, nextBrief);
        this.missionRepo.update(current);
      };

      // 11. Handle Review Verdict
      if (reviewAssessment.verdict === 'WAITING_FOR_HUMAN') {
        const pauseSummary = `Review paused: ${reviewAssessment.reasons.join('; ')}`;
        this.lifecycle.transitionTask(task.id, 'WAITING_FOR_HUMAN', project, {
          actorId: 'system',
          actorType: 'SYSTEM',
          resolutionSummary: pauseSummary
        });

        persistBriefHandoff(pauseSummary, true);

        // Release workspace locks while waiting for human
        this.workspaceManager.releaseAllForTask(task.id);
        this.agentRepo.updateStatus(agent.id, 'IDLE', null);

        return {
          taskId: task.id,
          taskTitle: task.title,
          agentId: agent.id,
          status: 'WAITING_FOR_HUMAN',
          durationMs: Date.now() - startTime,
          filesModified,
          qualityPassed: true,
          reviewVerdict: 'WAITING_FOR_HUMAN'
        };
      }

      if (reviewAssessment.verdict === 'REJECTED') {
        throw new Error(`Independent review rejected task: ${reviewAssessment.reasons.join('; ')}`);
      }

      // 12. Complete Task (APPROVED -> DONE)
      this.lifecycle.transitionTask(task.id, 'APPROVED', project, {
        actorId: 'system',
        actorType: 'SYSTEM'
      });

      const doneSummary = 'Task executed, quality verified, and code review approved.';
      this.lifecycle.transitionTask(task.id, 'DONE', project, {
        actorId: 'system',
        actorType: 'SYSTEM',
        resolutionSummary: doneSummary
      });

      persistBriefHandoff(doneSummary, true);

      this.taskRepo.update(task.id, {
        completedAt: Date.now(),
        tokensUsed: estimatedTokens,
        costUsd: estimatedCostUsd
      });

      // 13. Clean up locks and agent status
      this.workspaceManager.releaseAllForTask(task.id);
      this.agentRepo.updateStatus(agent.id, 'IDLE', null);

      return {
        taskId: task.id,
        taskTitle: task.title,
        agentId: agent.id,
        status: 'DONE',
        durationMs: Date.now() - startTime,
        filesModified,
        qualityPassed: true,
        reviewVerdict: 'APPROVED'
      };
    } catch (err: any) {
      // Handle task failure safely
      this.workspaceManager.releaseAllForTask(task.id);
      if (agent) {
        this.agentRepo.updateStatus(agent.id, 'IDLE', null);
      }

      try {
        const current = this.taskRepo.findById(task.id);
        if (current && current.status !== 'FAILED') {
          this.taskRepo.updateStatus(task.id, 'FAILED', err.message);
        }
      } catch {}

      return {
        taskId: task.id,
        taskTitle: task.title,
        agentId: agent?.id || 'UNKNOWN',
        status: 'FAILED',
        durationMs: Date.now() - startTime,
        filesModified,
        qualityPassed: false,
        reviewVerdict: 'REJECTED',
        error: err.message
      };
    }
  }

  /**
   * Finalize mission delivery: Git branch commit and Pull Request URL
   */
  private async finalizeDelivery(
    mission: Mission,
    project: Project,
    completedTasks: TaskExecutionSummary[],
    options: MissionRunOptions
  ): Promise<MissionRunResult> {
    let deliveryUrl = `https://github.com/local/${project.name}/compare/${mission.gitBranch}`;
    let prNumber: number | null = null;

    if (options.autoDeliver !== false) {
      try {
        // Assert clean git status or commit changes
        const status = await this.gitManager.getStatus(project.repoPath);
        if (!status.isClean) {
          await this.gitManager.createCommit(
            project.repoPath,
            `feat(mission): complete ${mission.title}\n\nAutomated delivery by PAMC Mission Control.`
          );
        }

        // Try creating GitHub PR via gh CLI if remote exists
        const prResult = await this.gitManager.createPullRequest({
          repoPath: project.repoPath,
          title: `[PAMC] ${mission.title}`,
          body: `## Mission Summary\n${mission.description}\n\n### Completed Tasks\n${completedTasks.map((t) => `- [x] ${t.taskTitle} (${t.status})`).join('\n')}`,
          base: 'main',
          head: mission.gitBranch || 'main'
        });

        if (prResult.success && prResult.prUrl) {
          deliveryUrl = prResult.prUrl;
          prNumber = prResult.prNumber || null;
        }
      } catch (err: any) {
        // Log delivery notice but preserve completed mission status
        this.auditRepo.log(
          'system',
          'SYSTEM',
          'GIT_DELIVERY_NOTICE',
          'missions',
          mission.id,
          { notice: err.message }
        );
      }
    }

    const deliveredMission = this.missionEngine.deliverMission({
      missionId: mission.id,
      deliveryUrl,
      prNumber: prNumber || undefined
    });

    return {
      missionId: mission.id,
      status: 'COMPLETED',
      completedTasks,
      deliveryUrl,
      prNumber,
      message: `Mission "${mission.title}" successfully completed and delivered.`
    };
  }

  /**
   * Human Signoff: Approve a task currently waiting at a human checkpoint
   */
  async approveTaskCheckpoint(
    taskId: string,
    approverId: string,
    summary?: string
  ): Promise<{ task: Task; missionResumed: boolean }> {
    const task = this.taskRepo.findById(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    if (task.status !== 'WAITING_FOR_HUMAN') {
      throw new Error(`Task ${taskId} is not in WAITING_FOR_HUMAN status (current status: ${task.status})`);
    }

    const project = this.projectRepo.findById(task.projectId);
    if (!project) {
      throw new Error(`Project ${task.projectId} not found`);
    }

    // Advance through completion states with humanApproved flag
    this.lifecycle.transitionTask(task.id, 'APPROVED', project, {
      actorId: approverId,
      actorType: 'USER',
      humanApproved: true,
      resolutionSummary: summary || `Human signoff approved by ${approverId}`
    });

    const completedTask = this.lifecycle.transitionTask(task.id, 'DONE', project, {
      actorId: approverId,
      actorType: 'USER',
      humanApproved: true,
      resolutionSummary: summary || `Human signoff approved by ${approverId}`
    });

    // Release any lingering locks
    this.workspaceManager.releaseAllForTask(taskId);

    this.auditRepo.log(
      approverId,
      'USER',
      'APPROVE_HUMAN_CHECKPOINT',
      'tasks',
      taskId,
      { summary }
    );

    eventBus.publish('human.approved' as any, {
      taskId,
      approverId,
      timestamp: Date.now()
    });

    // Automatically resume mission execution if associated with a mission
    let missionResumed = false;
    if (task.missionId) {
      this.missionEngine.syncMissionStatus(task.missionId);
      // Asynchronously trigger continuation
      setImmediate(() => {
        this.executeMission(task.missionId!).catch(() => {});
      });
      missionResumed = true;
    }

    return { task: completedTask, missionResumed };
  }

  /**
   * Crash Recovery & In-Flight Rehydration (Section 6.3)
   * Recovers tasks abandoned or orphaned due to process termination
   */
  async rehydrate(): Promise<{ reclaimedTasks: number; releasedLocks: number; resumedMissions: string[] }> {
    // 1. Reclaim expired task leases
    const reclaimedTasks = this.dispatcher.reapExpiredLeases();

    // 2. Clean up expired workspace locks
    const releasedLocks = this.workspaceManager.pruneExpiredLocks();

    // 3. Scan for RUNNING missions that have ready tasks
    const runningMissions = this.missionRepo.list({ status: 'RUNNING' });
    const resumedMissions: string[] = [];

    for (const m of runningMissions) {
      this.missionEngine.syncMissionStatus(m.id);
      const readyTasks = this.taskRepo.listByMission(m.id).filter((t) => t.status === 'READY');
      if (readyTasks.length > 0) {
        resumedMissions.push(m.id);
        setImmediate(() => {
          this.executeMission(m.id).catch(() => {});
        });
      }
    }

    return { reclaimedTasks, releasedLocks, resumedMissions };
  }

  private isRoleCompatible(agentRole: string, requiredRole: string): boolean {
    return isDepartmentRoleCompatible(agentRole, requiredRole);
  }

  /**
   * Resolve an available agent matching task requirements
   */
  private resolveAgent(task: Task, preferredAgentId?: string): Agent | null {
    if (preferredAgentId) {
      const preferred = this.agentRepo.findById(preferredAgentId);
      if (preferred && preferred.status !== 'OFFLINE' && preferred.status !== 'ERROR') {
        return preferred;
      }
    }

    const agents = this.agentRepo.list();
    // 1. Try matching exact role, specialization, and IDLE status
    const exactIdleMatch = agents.find(
      (a) =>
        a.status === 'IDLE' &&
        a.role === task.requiredRole &&
        a.specializations.includes(task.requiredSpecialization)
    );
    if (exactIdleMatch) return exactIdleMatch;

    // 2. Try matching compatible role (e.g. SOFTWARE_ENGINEER -> BACKEND_DEV/FRONTEND_DEV/MOBILE_DEV/DATABASE_ENG) and IDLE status
    const compatIdleMatch = agents.find(
      (a) => a.status === 'IDLE' && this.isRoleCompatible(a.role, task.requiredRole)
    );
    if (compatIdleMatch) return compatIdleMatch;

    // 3. Try matching compatible role even if currently BUSY (non-offline/error)
    const roleMatch = agents.find(
      (a) =>
        a.status !== 'OFFLINE' &&
        a.status !== 'ERROR' &&
        this.isRoleCompatible(a.role, task.requiredRole)
    );
    if (roleMatch) return roleMatch;

    // 4. Fallback: Any available agent
    return agents.find((a) => a.status === 'IDLE') || agents[0] || null;
  }
}
