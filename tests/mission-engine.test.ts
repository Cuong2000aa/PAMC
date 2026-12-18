import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

import { SQLiteDatabase } from '../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  MissionRepository,
  AuditRepository
} from '../src/db/repositories.js';
import { TechnicalPlanner } from '../src/planning/planner.js';
import { MissionEngine } from '../src/missions/mission-engine.js';
import { ReviewEngine } from '../src/review/review-engine.js';
import { WorkspaceManager } from '../src/workspace/workspace-manager.js';
import { WorkspaceLockRepository } from '../src/db/repositories.js';

describe('PAMC Mission Management, Technical Planning & Review Engine Suite', () => {
  let tempDir: string;
  let db: SQLiteDatabase;

  let projectRepo: ProjectRepository;
  let taskRepo: TaskRepository;
  let missionRepo: MissionRepository;
  let auditRepo: AuditRepository;
  let lockRepo: WorkspaceLockRepository;

  let planner: TechnicalPlanner;
  let missionEngine: MissionEngine;
  let workspaceManager: WorkspaceManager;
  let reviewEngine: ReviewEngine;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-mission-test-'));

    // Create a mock package.json and tsconfig.json in tempDir for planner profiling
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({
        name: 'mock-target-app',
        // Node/TS API fixture (no React) — implementation role must be BACKEND_DEV
        dependencies: { express: '^4.0.0' },
        devDependencies: { typescript: '^5.0.0' },
        scripts: { test: 'node --test', lint: 'tsc --noEmit' }
      })
    );
    fs.writeFileSync(path.join(tempDir, 'tsconfig.json'), '{}');

    db = new SQLiteDatabase(':memory:');
    db.runMigrations();

    projectRepo = new ProjectRepository(db);
    taskRepo = new TaskRepository(db);
    missionRepo = new MissionRepository(db);
    auditRepo = new AuditRepository(db);
    lockRepo = new WorkspaceLockRepository(db);

    planner = new TechnicalPlanner();
    missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo);
    workspaceManager = new WorkspaceManager(lockRepo);
    reviewEngine = new ReviewEngine(workspaceManager);
  });

  after(() => {
    db.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test('TechnicalPlanner accurately profiles repository structure and language stack', async () => {
    const profile = await planner.analyzeRepository(tempDir);
    assert.equal(profile.hasGit, false);
    assert.ok(profile.languages.includes('NODEJS'));
    assert.ok(profile.languages.includes('TYPESCRIPT'));
    assert.ok(!profile.languages.includes('REACT'));
    assert.equal(profile.testCommand, 'npm test');
    assert.equal(profile.lintCommand, 'npm run lint');
  });

  test('MissionEngine creates, decomposes, and sequences task DAG with explicit dependencies', async () => {
    const project = projectRepo.create({
      name: 'Mission Planning Target Project',
      slug: 'mission-proj',
      description: 'Testbed for automated mission decomposition',
      repoPath: tempDir,
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: true,
        requireTypecheckPass: true,
        requireUnitTestPass: true,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: true
      }
    });

    const { mission, tasks } = await missionEngine.createMission({
      projectId: project.id,
      title: 'Implement Multi-User RBAC Audit Subsystem',
      description: 'Deliver secure RBAC role enforcement and durable audit log persistence.',
      priority: 'HIGH',
      riskLevel: 'HIGH',
      acceptanceCriteria: [
        'Enforce 401 on unauthenticated requests',
        'Enforce 403 on viewer role mutations',
        'Record audit log entries with actor metadata'
      ]
    });

    assert.ok(mission.id);
    assert.equal(mission.status, 'RUNNING');
    assert.equal(tasks.length, 4, 'Planner should decompose mission into 4 distinct phases');

    // Verify task sequencing:
    // Phase 1 (Architecture) has 0 dependencies and is READY
    assert.equal(tasks[0].dependencies.length, 0);
    assert.equal(tasks[0].status, 'READY');
    assert.equal(tasks[0].requiredRole, 'ARCHITECT');

    // Phase 2 (Implementation) depends on Phase 1 and is PLANNED
    assert.deepEqual(tasks[1].dependencies, [tasks[0].id]);
    assert.equal(tasks[1].status, 'PLANNED');
    assert.equal(tasks[1].requiredRole, 'BACKEND_DEV');

    // Phase 3 (Verification) depends on Phase 2
    assert.deepEqual(tasks[2].dependencies, [tasks[1].id]);
    assert.equal(tasks[2].status, 'PLANNED');
    assert.equal(tasks[2].requiredRole, 'QA_ENG');

    // Phase 4 (Delivery) depends on Phase 3
    assert.deepEqual(tasks[3].dependencies, [tasks[2].id]);
    assert.equal(tasks[3].status, 'PLANNED');
    assert.equal(tasks[3].requiredRole, 'TECH_LEAD');

    // Simulate completion of Phase 1 task
    taskRepo.updateStatus(tasks[0].id, 'DONE');

    // Synchronize mission: Phase 2 task must now automatically advance from PLANNED to READY!
    const syncedMission = missionEngine.syncMissionStatus(mission.id);
    assert.equal(syncedMission.status, 'RUNNING');

    const updatedTask2 = taskRepo.findById(tasks[1].id)!;
    assert.equal(updatedTask2.status, 'READY', 'Phase 2 task should become READY after Phase 1 completion');
  });

  test('ReviewEngine evaluates risk, enforces file scopes, and detects sensitive path escalation', async () => {
    const project = projectRepo.create({
      name: 'Review Safety Project',
      slug: 'review-safety',
      description: '',
      repoPath: tempDir,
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

    const task = taskRepo.create({
      projectId: project.id,
      title: 'Update Database Engine',
      description: 'Refactor database connection pool',
      status: 'REVIEW',
      priority: 'MEDIUM',
      riskLevel: 'LOW', // Starts as LOW
      requiredRole: 'DATABASE_ENG',
      requiredSpecialization: 'SQL',
      dependencies: [],
      acceptanceCriteria: ['Connection pool stable'],
      filesAffected: ['src/db/'],
      scopePolicy: 'STRICT_ALLOWLIST'
    });

    // 1. Touching sensitive file 'src/db/schema.sql' automatically escalates risk from LOW to MEDIUM
    const effectiveRisk = reviewEngine.assessEffectiveRisk(task, ['src/db/schema.sql']);
    assert.equal(effectiveRisk, 'MEDIUM');

    // 2. Reject review if quality check has FAIL status
    const failedReview = await reviewEngine.evaluateTaskReview({
      task,
      project,
      verificationReport: {
        taskId: task.id,
        projectId: project.id,
        commitSha: 'sha-001',
        overallStatus: 'FAIL',
        checks: [],
        reasons: ['Unit tests failed with exit code 1']
      },
      modifiedFiles: ['src/db/database.ts'],
      diffContent: '+ const pool = 10;'
    });

    assert.equal(failedReview.approved, false);
    assert.equal(failedReview.verdict, 'REJECTED');
    assert.ok(failedReview.reasons[0].includes('Automated quality verification failed'));

    // 3. Reject review if changes exceed task scope allowlist
    const outOfScopeReview = await reviewEngine.evaluateTaskReview({
      task,
      project,
      verificationReport: {
        taskId: task.id,
        projectId: project.id,
        commitSha: 'sha-001',
        overallStatus: 'PASS',
        checks: [],
        reasons: []
      },
      modifiedFiles: ['src/db/database.ts', 'src/security/auth.ts'], // auth.ts is outside src/db/!
      diffContent: '+ const change = 1;'
    });

    assert.equal(outOfScopeReview.approved, false);
    assert.equal(outOfScopeReview.verdict, 'REJECTED');
    assert.ok(outOfScopeReview.reasons[0].includes('Modified files exceed task scope allowlist'));

    // 4. Successful review with in-scope files and green quality report
    const cleanReview = await reviewEngine.evaluateTaskReview({
      task,
      project,
      verificationReport: {
        taskId: task.id,
        projectId: project.id,
        commitSha: 'sha-001',
        overallStatus: 'PASS',
        checks: [],
        reasons: []
      },
      modifiedFiles: ['src/db/database.ts'],
      diffContent: '+ const pool = 10;'
    });

    assert.equal(cleanReview.approved, false);
    assert.equal(cleanReview.verdict, 'WAITING_FOR_HUMAN');
    assert.ok(cleanReview.reasons.some(reason => reason.includes('Connection pool stable')));
  });
});
