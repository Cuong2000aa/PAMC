/**
 * PAMC Task Lifecycle State Machine
 * Validates transitions and strictly enforces quality verification rules (Q3, Q10)
 */

import type { Task, TaskStatus, Project } from '../core/types.js';
import type { TaskRepository, QualityRepository } from '../db/repositories.js';
import { eventBus } from '../core/event-bus.js';

export class InvalidTransitionError extends Error {
  constructor(public from: TaskStatus, public to: TaskStatus, message: string) {
    super(`Invalid task transition from ${from} to ${to}: ${message}`);
    this.name = 'InvalidTransitionError';
  }
}

export class QualityGateViolationError extends Error {
  constructor(public taskId: string, message: string) {
    super(`Quality gate requirement not met for task ${taskId}: ${message}`);
    this.name = 'QualityGateViolationError';
  }
}

const VALID_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  BACKLOG: ['READY', 'CANCELLED'],
  READY: ['ASSIGNED', 'BLOCKED', 'CANCELLED'],
  ASSIGNED: ['IN_PROGRESS', 'READY', 'BLOCKED', 'CANCELLED'],
  IN_PROGRESS: ['REVIEW', 'BLOCKED', 'FAILED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  REVIEW: ['VERIFIED', 'IN_PROGRESS', 'FAILED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  VERIFIED: ['DONE', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  WAITING_FOR_HUMAN: ['IN_PROGRESS', 'REVIEW', 'VERIFIED', 'DONE', 'CANCELLED', 'FAILED'],
  BLOCKED: ['READY', 'IN_PROGRESS', 'CANCELLED'],
  FAILED: ['READY', 'CANCELLED'],
  CANCELLED: [],
  DONE: []
};

export class TaskLifecycleManager {
  constructor(
    private taskRepo: TaskRepository,
    private qualityRepo: QualityRepository
  ) {}

  transitionTask(
    taskId: string,
    targetStatus: TaskStatus,
    project: Project,
    options?: {
      resolutionSummary?: string;
      leaseToken?: string;
      actorId?: string;
      actorType?: 'USER' | 'AGENT' | 'SYSTEM';
      humanApproved?: boolean;
    }
  ): Task {
    const task = this.taskRepo.findById(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    const currentStatus = task.status;

    // 1. Validate state machine transition graph
    const allowed = VALID_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(targetStatus)) {
      throw new InvalidTransitionError(
        currentStatus,
        targetStatus,
        `Allowed transitions from ${currentStatus} are [${allowed.join(', ')}]`
      );
    }

    // 2. Strict Enforcement: Transition to VERIFIED or DONE requires quality evidence (Q3, Q10)
    if (targetStatus === 'VERIFIED' || targetStatus === 'DONE') {
      this.verifyQualityRequirements(task, project, options?.humanApproved);
    }

    // 3. High-risk task human approval requirement (Decision Q11)
    if (
      (task.riskLevel === 'HIGH' || task.riskLevel === 'EXTREME') &&
      project.qualityPolicy.requireHumanSignoffOnHighRisk &&
      (targetStatus === 'VERIFIED' || targetStatus === 'DONE') &&
      !options?.humanApproved
    ) {
      // Must divert to WAITING_FOR_HUMAN
      targetStatus = 'WAITING_FOR_HUMAN';
      eventBus.publish('human.approval_required', {
        taskId,
        riskLevel: task.riskLevel,
        reason: 'High-risk task requires explicit human signoff before completion'
      });
    }

    // 4. Perform update in database
    const success = this.taskRepo.updateStatus(
      taskId,
      targetStatus,
      options?.resolutionSummary,
      options?.leaseToken
    );

    if (!success) {
      throw new Error(`Failed to update task status in database (concurrent update or invalid lease)`);
    }

    const updatedTask = this.taskRepo.findById(taskId)!;

    // 5. Append transition log
    this.taskRepo.appendLog(taskId, {
      timestamp: Date.now(),
      source: options?.actorType || 'SYSTEM',
      level: targetStatus === 'FAILED' ? 'ERROR' : 'INFO',
      message: `Task transitioned from ${currentStatus} to ${targetStatus}`,
      metadata: { actorId: options?.actorId, summary: options?.resolutionSummary }
    });

    eventBus.publish('task.status_changed', {
      taskId,
      from: currentStatus,
      to: targetStatus,
      task: updatedTask
    });

    return updatedTask;
  }

  private verifyQualityRequirements(task: Task, project: Project, humanApproved?: boolean): void {
    const checks = this.qualityRepo.listByTask(task.id);

    if (checks.length === 0) {
      throw new QualityGateViolationError(
        task.id,
        'No quality verification checks have been executed for this task. An AI statement is not sufficient evidence.'
      );
    }

    // Check if any check failed or was unknown
    const failures = checks.filter((c) => c.status === 'FAIL');
    if (failures.length > 0) {
      throw new QualityGateViolationError(
        task.id,
        `Quality checks failed: ${failures.map((f) => `${f.checkType} (exit code ${f.exitCode})`).join(', ')}`
      );
    }

    const unknowns = checks.filter((c) => c.status === 'UNKNOWN');
    if (unknowns.length > 0) {
      throw new QualityGateViolationError(
        task.id,
        `Quality checks with UNKNOWN status detected. UNKNOWN is never treated as PASS.`
      );
    }

    // Policy specific verifications
    if (project.qualityPolicy.requireUnitTestPass) {
      const hasPassedTest = checks.some((c) => c.checkType === 'UNIT_TEST' && c.status === 'PASS');
      if (!hasPassedTest) {
        throw new QualityGateViolationError(task.id, 'Mandatory UNIT_TEST check did not PASS');
      }
    }

    if (project.qualityPolicy.requireLintPass) {
      const hasPassedLint = checks.some((c) => c.checkType === 'LINT' && c.status === 'PASS');
      if (!hasPassedLint) {
        throw new QualityGateViolationError(task.id, 'Mandatory LINT check did not PASS');
      }
    }

    if (project.qualityPolicy.requireSecretScanPass) {
      const hasPassedSecretScan = checks.some(
        (c) => (c.checkType === 'SECRET_DETECTION' || c.checkType === 'SECURITY_SCAN') && c.status === 'PASS'
      );
      if (!hasPassedSecretScan) {
        throw new QualityGateViolationError(task.id, 'Mandatory SECRET_DETECTION check did not PASS');
      }
    }
  }
}
