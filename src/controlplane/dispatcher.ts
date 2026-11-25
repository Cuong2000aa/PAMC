/**
 * PAMC Task Dispatcher
 * Hybrid Push + Pull task scheduling with atomic execution leases and expiration recovery
 */

import type { TaskRepository, AgentRepository } from '../db/repositories.js';
import type { Task, Agent } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';

export interface DispatchResult {
  success: boolean;
  taskId?: string;
  leaseToken?: string;
  error?: string;
  task?: Task;
}

export class TaskDispatcher {
  private maxConcurrentTasksPerAgent: number;

  constructor(
    private taskRepo: TaskRepository,
    private agentRepo: AgentRepository,
    options?: { maxConcurrentTasksPerAgent?: number }
  ) {
    this.maxConcurrentTasksPerAgent = options?.maxConcurrentTasksPerAgent || 1;
  }

  /**
   * Determine whether an agent matches a task's role and specialization requirements.
   * - SOFTWARE_ENGINEER handles Frontend, Backend, Mobile, Database, and Integration implementation tasks.
   * - QA_ENG handles Testing, Code Review, Regression, and Security QA tasks.
   * - ARCHITECT handles Architecture, Planning, and Tech Lead delivery coordination tasks.
   * - Database tasks (DATABASE_ENG) also match agents equipped with DATABASE_INSPECTION / DBeaver capabilities.
   */
  private isAgentEligibleForTask(agent: Agent, task: Task): boolean {
    if (agent.role === task.requiredRole) {
      return agent.specializations.includes(task.requiredSpecialization);
    }

    if (
      agent.role === 'SOFTWARE_ENGINEER' &&
      ['SOFTWARE_ENGINEER', 'FRONTEND_DEV', 'BACKEND_DEV', 'MOBILE_DEV', 'DATABASE_ENG'].includes(task.requiredRole)
    ) {
      return true;
    }

    if (
      agent.role === 'QA_ENG' &&
      ['QA_ENG', 'CODE_REVIEWER', 'SECURITY_REVIEWER'].includes(task.requiredRole)
    ) {
      return true;
    }

    if (
      agent.role === 'ARCHITECT' &&
      ['ARCHITECT', 'PLANNER', 'TECH_LEAD'].includes(task.requiredRole)
    ) {
      return true;
    }

    if (
      task.requiredRole === 'DATABASE_ENG' &&
      agent.specializations.includes(task.requiredSpecialization) &&
      (agent.capabilities.includes('DATABASE_INSPECTION') || agent.capabilities.includes('DBEAVER_DB_ACCESS'))
    ) {
      return true;
    }

    return false;
  }

  /**
   * PUSH DISPATCH: Control plane designates an agent to execute a task
   */
  pushTask(taskId: string, agentId: string, leaseDurationMs: number = 300_000): DispatchResult {
    const task = this.taskRepo.findById(taskId);
    if (!task) {
      return { success: false, error: `Task ${taskId} not found` };
    }

    const agent = this.agentRepo.findById(agentId);
    if (!agent) {
      return { success: false, error: `Agent ${agentId} not found` };
    }

    if (agent.status === 'OFFLINE' || agent.status === 'ERROR') {
      return { success: false, error: `Agent ${agentId} is not available (status: ${agent.status})` };
    }

    // Backpressure: Prevent overloading an agent beyond concurrency limits
    if (this.maxConcurrentTasksPerAgent === 1 && agent.status === 'BUSY' && agent.currentTaskId) {
      return {
        success: false,
        error: `Agent ${agent.name} is currently busy with task ${agent.currentTaskId}. Backpressure active.`
      };
    }

    // Verify role & specialization match
    if (!this.isAgentEligibleForTask(agent, task)) {
      return {
        success: false,
        error: `Agent ${agent.name} does not match required role (${task.requiredRole}) or specialization (${task.requiredSpecialization})`
      };
    }

    // Atomic claim with lease
    const claim = this.taskRepo.claimTaskAtomic(taskId, agentId, leaseDurationMs);
    if (!claim.success) {
      return { success: false, error: 'Task is currently leased or not in a dispatchable state' };
    }

    // Update agent status to BUSY
    this.agentRepo.updateStatus(agentId, 'BUSY', taskId);

    eventBus.publish('task.assigned', {
      taskId,
      agentId,
      dispatchMode: 'PUSH',
      leaseToken: claim.leaseToken
    });

    return {
      success: true,
      taskId,
      leaseToken: claim.leaseToken,
      task: claim.task
    };
  }

  /**
   * PULL DISPATCH: An active agent requests work matching its capabilities
   */
  pullTask(agentId: string, leaseDurationMs: number = 300_000): DispatchResult {
    const agent = this.agentRepo.findById(agentId);
    if (!agent) {
      return { success: false, error: `Agent ${agentId} not found` };
    }

    if (agent.status === 'OFFLINE' || agent.status === 'ERROR') {
      return { success: false, error: `Agent is not active` };
    }

    if (this.maxConcurrentTasksPerAgent === 1 && agent.status === 'BUSY' && agent.currentTaskId) {
      return { success: false, error: `Agent is already executing task ${agent.currentTaskId}` };
    }

    // Find all READY tasks
    const readyTasks = this.taskRepo.list({ status: 'READY' });

    // Filter by agent's role and specializations
    const eligibleTasks = readyTasks.filter((t) => this.isAgentEligibleForTask(agent, t));

    if (eligibleTasks.length === 0) {
      return { success: false, error: 'No eligible tasks in READY state' };
    }

    // Sort by priority (CRITICAL > HIGH > MEDIUM > LOW) and oldest first
    const priorityWeight: Record<string, number> = {
      CRITICAL: 4,
      HIGH: 3,
      MEDIUM: 2,
      LOW: 1
    };

    eligibleTasks.sort((a, b) => {
      const pDiff = (priorityWeight[b.priority] || 0) - (priorityWeight[a.priority] || 0);
      if (pDiff !== 0) return pDiff;
      return a.createdAt - b.createdAt;
    });

    // Attempt atomic claim on the best task candidate
    for (const candidate of eligibleTasks) {
      const claim = this.taskRepo.claimTaskAtomic(candidate.id, agentId, leaseDurationMs);
      if (claim.success) {
        this.agentRepo.updateStatus(agentId, 'BUSY', candidate.id);

        eventBus.publish('task.assigned', {
          taskId: candidate.id,
          agentId,
          dispatchMode: 'PULL',
          leaseToken: claim.leaseToken
        });

        return {
          success: true,
          taskId: candidate.id,
          leaseToken: claim.leaseToken,
          task: claim.task
        };
      }
    }

    return { success: false, error: 'All candidate tasks were claimed concurrently' };
  }

  renewLease(taskId: string, leaseToken: string, extensionMs: number = 300_000): boolean {
    const renewed = this.taskRepo.renewLease(taskId, leaseToken, extensionMs);
    if (renewed) {
      eventBus.publish('task.leased', { taskId, leaseToken, extensionMs });
    }
    return renewed;
  }

  /**
   * Background Reaper: Recovers tasks whose leases have expired
   */
  reapExpiredLeases(): number {
    const reclaimedCount = this.taskRepo.reclaimExpiredLeases();
    if (reclaimedCount > 0) {
      eventBus.publish('task.reclaimed', {
        reclaimedCount,
        timestamp: Date.now()
      });
    }
    return reclaimedCount;
  }

  /**
   * Cancel task execution, release active agent lease, and halt turn
   */
  cancelTask(taskId: string, reason: string): boolean {
    const task = this.taskRepo.findById(taskId);
    if (!task) return false;

    if (task.assignedAgentId) {
      this.agentRepo.updateStatus(task.assignedAgentId, 'IDLE', null);
    }

    const updated = this.taskRepo.updateStatus(taskId, 'CANCELLED', reason);
    if (updated) {
      eventBus.publish('task.cancelled' as any, { taskId, reason });
    }
    return updated;
  }
}
