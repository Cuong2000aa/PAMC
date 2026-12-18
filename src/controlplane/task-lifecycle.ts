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
  // Master 14-state progression (Section 6.2)
  DRAFT: ['PLANNED', 'READY', 'CANCELLED'],
  PLANNED: ['READY', 'QUEUED', 'ASSIGNED', 'CANCELLED'],
  READY: ['QUEUED', 'ASSIGNED', 'DISPATCHING', 'RUNNING', 'BLOCKED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  QUEUED: ['ASSIGNED', 'DISPATCHING', 'RUNNING', 'READY', 'BLOCKED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  ASSIGNED: ['DISPATCHING', 'RUNNING', 'IN_PROGRESS', 'READY', 'BLOCKED', 'WAITING_FOR_HUMAN', 'TIMED_OUT', 'CANCELLED'],
  DISPATCHING: ['RUNNING', 'IN_PROGRESS', 'FAILED', 'TIMED_OUT', 'READY', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  RUNNING: ['VERIFYING', 'REVIEWING', 'REVIEW', 'BLOCKED', 'FAILED', 'TIMED_OUT', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  VERIFYING: ['REVIEWING', 'REVIEW', 'APPROVED', 'VERIFIED', 'FAILED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  REVIEWING: ['WAITING_FOR_HUMAN', 'APPROVED', 'VERIFIED', 'REJECTED', 'RUNNING', 'IN_PROGRESS', 'FAILED', 'CANCELLED'],
  WAITING_FOR_HUMAN: ['APPROVED', 'VERIFIED', 'DONE', 'DELIVERED', 'REJECTED', 'FAILED', 'RUNNING', 'IN_PROGRESS', 'READY', 'CANCELLED'],
  APPROVED: ['COMMITTING', 'PUSHING', 'DELIVERED', 'DONE', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  COMMITTING: ['PUSHING', 'DELIVERED', 'DONE', 'FAILED', 'CANCELLED'],
  PUSHING: ['DELIVERED', 'DONE', 'FAILED', 'CANCELLED'],
  DELIVERED: [],

  // Failure & Exception states
  FAILED: ['READY', 'PLANNED', 'DRAFT', 'CANCELLED'],
  BLOCKED: ['READY', 'RUNNING', 'IN_PROGRESS', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  CANCELLED: ['DRAFT', 'READY'],
  TIMED_OUT: ['READY', 'QUEUED', 'CANCELLED'],
  REJECTED: ['PLANNED', 'READY', 'CANCELLED'],

  // Backwards-compatible legacy aliases
  BACKLOG: ['READY', 'PLANNED', 'ASSIGNED', 'CANCELLED'],
  IN_PROGRESS: ['REVIEW', 'VERIFYING', 'REVIEWING', 'BLOCKED', 'FAILED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  REVIEW: ['VERIFIED', 'APPROVED', 'IN_PROGRESS', 'RUNNING', 'FAILED', 'WAITING_FOR_HUMAN', 'CANCELLED'],
  VERIFIED: ['DONE', 'DELIVERED', 'COMMITTING', 'WAITING_FOR_HUMAN', 'CANCELLED'],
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

    // 1.5 Clear stale quality checks when retrying a previously failed/timed-out/rejected task
    if (
      (currentStatus === 'FAILED' || currentStatus === 'TIMED_OUT' || currentStatus === 'REJECTED') &&
      (targetStatus === 'READY' || targetStatus === 'PLANNED' || targetStatus === 'DRAFT')
    ) {
      this.qualityRepo.deleteByTask(taskId);
    }

    // 2. Strict Enforcement: Transition to completion states requires quality evidence (Q3, Q10)
    const completionStates: TaskStatus[] = ['VERIFIED', 'APPROVED', 'COMMITTING', 'PUSHING', 'DELIVERED', 'DONE'];
    if (completionStates.includes(targetStatus)) {
      this.verifyQualityRequirements(task, project);
      if (!options?.humanApproved && task.acceptanceCriteria.length) {
        const checks = this.qualityRepo.listByTask(task.id);
        const missing = task.acceptanceCriteria.filter(criterion =>
          !checks.some(c => c.checkType === 'ACCEPTANCE_TEST' && c.criterion === criterion &&
            c.status === 'PASS' && c.evidencePath));
        if (missing.length) targetStatus = 'WAITING_FOR_HUMAN';
      }
    }

    // 3. High-risk task human approval requirement (Decision Q11)
    if (
      (task.riskLevel === 'HIGH' || task.riskLevel === 'CRITICAL' || task.riskLevel === 'EXTREME') &&
      project.qualityPolicy.requireHumanSignoffOnHighRisk &&
      completionStates.includes(targetStatus) &&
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
      metadata: { actorId: options?.actorId, summary: options?.resolutionSummary,
        ...(options?.humanApproved && completionStates.includes(targetStatus) ? { confirmedCriteria: task.acceptanceCriteria } : {}) }
    });

    eventBus.publish('task.status_changed', {
      taskId,
      from: currentStatus,
      to: targetStatus,
      task: updatedTask
    });

    return updatedTask;
  }

  private verifyQualityRequirements(task: Task, project: Project): void {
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

    const isNonCodePhase =
      task.requiredRole === 'ARCHITECT' ||
      task.requiredRole === 'PLANNER' ||
      task.requiredRole === 'DATABASE_ENG' ||
      task.requiredRole === 'TECH_LEAD';

    // Policy specific verifications (lint/unit-test apply to code & QA phases, not Plan/DB/Delivery)
    if (project.qualityPolicy.requireUnitTestPass && !isNonCodePhase) {
      const hasPassedTest = checks.some((c) => c.checkType === 'UNIT_TEST' && (c.status === 'PASS' || c.status === 'SKIPPED'));
      if (!hasPassedTest) {
        throw new QualityGateViolationError(task.id, 'Mandatory UNIT_TEST check did not PASS');
      }
    }

    if (project.qualityPolicy.requireLintPass && !isNonCodePhase) {
      const hasPassedLint = checks.some((c) => c.checkType === 'LINT' && (c.status === 'PASS' || c.status === 'SKIPPED'));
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
