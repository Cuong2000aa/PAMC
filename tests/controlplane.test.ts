import test from 'node:test';
import assert from 'node:assert';
import { SQLiteDatabase } from '../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  QualityRepository,
  WorkflowRepository
} from '../src/db/repositories.js';
import { AgentRegistry } from '../src/controlplane/agent-registry.js';
import { TaskLifecycleManager, InvalidTransitionError, QualityGateViolationError } from '../src/controlplane/task-lifecycle.js';
import { TaskDispatcher } from '../src/controlplane/dispatcher.js';
import { WorkflowEngine } from '../src/workflow/engine.js';

test('TaskLifecycle strictly enforces state machine and quality gates (Q3, Q10)', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const qualityRepo = new QualityRepository(db);
  const lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);

  const project = projectRepo.create({
    name: 'PAMC Core',
    slug: 'pamc',
    description: '',
    repoPath: '/tmp/pamc',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: true,
      requireTypecheckPass: false,
      requireUnitTestPass: true,
      requireSecretScanPass: true,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: true
    }
  });

  const task = taskRepo.create({
    projectId: project.id,
    title: 'Core Refactor',
    description: '',
    status: 'BACKLOG',
    priority: 'HIGH',
    riskLevel: 'HIGH',
    requiredRole: 'BACKEND_DEV',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: []
  });

  // 1. Invalid jump: BACKLOG -> VERIFIED must throw InvalidTransitionError
  assert.throws(() => {
    lifecycle.transitionTask(task.id, 'VERIFIED', project);
  }, InvalidTransitionError);

  // 2. Valid transition: BACKLOG -> READY -> ASSIGNED -> IN_PROGRESS -> REVIEW
  lifecycle.transitionTask(task.id, 'READY', project);
  lifecycle.transitionTask(task.id, 'ASSIGNED', project);
  lifecycle.transitionTask(task.id, 'IN_PROGRESS', project);
  lifecycle.transitionTask(task.id, 'REVIEW', project);

  // 3. REVIEW -> VERIFIED without any quality checks must fail (Decision Q3, Q10)
  assert.throws(() => {
    lifecycle.transitionTask(task.id, 'VERIFIED', project);
  }, QualityGateViolationError);

  // 4. Record a failed unit test -> Must still throw
  qualityRepo.recordCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'sha-001',
    checkType: 'UNIT_TEST',
    status: 'FAIL',
    exitCode: 1,
    outputSummary: 'Test assertion failed'
  });

  assert.throws(() => {
    lifecycle.transitionTask(task.id, 'VERIFIED', project);
  }, QualityGateViolationError);

  // 5. Record passing checks for all mandatory policies (UNIT_TEST, LINT, SECRET_DETECTION)
  // Delete failing check or overwrite with passing for new commit revision
  db.prepare('DELETE FROM quality_checks WHERE task_id = ?;').run(task.id);

  qualityRepo.recordCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'sha-002',
    checkType: 'UNIT_TEST',
    status: 'PASS',
    exitCode: 0,
    outputSummary: 'All 15 tests passed'
  });
  qualityRepo.recordCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'sha-002',
    checkType: 'LINT',
    status: 'PASS',
    exitCode: 0,
    outputSummary: 'No lint errors'
  });
  qualityRepo.recordCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'sha-002',
    checkType: 'SECRET_DETECTION',
    status: 'PASS',
    exitCode: 0,
    outputSummary: 'No secrets found'
  });

  // Since task is HIGH risk and project requires human signoff, it diverts to WAITING_FOR_HUMAN
  const waitingTask = lifecycle.transitionTask(task.id, 'VERIFIED', project, { humanApproved: false });
  assert.strictEqual(waitingTask.status, 'WAITING_FOR_HUMAN');

  // Once human signs off, it transitions to VERIFIED then DONE
  const verifiedTask = lifecycle.transitionTask(task.id, 'VERIFIED', project, { humanApproved: true });
  assert.strictEqual(verifiedTask.status, 'VERIFIED');

  const doneTask = lifecycle.transitionTask(task.id, 'DONE', project, { humanApproved: true });
  assert.strictEqual(doneTask.status, 'DONE');

  db.close();
});

test('TaskDispatcher hybrid push and pull with specialization matching', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const agentRepo = new AgentRepository(db);
  const dispatcher = new TaskDispatcher(taskRepo, agentRepo);

  const project = projectRepo.create({
    name: 'Dispatch Project',
    slug: 'dispatch-proj',
    description: '',
    repoPath: '/tmp/disp',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  // Register agents
  const tsAgent = agentRepo.register({
    id: 'agent-ts',
    name: 'TypeScript Specialist',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    role: 'BACKEND_DEV',
    specializations: ['TYPESCRIPT', 'NODEJS'],
    capabilities: ['fs'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const pythonAgent = agentRepo.register({
    id: 'agent-py',
    name: 'Python Specialist',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'BACKEND_DEV',
    specializations: ['PYTHON'],
    capabilities: ['mcp'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const task1 = taskRepo.create({
    projectId: project.id,
    title: 'TypeScript Microservice',
    description: '',
    status: 'READY',
    priority: 'HIGH',
    riskLevel: 'LOW',
    requiredRole: 'BACKEND_DEV',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: []
  });

  // 1. Push to mismatched agent (Python agent) -> REJECTED
  const pushMismatched = dispatcher.pushTask(task1.id, pythonAgent.id);
  assert.strictEqual(pushMismatched.success, false);

  // 2. Pull by Python agent -> Cannot pull TypeScript task
  const pullPy = dispatcher.pullTask(pythonAgent.id);
  assert.strictEqual(pullPy.success, false);

  // 3. Pull by TypeScript agent -> Claims task atomically with lease
  const pullTs = dispatcher.pullTask(tsAgent.id, 5000);
  assert.strictEqual(pullTs.success, true);
  assert.strictEqual(pullTs.taskId, task1.id);
  assert.ok(pullTs.leaseToken);

  // 4. Verify lease and expiration reclamation
  // Force lease expiration
  db.exec(`UPDATE tasks SET lease_expires_at = ${Date.now() - 1000} WHERE id = '${task1.id}';`);

  const reclaimed = dispatcher.reapExpiredLeases();
  assert.strictEqual(reclaimed, 1);

  const reclaimedTask = taskRepo.findById(task1.id);
  assert.strictEqual(reclaimedTask?.status, 'READY');
  assert.strictEqual(reclaimedTask?.assignedAgentId, null);

  db.close();
});

test('WorkflowEngine executes sequential steps and respects human approval checkpoint', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const workflowRepo = new WorkflowRepository(db);
  const engine = new WorkflowEngine(workflowRepo, taskRepo, projectRepo);

  const project = projectRepo.create({
    name: 'Workflow Proj',
    slug: 'wf-proj',
    description: '',
    repoPath: '/tmp/wf',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const wf = engine.startWorkflow({
    projectId: project.id,
    name: 'Feature Release Pipeline',
    steps: [
      {
        id: 'step-1',
        name: 'Design Specification',
        role: 'ARCHITECT',
        specialization: 'SYSTEMS',
        action: 'DESIGN',
        status: 'PENDING',
        requiresHumanApproval: false
      },
      {
        id: 'step-2',
        name: 'Release Approval Checkpoint',
        role: 'TECH_LEAD',
        specialization: 'SYSTEMS',
        action: 'APPROVAL',
        status: 'PENDING',
        requiresHumanApproval: true
      }
    ]
  });

  assert.strictEqual(wf.status, 'RUNNING');
  assert.strictEqual(wf.steps[0].status, 'IN_PROGRESS');
  assert.ok(wf.steps[0].taskId);

  // Complete step 1 by resolving its spawned task
  const completed = engine.completeStepByTask(wf.steps[0].taskId!);
  assert.strictEqual(completed, true);

  // Now step 2 should pause at WAITING_APPROVAL
  const pausedWf = workflowRepo.findById(wf.id);
  assert.strictEqual(pausedWf?.status, 'WAITING_APPROVAL');

  // Human signs off on checkpoint step
  const approvedWf = engine.approveStep(wf.id, 'step-2', 'lead-architect');
  assert.strictEqual(approvedWf.status, 'COMPLETED');
  assert.strictEqual(approvedWf.steps[1].status, 'COMPLETED');

  db.close();
});

test('WorkflowEngine persistence and resumption after server restart (Q12, Q13)', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const workflowRepo = new WorkflowRepository(db);
  const engine1 = new WorkflowEngine(workflowRepo, taskRepo, projectRepo);

  const project = projectRepo.create({
    name: 'Persistent Pipeline Project',
    slug: 'persist-pipe',
    description: '',
    repoPath: '/tmp/persist',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const wf = engine1.startWorkflow({
    projectId: project.id,
    name: 'Restart Recovery Workflow',
    steps: [
      {
        id: 'step-a',
        name: 'Implement Module',
        role: 'BACKEND_DEV',
        specialization: 'NODEJS',
        action: 'IMPLEMENT',
        status: 'PENDING',
        requiresHumanApproval: false
      },
      {
        id: 'step-b',
        name: 'Deploy',
        role: 'DEVOPS_ENG',
        specialization: 'SYSTEMS',
        action: 'DELIVERY',
        status: 'PENDING',
        requiresHumanApproval: true
      }
    ]
  });

  assert.strictEqual(wf.status, 'RUNNING');
  const taskId = wf.steps[0].taskId!;
  assert.ok(taskId);

  // Mark task as DONE while server was running
  taskRepo.updateStatus(taskId, 'DONE');

  // Simulate server restart: new WorkflowEngine initialized on same persistent DB
  const engine2 = new WorkflowEngine(workflowRepo, taskRepo, projectRepo);
  const resumeResult = engine2.resumeRunningWorkflows();

  assert.strictEqual(resumeResult.completed, 1, 'Should complete step linked to completed task');

  // Verify workflow state in DB was updated to WAITING_APPROVAL on step-b
  const restoredWf = workflowRepo.findById(wf.id)!;
  assert.strictEqual(restoredWf.currentStepIndex, 1);
  assert.strictEqual(restoredWf.status, 'WAITING_APPROVAL');
  assert.strictEqual(restoredWf.steps[0].status, 'COMPLETED');

  db.close();
});
