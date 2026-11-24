/**
 * PAMC Workflow Engine
 * Orchestrates multi-step sequential and DAG pipelines with persistent checkpoints across restarts
 */

import type { WorkflowRepository, TaskRepository, ProjectRepository } from '../db/repositories.js';
import type { WorkflowInstance, WorkflowStep, WorkflowStatus, Project } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';

export class WorkflowEngine {
  constructor(
    private workflowRepo: WorkflowRepository,
    private taskRepo: TaskRepository,
    private projectRepo: ProjectRepository
  ) {}

  /**
   * Start a new workflow instance for a project
   */
  startWorkflow(params: {
    projectId: string;
    name: string;
    steps: WorkflowStep[];
    context?: Record<string, unknown>;
  }): WorkflowInstance {
    const project = this.projectRepo.findById(params.projectId);
    if (!project) {
      throw new Error(`Project ${params.projectId} not found`);
    }

    if (params.steps.length === 0) {
      throw new Error('Workflow must define at least one step');
    }

    const instance = this.workflowRepo.create({
      projectId: params.projectId,
      name: params.name,
      status: 'RUNNING',
      currentStepIndex: 0,
      steps: params.steps,
      context: params.context || {}
    });

    eventBus.publish('workflow.started', { instanceId: instance.id, name: instance.name });

    // Initiate the first step
    this.advanceStep(instance.id);

    return this.workflowRepo.findById(instance.id)!;
  }

  /**
   * Advance the workflow to execute the current step or complete
   */
  advanceStep(workflowId: string): WorkflowInstance {
    const instance = this.workflowRepo.findById(workflowId);
    if (!instance) {
      throw new Error(`Workflow instance ${workflowId} not found`);
    }

    if (instance.status !== 'RUNNING' && instance.status !== 'WAITING_APPROVAL') {
      return instance;
    }

    const currentStep = instance.steps[instance.currentStepIndex];
    if (!currentStep) {
      // All steps completed!
      instance.status = 'COMPLETED';
      this.workflowRepo.update(instance);
      eventBus.publish('workflow.completed', { instanceId: instance.id });
      return instance;
    }

    // Check if current step requires human approval and has not been approved
    if (currentStep.requiresHumanApproval && currentStep.status === 'PENDING') {
      instance.status = 'WAITING_APPROVAL';
      currentStep.status = 'IN_PROGRESS';
      this.workflowRepo.update(instance);

      eventBus.publish('human.approval_required', {
        workflowId: instance.id,
        stepId: currentStep.id,
        stepName: currentStep.name,
        action: currentStep.action
      });

      return instance;
    }

    // If step is pending, spawn an associated PAMC task if needed
    if (currentStep.status === 'PENDING') {
      currentStep.status = 'IN_PROGRESS';

      const task = this.taskRepo.create({
        projectId: instance.projectId,
        title: `[${instance.name}] ${currentStep.name}`,
        description: `Step ${instance.currentStepIndex + 1} of workflow: ${currentStep.action}`,
        status: 'READY',
        priority: 'HIGH',
        riskLevel: currentStep.action === 'DELIVERY' || currentStep.action === 'APPROVAL' ? 'HIGH' : 'MEDIUM',
        requiredRole: currentStep.role,
        requiredSpecialization: currentStep.specialization,
        dependencies: [],
        acceptanceCriteria: [`Complete step ${currentStep.name}`],
        filesAffected: []
      });

      currentStep.taskId = task.id;
      this.workflowRepo.update(instance);

      eventBus.publish('workflow.step_changed', {
        workflowId: instance.id,
        stepIndex: instance.currentStepIndex,
        step: currentStep,
        taskId: task.id
      });
    }

    return instance;
  }

  /**
   * Human approver signs off on a checkpoint step (Decision Q11)
   */
  approveStep(workflowId: string, stepId: string, approverId: string, output?: Record<string, unknown>): WorkflowInstance {
    const instance = this.workflowRepo.findById(workflowId);
    if (!instance) {
      throw new Error(`Workflow ${workflowId} not found`);
    }

    const step = instance.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`Step ${stepId} not found in workflow`);
    }

    step.status = 'COMPLETED';
    step.output = { ...step.output, ...output, approvedBy: approverId, approvedAt: Date.now() };

    instance.currentStepIndex += 1;
    instance.status = instance.currentStepIndex >= instance.steps.length ? 'COMPLETED' : 'RUNNING';

    this.workflowRepo.update(instance);

    eventBus.publish('workflow.step_changed', {
      workflowId: instance.id,
      stepId,
      status: 'COMPLETED',
      approverId
    });

    if (instance.status === 'RUNNING') {
      this.advanceStep(instance.id);
    } else {
      eventBus.publish('workflow.completed', { instanceId: instance.id });
    }

    return this.workflowRepo.findById(workflowId)!;
  }

  /**
   * Mark step completed upon task resolution
   */
  completeStepByTask(taskId: string, output?: Record<string, unknown>): boolean {
    const workflows = this.workflowRepo.list();
    for (const instance of workflows) {
      if (instance.status !== 'RUNNING' && instance.status !== 'WAITING_APPROVAL') continue;

      const step = instance.steps[instance.currentStepIndex];
      if (step && step.taskId === taskId) {
        step.status = 'COMPLETED';
        step.output = output;
        instance.currentStepIndex += 1;

        if (instance.currentStepIndex >= instance.steps.length) {
          instance.status = 'COMPLETED';
        }

        this.workflowRepo.update(instance);

        eventBus.publish('workflow.step_changed', {
          workflowId: instance.id,
          stepId: step.id,
          status: 'COMPLETED'
        });

        if (instance.status === 'RUNNING') {
          this.advanceStep(instance.id);
        } else {
          eventBus.publish('workflow.completed', { instanceId: instance.id });
        }

        return true;
      }
    }
    return false;
  }

  /**
   * Fail workflow and halt execution (Decision Q12)
   */
  failWorkflow(workflowId: string, errorReason: string): WorkflowInstance {
    const instance = this.workflowRepo.findById(workflowId);
    if (!instance) {
      throw new Error(`Workflow ${workflowId} not found`);
    }

    instance.status = 'FAILED';
    const currentStep = instance.steps[instance.currentStepIndex];
    if (currentStep) {
      currentStep.status = 'FAILED';
      currentStep.output = { ...currentStep.output, error: errorReason };
    }

    this.workflowRepo.update(instance);

    eventBus.publish('security.alert', {
      type: 'WORKFLOW_FAILED',
      workflowId,
      reason: errorReason,
      message: 'Workflow execution halted. Human intervention required.'
    });

    return instance;
  }

  /**
   * Resumes running and pending workflows after a server restart (Decision Q12, Q13)
   * Restores state from persistent SQLite database and advances or alerts subscribers
   */
  resumeRunningWorkflows(): { resumed: number; completed: number; failed: number } {
    const active = this.workflowRepo.list().filter(
      (w) => w.status === 'RUNNING' || w.status === 'WAITING_APPROVAL'
    );
    let resumed = 0;
    let completed = 0;
    let failed = 0;

    for (const wf of active) {
      if (wf.status === 'WAITING_APPROVAL') {
        eventBus.publish('human.approval_required', {
          workflowId: wf.id,
          stepId: wf.steps[wf.currentStepIndex]?.id,
          stepName: wf.steps[wf.currentStepIndex]?.name,
          resumed: true
        });
        resumed++;
        continue;
      }

      const currentStep = wf.steps[wf.currentStepIndex];
      if (!currentStep) {
        wf.status = 'COMPLETED';
        this.workflowRepo.update(wf);
        completed++;
        continue;
      }

      if (currentStep.taskId) {
        const task = this.taskRepo.findById(currentStep.taskId);
        if (!task) {
          this.failWorkflow(wf.id, `Linked task ${currentStep.taskId} not found during resume`);
          failed++;
        } else if (task.status === 'DONE' || task.status === 'VERIFIED') {
          this.completeStepByTask(currentStep.taskId, { resumedFromRestart: true });
          completed++;
        } else if (task.status === 'FAILED') {
          this.failWorkflow(wf.id, `Linked task ${task.id} failed`);
          failed++;
        } else {
          resumed++;
        }
      } else {
        this.advanceStep(wf.id);
        resumed++;
      }
    }

    return { resumed, completed, failed };
  }
}
