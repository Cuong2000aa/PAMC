/**
 * PAMC Autonomous Mission Runner
 * Coordinates autonomous DAG execution, workspace file lease mutual exclusion,
 * agent dispatching, quality gate enforcement, independent code reviews,
 * and delivery progression until mission completion.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  MissionRepository,
  TaskRepository,
  ProjectRepository,
  ProjectChatRepository,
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
import { QualityVerificationEngine, type VerificationCommands } from '../quality/verification-engine.js';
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
  formatMemoryShareProtocolForPrompt,
  formatProjectMemoryForPrompt,
  getProjectMemory,
  memoryContentHash,
  refreshMemoryFreshness,
  shareAgentInsightsIntoMemory,
  type ProjectMemory
} from '../memory/project-memory.js';
import { parsePamcMemoryBlock } from '../adapters/agent-output.js';
import { formatGraphifyMissionSlice } from '../memory/graphify-reader.js';
import {
  isCursorChatId,
  loadIdeTranscriptDigest
} from '../adapters/cursor-chat-bind.js';
import { resolveWorkspaceConversation } from '../adapters/antigravity-projects.js';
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
import {
  collectAndSyncTaskEvidence,
  getTaskEvidenceDir
} from '../storage/artifact-store.js';
import { buildSkillRegistry } from '../skills/skill-registry.js';
import type { SkillTelemetryRepository } from '../skills/skill-telemetry-repo.js';
import { extractTaskCapabilityProfile } from '../routing/capability-extractor.js';
import { computeAgentConfigFingerprint } from '../routing/versioning.js';
import {
  appendTaskDoneLog,
  formatPacketPromptBlock,
  formatPlanHandoffPromptBlock,
  resolveMissionPacketDir,
  writePlanHandoffPack
} from './mission-packet.js';
import {
  formatProjectChatBridgeBlock,
  isMissionOpenForChatBridge
} from './project-chat-bridge.js';
import {
  clearRequirementsStale,
  isPlanLikeTask,
  markScopeBreach,
  markTimeoutFailover,
  sanitizeAgentSummary,
  staleRequirementsBlockReason
} from './ops-gates.js';
import { detectQuotaExhaustion } from '../adapters/quota-guard.js';
import { quoteTaskExecutionCost, serializeUsageTelemetry } from '../billing/rate-card.js';
import { clearPulse, startPulse, touchPulse } from '../execution/execution-pulse.js';
import {
  CURSOR_AGENT_1,
  CURSOR_AGENT_2,
  CURSOR_AGENT_LEGACY
} from '../adapters/cursor-keys.js';
import {
  detectDeliveryBlocked,
  isDeliveryOrReviewPhase
} from './delivery-honesty.js';
import { buildPartialDiffPreview } from './mission-progress.js';
import {
  assessSpecInventory,
  formatSpecInventoryPromptBlock,
  readSpecInventory,
  writeSpecInventoryStub
} from './spec-inventory.js';
import type { PagbrRouter } from '../routing/router.js';
import { verifyPlanGrounding } from '../review/grounding-verifier.js';

export interface MissionRunOptions {
  requireCodeChecks?: boolean;
  maxConcurrency?: number;
  autoDeliver?: boolean;
  preferredAgentId?: string;
  requireHumanSignoffOnHighRisk?: boolean;
  workspaceOverride?: string;
  commands?: VerificationCommands;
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
  private quotaCooldowns = new Map<string, number>(); // agentId -> expiresAtMs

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
    private brainService?: BrainService,
    private pagbrRouter?: PagbrRouter,
    private skillTelemetryRepo?: SkillTelemetryRepository,
    private projectChatRepo?: ProjectChatRepository
  ) {}

  private getActiveQuotaCooldownSet(extraExcludeIds?: Set<string>): Set<string> {
    if (this.pagbrRouter) {
      return this.pagbrRouter.getActiveQuotaCooldownIds(extraExcludeIds);
    }
    const now = Date.now();
    const active = new Set<string>(extraExcludeIds ? Array.from(extraExcludeIds) : []);
    for (const [id, expiresAt] of this.quotaCooldowns.entries()) {
      if (expiresAt <= now) {
        this.quotaCooldowns.delete(id);
      } else {
        active.add(id);
      }
    }
    return active;
  }

  private isReviewOrQaTask(task: Task): boolean {
    return /phase 3|phase 4|verification|code review|\bqa\b|\breview\b/i.test(task.title || '');
  }

  private getMissionCodeAuthorAgentId(task: Task): string | null {
    if (!task.missionId) return null;
    const tasks = this.taskRepo.listByMission(task.missionId);
    const implTask = tasks.find((t) => t.id !== task.id && /phase 2|implementation/i.test(t.title || ''));
    return implTask?.assignedAgentId || null;
  }

  private detectTransientInfraFailure(rawErr: string): 'TIMEOUT_ZOMBIE' | 'ADAPTER_CRASH' | null {
    if (/strict scope violation|stop auto-rework/i.test(rawErr)) return null;
    if (/timed?\s*out|etimedout|zombie|deadline exceeded/i.test(rawErr)) return 'TIMEOUT_ZOMBIE';
    if (/econnreset|econnrefused|enoent|spawn\s+.*failed|process exited with code|adapter.*crash/i.test(rawErr)) {
      return 'ADAPTER_CRASH';
    }
    return null;
  }

  private selectAgentForTask(
    task: Task,
    preferredAgentId?: string,
    extraExcludeIds?: Set<string>
  ): {
    agent: Agent | null;
    decisionId: string | null;
    usedPagbr: boolean;
    modelTier?: 'FAST' | 'BALANCED' | 'DEEP';
    recommendedModelId?: string | null;
    configFingerprint?: string;
  } {
    const baseExcludes = this.getActiveQuotaCooldownSet(extraExcludeIds);
    const mission = task.missionId ? this.missionRepo.findById(task.missionId) : null;
    const execMode = String(mission?.context?.executionMode || 'STANDARD');
    // Anti luôn ngoài fleet chấm điểm (OFFLINE + exclude). Active: Grok Build brain + Codex hands.
    baseExcludes.add('agent-antigravity');
    if (execMode === 'CURSOR_DUO') {
      baseExcludes.add(CURSOR_AGENT_LEGACY);
    } else {
      baseExcludes.add(CURSOR_AGENT_1);
      baseExcludes.add(CURSOR_AGENT_2);
    }
    const allAgents = this.agentRepo.list().filter((a) => !baseExcludes.has(a.id));

    // Non-self-review: always prefer an independent reviewer first; only fall back to author
    // when all other agents are offline or in quota cooldown (unless PAMC_STRICT_NON_SELF_REVIEW=1).
    const authorAgentId = this.isReviewOrQaTask(task) ? this.getMissionCodeAuthorAgentId(task) : null;
    const enforceStrictNonSelfReview =
      this.pagbrRouter?.getPolicy().enforceIndependentReviewer !== false;
    const activeAvailableCount = allAgents.filter(
      (a) => a.status !== 'OFFLINE' && a.status !== 'ERROR' && !baseExcludes.has(a.id)
    ).length;
    const allowSelfFallback =
      process.env.PAMC_STRICT_NON_SELF_REVIEW !== '1' &&
      (!enforceStrictNonSelfReview ||
        activeAvailableCount <= 1 ||
        Boolean(extraExcludeIds && extraExcludeIds.size > 0) ||
        process.env.PAMC_ALLOW_SELF_REVIEW_FALLBACK === '1');
    const excludeSets: Set<string>[] = [];
    if (authorAgentId && !baseExcludes.has(authorAgentId)) {
      const crossReviewSet = new Set(baseExcludes);
      crossReviewSet.add(authorAgentId);
      excludeSets.push(crossReviewSet);
      if (allowSelfFallback) {
        excludeSets.push(baseExcludes);
      }
    } else {
      excludeSets.push(baseExcludes);
    }

    for (const quotaCooldownAgentIds of excludeSets) {
      const baselineAgent = this.resolveAgent(task, preferredAgentId, quotaCooldownAgentIds);

      if (this.pagbrRouter) {
        const evaluated = this.pagbrRouter.evaluateSingle({
          task,
          agents: allAgents,
          baselineAgentId: baselineAgent?.id ?? null,
          gateCtx: {
            quotaCooldownAgentIds,
            allowBusy: true
          }
        });
        if (evaluated.result.selected) {
          const selectedRank = evaluated.result.ranked.find(
            (r) => r.agentId === evaluated.result.selected!.id
          );
          return {
            agent: evaluated.result.selected,
            decisionId: evaluated.decision?.id ?? null,
            usedPagbr: true,
            modelTier: evaluated.modelTier,
            recommendedModelId: evaluated.recommendedModelId,
            configFingerprint: selectedRank?.configFingerprint
          };
        }
        // In SHADOW/BASELINE mode, if baseline agent is ineligible/null, follow baseline eligibility policy (never silently fall back to PAGBR winner)
        const rMode = this.pagbrRouter.getMode();
        if (rMode === 'SHADOW' || rMode === 'BASELINE') {
          continue;
        }
      }

      if (baselineAgent) {
        return { agent: baselineAgent, decisionId: null, usedPagbr: false };
      }
    }

    return { agent: null, decisionId: null, usedPagbr: false };
  }

  /** Mirror mission chat binds onto project memory so new missions inherit them. */
  private persistProjectAgentChats(
    project: Project,
    binds: {
      cursorChatId?: string;
      cursorChatName?: string;
      antigravityConversationId?: string;
      workspacePath?: string;
    }
  ): void {
    const fresh = this.projectRepo.findById(project.id) || project;
    const mem = { ...getProjectMemory(fresh) } as ProjectMemory;
    let changed = false;
    if (binds.cursorChatId && mem.cursorChatId !== binds.cursorChatId) {
      mem.cursorChatId = binds.cursorChatId;
      changed = true;
    }
    if (binds.cursorChatName && mem.cursorChatName !== binds.cursorChatName) {
      mem.cursorChatName = binds.cursorChatName;
      changed = true;
    }
    if (binds.antigravityConversationId) {
      const wsKey = binds.workspacePath ? path.resolve(binds.workspacePath) : null;
      const rootKey = path.resolve(fresh.repoPath);
      if ((!wsKey || wsKey === rootKey) && mem.antigravityConversationId !== binds.antigravityConversationId) {
        mem.antigravityConversationId = binds.antigravityConversationId;
        changed = true;
      }
      if (wsKey) {
        const byPath = { ...(mem.antigravityConversationsByPath || {}) };
        if (byPath[wsKey] !== binds.antigravityConversationId) {
          byPath[wsKey] = binds.antigravityConversationId;
          mem.antigravityConversationsByPath = byPath;
          changed = true;
        }
      }
    }
    if (!changed) return;
    mem.updatedAt = Date.now();
    mem.updatedBy = 'system';
    this.projectRepo.updateProjectMemory(project.id, mem);
    project.projectMemory = mem;
  }

  private persistChatBindsFromOutput(
    mission: Mission | null,
    project: Project,
    workspacePath: string,
    taskId: string,
    output?: string,
    agentId?: string | null
  ): void {
    if (!mission || !output) return;
    const antiMatch = output.match(/PAMC_ANTI_CONVERSATION_ID=([^\s\r\n]+)/i);
    const cursorMatch = output.match(/PAMC_CURSOR_CHAT_ID=([0-9a-f-]{36})/i);
    let ctxChanged = false;
    const nextCtx = { ...(mission.context || {}) };
    if (antiMatch?.[1] && nextCtx.antigravityConversationId !== antiMatch[1]) {
      nextCtx.antigravityConversationId = antiMatch[1];
      ctxChanged = true;
      this.taskRepo.appendLog(taskId, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message: `Bound Antigravity conversation ${antiMatch[1]} to mission & project (single-thread reuse)`
      });
    }
    if (cursorMatch?.[1]) {
      const duoSeat = agentId === CURSOR_AGENT_1 || agentId === CURSOR_AGENT_2;
      if (duoSeat && agentId) {
        const map = {
          ...((nextCtx.cursorChatIds as Record<string, string> | undefined) || {})
        };
        if (map[agentId] !== cursorMatch[1]) {
          map[agentId] = cursorMatch[1];
          nextCtx.cursorChatIds = map;
          ctxChanged = true;
          this.taskRepo.appendLog(taskId, {
            timestamp: Date.now(),
            source: 'SYSTEM',
            level: 'INFO',
            message: `Bound Cursor chat ${cursorMatch[1]} to ${agentId} (duo seat --resume)`
          });
        }
      } else if (nextCtx.cursorChatId !== cursorMatch[1]) {
        nextCtx.cursorChatId = cursorMatch[1];
        ctxChanged = true;
        this.taskRepo.appendLog(taskId, {
          timestamp: Date.now(),
          source: 'SYSTEM',
          level: 'INFO',
          message: `Bound Cursor chat ${cursorMatch[1]} to mission (--resume)`
        });
      }
    }
    if (ctxChanged) {
      mission.context = nextCtx;
      this.missionRepo.update(mission);
      this.persistProjectAgentChats(project, {
        cursorChatId: typeof nextCtx.cursorChatId === 'string' ? nextCtx.cursorChatId : undefined,
        cursorChatName:
          typeof nextCtx.cursorChatName === 'string' ? nextCtx.cursorChatName : undefined,
        antigravityConversationId:
          typeof nextCtx.antigravityConversationId === 'string'
            ? nextCtx.antigravityConversationId
            : undefined,
        workspacePath
      });
    }
  }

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

        // Chat changed requirements after Plan → pause before Code/QA
        const staleBlocked = readyTasks.find((t) => staleRequirementsBlockReason(currentMission, t));
        if (staleBlocked) {
          const reason = staleRequirementsBlockReason(currentMission, staleBlocked)!;
          this.taskRepo.appendLog(staleBlocked.id, {
            timestamp: Date.now(),
            source: 'QUALITY_GATE',
            level: 'WARN',
            message: reason,
            metadata: { type: 'REQUIREMENTS_STALE' }
          });
          try {
            this.lifecycle.transitionTask(staleBlocked.id, 'WAITING_FOR_HUMAN', project, {
              actorId: 'system',
              actorType: 'SYSTEM',
              resolutionSummary: reason
            });
          } catch {
            this.taskRepo.updateStatus(staleBlocked.id, 'WAITING_FOR_HUMAN', reason);
          }
          try {
            this.missionRepo.updateStatus(missionId, 'WAITING_APPROVAL');
          } catch {
            /* ignore */
          }
          return {
            missionId,
            status: 'WAITING_APPROVAL',
            completedTasks,
            pausedTaskId: staleBlocked.id,
            message: reason
          };
        }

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
            // Chỉ đóng mission khi thật sự không còn READY/RUNNING
            const stillOpen = allTasks.some((t) =>
              ['READY', 'RUNNING', 'ASSIGNED', 'DISPATCHING', 'IN_PROGRESS', 'VERIFYING'].includes(
                t.status
              )
            );
            if (stillOpen) {
              this.brainService.refreshAfterTask({
                mission: currentMission,
                tasks: allTasks,
                memory: mem,
                lastFailedTaskId,
                requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
              });
              await new Promise((resolve) => setTimeout(resolve, 300));
              continue;
            }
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

        // 4. Parallel independent execution when >= 2 disjoint READY tasks & >= 2 eligible agents
        if (readyTasks.length >= 2 && this.pagbrRouter && !runOptions.preferredAgentId) {
          const teamPlan = this.pagbrRouter.evaluateTeam({
            readyTasks,
            agents: this.agentRepo.list(),
            gateCtx: {
              quotaCooldownAgentIds: this.getActiveQuotaCooldownSet(),
              allowBusy: false
            }
          });
          if (teamPlan.strategy === 'PARALLEL_INDEPENDENT' && teamPlan.assignments.length >= 2) {
            const distinctAgents = new Set(teamPlan.assignments.map((a) => a.agentId));
            if (distinctAgents.size >= 2) {
              const taskById = new Map(readyTasks.map((t) => [t.id, t]));
              const batch = teamPlan.assignments
                .map((a) => ({ task: taskById.get(a.taskId), agentId: a.agentId }))
                .filter((x): x is { task: Task; agentId: string } => Boolean(x.task));
              if (batch.length >= 2) {
                const baseRepoPath =
                  (typeof currentMission.context?.targetRepoPath === 'string' && currentMission.context.targetRepoPath) ||
                  project.repoPath;
                const canUseWorktrees = fs.existsSync(path.join(baseRepoPath, '.git'));

                const results = await Promise.all(
                  batch.map(async (item) => {
                    if (!canUseWorktrees) {
                      return this.executeSingleTask(item.task, project, {
                        ...runOptions,
                        preferredAgentId: item.agentId
                      });
                    }
                    let wt: { worktreePath: string; branchName: string } | null = null;
                    try {
                      wt = await this.gitManager.createTaskWorktree(baseRepoPath, item.task.id);
                      this.taskRepo.appendLog(item.task.id, {
                        timestamp: Date.now(),
                        source: 'SYSTEM',
                        level: 'INFO',
                        message: `Isolated git worktree created: ${wt.worktreePath}`
                      });
                      const res = await this.executeSingleTask(item.task, project, {
                        ...runOptions,
                        preferredAgentId: item.agentId,
                        workspaceOverride: wt.worktreePath
                      });
                      if (res.status === 'FAILED') {
                        this.taskRepo.appendLog(item.task.id, {
                          timestamp: Date.now(), source: 'QUALITY_GATE', level: 'WARN',
                          message: `Failed worktree retained for inspection until retry: ${wt.worktreePath}`
                        });
                        wt = null;
                        return res;
                      }
                      const synced = await this.gitManager.syncWorktreeAndCleanup({
                        repoPath: baseRepoPath,
                        worktreePath: wt.worktreePath,
                        branchName: wt.branchName,
                        allowedFiles: item.task.filesAffected
                      });
                      wt = null;
                      if (synced.syncedFiles.length > 0) {
                        this.taskRepo.appendLog(item.task.id, {
                          timestamp: Date.now(),
                          source: 'SYSTEM',
                          level: 'INFO',
                          message: `Synced ${synced.syncedFiles.length} scoped file(s) from worktree: ${synced.syncedFiles.join(', ')}`
                        });
                      }
                      return res;
                    } finally {
                      if (wt) {
                        await this.gitManager.cleanupTaskWorktree(baseRepoPath, wt.worktreePath, wt.branchName);
                      }
                    }
                  })
                );
                for (const r of results) {
                  if (r.status === 'DONE' || r.status === 'VERIFIED') {
                    completedTasks.push(r);
                  } else if (r.status === 'WAITING_FOR_HUMAN') {
                    return {
                      missionId,
                      status: 'WAITING_APPROVAL',
                      completedTasks,
                      pausedTaskId: r.taskId,
                      message: `Task "${r.taskTitle}" requires human signoff. Execution paused.`
                    };
                  } else {
                    lastFailedTaskId = r.taskId;
                  }
                }
                if (this.brainService) {
                  this.brainService.refreshAfterTask({
                    mission: this.missionRepo.findById(missionId)!,
                    tasks: this.taskRepo.listByMission(missionId),
                    memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath),
                    lastFailedTaskId,
                    requireHumanOnHighRisk: options.requireHumanSignoffOnHighRisk !== false
                  });
                }
                this.missionEngine.syncMissionStatus(missionId);
                continue;
              }
            }
          }
        }

        // 4b. Sequential single-task execution
        let task = readyTasks[0];
        if (this.brainService) {
          const active = this.brainService.getStatus({
            mission: currentMission,
            tasks: allTasks,
            memory: refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          }).active;
          const allowed = readyTasks.find((t) => isTaskAllowedByDirective(t, active));
          if (!allowed) {
            const spins = Number(currentMission.context?.brainGateSpins || 0) + 1;
            currentMission.context = { ...(currentMission.context || {}), brainGateSpins: spins };
            this.missionRepo.update(currentMission);
            // Deadlock: e.g. WARM_MEMORY while only Phase 3/4 READY — break after short wait
            if (spins <= 15) {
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
            this.auditRepo.log('system', 'SYSTEM', 'BRAIN_GATE_BYPASS', 'missions', missionId, {
              spins,
              directive: active?.order,
              ready: readyTasks.map((t) => t.id)
            });
            currentMission.context = { ...(currentMission.context || {}), brainGateSpins: 0 };
            this.missionRepo.update(currentMission);
            task = readyTasks[0];
          } else {
            if (currentMission.context?.brainGateSpins) {
              currentMission.context = { ...(currentMission.context || {}), brainGateSpins: 0 };
              this.missionRepo.update(currentMission);
            }
            task = allowed;
          }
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
            if (rework.order === 'REWORK' && taskResult.status === 'FAILED') {
              // Anti Plan fail + REWORK→Cursor: đừng READY lại cùng task ARCHITECT
              // (Cursor không nhận được → spin fail đỏ hàng trăm lần)
              const wantsCursor = String(rework.executor || '').toLowerCase() === 'cursor';
              const antiOwned =
                task.requiredRole === 'ARCHITECT' ||
                task.requiredRole === 'PLANNER' ||
                task.requiredRole === 'TECH_LEAD' ||
                /Phase 1|Architecture|Plan/i.test(task.title);
              const liveMission = this.missionRepo.findById(missionId) || mission;
              const failKey = `reworkFails:${task.id}`;
              const prevFails = Number(liveMission.context?.[failKey] || 0);
              const nextFails = prevFails + 1;
              liveMission.context = { ...(liveMission.context || {}), [failKey]: nextFails };
              this.missionRepo.update(liveMission);

              if (wantsCursor && antiOwned) {
                this.taskRepo.appendLog(task.id, {
                  timestamp: Date.now(),
                  source: 'SYSTEM',
                  level: 'ERROR',
                  message: `Stop auto-rework spin: brain wants Cursor but task role=${task.requiredRole}. Giữ FAILED — bấm Chạy lại hoặc sửa Anti.`
                });
                // leave FAILED — no continue
              } else if (nextFails >= 3) {
                this.taskRepo.appendLog(task.id, {
                  timestamp: Date.now(),
                  source: 'SYSTEM',
                  level: 'ERROR',
                  message: `Auto-rework stopped after ${nextFails} fails on ${task.id}`
                });
              } else {
                this.taskRepo.updateStatus(task.id, 'READY');
                await new Promise((r) => setTimeout(r, 2500 * nextFails));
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
      try {
        this.missionEngine.syncMissionStatus(missionId);
      } catch {
        /* ignore sync errors on teardown */
      }
      this.activeRuns.delete(missionId);
    }
  }

  /**
   * One-click retry: reset FAILED / stuck in-flight tasks → READY, then start autonomous run in background.
   */
  async armAndRerunMission(
    missionId: string,
    options: MissionRunOptions = {}
  ): Promise<{
    missionId: string;
    status: 'STARTED' | 'ERROR';
    resetTaskIds: string[];
    partialDiffPreview?: {
      files: string[];
      diffExcerpt: string;
      truncated: boolean;
    };
    message: string;
  }> {
    const mission = this.missionRepo.findById(missionId);
    if (!mission) {
      return { missionId, status: 'ERROR', resetTaskIds: [], message: `Mission ${missionId} not found` };
    }

  const project = this.projectRepo.findById(mission.projectId);
  const tasks = this.taskRepo.listByMission(missionId);
  let partialDiffPreview: {
    files: string[];
    diffExcerpt: string;
    truncated: boolean;
  } | undefined;
  if (project) {
    try {
      partialDiffPreview = await buildPartialDiffPreview({
        git: this.gitManager,
        mission,
        projectRepoPath: project.repoPath,
        tasks
      });
      this.auditRepo.log('system', 'SYSTEM', 'MISSION_RERUN_DIFF_PREVIEW', 'missions', missionId, {
        fileCount: partialDiffPreview.files.length,
        truncated: partialDiffPreview.truncated,
        excerptChars: partialDiffPreview.diffExcerpt.length
      });
    } catch {
      /* diff preview optional */
    }
  }

    // Clear stuck loop so /rerun is never blocked by "already running"
    this.activeRuns.delete(missionId);
    // Drop stale file locks left by crashed Cursor/Anti (docs/ collision)
    this.workspaceManager.purgeStaleLocks();

    const resetStatuses = new Set([
      'FAILED',
      'RUNNING',
      'ASSIGNED',
      'DISPATCHING',
      'IN_PROGRESS',
      'VERIFYING',
      'REVIEWING',
      'REVIEW',
      'TIMED_OUT',
      'BLOCKED',
      'WAITING_FOR_HUMAN'
    ]);
    const resetTaskIds: string[] = [];
    const now = Date.now();

    for (const task of tasks) {
      if (!resetStatuses.has(task.status)) continue;
      this.workspaceManager.releaseAllForTask(task.id);
      this.taskRepo.updateStatus(task.id, 'READY', undefined);
      this.taskRepo.update(task.id, {
        assignedAgentId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        resolutionSummary: null,
        completedAt: null,
        startedAt: null
      } as any);
      this.taskRepo.appendLog(task.id, {
        timestamp: now,
        source: 'SYSTEM',
        level: 'INFO',
        message: 'One-click rerun: reset → READY (clear zombie/fail), starting Autonomous'
      });
      resetTaskIds.push(task.id);
    }

    for (const agent of this.agentRepo.list()) {
      if (agent.status === 'BUSY' || agent.status === 'ERROR') {
        this.agentRepo.updateStatus(agent.id, 'IDLE', null);
      }
    }

    this.missionRepo.updateStatus(missionId, 'RUNNING');
    this.auditRepo.log('system', 'SYSTEM', 'MISSION_RERUN', 'missions', missionId, {
      resetTaskIds,
      options,
      partialDiffPreview: partialDiffPreview
        ? { files: partialDiffPreview.files, truncated: partialDiffPreview.truncated }
        : null
    });

    setImmediate(() => {
      this.executeMission(missionId, { ...options, autoDeliver: options.autoDeliver !== false }).catch((err) => {
        this.auditRepo.log('system', 'SYSTEM', 'MISSION_RERUN_ERROR', 'missions', missionId, {
          error: err?.message || String(err)
        });
      });
    });

    return {
      missionId,
      status: 'STARTED',
      resetTaskIds,
      partialDiffPreview,
      message:
        resetTaskIds.length > 0
          ? `Đã reset ${resetTaskIds.length} bước → READY và đang chạy Autonomous.`
          : 'Không có bước fail/treo để reset — vẫn kick Autonomous (nếu còn READY).'
    };
  }

  /**
   * Execute a single task end-to-end within the mission workflow
   */
  async executeSingleTask(
    task: Task,
    project: Project,
    options: MissionRunOptions
  ): Promise<TaskExecutionSummary> {
    const startTime = Date.now();
    const mission = task.missionId ? this.missionRepo.findById(task.missionId) : undefined;
    const repoPath =
      options.workspaceOverride ||
      task.workspacePath ||
      (typeof mission?.context?.targetRepoPath === 'string' ? mission.context.targetRepoPath : '') ||
      project.repoPath;
    const filesToLock = task.filesAffected && task.filesAffected.length > 0
      ? task.filesAffected
      : ['src']; // Default lock boundary
    const failedQuotaAgentIds = new Set<string>();
    const maxQuotaAttempts = Math.max(1, this.agentRepo.list().length);

    for (let attempt = 1; attempt <= maxQuotaAttempts; attempt++) {
      let agent: Agent | null = null;
      let routingDecisionId: string | null = null;
      let preSnapshot: WorkspaceSnapshot | null = null;
      let filesModified: string[] = [];
      let briefPromptLen = 0;
      let skillExecutionId: string | null = null;
      let selectedModelId: string | null = null;
      const attemptStart = Date.now();

      try {
        // 0. Stale requirements gate — chat đổi yêu cầu sau Plan ⇒ chặn Code/QA
        const staleReason = staleRequirementsBlockReason(mission, task);
        if (staleReason) {
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'QUALITY_GATE',
            level: 'WARN',
            message: staleReason,
            metadata: { type: 'REQUIREMENTS_STALE' }
          });
          try {
            this.lifecycle.transitionTask(task.id, 'WAITING_FOR_HUMAN', project, {
              actorId: 'system',
              actorType: 'SYSTEM',
              resolutionSummary: staleReason
            });
          } catch {
            this.taskRepo.updateStatus(task.id, 'WAITING_FOR_HUMAN', staleReason);
          }
          if (mission) {
            try {
              this.missionRepo.updateStatus(mission.id, 'WAITING_APPROVAL');
            } catch {
              /* ignore */
            }
          }
          return {
            taskId: task.id,
            taskTitle: task.title,
            agentId: task.assignedAgentId || 'SYSTEM',
            status: 'WAITING_FOR_HUMAN',
            durationMs: Date.now() - startTime,
            filesModified,
            qualityPassed: false,
            reviewVerdict: 'WAITING_FOR_HUMAN',
            error: staleReason
          };
        }

        // 1. Select eligible agent (PagbrRouter first, fallback to resolveAgent)
        const picked = this.selectAgentForTask(
          task,
          attempt === 1 ? options.preferredAgentId : undefined,
          failedQuotaAgentIds
        );
        agent = picked.agent;
        routingDecisionId = picked.decisionId;
        selectedModelId = picked.recommendedModelId || null;
        if (agent && picked.usedPagbr) {
          const tAny = task as any;
          tAny.context = {
            ...(tAny.context || {}),
            modelTier: picked.modelTier,
            ...(picked.recommendedModelId ? { model: picked.recommendedModelId } : {})
          };
        }
        if (!agent) {
          if (failedQuotaAgentIds.size > 0) {
            const msg = 'Tất cả agent khả dụng đều đã hết hạn mức (quota / rate-limit). Vui lòng nạp quota hoặc đổi model rồi bấm Duyệt & Chạy tiếp.';
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'WARN',
              message: msg
            });
            this.taskRepo.updateStatus(task.id, 'WAITING_FOR_HUMAN', msg);
            return {
              taskId: task.id,
              taskTitle: task.title,
              agentId: Array.from(failedQuotaAgentIds)[0] || 'UNKNOWN',
              status: 'WAITING_FOR_HUMAN',
              durationMs: Date.now() - startTime,
              filesModified,
              qualityPassed: false,
              reviewVerdict: 'WAITING_FOR_HUMAN',
              error: msg
            };
          }
          throw new Error(`No eligible agent found for role "${task.requiredRole}" and specialization "${task.requiredSpecialization}"`);
        }

        // 2. Acquire workspace file locks (Decision Q7)
        for (const filePath of filesToLock) {
          this.workspaceManager.acquireLock(filePath, agent.id, task.id, project.id, 300_000);
        }

        // 3. Dispatch & lease task
        const dispatchResult = this.dispatcher.pushTask(task.id, agent.id, 300_000, {
          bypassRoleCheck: picked.usedPagbr
        });
        if (!dispatchResult.success) {
          throw new Error(`Failed to dispatch task ${task.id}: ${dispatchResult.error}`);
        }

      // 5. Transition to RUNNING — reset startedAt per attempt (failover-safe for zombie age)
      this.lifecycle.transitionTask(task.id, 'RUNNING', project, {
        actorId: agent.id,
        actorType: 'AGENT',
        leaseToken: dispatchResult.leaseToken
      });
      this.taskRepo.update(task.id, { startedAt: attemptStart });

      // Pulse during prompt prep so watchdog does not kill Cursor→Codex failover
      // before adapter.sendTask() starts its own pulse.
      startPulse({
        taskId: task.id,
        executionId: `prep:${task.id}:${attempt}`,
        provider: agent.provider,
        detail: `PAMC đang chuẩn bị prompt (${agent.provider})…`
      });

      // 6. Execute task on agent adapter — Mission Brief continuity (no full rule reload)
      const adapter = this.adapterRegistry.getByProvider(agent.provider);
      if (!adapter) {
        throw new Error(`Adapter for provider "${agent.provider}" is not registered`);
      }

      // 4. Snapshot: skip full SHA walk for Cursor/Anti (Mobile_ACFC OOM) — adapter dùng git baseline
      const baseRevision = await this.gitManager.verificationHead(repoPath);
      const skipHeavySnapshot =
        agent.provider === 'cursor' || agent.provider === 'antigravity';
      preSnapshot = skipHeavySnapshot
        ? { workspacePath: repoPath, timestamp: Date.now(), files: new Map() }
        : await this.workspaceManager.takeSnapshot(repoPath);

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

      let briefBlock = formatBriefForPrompt(brief);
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
      const missionTasks = mission ? this.taskRepo.listByMission(mission.id) : [];
      const upstreamHandoff = buildUpstreamHandoffBlock(missionTasks, task);
      const taskEvidenceDir = getTaskEvidenceDir(path.join(process.cwd(), 'evidence'), {
        projectId: project.id,
        taskId: task.id
      });
      const repoRulesHeader =
        `[MANDATORY SOURCE REPO RULES & ANTI-DRIFT GUARD]\n` +
        `1. Strictly obey ALL project rules from .cursor/rules, CLAUDE.md, GEMINI.md, and Project Memory below.\n` +
        `2. STRICT SCOPE: Never modify files outside your assigned scope (filesAllowed).\n` +
        `3. MINIMAL DIFF: Fix or implement ONLY what this task requires. Do NOT refactor unrelated functions, rename existing symbols, or alter unrelated UI/logic.\n` +
        `4. REGRESSION CHECK: If you modify a function signature, model field, or API contract, grep/check its callers before finishing so fixing 1 issue does not break 3 others.\n` +
        `5. SCOPED EVIDENCE DIR: Save any QC screenshots or temporary evidence artifacts ONLY inside "${taskEvidenceDir}" (never overwrite shared root files).\n` +
        `\n${formatMemoryShareProtocolForPrompt()}\n`;
      briefBlock = `${repoRulesHeader}\n${briefBlock}`;
      briefPromptLen = briefBlock.length + rolePackBlock.length + brainBlock.length;

      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message: `Role packs active: ${rolePackIds.join(', ')}${brainBlock ? '; Anti Brain prompt attached' : ''}`
      });

      const session = await adapter.createSession(agent.id, repoPath);

      const memoryForBind = refreshMemoryFreshness(getProjectMemory(liveProject), repoPath);
      const wsKey = path.resolve(repoPath);
      const projRootKey = path.resolve(liveProject.repoPath);
      const chatIdsMap =
        mission?.context?.cursorChatIds && typeof mission.context.cursorChatIds === 'object'
          ? (mission.context.cursorChatIds as Record<string, string>)
          : {};
      const perAgentChat =
        typeof chatIdsMap[agent.id] === 'string' && isCursorChatId(chatIdsMap[agent.id])
          ? String(chatIdsMap[agent.id]).trim()
          : '';
      // Duo: each Cursor seat keeps its own chat; legacy shares mission.cursorChatId
      const cursorChatId =
        perAgentChat ||
        (agent.id === CURSOR_AGENT_1 || agent.id === CURSOR_AGENT_2
          ? ''
          : (typeof mission?.context?.cursorChatId === 'string' &&
            isCursorChatId(mission.context.cursorChatId)
              ? String(mission.context.cursorChatId).trim()
              : '') ||
            (typeof memoryForBind.cursorChatId === 'string' && isCursorChatId(memoryForBind.cursorChatId)
              ? String(memoryForBind.cursorChatId).trim()
              : ''));
      const cursorChatName =
        (typeof mission?.context?.cursorChatName === 'string' && mission.context.cursorChatName) ||
        memoryForBind.cursorChatName ||
        undefined;
      const candidateAntiId =
        (typeof mission?.context?.antigravityConversationId === 'string' &&
        mission.context.antigravityConversationId.trim()
          ? String(mission.context.antigravityConversationId).trim()
          : '') ||
        (typeof memoryForBind.antigravityConversationsByPath?.[wsKey] === 'string' &&
        memoryForBind.antigravityConversationsByPath[wsKey].trim()
          ? memoryForBind.antigravityConversationsByPath[wsKey].trim()
          : '') ||
        (wsKey === projRootKey &&
        typeof memoryForBind.antigravityConversationId === 'string' &&
        memoryForBind.antigravityConversationId.trim()
          ? String(memoryForBind.antigravityConversationId).trim()
          : '');
      const resolvedAnti =
        agent.provider === 'antigravity'
          ? resolveWorkspaceConversation(repoPath, candidateAntiId || undefined)
          : { conversationId: candidateAntiId || null, source: 'none' as const, inProjectFolder: false };
      const antigravityConversationId = resolvedAnti.conversationId || undefined;

      // IDE Cursor + Codex extension context → always inject (CLI chat ≠ IDE chat)
      let transcriptBlock = '';
      try {
        const { syncIdeContextIntoMemory, formatIdeContextForPrompt } = await import(
          '../memory/ide-context-sync.js'
        );
        const lastSync = Number(memory.ideContextSyncedAt || 0);
        const stale = !lastSync || Date.now() - lastSync > 10 * 60_000;
        const memForIde = stale
          ? syncIdeContextIntoMemory(liveProject, (id, m) => {
              this.projectRepo.updateProjectMemory(id, m);
            }).memory
          : memory;
        const ideBlock = formatIdeContextForPrompt(memForIde, 4500);
        if (ideBlock) {
          transcriptBlock = `\n\n${ideBlock}\n`;
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'SYSTEM',
            level: 'INFO',
            message: 'Injected IDE Cursor/Codex extension context sync'
          });
        } else if (agent.provider === 'cursor' && !cursorChatId) {
          const digest = loadIdeTranscriptDigest(repoPath);
          if (digest) {
            transcriptBlock = `\n\n${digest}\n`;
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'INFO',
              message: 'Injected IDE transcript digest (no cursorChatId bound yet)'
            });
          }
        }
      } catch {
        if (agent.provider === 'cursor' && !cursorChatId) {
          const digest = loadIdeTranscriptDigest(repoPath);
          if (digest) transcriptBlock = `\n\n${digest}\n`;
        }
      }

      const packetBlock = formatPacketPromptBlock(mission, repoPath);
      let projectChatBridgeBlock = '';
      if (
        mission &&
        isMissionOpenForChatBridge(mission.status) &&
        this.projectChatRepo &&
        liveProject
      ) {
        try {
          const pMsgs = this.projectChatRepo.listByProject(liveProject.id, 24);
          projectChatBridgeBlock = formatProjectChatBridgeBlock({
            messages: pMsgs,
            projectRepoPath: typeof mission.context?.targetRepoPath === 'string' ? mission.context.targetRepoPath : liveProject.repoPath,
            missionId: mission.id
          });
          if (projectChatBridgeBlock) {
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'INFO',
              message: 'Injected Project Chat bridge (open mission ← chat chính + attachments)'
            });
          }
        } catch {
          /* non-fatal */
        }
      }
      const isPlanPhaseTask =
        /phase 1\b|architecture|\bplan\b/i.test(task.title || '') || task.requiredRole === 'ARCHITECT';
      const planHandoffBlock = formatPlanHandoffPromptBlock(mission, repoPath, {
        skip: isPlanPhaseTask
      });
      const specInventoryBlock = isPlanPhaseTask ? `\n\n${formatSpecInventoryPromptBlock()}\n` : '';
      const graphifySlice = formatGraphifyMissionSlice(
        repoPath,
        `${mission?.title || ''} ${mission?.description || ''} ${task.title}`
      );

      touchPulse(task.id, {
        detail: `Dispatch ${agent.provider}${selectedModelId ? ` / ${selectedModelId}` : ''}…`
      });

      skillExecutionId = null;
      if (this.skillTelemetryRepo) {
        try {
          const registry = buildSkillRegistry();
          const loadedEntries = rolePackIds
            .map((id) => registry.get(id))
            .filter((e): e is NonNullable<typeof e> => Boolean(e));
          const capProfile = extractTaskCapabilityProfile(task);
          const resolvedModelId =
            picked.recommendedModelId ||
            (picked.modelTier ? `tier:${picked.modelTier.toLowerCase()}` : 'default');
          skillExecutionId = this.skillTelemetryRepo.recordSkillExecutionStart({
            taskId: task.id,
            missionId: mission?.id ?? task.missionId ?? null,
            attemptNo: attempt,
            agentId: agent.id,
            provider: agent.provider,
            modelId: resolvedModelId,
            configFingerprint:
              picked.configFingerprint ||
              computeAgentConfigFingerprint({
                agentId: agent.id,
                provider: agent.provider,
                providerVersion: 'local',
                modelId: resolvedModelId,
                adapterVersion: '1.1.0',
                promptConfigHash: 'none'
              }),
            taskContext: {
              requiredRole: task.requiredRole,
              requiredSpecialization: task.requiredSpecialization,
              riskLevel: task.riskLevel,
              taskKind: capProfile.taskKind,
              bucketKeyL3: capProfile.bucketKeyL3
            },
            skills: loadedEntries,
            selectionRationale: `role-pack-rule(${task.requiredRole}/${task.requiredSpecialization})`
          }).id;
        } catch {}
      }

      const handle = await adapter.sendTask(session.sessionId, {
        taskId: task.id,
        title: task.title,
        prompt: `${brainBlock}${packetBlock}${projectChatBridgeBlock}${planHandoffBlock}${specInventoryBlock}${graphifySlice}${upstreamHandoff}${task.description}\n${rolePackBlock}\n${briefBlock}${transcriptBlock}`,
        workspacePath: repoPath,
        filesAllowed:
          brief.filesAllowlist.length > 0
            ? Array.from(new Set([...task.filesAffected, ...brief.filesAllowlist]))
            : task.filesAffected,
        context: {
          missionId: mission?.id,
          antigravityConversationId,
          cursorChatId: cursorChatId || undefined,
          cursorChatName: cursorChatName || undefined,
          cursorAgentId: agent.id,
          agentId: agent.id
        }
      });

      // Adapters must await to terminal; RUNNING after return is a protocol error
      if (handle.status === 'FAILED') {
        const result = await adapter.getResult(handle.executionId);
        this.persistChatBindsFromOutput(mission ?? null, liveProject, repoPath, task.id, result.output, agent.id);
        const detail = result.output || 'Agent execution handle reported task failure';
        this.taskRepo.appendLog(task.id, {
          timestamp: Date.now(),
          source: 'AGENT',
          level: 'ERROR',
          message: detail.slice(0, 4000),
          metadata: { executionId: handle.executionId, provider: agent.provider }
        });
        throw new Error(detail);
      }
      if (handle.status === 'CANCELLED') {
        const result = await adapter.getResult(handle.executionId);
        this.persistChatBindsFromOutput(mission ?? null, liveProject, repoPath, task.id, result.output, agent.id);
        throw new Error('Agent execution was cancelled');
      }
      if (handle.status === 'RUNNING') {
        // Defensive poll if an adapter still returns early
        const deadline = Date.now() + 60_000;
        let terminal: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' = 'RUNNING';
        while (terminal === 'RUNNING' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 500));
          const result = await adapter.getResult(handle.executionId);
          if (result.success) {
            terminal = 'COMPLETED';
            break;
          }
          if (/CANCELLED/i.test(result.output || '')) {
            this.persistChatBindsFromOutput(mission ?? null, liveProject, repoPath, task.id, result.output, agent.id);
            throw new Error('Agent execution was cancelled');
          }
          if (/failed|error/i.test(result.output || '') && !/RUNNING/i.test(result.output || '')) {
            this.persistChatBindsFromOutput(mission ?? null, liveProject, repoPath, task.id, result.output, agent.id);
            throw new Error(result.output || 'Agent execution failed while RUNNING');
          }
        }
        if (terminal === 'RUNNING') {
          throw new Error(
            `Agent adapter left execution ${handle.executionId} in RUNNING after sendTask — refusing to mark success`
          );
        }
      }

      // Prefer adapter-attributed files; fall back to runner SHA-256 delta
      const agentResult = await adapter.getResult(handle.executionId);

      // Persist Antigravity / Cursor conversation ids on mission (+ project default)
      this.persistChatBindsFromOutput(mission ?? null, liveProject, repoPath, task.id, agentResult.output, agent.id);

      // 7. Capture post-execution workspace snapshot and compute delta
      const postSnapshot =
        agent.provider === 'cursor' || agent.provider === 'antigravity'
          ? { workspacePath: repoPath, timestamp: Date.now(), files: new Map() }
          : await this.workspaceManager.takeSnapshot(repoPath);
      const delta: WorkspaceDelta = this.workspaceManager.computeDelta(
        preSnapshot ?? { workspacePath: repoPath, timestamp: Date.now(), files: new Map() },
        postSnapshot
      );
      // Prefer adapter attribution (Cursor git baseline delta), kể cả [] = không đụng file mới.
      // Fallback SHA chỉ khi adapter không report (undefined) — tránh fail STRICT vì repo bẩn sẵn.
      filesModified = Array.isArray(agentResult.filesChanged)
        ? agentResult.filesChanged
        : [...delta.created, ...delta.modified];

      // 8. Enforce file scope policy (Decision Q9)
      if (task.scopePolicy === 'STRICT_ALLOWLIST' && task.filesAffected.length > 0) {
        const packetRel = mission
          ? resolveMissionPacketDir(mission, repoPath).relativeDir
          : null;
        const unauthorizedFiles = filesModified.filter((file) => {
          if (packetRel && (file === packetRel || file.startsWith(`${packetRel}/`))) {
            return false;
          }
          return !task.filesAffected.some((allowed) => file === allowed || file.startsWith(allowed));
        });
        if (unauthorizedFiles.length > 0) {
          if (mission) {
            try {
              const live = this.missionRepo.findById(mission.id) || mission;
              markScopeBreach(live, task.id, unauthorizedFiles);
              this.missionRepo.update(live);
            } catch {
              /* non-fatal */
            }
          }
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
        commitSha: baseRevision ?? 'uncommitted',
        workspace: repoPath,
        baseRevision,
        commands: options.commands,
        modifiedFiles: filesModified,
        requireCodeChecks: options.requireCodeChecks
      });

      if (verificationReport.overallStatus !== 'PASS') {
        throw new Error(`Quality verification failed: ${verificationReport.reasons.join('; ')}`);
      }

      // 9.5 Sync task-scoped + legacy flat evidence (screenshots/logs) to Cloudflare R2 / S3
      try {
        const synced = await collectAndSyncTaskEvidence({
          evidenceRoot: path.join(process.cwd(), 'evidence'),
          repoPath,
          projectId: project.id,
          projectName: project.name,
          missionId: mission?.id ?? task.missionId,
          taskId: task.id,
          extraFiles: verificationReport.checks
            .map((c) => c.evidencePath)
            .filter((p): p is string => Boolean(p))
        });
        if (synced.artifacts.length > 0) {
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'QUALITY_GATE',
            level: 'INFO',
            message: `Synced ${synced.artifacts.length} task evidence artifact(s) (${synced.artifacts[0].provider === 's3' ? 'Cloudflare R2/S3' : 'local scoped'})`,
            metadata: {
              type: 'ARTIFACT_EVIDENCE',
              artifacts: synced.artifacts.map((a) => ({
                key: a.key,
                url: a.url,
                provider: a.provider,
                localDeleted: a.localDeleted,
                bytes: a.bytes
              }))
            }
          });
        }
      } catch (artifactErr: any) {
        this.taskRepo.appendLog(task.id, {
          timestamp: Date.now(),
          source: 'SYSTEM',
          level: 'WARN',
          message: `Evidence sync skipped: ${artifactErr?.message || String(artifactErr)}`
        });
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
        modifiedFiles: filesModified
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
          snapshot: verificationReport.snapshot,
          filesModified
        }
      });

      // Token/cost: prefer measured usage from agent output; else heuristic (marked ESTIMATED)
      const promptChars = (task.description || '').length + briefPromptLen;
      const costQuote = quoteTaskExecutionCost({
        provider: agent.provider,
        modelId: selectedModelId || (task as any)?.context?.model || null,
        agentOutput: agentResult.output,
        promptChars
      });
      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message: `Usage ${costQuote.usageSource}: ${costQuote.usage.totalTokens.toLocaleString()} tok · API $${costQuote.costApiUsd.toFixed(4)} · Sub $${costQuote.costSubscriptionUsd.toFixed(4)} (pricing ${costQuote.pricingVersion})`,
        metadata: {
          type: 'USAGE_TELEMETRY',
          usageSource: costQuote.usageSource,
          tokens: costQuote.usage.totalTokens,
          costApiUsd: costQuote.costApiUsd,
          costSubscriptionUsd: costQuote.costSubscriptionUsd,
          pricingVersion: costQuote.pricingVersion,
          modelId: costQuote.modelId || null
        }
      });

      const persistBriefHandoff = (
        resolutionSummary: string,
        qualityPassed: boolean,
        agentOutput?: string | null
      ) => {
        if (!mission || !agent) return;
        const current = this.missionRepo.findById(mission.id) || mission;
        let nextBrief = readMissionBrief(current) || brief;
        nextBrief = appendHandoff(nextBrief, {
          agentId: agent.id,
          task,
          filesModified,
          resolutionSummary,
          agentOutput: agentOutput || null,
          qualityPassed
        });
        writeMissionBrief(current, nextBrief);
        this.missionRepo.update(current);
      };

      // 11. Handle Review Verdict
      if (reviewAssessment.verdict === 'REJECTED') {
        throw new Error(`Independent review rejected task: ${reviewAssessment.reasons.join('; ')}`);
      }

      const cleanPlanOutput = sanitizeAgentSummary(agentResult.output || '', 100_000);
      const isPlanTask = isPlanLikeTask(task);
      if (isPlanTask && cleanPlanOutput.length > 0) {
        const grounding = verifyPlanGrounding({ repoPath, planText: cleanPlanOutput });
        this.taskRepo.appendLog(task.id, {
          timestamp: Date.now(),
          source: 'QUALITY_GATE',
          level: grounding.passed ? 'INFO' : 'WARN',
          message: grounding.passed
            ? `Grounding Gate PASS: ${grounding.verifiedFiles.length} file(s) verified on disk, ${grounding.plannedNewFiles.length} planned new.`
            : `Grounding Gate BLOCKED: Plan nhắc tới file không tồn tại trên disk (nghi ngờ bịa): ${grounding.hallucinatedFiles.join(', ')}`
        });
        if (!grounding.passed) {
          const msg = `Grounding Gate chặn Plan vì nhắc tới file không tồn tại: ${grounding.hallucinatedFiles.join(', ')}`;
          this.lifecycle.transitionTask(task.id, 'WAITING_FOR_HUMAN', project, {
            actorId: 'system',
            actorType: 'SYSTEM',
            resolutionSummary: msg
          });
          this.workspaceManager.releaseAllForTask(task.id);
          this.agentRepo.updateStatus(agent.id, 'IDLE', null);
          return {
            taskId: task.id,
            taskTitle: task.title,
            agentId: agent.id,
            status: 'WAITING_FOR_HUMAN',
            durationMs: Date.now() - startTime,
            filesModified,
            qualityPassed: false,
            reviewVerdict: 'WAITING_FOR_HUMAN',
            error: msg
          };
        }

        // Spec inventory gate: APIs / BE fields / Nav before Code
        if (mission) {
          writeSpecInventoryStub(mission, repoPath, cleanPlanOutput);
          const inv = assessSpecInventory(readSpecInventory(mission, repoPath));
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'QUALITY_GATE',
            level: inv.passed ? 'INFO' : 'WARN',
            message: inv.passed
              ? 'SPEC_INVENTORY gate PASS (APIs + BE fields + Nav).'
              : `SPEC_INVENTORY gate BLOCKED: ${inv.reasons.join('; ')}`,
            metadata: { type: 'SPEC_INVENTORY', ...inv }
          });
          if (!inv.passed) {
            const msg = `SPEC_INVENTORY chưa đủ để sang Code: ${inv.reasons.join('; ')}`;
            this.lifecycle.transitionTask(task.id, 'WAITING_FOR_HUMAN', project, {
              actorId: 'system',
              actorType: 'SYSTEM',
              resolutionSummary: msg
            });
            this.workspaceManager.releaseAllForTask(task.id);
            this.agentRepo.updateStatus(agent.id, 'IDLE', null);
            return {
              taskId: task.id,
              taskTitle: task.title,
              agentId: agent.id,
              status: 'WAITING_FOR_HUMAN',
              durationMs: Date.now() - startTime,
              filesModified,
              qualityPassed: false,
              reviewVerdict: 'WAITING_FOR_HUMAN',
              error: msg
            };
          }
        }

        // Full plan artifact for Cursor Duo / cross-agent Code (not just 260-char handoff)
        if (mission && cleanPlanOutput.length > 40) {
          try {
            const { absoluteDir, relativeDir } = resolveMissionPacketDir(mission, repoPath);
            const written = writePlanHandoffPack({
              absoluteDir,
              missionTitle: mission.title,
              task,
              agentId: agent.id,
              planText: cleanPlanOutput,
              filesAllowlist: brief.filesAllowlist
            });
            const live = this.missionRepo.findById(mission.id) || mission;
            live.context = {
              ...(live.context || {}),
              packetDir: relativeDir,
              planHandoffPath: `${relativeDir}/${written.relativeName}`,
              planHandoffUpdatedAt: Date.now(),
              planHandoffAgentId: agent.id
            };
            // New Plan supersedes chat deltas that triggered stale flag
            clearRequirementsStale(live);
            this.missionRepo.update(live);
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'INFO',
              message: `Wrote plan handoff pack ${written.relativeName} (${written.bytes} bytes) for downstream Code/QA; cleared requirementsStale`
            });
          } catch (err: any) {
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'WARN',
              message: `Failed to write PLAN.md handoff: ${err?.message || err}`
            });
          }
        } else if (mission) {
          // Plan approved with short output — still clear stale so DAG can proceed after human replan
          try {
            const live = this.missionRepo.findById(mission.id) || mission;
            if (live.context?.requirementsStale) {
              clearRequirementsStale(live);
              this.missionRepo.update(live);
            }
          } catch {
            /* ignore */
          }
        }
      }

      // Delivery honesty: agent may return success JSON but refuse MR/push
      if (isDeliveryOrReviewPhase(task.title, task.requiredRole)) {
        const blocked = detectDeliveryBlocked(agentResult.output);
        if (blocked) {
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'QUALITY_GATE',
            level: 'WARN',
            message: blocked,
            metadata: { type: 'DELIVERY_BLOCKED' }
          });
          this.lifecycle.transitionTask(task.id, 'WAITING_FOR_HUMAN', project, {
            actorId: 'system',
            actorType: 'SYSTEM',
            resolutionSummary: blocked
          });
          this.workspaceManager.releaseAllForTask(task.id);
          this.agentRepo.updateStatus(agent.id, 'IDLE', null);
          if (mission) {
            try {
              this.missionRepo.updateStatus(mission.id, 'WAITING_APPROVAL');
            } catch {
              /* mission status enum may differ — ignore */
            }
          }
          return {
            taskId: task.id,
            taskTitle: task.title,
            agentId: agent.id,
            status: 'WAITING_FOR_HUMAN',
            durationMs: Date.now() - startTime,
            filesModified,
            qualityPassed: false,
            reviewVerdict: 'WAITING_FOR_HUMAN',
            error: blocked
          };
        }
      }

      if (reviewAssessment.verdict === 'WAITING_FOR_HUMAN') {
        if (skillExecutionId) {
          try { this.skillTelemetryRepo?.finalizeSkillExecutionOutcome(skillExecutionId, 'WAITING_FOR_HUMAN'); } catch {}
        }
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

      // 12. Complete Task (APPROVED -> DONE)
      this.lifecycle.transitionTask(task.id, 'APPROVED', project, {
        actorId: 'system',
        actorType: 'SYSTEM'
      });

      const doneSummary =
        isPlanTask && cleanPlanOutput.length > 20
          ? cleanPlanOutput.slice(0, 1600)
          : sanitizeAgentSummary(
              agentResult.output || 'Task executed, quality verified, and code review approved.',
              1600
            ) || 'Task executed, quality verified, and code review approved.';
      this.lifecycle.transitionTask(task.id, 'DONE', project, {
        actorId: 'system',
        actorType: 'SYSTEM',
        resolutionSummary: doneSummary
      });

      // Share durable source insights from this agent into Project Memory for peers
      try {
        const liveForShare = this.projectRepo.findById(project.id) || project;
        const currentMem = getProjectMemory(liveForShare);
        const agentText = agentResult.output || cleanPlanOutput || doneSummary || '';
        const pamcMem = parsePamcMemoryBlock(agentText);
        const share = shareAgentInsightsIntoMemory({
          current: currentMem,
          repoPath,
          agentText,
          agentId: agent.id,
          pamcBlock: pamcMem
        });
        if (share.shared) {
          this.projectRepo.updateProjectMemory(project.id, share.memory);
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'SYSTEM',
            level: 'INFO',
            message: `Project Memory shared by ${agent.id} via ${share.source} → v${share.versionAfter}`
          });
        }
      } catch {
        /* non-fatal */
      }

      persistBriefHandoff(
        doneSummary,
        true,
        isPlanTask && cleanPlanOutput.length > 20 ? cleanPlanOutput : null
      );

      if (mission) {
        try {
          const { absoluteDir } = resolveMissionPacketDir(mission, repoPath);
          appendTaskDoneLog({
            absoluteDir,
            missionTitle: mission.title,
            task,
            agentId: agent.id,
            filesModified,
            summary: doneSummary
          });
        } catch {}
      }

      this.taskRepo.update(task.id, {
        completedAt: Date.now(),
        tokensUsed: costQuote.usage.totalTokens,
        costUsd: costQuote.costApiUsd,
        costApiUsd: costQuote.costApiUsd,
        costSubscriptionUsd: costQuote.costSubscriptionUsd,
        usageTelemetry: serializeUsageTelemetry(costQuote)
      });

      // 13. Clean up locks and agent status
      this.workspaceManager.releaseAllForTask(task.id);
      this.agentRepo.updateStatus(agent.id, 'IDLE', null);

      try {
        if (skillExecutionId) {
          this.skillTelemetryRepo?.finalizeSkillExecutionOutcome(skillExecutionId, 'DONE');
        }
      } catch {}

      try {
        this.pagbrRouter?.recordOutcomeAndLearn({
          task,
          agent,
          attemptNo: attempt,
          terminalStatus: 'DONE',
          routingDecisionId,
          verification: { overallStatus: 'PASS' },
          review: {
            verdict: 'APPROVED',
            riskScore: reviewAssessment.riskScore,
            reasons: reviewAssessment.reasons
          },
          durationMs: Date.now() - attemptStart,
          costUsd: costQuote.costApiUsd
        });
      } catch {}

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
      // Handle task failure safely (auto-failover on quota via PagbrRouter, or pause if all agents exhausted)
      this.workspaceManager.releaseAllForTask(task.id);
      if (agent) {
        this.agentRepo.updateStatus(agent.id, 'IDLE', null);
      }

      const rawErr = err?.message || String(err);
      const quota = detectQuotaExhaustion(agent?.provider || 'agent', rawErr);
      const infraKind = !quota.isQuotaError ? this.detectTransientInfraFailure(rawErr) : null;

      if (typeof skillExecutionId === 'string' && skillExecutionId) {
        try {
          this.skillTelemetryRepo?.finalizeSkillExecutionOutcome(
            skillExecutionId,
            quota.isQuotaError || infraKind ? 'INFRA_ERROR' : 'FAILED'
          );
        } catch {}
      }

      if (quota.isQuotaError || infraKind) {
        if (agent) {
          if (quota.isQuotaError) {
            const coolMs = Math.max(60_000, quota.cooldownMs || 15 * 60_000);
            this.quotaCooldowns.set(agent.id, Date.now() + coolMs);
            this.pagbrRouter?.setQuotaCooldown(agent.id, coolMs, quota.summary);
            // Same-provider seats share the exhausted plan (e.g. all Cursor keys)
            if (quota.severity === 'quota_exhausted' && agent.provider) {
              for (const peer of this.agentRepo.list()) {
                if (peer.id !== agent.id && peer.provider === agent.provider) {
                  this.quotaCooldowns.set(peer.id, Date.now() + coolMs);
                  this.pagbrRouter?.setQuotaCooldown(peer.id, coolMs, quota.summary);
                  failedQuotaAgentIds.add(peer.id);
                }
              }
            }
          }
          failedQuotaAgentIds.add(agent.id);
          try {
            this.pagbrRouter?.recordOutcomeAndLearn({
              task,
              agent,
              attemptNo: attempt,
              terminalStatus: 'FAILED',
              routingDecisionId,
              infraFailure: quota.isQuotaError ? 'QUOTA_EXHAUSTED' : infraKind!,
              durationMs: Date.now() - attemptStart
            });
          } catch {}
        }

        // Review/QA: prefer failover to a *different* provider (avoid Anti→Cursor then Cursor reviews Cursor)
        let nextCandidate = this.selectAgentForTask(task, undefined, failedQuotaAgentIds);
        let sameProviderFailover = false;
        if (
          this.isReviewOrQaTask(task) &&
          agent &&
          nextCandidate.agent &&
          nextCandidate.agent.provider === agent.provider
        ) {
          const excludeSame = new Set(failedQuotaAgentIds);
          for (const a of this.agentRepo.list()) {
            if (a.provider === agent.provider) excludeSame.add(a.id);
          }
          const cross = this.selectAgentForTask(task, undefined, excludeSame);
          if (cross.agent) {
            nextCandidate = cross;
          } else {
            sameProviderFailover = true;
          }
        } else if (
          agent &&
          nextCandidate.agent &&
          nextCandidate.agent.provider === agent.provider
        ) {
          sameProviderFailover = true;
        }

        if (nextCandidate.agent && attempt < maxQuotaAttempts) {
          try {
            const failReason = quota.isQuotaError ? quota.summary : `Lỗi hạ tầng (${infraKind}): ${rawErr.slice(0, 160)}`;
            const sameNote = sameProviderFailover
              ? ' ⚠️ cùng provider (self-review risk)'
              : '';
            this.taskRepo.appendLog(task.id, {
              timestamp: Date.now(),
              source: 'SYSTEM',
              level: 'WARN',
              message: `${failReason} — PagbrRouter tự động chuyển sang ${nextCandidate.agent.name} (${nextCandidate.agent.provider})${sameNote}...`
            });
            if (mission && (infraKind === 'TIMEOUT_ZOMBIE' || sameProviderFailover)) {
              try {
                const live = this.missionRepo.findById(mission.id) || mission;
                markTimeoutFailover(live, {
                  taskId: task.id,
                  fromProvider: agent?.provider || 'unknown',
                  toProvider: nextCandidate.agent.provider,
                  sameProvider: sameProviderFailover
                });
                this.missionRepo.update(live);
              } catch {
                /* ignore */
              }
            }
            this.taskRepo.update(task.id, {
              status: 'READY',
              assignedAgentId: null,
              leaseToken: null,
              leaseExpiresAt: null
            });
            // Drop dead pulse from failed agent so watchdog cannot kill the next attempt
            clearPulse(task.id);
            if (quota.isQuotaError) {
              eventBus.publish('agent.quota_exhausted' as any, {
                missionId: mission?.id,
                taskId: task.id,
                taskTitle: task.title,
                agentId: agent?.id,
                provider: agent?.provider,
                failoverAgentId: nextCandidate.agent.id,
                failoverProvider: nextCandidate.agent.provider,
                summary: quota.summary,
                detail: quota.detail,
                timestamp: Date.now()
              });
            }
          } catch {}
          continue;
        }
      }

      if (quota.isQuotaError) {

        try {
          this.taskRepo.appendLog(task.id, {
            timestamp: Date.now(),
            source: 'SYSTEM',
            level: 'WARN',
            message: `${quota.summary}\n${quota.detail}`
          });
          this.taskRepo.updateStatus(task.id, 'WAITING_FOR_HUMAN', quota.summary);
          this.auditRepo.log('system', 'SYSTEM', 'AGENT_QUOTA_EXHAUSTED', 'tasks', task.id, {
            missionId: mission?.id,
            agentId: agent?.id,
            provider: agent?.provider,
            detail: quota.detail
          });
          eventBus.publish('agent.quota_exhausted' as any, {
            missionId: mission?.id,
            taskId: task.id,
            taskTitle: task.title,
            agentId: agent?.id,
            provider: agent?.provider,
            summary: quota.summary,
            detail: quota.detail,
            timestamp: Date.now()
          });
        } catch {}

        return {
          taskId: task.id,
          taskTitle: task.title,
          agentId: agent?.id || 'UNKNOWN',
          status: 'WAITING_FOR_HUMAN',
          durationMs: Date.now() - startTime,
          filesModified,
          qualityPassed: false,
          reviewVerdict: 'WAITING_FOR_HUMAN',
          error: quota.summary
        };
      }

      if (agent) {
        try {
          this.pagbrRouter?.recordOutcomeAndLearn({
            task,
            agent,
            attemptNo: attempt,
            terminalStatus: 'FAILED',
            routingDecisionId,
            durationMs: Date.now() - attemptStart
          });
        } catch {}
      }

      try {
        this.taskRepo.appendLog(task.id, {
          timestamp: Date.now(),
          source: 'SYSTEM',
          level: 'ERROR',
          message: `Task FAILED: ${rawErr.slice(0, 4000)}`
        });
        const current = this.taskRepo.findById(task.id);
        if (current && current.status !== 'FAILED') {
          this.taskRepo.updateStatus(task.id, 'FAILED', rawErr);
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
        error: rawErr
      };
    }
    }

    return {
      taskId: task.id,
      taskTitle: task.title,
      agentId: 'UNKNOWN',
      status: 'FAILED',
      durationMs: Date.now() - startTime,
      filesModified: [],
      qualityPassed: false,
      reviewVerdict: 'REJECTED',
      error: 'Exceeded maximum agent selection attempts'
    };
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
          const filesFromTasks = Array.from(
            new Set(completedTasks.flatMap((t) => t.filesModified || []).filter(Boolean))
          );
          if (filesFromTasks.length === 0) {
            throw new Error(
              'Delivery commit skipped: no task-attributed files to stage (refusing git add -A)'
            );
          }
          await this.gitManager.createScopedCommit({
            repoPath: project.repoPath,
            filesToStage: filesFromTasks,
            message: `feat(mission): complete ${mission.title}\n\nAutomated delivery by PAMC Mission Control.`
          });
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

    const mission = task.missionId ? this.missionRepo.findById(task.missionId) : null;
    const staleBlock =
      /REQUIREMENTS_STALE/i.test(String(task.resolutionSummary || '')) ||
      (Boolean(mission?.context?.requirementsStale) && !isPlanLikeTask(task));

    // Stale-req pause on Code/QA: human approve = accept REQUIREMENTS.md & re-run task (not mark DONE)
    if (staleBlock && !isPlanLikeTask(task)) {
      if (mission) {
        clearRequirementsStale(mission);
        this.missionRepo.update(mission);
      }
      this.taskRepo.update(task.id, {
        status: 'READY',
        assignedAgentId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        resolutionSummary: summary || `Human accepted updated requirements; re-queue Code/QA`
      });
      this.taskRepo.appendLog(task.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'INFO',
        message:
          'Human cleared REQUIREMENTS_STALE — task → READY (will run with updated REQUIREMENTS.md / project chat bridge)'
      });
      this.workspaceManager.releaseAllForTask(taskId);
      this.auditRepo.log(approverId, 'USER', 'CLEAR_REQUIREMENTS_STALE', 'tasks', taskId, { summary });
      let missionResumed = false;
      if (task.missionId) {
        try {
          this.missionRepo.updateStatus(task.missionId, 'RUNNING');
        } catch {
          /* ignore */
        }
        missionResumed = true;
        setImmediate(() => {
          this.executeMission(task.missionId!).catch(() => {});
        });
      }
      return { task: this.taskRepo.findById(taskId)!, missionResumed };
    }

    // Plan/SPEC human approve: clear stale so downstream Code can proceed after this Plan is DONE
    if (mission?.context?.requirementsStale && isPlanLikeTask(task)) {
      clearRequirementsStale(mission);
      this.missionRepo.update(mission);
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

    // 2b. After process restart: pulses are empty — fail orphan RUNNING tasks immediately
    // (zombie watchdog would wait 90s; ops already lost the agent process)
    const orphanRunning = this.taskRepo.list({ status: 'RUNNING' });
    for (const t of orphanRunning) {
      const msg =
        'Zombie reclaim on PAMC start: task còn RUNNING nhưng không còn agent process/pulse sau restart.';
      this.taskRepo.appendLog(t.id, {
        timestamp: Date.now(),
        source: 'SYSTEM',
        level: 'ERROR',
        message: msg
      });
      this.taskRepo.updateStatus(t.id, 'FAILED', msg);
      this.workspaceManager.releaseAllForTask(t.id);
      if (t.assignedAgentId) {
        this.agentRepo.updateStatus(t.assignedAgentId, 'IDLE', null);
      }
      clearPulse(t.id);
    }

    // 2c. Reset BUSY agents that no longer own a RUNNING task
    for (const a of this.agentRepo.list()) {
      if (a.status !== 'BUSY') continue;
      const stillRunning =
        a.currentTaskId &&
        this.taskRepo.findById(a.currentTaskId)?.status === 'RUNNING';
      if (!stillRunning) {
        this.agentRepo.updateStatus(a.id, 'IDLE', null);
      }
    }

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
  private resolveAgent(task: Task, preferredAgentId?: string, excludeIds?: Set<string>): Agent | null {
    const agents = this.agentRepo.list();
    const mission = task.missionId ? this.missionRepo.findById(task.missionId) : null;
    const mode = String(mission?.context?.executionMode || 'STANDARD');
    const excludes = new Set(excludeIds || []);

    // Anti luôn exclude khỏi resolve (dù status). STANDARD: Grok Build brain + Codex; hide duo seats.
    excludes.add('agent-antigravity');
    if (mode === 'CURSOR_DUO') {
      excludes.add(CURSOR_AGENT_LEGACY);
    } else {
      excludes.add(CURSOR_AGENT_1);
      excludes.add(CURSOR_AGENT_2);
    }

    const isEligible = (a: Agent) =>
      a.status !== 'OFFLINE' &&
      a.status !== 'ERROR' &&
      !excludes.has(a.id) &&
      this.isRoleCompatible(a.role, task.requiredRole);

    if (mode === 'CURSOR_DUO') {
      const wantCursor1 =
        this.isReviewOrQaTask(task) ||
        task.requiredRole === 'ARCHITECT' ||
        task.requiredRole === 'PLANNER' ||
        task.requiredRole === 'TECH_LEAD' ||
        /phase 1\b|architecture|\bplan\b/i.test(task.title || '');
      const duoPreferId = wantCursor1 ? CURSOR_AGENT_1 : CURSOR_AGENT_2;
      const duoPreferred = this.agentRepo.findById(duoPreferId);
      if (duoPreferred && isEligible(duoPreferred)) {
        return duoPreferred;
      }
    } else {
      // STANDARD: soft-align fallback với soft-bias — Grok Build brain / Codex hands (không hard-gate PAGBR).
      const wantBrain =
        this.isReviewOrQaTask(task) ||
        task.requiredRole === 'ARCHITECT' ||
        task.requiredRole === 'PLANNER' ||
        task.requiredRole === 'TECH_LEAD' ||
        task.requiredRole === 'BUSINESS_ANALYST' ||
        /phase 1\b|architecture|\bplan\b/i.test(task.title || '');
      const fleetPreferId = wantBrain ? CURSOR_AGENT_LEGACY : 'agent-codex';
      const fleetPreferred = this.agentRepo.findById(fleetPreferId);
      if (fleetPreferred && isEligible(fleetPreferred)) {
        return fleetPreferred;
      }
    }

    // Preferred agent id (brain / caller) — chỉ nhận nếu ĐÚNG role.
    // Không hard-prefer provider ở đây: để PAGBR chấm điểm (soft bias optional trong scorer).
    if (preferredAgentId) {
      const preferred = this.agentRepo.findById(preferredAgentId);
      if (preferred && isEligible(preferred)) {
        return preferred;
      }
    }

    // 1. Exact role + specialization + IDLE (must respect excludeIds & status via isEligible)
    const exactIdleMatch = agents.find(
      (a) =>
        isEligible(a) &&
        a.status === 'IDLE' &&
        a.role === task.requiredRole &&
        a.specializations.includes(task.requiredSpecialization)
    );
    if (exactIdleMatch) return exactIdleMatch;

    // 2. Compatible role + IDLE (must respect excludeIds & status via isEligible)
    const compatIdleMatch = agents.find((a) => isEligible(a) && a.status === 'IDLE');
    if (compatIdleMatch) return compatIdleMatch;

    // 3. Compatible role even if BUSY
    const roleMatch = agents.find((a) => isEligible(a));
    if (roleMatch) return roleMatch;

    // Không fallback agent sai role — để fail rõ, không dispatch nhầm
    return null;
  }
}

/**
 * Compact handoff of completed upstream tasks in the same mission so downstream agents
 * (Dev, QC, Docs) never lose context across fresh CLI/IDE sessions or agent failovers.
 */
function buildUpstreamHandoffBlock(missionTasks: Task[], currentTask: Task): string {
  const deps = new Set(currentTask.dependencies || []);
  const completed = missionTasks
    .filter((t) => t.id !== currentTask.id && (t.status === 'DONE' || t.status === 'VERIFIED'))
    .sort((a, b) => {
      const aDep = deps.has(a.id) ? 1 : 0;
      const bDep = deps.has(b.id) ? 1 : 0;
      if (aDep !== bDep) return bDep - aDep;
      return (b.completedAt || 0) - (a.completedAt || 0);
    })
    .slice(0, 4);

  if (completed.length === 0) return '';

  const lines = completed.map((t) => {
    const files = (t.filesAffected || []).slice(0, 8).join(', ') || 'none';
    const summary = String(t.resolutionSummary || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    return `- [${t.requiredRole}] ${t.title} (files: ${files})${summary ? ` -> ${summary}` : ''}`;
  });

  return `[UPSTREAM HANDOFF — DO NOT RE-DO OR BREAK COMPLETED WORK]\n${lines.join('\n')}\n\n`;
}
