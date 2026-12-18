import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SQLiteDatabase } from '../../src/db/database.js';
import {
  AgentRepository,
  AuditRepository,
  MissionRepository,
  ProjectRepository,
  QualityRepository,
  TaskRepository,
  WorkspaceLockRepository
} from '../../src/db/repositories.js';
import { TaskDispatcher } from '../../src/controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../../src/controlplane/task-lifecycle.js';
import { WorkspaceManager } from '../../src/workspace/workspace-manager.js';
import { QualityVerificationEngine } from '../../src/quality/verification-engine.js';
import { ReviewEngine } from '../../src/review/review-engine.js';
import { MissionEngine } from '../../src/missions/mission-engine.js';
import { MissionRunner } from '../../src/missions/mission-runner.js';
import { createDefaultAdapterRegistry } from '../../src/adapters/registry.js';
import { RoutingTelemetryRepository } from '../../src/routing/telemetry-repo.js';
import { PagbrRouter } from '../../src/routing/router.js';
import { buildSkillRegistry, listSkillRegistry } from '../../src/skills/skill-registry.js';
import { SkillTelemetryRepository } from '../../src/skills/skill-telemetry-repo.js';

test('SI-1 Skill Registry loads all role packs with metadata, versions, and deterministic hashes', () => {
  const registry = buildSkillRegistry(true);
  const entries = listSkillRegistry();
  assert.ok(entries.length >= 8, `Expected >= 8 skills, got ${entries.length}`);

  for (const id of ['pm', 'ba', 'techlead', 'dev', 'mobile-ui', 'qc', 'db', 'docs']) {
    const entry = registry.get(id);
    assert.ok(entry, `Missing skill ${id}`);
    assert.ok(entry.version.length > 0);
    assert.strictEqual(entry.contentHash.length, 16);
    assert.ok(entry.supportedRoles.length > 0);
    assert.ok(entry.technicalSpecializations.length > 0);
    assert.ok(entry.supportedTaskTypes.length > 0);
  }
});

test('SI-1 SkillTelemetryRepository persists skill_registry and records actual skill executions', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  const projectRepo = new ProjectRepository(db);
  const missionRepo = new MissionRepository(db);
  const taskRepo = new TaskRepository(db);
  const agentRepo = new AgentRepository(db);
  const skillRepo = new SkillTelemetryRepository(db);

  const entries = listSkillRegistry(true);
  skillRepo.upsertRegistryEntries(entries);
  const persisted = skillRepo.listRegistryEntries();
  assert.strictEqual(persisted.length, entries.length);

  const project = projectRepo.create({
    name: 'SI1 Test Project',
    slug: 'si1-test',
    description: 'Test SI-1',
    repoPath: '/tmp/si1-test',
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
  const mission = missionRepo.create({
    projectId: project.id,
    title: 'SI-1 Instrumentation',
    description: 'Verify skill execution logging',
    status: 'RUNNING',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    acceptanceCriteria: ['OK'],
    plannedTaskIds: []
  });
  const task = taskRepo.create({
    projectId: project.id,
    missionId: mission.id,
    title: 'Phase 2 Implementation UI',
    description: 'Build screen',
    status: 'READY',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'MOBILE_DEV',
    requiredSpecialization: 'FLUTTER',
    dependencies: [],
    acceptanceCriteria: ['OK'],
    filesAffected: ['lib/screen.dart']
  });
  const agent = agentRepo.register({
    id: 'agent-si1',
    name: 'Antigravity',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    permissionPolicy: 'standard',
    role: 'MOBILE_DEV',
    specializations: ['FLUTTER'],
    capabilities: ['FILE_WRITE', 'COMMAND_EXEC'],
    status: 'IDLE',
    lastHeartbeat: Date.now()
  });

  const registry = buildSkillRegistry();
  const usedSkills = [registry.get('dev')!, registry.get('mobile-ui')!];
  const rec = skillRepo.recordSkillExecutionStart({
    taskId: task.id,
    missionId: mission.id,
    attemptNo: 1,
    agentId: agent.id,
    provider: agent.provider,
    modelId: 'gemini-3-pro',
    configFingerprint: 'fp_test_123',
    taskContext: {
      requiredRole: task.requiredRole,
      requiredSpecialization: task.requiredSpecialization,
      riskLevel: task.riskLevel,
      taskKind: 'CODE_IMPL',
      bucketKeyL3: 'CODE_IMPL:FLUTTER:LOW'
    },
    skills: usedSkills,
    selectionRationale: 'role-pack-rule(MOBILE_DEV/FLUTTER)'
  });

  assert.strictEqual(rec.executionOutcome, 'RUNNING');
  assert.deepStrictEqual(rec.skillIds, ['dev', 'mobile-ui']);
  assert.strictEqual(rec.skillHashes['dev'], registry.get('dev')!.contentHash);

  skillRepo.finalizeSkillExecutionOutcome(rec.id, 'DONE');
  const byTask = skillRepo.listSkillExecutionsByTask(task.id);
  assert.strictEqual(byTask.length, 1);
  assert.strictEqual(byTask[0].executionOutcome, 'DONE');
  assert.ok(byTask[0].completedAt !== null);

  db.close();
});

test('SI-1 MissionRunner records real PAGBR AgentConfigVersion.configFingerprint, modelId, and separate skillHashes', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-si1-run-'));
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  try {
    const projectRepo = new ProjectRepository(db);
    const missionRepo = new MissionRepository(db);
    const taskRepo = new TaskRepository(db);
    const agentRepo = new AgentRepository(db);
    const qualityRepo = new QualityRepository(db);
    const auditRepo = new AuditRepository(db);
    const lockRepo = new WorkspaceLockRepository(db);
    const routingRepo = new RoutingTelemetryRepository(db);
    const pagbrRouter = new PagbrRouter(routingRepo, { mode: 'ACTIVE' });
    const skillRepo = new SkillTelemetryRepository(db);
    skillRepo.upsertRegistryEntries(listSkillRegistry(true));

    const project = projectRepo.create({
      name: 'SI1 Runner App',
      slug: 'si1-runner-app',
      description: 'Test real MissionRunner skill instrumentation',
      repoPath: tmpRepo,
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: false,
        requireTypecheckPass: false,
        requireUnitTestPass: false,
        requireSecretScanPass: true,
        requireDiffInspectionPass: false,
        requireHumanSignoffOnHighRisk: false
      }
    });
    const mission = missionRepo.create({
      projectId: project.id,
      title: 'SI-1 Live Telemetry',
      description: 'Verify configFingerprint comes from AgentConfigVersion',
      status: 'RUNNING',
      priority: 'MEDIUM',
      riskLevel: 'LOW',
      acceptanceCriteria: ['OK'],
      plannedTaskIds: []
    });
    const task = taskRepo.create({
      projectId: project.id,
      missionId: mission.id,
      title: 'Phase 2 Implementation UI',
      description: 'Build flutter widget',
      status: 'READY',
      priority: 'MEDIUM',
      riskLevel: 'LOW',
      requiredRole: 'MOBILE_DEV',
      requiredSpecialization: 'FLUTTER',
      dependencies: [],
      acceptanceCriteria: [],
      filesAffected: ['lib/ui.dart']
    });
    const agent = agentRepo.register({
      id: 'agent-anti-si1',
      name: 'Antigravity',
      provider: 'antigravity',
      runtime: 'acp',
      ideAssociation: 'antigravity',
      permissionPolicy: 'standard',
      role: 'MOBILE_DEV',
      specializations: ['FLUTTER'],
      capabilities: ['FILE_WRITE', 'COMMAND_EXEC'],
      status: 'IDLE',
      lastHeartbeat: Date.now()
    });

    const dispatcher = new TaskDispatcher(taskRepo, agentRepo);
    const lifecycle = new TaskLifecycleManager(taskRepo, qualityRepo);
    const workspaceManager = new WorkspaceManager(lockRepo);
    const qualityEngine = new QualityVerificationEngine(qualityRepo, auditRepo, path.join(tmpRepo, 'evidence'));
    const reviewEngine = new ReviewEngine(workspaceManager);
    const missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo);
    const adapters = createDefaultAdapterRegistry({ useMockTransport: true });

    const runner = new MissionRunner(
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
      adapters,
      undefined,
      undefined,
      pagbrRouter,
      skillRepo
    );

    const runRes = await runner.executeMission(mission.id);
    assert.strictEqual(runRes.status, 'COMPLETED');
    assert.ok(runRes.completedTasks.length >= 1);

    const executions = skillRepo.listSkillExecutionsByTask(task.id);
    assert.strictEqual(executions.length, 1);
    const ex = executions[0];
    const cfgRow = db
      .prepare('SELECT * FROM agent_capability_versions WHERE config_fingerprint = ?')
      .get(ex.configFingerprint) as any;
    assert.ok(cfgRow, 'Expected ex.configFingerprint to exist in agent_capability_versions');

    assert.strictEqual(ex.agentId, agent.id);
    assert.strictEqual(ex.provider, 'antigravity');
    assert.strictEqual(ex.modelId, cfgRow.model_id);
    assert.strictEqual(ex.configFingerprint, cfgRow.config_fingerprint);
    assert.deepStrictEqual(ex.skillIds, ['dev', 'mobile-ui']);
    const registry = buildSkillRegistry();
    assert.strictEqual(ex.skillHashes['dev'], registry.get('dev')!.contentHash);
    assert.strictEqual(ex.skillHashes['mobile-ui'], registry.get('mobile-ui')!.contentHash);
    assert.strictEqual(ex.executionOutcome, 'DONE');
  } finally {
    db.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
