import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { SQLiteDatabase } from '../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository,
  QualityRepository,
  WorkflowRepository,
  AuditRepository
} from '../src/db/repositories.js';
import { TaskDispatcher } from '../src/controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../src/controlplane/task-lifecycle.js';
import { WorkflowEngine } from '../src/workflow/engine.js';
import { WorkspaceManager } from '../src/workspace/workspace-manager.js';
import { GitManager } from '../src/git/git-manager.js';
import { QualityVerificationEngine } from '../src/quality/verification-engine.js';
import { AntigravityAdapter } from '../src/adapters/antigravity.adapter.js';
import { eventBus } from '../src/core/event-bus.js';

const execFileAsync = promisify(execFile);

describe('PAMC Master 15-Step End-to-End Workflow Verification Suite', () => {
  let tempDir: string;
  let repoPath: string;
  let evidenceDir: string;
  let db: SQLiteDatabase;

  let projectRepo: ProjectRepository;
  let taskRepo: TaskRepository;
  let agentRepo: AgentRepository;
  let lockRepo: WorkspaceLockRepository;
  let qualityRepo: QualityRepository;
  let workflowRepo: WorkflowRepository;
  let auditRepo: AuditRepository;

  let dispatcher: TaskDispatcher;
  let lifecycle: TaskLifecycleManager;
  let workflowEngine: WorkflowEngine;
  let workspaceManager: WorkspaceManager;
  let gitManager: GitManager;
  let qualityEngine: QualityVerificationEngine;

  const capturedEvents: Array<{ event: string; payload: any }> = [];

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-e2e-master-'));
    repoPath = path.join(tempDir, 'repo');
    evidenceDir = path.join(tempDir, 'evidence');
    fs.mkdirSync(repoPath, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Initialize temporary Git repository
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.name', 'PAMC E2E Tester'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.email', 'pamc-tester@local.corp'], { cwd: repoPath });

    // Initial commit on main
    fs.writeFileSync(path.join(repoPath, 'README.md'), '# Master E2E PAMC Repository\n', 'utf-8');
    await execFileAsync('git', ['add', '.'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'chore: initial commit on main'], { cwd: repoPath });

    // Checkout feature branch
    await execFileAsync('git', ['checkout', '-b', 'feature/acp-orchestration'], { cwd: repoPath });

    // Initialize in-memory SQLite database with migrations
    db = new SQLiteDatabase(':memory:');
    db.runMigrations();

    projectRepo = new ProjectRepository(db);
    taskRepo = new TaskRepository(db);
    agentRepo = new AgentRepository(db);
    lockRepo = new WorkspaceLockRepository(db);
    qualityRepo = new QualityRepository(db);
    workflowRepo = new WorkflowRepository(db);
    auditRepo = new AuditRepository(db);

    dispatcher = new TaskDispatcher(taskRepo, agentRepo);
    lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);
    workflowEngine = new WorkflowEngine(workflowRepo, taskRepo, projectRepo);
    workspaceManager = new WorkspaceManager(lockRepo);
    gitManager = new GitManager();
    qualityEngine = new QualityVerificationEngine(qualityRepo, auditRepo, evidenceDir);

    // Subscribe to all eventBus topics for end-to-end telemetry auditing
    const topics = [
      'task.created',
      'task.dispatched',
      'task.state_changed',
      'workspace.lock_acquired',
      'workspace.lock_released',
      'quality.checked',
      'workflow.started',
      'workflow.step_changed',
      'workflow.completed',
      'security.alert'
    ];
    for (const t of topics) {
      eventBus.subscribe(t as any, (p) => capturedEvents.push({ event: t, payload: p }));
    }
  });

  after(() => {
    db.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test('Execute complete 15-step master lifecycle from task creation to verified PR check', async () => {
    // -------------------------------------------------------------
    // Step 1: Create Project & Task in PAMC
    // -------------------------------------------------------------
    const project = projectRepo.create({
      name: 'E2E Master Verification Project',
      slug: 'e2e-master',
      description: 'End-to-End Autonomous Agent Execution Sandbox',
      repoPath,
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: true,
        requireTypecheckPass: false,
        requireUnitTestPass: true,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: true
      }
    });
    assert.ok(project.id);

    const task = taskRepo.create({
      projectId: project.id,
      title: 'Implement Agent Client Protocol Streaming Transport',
      description: 'Add robust ACP JSON-RPC bidirectional streaming with correlation and timeouts.',
      status: 'READY',
      priority: 'CRITICAL',
      riskLevel: 'HIGH', // High risk triggers human signoff gate
      requiredRole: 'ARCHITECT',
      requiredSpecialization: 'TYPESCRIPT',
      dependencies: [],
      acceptanceCriteria: [
        'Safe JSON-RPC message framing',
        'Heartbeat timeout cancellation',
        'Deterministic diff hashes'
      ],
      filesAffected: ['src/adapters/acp-transport.ts']
    });

    // -------------------------------------------------------------
    // Step 2: Verify task stored in SQLite DB
    // -------------------------------------------------------------
    const storedTask = taskRepo.findById(task.id);
    assert.ok(storedTask);
    assert.equal(storedTask.status, 'READY');
    assert.equal(storedTask.riskLevel, 'HIGH');
    auditRepo.log('lead-architect', 'USER', 'CREATE_TASK', 'tasks', task.id, { title: task.title });

    // -------------------------------------------------------------
    // Step 3: Register Agent and Dispatch via Mutual Exclusion Lease
    // -------------------------------------------------------------
    const agent = agentRepo.register({
      id: 'agent-antigravity-master',
      name: 'Antigravity Autonomous Agent',
      provider: 'antigravity',
      runtime: 'acp',
      ideAssociation: 'antigravity',
      role: 'ARCHITECT',
      specializations: ['TYPESCRIPT', 'NODEJS', 'SYSTEMS'],
      capabilities: ['ACP_PROTOCOL', 'WORKSPACE_ACCESS', 'TOOL_CALLS'],
      status: 'IDLE',
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: Date.now()
    });

    const dispatchResult = dispatcher.pushTask(task.id, agent.id);
    assert.equal(dispatchResult.success, true);
    assert.ok(dispatchResult.leaseToken);

    const leasedTask = taskRepo.findById(task.id)!;
    assert.equal(leasedTask.status, 'ASSIGNED');
    assert.equal(leasedTask.assignedAgentId, agent.id);

    // -------------------------------------------------------------
    // Step 4 & 5: Agent receives task payload and executes turn
    // -------------------------------------------------------------
    const adapter = new AntigravityAdapter({ useMockTransport: true });
    await adapter.initialize();
    const session = await adapter.createSession(agent.id, repoPath);
    assert.ok(session.sessionId);

    // Agent acquires exclusive file lock on target file
    const fileLock = workspaceManager.acquireLock('src/adapters/acp-transport.ts', agent.id, task.id, project.id, 60000);
    assert.equal(fileLock.agentId, agent.id);

    // Transition task to IN_PROGRESS
    lifecycle.transitionTask(task.id, 'IN_PROGRESS', project, { leaseToken: dispatchResult.leaseToken });

    // Send task to adapter
    const execHandle = await adapter.sendTask(session.sessionId, {
      taskId: task.id,
      title: task.title,
      prompt: 'Implement ACP JSON-RPC framing with timeout protection',
      workspacePath: repoPath
    });
    assert.ok(execHandle.executionId);

    // -------------------------------------------------------------
    // Step 6: Events emitted and streamed to PAMC
    // -------------------------------------------------------------
    const streamEvents = [];
    for await (const evt of adapter.streamEvents(session.sessionId)) {
      streamEvents.push(evt);
    }
    assert.ok(streamEvents.length > 0, 'Should stream agent execution progress events');

    // -------------------------------------------------------------
    // Step 7: Result collected and files created in workspace
    // -------------------------------------------------------------
    const executionResult = await adapter.getResult(execHandle.executionId);
    assert.equal(executionResult.success, true);

    // Simulate agent writing verified code change to workspace
    const targetFile = path.join(repoPath, 'src', 'adapters', 'acp-transport.ts');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(
      targetFile,
      'export class AcpTransport {\n  public readonly ready = true;\n}\n',
      'utf-8'
    );
    // Track intent in git so diff covers new files
    await execFileAsync('git', ['add', '-N', '.'], { cwd: repoPath });

    // Transition task to REVIEW
    lifecycle.transitionTask(task.id, 'REVIEW', project, {
      leaseToken: dispatchResult.leaseToken,
      resolutionSummary: 'Implemented AcpTransport class with streaming protocol'
    });

    // -------------------------------------------------------------
    // Step 8: Git diff gathered and inspected
    // -------------------------------------------------------------
    const unstagedDiff = await gitManager.getDiff(repoPath, false);
    assert.ok(unstagedDiff.includes('AcpTransport'));
    const diffHash = gitManager.computeDiffHash(unstagedDiff);
    assert.ok(diffHash.length === 64, 'Diff hash must be SHA256 hex string');

    // -------------------------------------------------------------
    // Step 9: Quality gates executed with real commands
    // -------------------------------------------------------------
    const qualityReport = await qualityEngine.verifyTask({
      task: taskRepo.findById(task.id)!,
      project,
      commitSha: 'pending-commit-sha',
      commands: {
        lintCommand: 'git status',
        testCommand: 'node -v'
      }
    });

    assert.equal(qualityReport.overallStatus, 'PASS', 'Quality gates must pass');
    assert.equal(qualityReport.checks.length, 3, 'Lint, unit test, and secret scan executed');

    // -------------------------------------------------------------
    // Step 10 & 11: Review performed and human signoff gate
    // -------------------------------------------------------------
    // Task is HIGH risk -> Transition without human approval must divert to WAITING_FOR_HUMAN
    const waitingTask = lifecycle.transitionTask(task.id, 'VERIFIED', project, { humanApproved: false });
    assert.equal(waitingTask.status, 'WAITING_FOR_HUMAN');

    // Human Lead Architect approves task
    const verifiedTask = lifecycle.transitionTask(task.id, 'VERIFIED', project, { humanApproved: true });
    assert.equal(verifiedTask.status, 'VERIFIED');

    // Complete task
    const doneTask = lifecycle.transitionTask(task.id, 'DONE', project, { humanApproved: true });
    assert.equal(doneTask.status, 'DONE');

    // Release file lock
    workspaceManager.releaseLock('src/adapters/acp-transport.ts', agent.id);

    // -------------------------------------------------------------
    // Step 12: Git commit created
    // -------------------------------------------------------------
    const commitSha = await gitManager.createCommit(
      repoPath,
      `feat(acp): implement streaming transport [Task ${task.id}]`
    );
    assert.ok(commitSha && commitSha.length >= 7);

    // -------------------------------------------------------------
    // Step 13: Pre-push safety check verified
    // -------------------------------------------------------------
    // Direct push to protected branch 'main' MUST FAIL
    const mainCheck = await gitManager.prePushSafetyCheck(repoPath, 'main');
    assert.equal(mainCheck.passed, false);
    assert.ok(mainCheck.reasons.some((r) => r.includes('protected branch')));

    // Push check on feature branch 'feature/acp-orchestration' MUST PASS
    const featureCheck = await gitManager.prePushSafetyCheck(repoPath, 'feature/acp-orchestration');
    assert.equal(featureCheck.passed, true);

    // -------------------------------------------------------------
    // Step 14: Pull Request creation validated
    // -------------------------------------------------------------
    // Local temporary repo has no remote origin -> must report actionable error without crashing
    const prResult = await gitManager.createPullRequest({
      repoPath,
      head: 'feature/acp-orchestration',
      base: 'main',
      title: 'feat(acp): implement streaming transport',
      body: 'Verified via PAMC Quality Gate and Lead Architect human signoff.'
    });

    assert.equal(prResult.success, false);
    assert.ok(prResult.error && prResult.error.includes('Repository has no remote'));

    // -------------------------------------------------------------
    // Step 15: Execution history and artifacts stored
    // -------------------------------------------------------------
    const auditLogs = auditRepo.list(20);
    assert.ok(auditLogs.length >= 4);

    const qualityChecks = qualityRepo.listByTask(task.id);
    assert.equal(qualityChecks.length, 3);
    for (const qc of qualityChecks) {
      assert.equal(qc.status, 'PASS');
      if (qc.evidencePath) {
        assert.ok(fs.existsSync(qc.evidencePath), `Evidence file must exist on disk: ${qc.evidencePath}`);
      }
    }

    assert.ok(capturedEvents.length > 0, 'Event telemetry must have captured operational events');
  });
});
