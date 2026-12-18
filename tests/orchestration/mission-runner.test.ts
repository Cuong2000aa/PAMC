/**
 * [MOCKED_ORCHESTRATION] PAMC Autonomous Mission Runner Test Suite
 * Tests autonomous DAG task traversal, file lease coordination, quality verification,
 * human signoff checkpoints, and crash rehydration.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { SQLiteDatabase } from '../../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository,
  QualityRepository,
  AuditRepository,
  MissionRepository
} from '../../src/db/repositories.js';
import { MissionEngine } from '../../src/missions/mission-engine.js';
import { MissionRunner } from '../../src/missions/mission-runner.js';
import { TaskDispatcher } from '../../src/controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../../src/controlplane/task-lifecycle.js';
import { WorkspaceManager } from '../../src/workspace/workspace-manager.js';
import { QualityVerificationEngine } from '../../src/quality/verification-engine.js';
import { ReviewEngine } from '../../src/review/review-engine.js';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { CursorAdapter } from '../../src/adapters/cursor.adapter.js';
import { GitManager } from '../../src/git/git-manager.js';

describe('[MOCKED_ORCHESTRATION] Autonomous Mission Runner Suite', () => {
  let tempDir: string;
  let db: SQLiteDatabase;
  let projectRepo: ProjectRepository;
  let taskRepo: TaskRepository;
  let agentRepo: AgentRepository;
  let lockRepo: WorkspaceLockRepository;
  let qualityRepo: QualityRepository;
  let auditRepo: AuditRepository;
  let missionRepo: MissionRepository;
  let missionEngine: MissionEngine;
  let missionRunner: MissionRunner;
  let workspaceManager: WorkspaceManager;
  let adapterRegistry: AdapterRegistry;
  let cursorAdapter: CursorAdapter;

  const defaultQualityPolicy = {
    requireLintPass: false,
    requireTypecheckPass: false,
    requireUnitTestPass: false,
    requireSecretScanPass: false,
    requireDiffInspectionPass: false,
    requireHumanSignoffOnHighRisk: false
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-mission-runner-test-'));
    fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.0' }));
    fs.writeFileSync(path.join(tempDir, 'src', 'index.ts'), 'export const app = "pamc";');

    const git = new GitManager();
    await git.runGit(tempDir, ['init', '-b', 'main']);
    await git.runGit(tempDir, ['config', 'user.name', 'PAMC Test']);
    await git.runGit(tempDir, ['config', 'user.email', 'test@pamc.local']);
    await git.createCommit(tempDir, 'Initial commit');

    // Initialize in-memory SQLite database
    db = new SQLiteDatabase(':memory:');
    db.runMigrations();

    projectRepo = new ProjectRepository(db);
    taskRepo = new TaskRepository(db);
    agentRepo = new AgentRepository(db);
    lockRepo = new WorkspaceLockRepository(db);
    qualityRepo = new QualityRepository(db);
    auditRepo = new AuditRepository(db);
    missionRepo = new MissionRepository(db);

    missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo);
    workspaceManager = new WorkspaceManager(lockRepo);
    const dispatcher = new TaskDispatcher(taskRepo, agentRepo);
    const lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);
    const qualityEngine = new QualityVerificationEngine(qualityRepo, auditRepo, path.join(tempDir, 'evidence'));
    const reviewEngine = new ReviewEngine(workspaceManager);

    adapterRegistry = new AdapterRegistry();
    cursorAdapter = new CursorAdapter({ useMockTransport: true });
    adapterRegistry.register(cursorAdapter);

    missionRunner = new MissionRunner(
      missionRepo,
      taskRepo,
      projectRepo,
      agentRepo,
      qualityRepo,
      auditRepo,
      missionEngine,
      dispatcher,
      lifecycle,
      workspaceManager,
      qualityEngine,
      reviewEngine,
      adapterRegistry,
      new GitManager()
    );
  });

  afterEach(() => {
    try {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('autonomously executes a 3-task dependency DAG to completion', async () => {
    // 1. Create project & register agent
    const project = projectRepo.create({
      name: 'Autonomous Mission Test Project',
      slug: 'autonomous-mission-test',
      description: 'Test project for autonomous DAG execution',
      repoPath: tempDir,
      defaultBranch: 'main',
      qualityPolicy: { ...defaultQualityPolicy }
    });

    const agent = agentRepo.register({
      id: `agent-${randomUUID()}`,
      name: 'Test Cursor Agent',
      provider: 'cursor',
      runtime: 'mcp',
      ideAssociation: 'cursor',
      role: 'BACKEND_DEV',
      specializations: ['NODEJS', 'TYPESCRIPT'],
      capabilities: ['code_edit', 'test_execution'],
      status: 'IDLE',
      permissionPolicy: 'SCOPED_WORKSPACE',
      lastHeartbeat: Date.now()
    });

    // 2. Create mission with 3 dependent tasks (T1 -> T2 -> T3)
    const mission = missionRepo.create({
      projectId: project.id,
      title: 'Build Autonomous Data Layer',
      description: 'Implement database models, repositories, and API controllers',
      status: 'RUNNING',
      priority: 'HIGH',
      riskLevel: 'LOW',
      acceptanceCriteria: ['All models defined', 'Repositories tested'],
      plannedTaskIds: [],
      gitBranch: 'mission/autonomous-data-layer'
    });

    const criterion = 'The project entry point exports app';
    const t1 = taskRepo.create({
      projectId: project.id,
      missionId: mission.id,
      title: 'Step 1: Database Schema',
      description: 'Define schema tables',
      status: 'READY',
      priority: 'HIGH',
      riskLevel: 'LOW',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'NODEJS',
      dependencies: [],
      acceptanceCriteria: [criterion],
      filesAffected: ['src/schema.ts'],
      scopePolicy: 'OPEN_WORKSPACE'
    });

    const t2 = taskRepo.create({
      projectId: project.id,
      missionId: mission.id,
      title: 'Step 2: Repository Layer',
      description: 'Build repository queries',
      status: 'PLANNED',
      priority: 'HIGH',
      riskLevel: 'LOW',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'NODEJS',
      dependencies: [t1.id],
      acceptanceCriteria: [criterion],
      filesAffected: ['src/repository.ts'],
      scopePolicy: 'OPEN_WORKSPACE'
    });

    const t3 = taskRepo.create({
      projectId: project.id,
      missionId: mission.id,
      title: 'Step 3: Service Layer',
      description: 'Assemble domain services',
      status: 'PLANNED',
      priority: 'HIGH',
      riskLevel: 'LOW',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'NODEJS',
      dependencies: [t2.id],
      acceptanceCriteria: [criterion],
      filesAffected: ['src/service.ts'],
      scopePolicy: 'OPEN_WORKSPACE'
    });

    mission.plannedTaskIds = [t1.id, t2.id, t3.id];
    missionRepo.update(mission);

    // The mock adapter does not implement application features. Use a real fixture assertion
    // for this scheduling test so all three tasks have verifiable acceptance evidence.
    const result = await missionRunner.executeMission(mission.id, {
      autoDeliver: false,
      commands: { acceptanceTests: [{ criterion,
        command: `node -e "require('assert').match(require('fs').readFileSync('src/index.ts','utf8'), /export const app/)"`
      }] }
    });

    // 4. Assertions
    assert.strictEqual(result.status, 'COMPLETED');
    assert.strictEqual(result.completedTasks.length, 3);
    assert.strictEqual(result.completedTasks[0].taskId, t1.id);
    assert.strictEqual(result.completedTasks[1].taskId, t2.id);
    assert.strictEqual(result.completedTasks[2].taskId, t3.id);

    // Verify all tasks reached DONE status in database
    const updatedTasks = taskRepo.listByMission(mission.id);
    assert.strictEqual(updatedTasks.every((t) => t.status === 'DONE'), true);

    // Verify all locks were released
    const activeLocks = lockRepo.listActive();
    assert.strictEqual(activeLocks.length, 0);

    // Verify agent is returned to IDLE
    const refreshedAgent = agentRepo.findById(agent.id)!;
    assert.strictEqual(refreshedAgent.status, 'IDLE');
  });

  it('pauses at human approval checkpoint for high-risk task and resumes on approval', async () => {
    const project = projectRepo.create({
      name: 'Human Checkpoint Test Project',
      slug: 'human-checkpoint-test',
      description: 'Test project requiring human signoff on high-risk tasks',
      repoPath: tempDir,
      defaultBranch: 'main',
      qualityPolicy: {
        ...defaultQualityPolicy,
        requireHumanSignoffOnHighRisk: true // Strict human signoff
      }
    });

    agentRepo.register({
      id: `agent-${randomUUID()}`,
      name: 'Lead Developer Agent',
      provider: 'cursor',
      runtime: 'mcp',
      ideAssociation: 'cursor',
      role: 'BACKEND_DEV',
      specializations: ['NODEJS'],
      capabilities: ['code_edit'],
      status: 'IDLE',
      permissionPolicy: 'SCOPED_WORKSPACE',
      lastHeartbeat: Date.now()
    });

    const mission = missionRepo.create({
      projectId: project.id,
      title: 'High-Risk Refactor',
      description: 'Refactor core authentication and token validation',
      status: 'RUNNING',
      priority: 'CRITICAL',
      riskLevel: 'HIGH',
      acceptanceCriteria: ['Authentication refactored safely'],
      plannedTaskIds: [],
      gitBranch: 'mission/high-risk-refactor'
    });

    const highRiskTask = taskRepo.create({
      projectId: project.id,
      missionId: mission.id,
      title: 'Modify Auth Token Logic',
      description: 'Refactor token generation and verification',
      status: 'READY',
      priority: 'CRITICAL',
      riskLevel: 'HIGH',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'NODEJS',
      dependencies: [],
      acceptanceCriteria: ['Token verification passes'],
      filesAffected: ['src/auth.ts'],
      scopePolicy: 'OPEN_WORKSPACE'
    });

    mission.plannedTaskIds = [highRiskTask.id];
    missionRepo.update(mission);

    // 1. Run mission - should pause for human approval
    const result = await missionRunner.executeMission(mission.id, { autoDeliver: false });
    assert.strictEqual(result.status, 'WAITING_APPROVAL');
    assert.strictEqual(result.pausedTaskId, highRiskTask.id);

    // Verify task is in WAITING_FOR_HUMAN status
    const pausedTask = taskRepo.findById(highRiskTask.id)!;
    assert.strictEqual(pausedTask.status, 'WAITING_FOR_HUMAN');

    // 2. Perform human signoff checkpoint
    const approval = await missionRunner.approveTaskCheckpoint(
      highRiskTask.id,
      'principal-architect',
      'Architecture and security approved by Principal Engineer'
    );

    assert.strictEqual(approval.task.status, 'DONE');
    assert.strictEqual(approval.missionResumed, true);

    // Give background resumed run loop a moment to finalize
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Verify mission has completed
    const finishedMission = missionRepo.findById(mission.id)!;
    assert.strictEqual(finishedMission.status, 'COMPLETED');
  });

  it('crash recovery / rehydrate successfully prunes expired leases and recovers tasks', async () => {
    const project = projectRepo.create({
      name: 'Crash Recovery Test Project',
      slug: 'crash-recovery-test',
      description: 'Test crash recovery and lease rehydration',
      repoPath: tempDir,
      defaultBranch: 'main',
      qualityPolicy: { ...defaultQualityPolicy }
    });

    const agent = agentRepo.register({
      id: `agent-${randomUUID()}`,
      name: 'Orphan Agent',
      provider: 'cursor',
      runtime: 'mcp',
      ideAssociation: 'cursor',
      role: 'BACKEND_DEV',
      specializations: ['NODEJS'],
      capabilities: ['code_edit'],
      status: 'BUSY',
      permissionPolicy: 'SCOPED_WORKSPACE',
      lastHeartbeat: Date.now()
    });

    // Create an expired task claim (simulating crash 1 hour ago)
    const task = taskRepo.create({
      projectId: project.id,
      title: 'Orphaned Task',
      description: 'Was running when server terminated',
      status: 'RUNNING',
      priority: 'MEDIUM',
      riskLevel: 'LOW',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'NODEJS',
      dependencies: [],
      acceptanceCriteria: [],
      filesAffected: []
    });

    // Simulate an expired lease in DB
    taskRepo.update(task.id, {
      assignedAgentId: agent.id,
      leaseToken: 'expired-lease-token',
      leaseExpiresAt: Date.now() - 60_000 // 1 minute ago
    });

    // Simulate an expired lock in DB
    lockRepo.acquireLock('src/stale.ts', agent.id, task.id, project.id, -1000);

    // Run rehydrate
    const recovery = await missionRunner.rehydrate();
    assert.ok(recovery.reclaimedTasks >= 1, 'Should reclaim expired task lease');
    assert.ok(recovery.releasedLocks >= 1, 'Should release expired file locks');

    // Verify task returned to READY
    const recoveredTask = taskRepo.findById(task.id)!;
    assert.strictEqual(recoveredTask.status, 'READY');
  });
});
