/**
 * PAMC Multi-Agent Orchestration End-to-End Scenario Suite
 * Validates full multi-agent lifecycle under [MOCKED_ORCHESTRATION]:
 * 1. Technical Planning & DAG Generation
 * 2. Shared Workspace Locking & Concurrency
 * 3. Pre/Post Execution Snapshot Attribution Delta
 * 4. Task Dispatch & Lifecycle State Machine
 * 5. Quality Verification Gate Execution
 * 6. Risk-based Review Engine Approval
 * 7. Git Commit & Mission Completion
 */

import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
import { ReviewEngine } from '../../src/review/review-engine.js';
import { TaskDispatcher } from '../../src/controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../../src/controlplane/task-lifecycle.js';
import { WorkspaceManager } from '../../src/workspace/workspace-manager.js';
import { GitManager } from '../../src/git/git-manager.js';
import { QualityVerificationEngine } from '../../src/quality/verification-engine.js';
import type { Project, Task } from '../../src/core/types.js';

const execFileAsync = promisify(execFile);

describe('[MOCKED_ORCHESTRATION] PAMC Master Multi-Agent Orchestration Scenario', () => {
  let tempDir: string;
  let repoPath: string;
  let evidenceDir: string;
  let db: SQLiteDatabase;

  let projectRepo: ProjectRepository;
  let taskRepo: TaskRepository;
  let agentRepo: AgentRepository;
  let lockRepo: WorkspaceLockRepository;
  let qualityRepo: QualityRepository;
  let auditRepo: AuditRepository;
  let missionRepo: MissionRepository;

  let missionEngine: MissionEngine;
  let reviewEngine: ReviewEngine;
  let dispatcher: TaskDispatcher;
  let lifecycle: TaskLifecycleManager;
  let workspaceManager: WorkspaceManager;
  let gitManager: GitManager;
  let qualityEngine: QualityVerificationEngine;

  let project: Project;
  let cursorAgentId: string;
  let antigravityAgentId: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-v3-orchestration-'));
    repoPath = path.join(tempDir, 'repo');
    evidenceDir = path.join(tempDir, 'evidence');
    const dbPath = path.join(tempDir, 'pamc-scenario.db');

    fs.mkdirSync(repoPath, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Initialize temporary Git repository
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.name', 'PAMC Orchestrator'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.email', 'orchestrator@pamc.local'], { cwd: repoPath });

    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ name: 'scenario-repo', version: '1.0.0' }));
    fs.writeFileSync(path.join(repoPath, 'README.md'), '# Target Repo for Scenario\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoPath });

    db = new SQLiteDatabase(dbPath);
    db.runMigrations();

    projectRepo = new ProjectRepository(db);
    taskRepo = new TaskRepository(db);
    agentRepo = new AgentRepository(db);
    lockRepo = new WorkspaceLockRepository(db);
    qualityRepo = new QualityRepository(db);
    auditRepo = new AuditRepository(db);
    missionRepo = new MissionRepository(db);

    workspaceManager = new WorkspaceManager(lockRepo);
    gitManager = new GitManager();
    qualityEngine = new QualityVerificationEngine(qualityRepo, auditRepo, evidenceDir);
    reviewEngine = new ReviewEngine(workspaceManager);
    dispatcher = new TaskDispatcher(taskRepo, agentRepo);
    lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);
    missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo);

    // Register project
    project = projectRepo.create({
      name: 'PAMC Core Hardening',
      slug: 'pamc-core',
      description: 'Production hardening scenario',
      repoPath,
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: false,
        requireTypecheckPass: false,
        requireUnitTestPass: false,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: false
      }
    });

    // Register Mock Cursor and Antigravity agents
    const cursor = agentRepo.register({
      id: 'agent-cursor-orchestration',
      name: 'Cursor Frontend Specialist',
      provider: 'cursor',
      runtime: 'mcp',
      ideAssociation: 'cursor',
      role: 'FRONTEND_DEV',
      specializations: ['REACT', 'TYPESCRIPT'],
      capabilities: ['WORKSPACE_ACCESS', 'TASK_DISPATCH'],
      status: 'IDLE',
      permissionPolicy: 'standard',
      lastHeartbeat: Date.now()
    });
    cursorAgentId = cursor.id;

    const antigravity = agentRepo.register({
      id: 'agent-agy-orchestration',
      name: 'Antigravity Architect Specialist',
      provider: 'antigravity',
      runtime: 'acp',
      ideAssociation: 'antigravity',
      role: 'ARCHITECT',
      specializations: ['TYPESCRIPT', 'SYSTEMS'],
      capabilities: ['ACP_PROTOCOL', 'SESSION_CONTROL'],
      status: 'IDLE',
      permissionPolicy: 'standard',
      lastHeartbeat: Date.now()
    });
    antigravityAgentId = antigravity.id;
  });

  after(() => {
    db.close();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Autonomous 7-Stage Multi-Agent Orchestration Flow', async () => {
    // Stage 1: Mission Creation & Technical Planning
    const { mission, tasks } = await missionEngine.createMission({
      projectId: project.id,
      title: 'Harden Authentication and Deliver PR',
      description: 'Implement token security, audit logging, and automated quality verification.',
      gitBranch: 'feature/auth-hardening',
      autoPlan: true
    });

    assert.ok(mission.id);
    assert.ok(tasks.length >= 2, 'Mission plan must contain decomposed tasks');

    // Stage 2: Workspace Snapshot Pre-Execution
    const preSnapshot = await workspaceManager.takeSnapshot(repoPath);
    assert.ok(preSnapshot.files.has('README.md'));

    // Stage 3: Task Dispatch and Mock Provider Execution
    const task1 = tasks[0];

    // Acquire lock
    const assignedTarget = task1.filesAffected[0] || 'src/auth.ts';
    const relativeTargetFile = assignedTarget.endsWith('/') ? `${assignedTarget}spec.md` : assignedTarget;
    workspaceManager.acquireLock(relativeTargetFile, cursorAgentId, task1.id, project.id);

    // Transition to RUNNING
    lifecycle.transitionTask(task1.id, 'RUNNING', project, { actorId: cursorAgentId, actorType: 'AGENT' });
    assert.equal(taskRepo.findById(task1.id)?.status, 'RUNNING');

    // Simulate agent modifying assigned file within scope
    const fullAssignedPath = path.join(repoPath, relativeTargetFile);
    fs.mkdirSync(path.dirname(fullAssignedPath), { recursive: true });
    fs.writeFileSync(fullAssignedPath, '// Authored code change\nexport const authenticated = true;\n');

    // Stage 4: Workspace Snapshot Attribution Delta
    const postSnapshot = await workspaceManager.takeSnapshot(repoPath);
    const delta = workspaceManager.computeDelta(preSnapshot, postSnapshot);
    assert.ok(delta.created.includes(relativeTargetFile.split(path.sep).join('/')) || delta.modified.includes(relativeTargetFile.split(path.sep).join('/')));

    // Scope Validation
    const scopeCheck = workspaceManager.validateFileScope({
      filesAffected: task1.filesAffected,
      scopePolicy: task1.scopePolicy || 'STRICT_ALLOWLIST',
      modifiedFiles: delta.created.concat(delta.modified)
    });
    assert.equal(scopeCheck.valid, true);

    // Stage 5: Quality Gate Execution
    const verificationReport = await qualityEngine.verifyTask({
      task: task1,
      project,
      commitSha: 'sha-test-01'
    });
    assert.equal(verificationReport.overallStatus, 'PASS');

    // Release lock & submit for review
    workspaceManager.releaseAllForTask(task1.id);
    lifecycle.transitionTask(task1.id, 'REVIEW', project, { actorId: cursorAgentId });
    assert.equal(taskRepo.findById(task1.id)?.status, 'REVIEW');

    // Stage 6: Review Engine Approval
    const reviewDecision = await reviewEngine.evaluateTaskReview({
      task: taskRepo.findById(task1.id)!,
      project,
      verificationReport,
      modifiedFiles: delta.created.concat(delta.modified),
      diffContent: '+export const authenticated = true;'
    });
    assert.equal(reviewDecision.approved, task1.acceptanceCriteria.length === 0);

    // Transition to VERIFIED and DONE
    lifecycle.transitionTask(task1.id, 'VERIFIED', project, { actorId: 'admin-auditor', humanApproved: true });
    assert.equal(taskRepo.findById(task1.id)?.status, 'VERIFIED');

    lifecycle.transitionTask(task1.id, 'DONE', project, { actorId: 'admin-auditor', humanApproved: true });
    assert.equal(taskRepo.findById(task1.id)?.status, 'DONE');

    // Stage 7: Git Commit & Delivery
    await execFileAsync('git', ['add', '.'], { cwd: repoPath });
    const commitSha = await gitManager.createCommit(repoPath, 'feat: complete authenticated task [MOCKED_ORCHESTRATION]');
    assert.ok(commitSha.length >= 7);

    // Assert clean workspace after commit
    await gitManager.assertCleanWorkspace(repoPath);
  });
});
