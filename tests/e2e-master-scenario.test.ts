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
  AuditRepository,
  MissionRepository
} from '../src/db/repositories.js';
import { MissionEngine } from '../src/missions/mission-engine.js';
import { TechnicalPlanner } from '../src/planning/planner.js';
import { ReviewEngine } from '../src/review/review-engine.js';
import { TaskDispatcher } from '../src/controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../src/controlplane/task-lifecycle.js';
import { WorkspaceManager } from '../src/workspace/workspace-manager.js';
import { GitManager } from '../src/git/git-manager.js';
import { QualityVerificationEngine } from '../src/quality/verification-engine.js';
import { eventBus } from '../src/core/event-bus.js';
import type { Project, Task } from '../src/core/types.js';

const execFileAsync = promisify(execFile);

describe('PAMC Master 20-Step Autonomous Engineering Mandate V2 Scenario', () => {
  let tempDir: string;
  let repoPath: string;
  let evidenceDir: string;
  let dbPath: string;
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
  let planner: TechnicalPlanner;
  let dispatcher: TaskDispatcher;
  let lifecycle: TaskLifecycleManager;
  let workspaceManager: WorkspaceManager;
  let gitManager: GitManager;
  let qualityEngine: QualityVerificationEngine;

  let project: Project;
  let cursorAgentId: string;
  let antigravityAgentId: string;

  const capturedEvents: Array<{ event: string; payload: any }> = [];

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-v2-master-'));
    repoPath = path.join(tempDir, 'repo');
    evidenceDir = path.join(tempDir, 'evidence');
    dbPath = path.join(tempDir, 'pamc-test.db');

    fs.mkdirSync(repoPath, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Initialize temporary Git repository
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.name', 'PAMC V2 Tester'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.email', 'pamc-v2@local.corp'], { cwd: repoPath });

    // Create a mock TypeScript project inside repoPath
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify(
        {
          name: 'target-repo',
          version: '1.0.0',
          dependencies: { express: '^4.18.0' },
          devDependencies: { typescript: '^5.0.0' },
          scripts: {
            test: 'node -e "process.exit(0)"',
            lint: 'node -e "process.exit(0)"'
          }
        },
        null,
        2
      ),
      'utf-8'
    );
    fs.writeFileSync(path.join(repoPath, 'tsconfig.json'), '{}', 'utf-8');

    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, 'src', 'index.ts'),
      '// Target repository entry point\nexport const VERSION = "1.0.0";\n',
      'utf-8'
    );

    await execFileAsync('git', ['add', '.'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'chore: initial repository baseline'], { cwd: repoPath });

    // Checkout working branch
    await execFileAsync('git', ['checkout', '-b', 'feature/mission-v2'], { cwd: repoPath });

    // Initialize persistent SQLite file database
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
    dispatcher = new TaskDispatcher(taskRepo, agentRepo);
    lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);
    reviewEngine = new ReviewEngine(workspaceManager);
    planner = new TechnicalPlanner();
    missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo);

    // Event capture
    const topics = [
      'mission.created',
      'mission.planned',
      'mission.status_changed',
      'mission.delivered',
      'task.created',
      'task.ready',
      'task.assigned',
      'task.status_changed',
      'quality.checked'
    ];
    for (const t of topics) {
      eventBus.subscribe(t as any, (p) => capturedEvents.push({ event: t, payload: p }));
    }

    // Seed project
    project = projectRepo.create({
      name: 'Mission Target Project',
      slug: 'mission-target-proj',
      description: 'Production target project for V2 autonomous orchestration',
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

    // Seed agents
    const cursorAgent = agentRepo.register({
      id: 'agent-cursor-v2',
      name: 'Cursor Senior Engineer',
      provider: 'cursor',
      runtime: 'cli',
      ideAssociation: 'cursor',
      role: 'ARCHITECT',
      specializations: ['TYPESCRIPT', 'NODEJS'],
      capabilities: ['CLI', 'FILE_EDIT'],
      status: 'IDLE',
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: Date.now()
    });
    cursorAgentId = cursorAgent.id;

    const antigravityAgent = agentRepo.register({
      id: 'agent-antigravity-v2',
      name: 'Antigravity Security Lead',
      provider: 'antigravity',
      runtime: 'acp',
      ideAssociation: 'antigravity',
      role: 'BACKEND_DEV',
      specializations: ['TYPESCRIPT', 'NODEJS'],
      capabilities: ['ACP_PROTOCOL', 'WORKSPACE_ACCESS'],
      status: 'IDLE',
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: Date.now()
    });
    antigravityAgentId = antigravityAgent.id;
  });

  after(() => {
    try {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test('Execute complete 20-step mission lifecycle from planning to scoped delivery and recovery', async () => {
    // -------------------------------------------------------------------------
    // Step 1: Create engineering mission (initialize in DRAFT)
    // -------------------------------------------------------------------------
    const { mission: draftMission } = await missionEngine.createMission({
      projectId: project.id,
      title: 'Harden Authentication and Security Subsystem',
      description: 'Decompose, implement, verify, and deliver security foundation with strict quality gates.',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      autoPlan: false // Start in DRAFT
    });
    assert.ok(draftMission.id, 'Mission ID must be generated');
    assert.strictEqual(draftMission.status, 'DRAFT', 'Mission must initialize in DRAFT');

    // -------------------------------------------------------------------------
    // Step 2: TechnicalPlanner profiles project repo
    // -------------------------------------------------------------------------
    const profile = await planner.analyzeRepository(repoPath);
    assert.ok(profile.languages.includes('TYPESCRIPT'), 'Profiler must detect TypeScript');
    assert.ok(profile.languages.includes('NODEJS'), 'Profiler must detect Node.js');
    assert.strictEqual(profile.hasGit, true, 'Profiler must detect Git');
    assert.strictEqual(profile.testCommand, 'npm test', 'Profiler must detect test script');
    assert.strictEqual(profile.lintCommand, 'npm run lint', 'Profiler must detect lint script');

    // -------------------------------------------------------------------------
    // Step 3: TechnicalPlanner decomposes mission into multi-phase task DAG
    // -------------------------------------------------------------------------
    const plannedDefinitions = planner.decomposeMission({
      mission: draftMission,
      repoProfile: profile
    });
    assert.strictEqual(plannedDefinitions.length, 4, 'Must decompose into 4 sequential & parallel DAG tasks');
    const [pDef0, pDef1, pDef2, pDef3] = plannedDefinitions;
    assert.strictEqual(pDef0.requiredRole, 'ARCHITECT');
    assert.strictEqual(pDef1.requiredRole, 'BACKEND_DEV');
    assert.strictEqual(pDef2.requiredRole, 'QA_ENG');
    assert.strictEqual(pDef3.requiredRole, 'TECH_LEAD');
    assert.deepStrictEqual(pDef1.dependencyIndices, [0], 'Implementation must depend on Foundation');

    // -------------------------------------------------------------------------
    // Step 4: MissionEngine plans mission and transitions status to RUNNING
    // -------------------------------------------------------------------------
    const planResult = await missionEngine.planMission(draftMission.id);
    assert.strictEqual(planResult.mission.status, 'RUNNING', 'Mission status must be RUNNING');
    assert.strictEqual(planResult.tasks.length, 4, '4 tasks must be stored in database');

    const storedTasks = taskRepo.listByMission(draftMission.id);
    const dbFoundation = storedTasks[0];
    const dbImpl = storedTasks[1];
    assert.strictEqual(dbFoundation.status, 'READY', 'Foundation task must be READY');
    assert.strictEqual(dbImpl.status, 'PLANNED', 'Dependent implementation task must be PLANNED');

    // -------------------------------------------------------------------------
    // Step 5: Dispatch first foundation task to Cursor adapter
    // -------------------------------------------------------------------------
    const pushResult1 = dispatcher.pushTask(dbFoundation.id, cursorAgentId);
    assert.strictEqual(pushResult1.success, true, 'Dispatch to Cursor must succeed');
    assert.ok(pushResult1.leaseToken);

    const leasedFoundation = taskRepo.findById(dbFoundation.id)!;
    assert.strictEqual(leasedFoundation.status, 'ASSIGNED');
    assert.strictEqual(leasedFoundation.assignedAgentId, cursorAgentId);

    const started1 = lifecycle.transitionTask(dbFoundation.id, 'IN_PROGRESS', project, {
      leaseToken: pushResult1.leaseToken
    });
    assert.strictEqual(started1.status, 'IN_PROGRESS');

    // -------------------------------------------------------------------------
    // Step 6: Cursor modifies allowed files on disk
    // -------------------------------------------------------------------------
    const foundationFile = 'docs/architecture/auth-spec.md';
    fs.mkdirSync(path.join(repoPath, 'docs', 'architecture'), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, foundationFile),
      '# Foundation Auth Specification\nexport interface AuthSession { id: string; user: string; }\n',
      'utf-8'
    );
    assert.strictEqual(fs.existsSync(path.join(repoPath, foundationFile)), true);

    // -------------------------------------------------------------------------
    // Step 7: Real diff collected, verified strictly within allowed scope
    // -------------------------------------------------------------------------
    // Track file in git
    await execFileAsync('git', ['add', '-N', foundationFile], { cwd: repoPath });
    const unstagedDiff = await gitManager.getDiff(repoPath, false);
    assert.ok(unstagedDiff.includes('AuthSession'), 'Diff must contain authored code');

    // WorkspaceManager scope validation
    const scopeCheck1 = workspaceManager.validateFileScope({
      filesAffected: dbFoundation.filesAffected,
      scopePolicy: dbFoundation.scopePolicy,
      modifiedFiles: [foundationFile]
    });
    assert.strictEqual(scopeCheck1.valid, true, 'Foundation modification must be within scope');
    assert.strictEqual(scopeCheck1.outOfScopeFiles.length, 0);

    // -------------------------------------------------------------------------
    // Step 8: Quality verification engine executes checks and records evidence
    // -------------------------------------------------------------------------
    const qualityReport1 = await qualityEngine.verifyTask({
      task: taskRepo.findById(dbFoundation.id)!,
      project,
      commitSha: 'pending-foundation-sha',
      commands: {
        lintCommand: 'node -e "process.exit(0)"',
        testCommand: 'node -e "process.exit(0)"'
      }
    });
    assert.strictEqual(qualityReport1.overallStatus, 'PASS', 'Quality verification must pass');
    assert.ok(qualityReport1.checks.length >= 2, 'Checks must be recorded');

    // -------------------------------------------------------------------------
    // Step 9: ReviewEngine evaluates task review
    // -------------------------------------------------------------------------
    // Transition to REVIEW
    lifecycle.transitionTask(dbFoundation.id, 'REVIEW', project, {
      leaseToken: pushResult1.leaseToken,
      resolutionSummary: 'Auth foundation interface created'
    });

    const review1 = await reviewEngine.evaluateTaskReview({
      task: taskRepo.findById(dbFoundation.id)!,
      project,
      verificationReport: qualityReport1,
      modifiedFiles: [foundationFile],
      diffContent: unstagedDiff
    });
    assert.strictEqual(review1.approved, true, 'Foundation task review should be approved');
    assert.strictEqual(review1.requiresHumanSignoff, false);

    // -------------------------------------------------------------------------
    // Step 10: TaskLifecycle transitions task to VERIFIED and DONE
    // -------------------------------------------------------------------------
    const verified1 = lifecycle.transitionTask(dbFoundation.id, 'VERIFIED', project, {
      humanApproved: true
    });
    assert.strictEqual(verified1.status, 'VERIFIED');

    const done1 = lifecycle.transitionTask(dbFoundation.id, 'DONE', project, {
      humanApproved: true
    });
    assert.strictEqual(done1.status, 'DONE');

    // -------------------------------------------------------------------------
    // Step 11: MissionEngine syncs DAG: dependent second task becomes READY
    // -------------------------------------------------------------------------
    const syncedMission1 = missionEngine.syncMissionStatus(draftMission.id);
    assert.strictEqual(syncedMission1.status, 'RUNNING');
    const reloadedImpl = taskRepo.findById(dbImpl.id)!;
    assert.strictEqual(reloadedImpl.status, 'READY', 'Implementation task must be unblocked to READY');

    // -------------------------------------------------------------------------
    // Step 12: Second task dispatched to Antigravity adapter
    // -------------------------------------------------------------------------
    const pushResult2 = dispatcher.pushTask(reloadedImpl.id, antigravityAgentId);
    assert.strictEqual(pushResult2.success, true, 'Dispatch to Antigravity must succeed');

    lifecycle.transitionTask(reloadedImpl.id, 'IN_PROGRESS', project, {
      leaseToken: pushResult2.leaseToken
    });

    // -------------------------------------------------------------------------
    // Step 13: Antigravity modifies code touching sensitive files
    // -------------------------------------------------------------------------
    const sensitiveFile = 'src/security/sensitive-auth.ts';
    fs.mkdirSync(path.join(repoPath, 'src', 'security'), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, sensitiveFile),
      '// Critical Security Subsystem\nexport function verifyToken(t: string): boolean { return Boolean(t); }\n',
      'utf-8'
    );
    await execFileAsync('git', ['add', '-N', sensitiveFile], { cwd: repoPath });

    // Update task files affected to include sensitive path
    taskRepo.update(reloadedImpl.id, { filesAffected: [sensitiveFile] });

    // -------------------------------------------------------------------------
    // Step 14: ReviewEngine detects sensitive path and triggers HUMAN_APPROVAL_REQUIRED
    // -------------------------------------------------------------------------
    const effectiveRisk = reviewEngine.assessEffectiveRisk(
      taskRepo.findById(reloadedImpl.id)!,
      [sensitiveFile]
    );
    assert.ok(
      effectiveRisk === 'HIGH' || effectiveRisk === 'CRITICAL',
      'Risk must be escalated to HIGH or CRITICAL for sensitive path'
    );
    taskRepo.update(reloadedImpl.id, { riskLevel: effectiveRisk });

    // Complete quality verification for task 2
    const qualityReport2 = await qualityEngine.verifyTask({
      task: taskRepo.findById(reloadedImpl.id)!,
      project,
      commitSha: 'pending-impl-sha',
      commands: {
        lintCommand: 'node -e "process.exit(0)"',
        testCommand: 'node -e "process.exit(0)"'
      }
    });

    lifecycle.transitionTask(reloadedImpl.id, 'REVIEW', project, {
      leaseToken: pushResult2.leaseToken,
      resolutionSummary: 'Security verification module implemented'
    });

    const diff2 = await gitManager.getDiff(repoPath, false);
    const review2 = await reviewEngine.evaluateTaskReview({
      task: taskRepo.findById(reloadedImpl.id)!,
      project,
      verificationReport: qualityReport2,
      modifiedFiles: [sensitiveFile],
      diffContent: diff2
    });

    assert.strictEqual(review2.requiresHumanSignoff, true, 'Touching security files must require human approval');

    // -------------------------------------------------------------------------
    // Step 15: Human approval is granted via signoff
    // -------------------------------------------------------------------------
    // Attempting verification without human signoff must divert to WAITING_FOR_HUMAN
    const waitingTask = lifecycle.transitionTask(reloadedImpl.id, 'VERIFIED', project, {
      humanApproved: false
    });
    assert.strictEqual(waitingTask.status, 'WAITING_FOR_HUMAN');

    // Human signoff granted
    const verified2 = lifecycle.transitionTask(reloadedImpl.id, 'VERIFIED', project, {
      humanApproved: true
    });
    assert.strictEqual(verified2.status, 'VERIFIED');

    const done2 = lifecycle.transitionTask(reloadedImpl.id, 'DONE', project, {
      humanApproved: true
    });
    assert.strictEqual(done2.status, 'DONE');

    // -------------------------------------------------------------------------
    // Step 16: Scoped commit created via GitManager.createScopedCommit
    // -------------------------------------------------------------------------
    const commitHash = await gitManager.createScopedCommit({
      repoPath,
      filesToStage: [foundationFile, sensitiveFile],
      message: 'feat(auth): complete foundation and sensitive security modules',
      author: 'PAMC Bot <bot@pamc.local>'
    });
    assert.ok(commitHash && commitHash.length >= 7, 'Scoped commit must return commit sha');

    const commits = await gitManager.getCommitHistory(repoPath, 2);
    assert.strictEqual(commits[0].sha, commitHash);
    assert.ok(commits[0].message.includes('feat(auth)'));

    // -------------------------------------------------------------------------
    // Step 17: Pre-push safety checks executed
    // -------------------------------------------------------------------------
    // Check target branch feature/mission-v2
    const featureCheck = await gitManager.prePushSafetyCheck(repoPath, 'feature/mission-v2');
    assert.strictEqual(featureCheck.passed, true, 'Pre-push checks on feature branch must pass');

    // Check protected branch main
    const mainCheck = await gitManager.prePushSafetyCheck(repoPath, 'main');
    assert.strictEqual(mainCheck.passed, false, 'Push to main must be blocked by safety check');

    // -------------------------------------------------------------------------
    // Step 18: Git delivery initiates PR creation
    // -------------------------------------------------------------------------
    const prResult = await gitManager.createPullRequest({
      repoPath,
      head: 'feature/mission-v2',
      base: 'main',
      title: 'PR: Harden Authentication and Security Subsystem',
      body: 'Autonomous engineering mission completed with verified quality gates.'
    });
    // Without remote origin, returns graceful actionable error
    assert.strictEqual(prResult.success, false);
    assert.ok(prResult.error?.includes('Repository has no remote'));

    // Deliver mission
    const delivered = missionEngine.deliverMission({
      missionId: draftMission.id,
      deliveryUrl: 'https://github.com/pamc/repo/pull/42',
      prNumber: 42
    });
    assert.strictEqual(delivered.status, 'COMPLETED');
    assert.strictEqual(delivered.deliveryUrl, 'https://github.com/pamc/repo/pull/42');

    // -------------------------------------------------------------------------
    // Step 19: Server restart recovery
    // -------------------------------------------------------------------------
    // Close existing DB connection and simulate fresh server startup
    db.close();

    const recoveredDb = new SQLiteDatabase(dbPath);
    const recoveredMissionRepo = new MissionRepository(recoveredDb);
    const recoveredTaskRepo = new TaskRepository(recoveredDb);

    const reloadedMission = recoveredMissionRepo.findById(draftMission.id);
    assert.ok(reloadedMission, 'Mission must persist across restart');
    assert.strictEqual(reloadedMission.status, 'COMPLETED');

    const reloadedTasks = recoveredTaskRepo.listByMission(draftMission.id);
    assert.strictEqual(reloadedTasks.length, 4, 'All 4 tasks must persist across restart');
    recoveredDb.close();

    // -------------------------------------------------------------------------
    // Step 20: Execution history and audit logs verified
    // -------------------------------------------------------------------------
    const auditDb = new SQLiteDatabase(dbPath);
    const reloadedAuditRepo = new AuditRepository(auditDb);
    const auditLogs = reloadedAuditRepo.list(50);
    assert.ok(auditLogs.length >= 4, 'Audit logs must record complete execution history');

    const auditActions = auditLogs.map((l) => l.action);
    assert.ok(auditActions.includes('CREATE_MISSION'), 'Audit log must record CREATE_MISSION');
    assert.ok(auditActions.includes('PLAN_MISSION'), 'Audit log must record PLAN_MISSION');
    assert.ok(auditActions.includes('DELIVER_MISSION'), 'Audit log must record DELIVER_MISSION');
    auditDb.close();

    // Verify telemetry events captured
    const eventTypes = capturedEvents.map((e) => e.event);
    assert.ok(eventTypes.includes('mission.created'), 'EventBus must capture mission.created');
    assert.ok(eventTypes.includes('mission.planned'), 'EventBus must capture mission.planned');
    assert.ok(eventTypes.includes('mission.delivered'), 'EventBus must capture mission.delivered');
    assert.ok(eventTypes.includes('task.assigned'), 'EventBus must capture task.assigned');
    assert.ok(eventTypes.includes('task.status_changed'), 'EventBus must capture task.status_changed');
    assert.ok(eventTypes.includes('quality.checked'), 'EventBus must capture quality.checked');
  });
});
