/**
 * Brain service — attach Anti as Chief of Staff and resolve/record directives.
 */

import type { Mission, Task } from '../core/types.js';
import type { ProjectMemory } from '../memory/project-memory.js';
import type { MissionDirectiveRepository } from '../db/repositories.js';
import type { MissionRepository } from '../db/repositories.js';
import {
  type BrainOrderKind,
  type BrainStatus,
  type MissionDirective,
  BRAIN_PROVIDER,
  buildAntiBrainOrder,
  ensureMissionBrainContext,
  formatAntiBrainPrompt,
  getMissionBrainProvider,
  isMemoryWarmedForBrain,
  parseBrainOrderKind,
  proposeNextDirective
} from './anti-brain.js';

export class BrainService {
  constructor(
    private directiveRepo: MissionDirectiveRepository,
    private missionRepo: MissionRepository
  ) {}

  attachBrain(mission: Mission): Mission {
    ensureMissionBrainContext(mission);
    this.missionRepo.update(mission);
    return mission;
  }

  getStatus(input: {
    mission: Mission;
    tasks: Task[];
    memory: ProjectMemory | null | undefined;
  }): BrainStatus {
    const active = this.directiveRepo.getActive(input.mission.id);
    const recent = this.directiveRepo.listByMission(input.mission.id, 20);
    const seq = this.directiveRepo.nextSeq(input.mission.id);
    const nextSuggested = proposeNextDirective({
      mission: input.mission,
      tasks: input.tasks,
      memory: input.memory,
      seq
    });
    return {
      missionId: input.mission.id,
      brainProvider: BRAIN_PROVIDER,
      active,
      recent,
      memoryStatus: input.memory?.status || 'UNKNOWN',
      memoryWarmed: isMemoryWarmedForBrain(input.memory),
      nextSuggested
    };
  }

  /**
   * Ensure an ACTIVE directive exists: prefer Anti-written; else policy fallback.
   */
  ensureActiveDirective(input: {
    mission: Mission;
    tasks: Task[];
    memory: ProjectMemory | null | undefined;
    lastFailedTaskId?: string | null;
    requireHumanOnHighRisk?: boolean;
  }): MissionDirective {
    const existing = this.directiveRepo.getActive(input.mission.id);
    if (existing) {
      const hasReadyOrRunning = input.tasks.some(
        (t) => t.status === 'READY' || t.status === 'RUNNING' || t.status === 'ASSIGNED'
      );
      // Stale COMPLETE while Code/QA still READY — supersede (đừng đứng cứng)
      const staleComplete = existing.order === 'COMPLETE' && hasReadyOrRunning;
      // If memory still not warmed but active order is not WARM — supersede toward warm
      const needWarm =
        !isMemoryWarmedForBrain(input.memory) && existing.order !== 'WARM_MEMORY';
      if (staleComplete || needWarm) {
        this.completeActive(input.mission.id);
        const forced = proposeNextDirective({
          mission: input.mission,
          tasks: input.tasks,
          memory: input.memory,
          seq: this.directiveRepo.nextSeq(input.mission.id),
          lastFailedTaskId: input.lastFailedTaskId,
          requireHumanOnHighRisk: input.requireHumanOnHighRisk
        });
        return this.directiveRepo.insert(forced);
      }
      return existing;
    }
    const proposed = proposeNextDirective({
      mission: input.mission,
      tasks: input.tasks,
      memory: input.memory,
      seq: this.directiveRepo.nextSeq(input.mission.id),
      lastFailedTaskId: input.lastFailedTaskId,
      requireHumanOnHighRisk: input.requireHumanOnHighRisk
    });
    return this.directiveRepo.insert(proposed);
  }

  recordAntiOrder(input: {
    missionId: string;
    order: string;
    rationale: string;
    targetTaskId?: string | null;
    createdBy?: string;
    payload?: Record<string, unknown>;
  }): MissionDirective {
    const kind = parseBrainOrderKind(input.order);
    if (!kind) {
      throw new Error(`Invalid brain order: ${input.order}`);
    }
    const directive = buildAntiBrainOrder({
      missionId: input.missionId,
      order: kind,
      rationale: input.rationale,
      seq: this.directiveRepo.nextSeq(input.missionId),
      targetTaskId: input.targetTaskId,
      createdBy: input.createdBy || 'antigravity',
      payload: input.payload
    });
    return this.directiveRepo.insert(directive);
  }

  completeActive(missionId: string): void {
    const active = this.directiveRepo.getActive(missionId);
    if (active) this.directiveRepo.markDone(active.id);
  }

  refreshAfterTask(input: {
    mission: Mission;
    tasks: Task[];
    memory: ProjectMemory | null | undefined;
    lastFailedTaskId?: string | null;
    requireHumanOnHighRisk?: boolean;
  }): MissionDirective {
    this.completeActive(input.mission.id);
    return this.ensureActiveDirective(input);
  }

  formatPrompt(input: {
    mission: Mission;
    tasks: Task[];
    memory: ProjectMemory | null | undefined;
  }): string {
    const status = this.getStatus(input);
    return formatAntiBrainPrompt({
      mission: input.mission,
      memory: input.memory,
      active: status.active,
      recent: status.recent,
      tasks: input.tasks
    });
  }

  describeProvider(mission: Mission): string {
    return getMissionBrainProvider(mission);
  }
}

export type { BrainOrderKind, MissionDirective, BrainStatus };
