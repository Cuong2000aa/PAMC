import test from 'node:test';
import assert from 'node:assert';
import { SQLiteDatabase } from '../../src/db/database.js';
import {
  AgentRepository,
  MissionRepository,
  ProjectRepository,
  TaskRepository
} from '../../src/db/repositories.js';
import {
  DEFAULT_ROUTER_POLICY_CONFIG,
  DEFAULT_ROUTER_POLICY_VERSION,
  computeAgentConfigFingerprint,
  computePromptConfigHash,
  computeRouterConfigVersionId
} from '../../src/routing/versioning.js';
import { RoutingTelemetryRepository } from '../../src/routing/telemetry-repo.js';

function seedBaseEntities(db: SQLiteDatabase) {
  const projectRepo = new ProjectRepository(db);
  const missionRepo = new MissionRepository(db);
  const agentRepo = new AgentRepository(db);
  const taskRepo = new TaskRepository(db);

  const project = projectRepo.create({
    name: 'Phase0 Test Project',
    slug: `phase0-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    description: 'Phase 0 test project',
    repoPath: '/tmp/phase0-repo',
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
    title: 'Phase0 Mission',
    description: 'Verify Phase 0 telemetry',
    status: 'DRAFT',
    priority: 'MEDIUM',
    riskLevel: 'MEDIUM',
    acceptanceCriteria: ['Pass build'],
    plannedTaskIds: []
  });

  const anti = agentRepo.register({
    id: 'agent-antigravity',
    name: 'Antigravity',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    role: 'ARCHITECT',
    specializations: ['TYPESCRIPT', 'FLUTTER'],
    capabilities: ['PLANNING', 'CODE_EDIT'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const cursor = agentRepo.register({
    id: 'agent-cursor',
    name: 'Cursor',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'SOFTWARE_ENGINEER',
    specializations: ['TYPESCRIPT', 'FLUTTER'],
    capabilities: ['CODE_EDIT', 'TERMINAL_TEST_EXEC'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const task = taskRepo.create({
    projectId: project.id,
    missionId: mission.id,
    title: 'Sample Task',
    description: 'Do work',
    status: 'READY',
    priority: 'MEDIUM',
    riskLevel: 'MEDIUM',
    requiredRole: 'SOFTWARE_ENGINEER',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: ['Pass tests'],
    filesAffected: ['src/']
  });

  return { project, mission, anti, cursor, task };
}

test('PAGBR Phase 0 migration runs cleanly on fresh DB and is idempotent across repeated runs', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  db.runMigrations(); // second run must be a clean no-op

  const v9 = db.prepare('SELECT version, name FROM schema_migrations WHERE version = 9;').get();
  assert.ok(v9);
  assert.strictEqual(v9?.name, '009_pagbr_phase0_foundation');

  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
        'router_config_versions',
        'agent_capability_versions',
        'agent_capability_stats',
        'routing_decisions',
        'task_outcomes',
        'workflow_checkpoints'
      ) ORDER BY name;`
    )
    .all()
    .map((r) => String(r.name));

  assert.deepStrictEqual(tables, [
    'agent_capability_stats',
    'agent_capability_versions',
    'router_config_versions',
    'routing_decisions',
    'task_outcomes',
    'workflow_checkpoints'
  ]);

  db.close();
});

test('PAGBR Phase 0 migration is backward-compatible on existing v8 DB without data loss', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const { project, mission, task, cursor } = seedBaseEntities(db);

  // Simulate an existing v8 database by dropping v9 marker and Phase 0 tables
  db.exec(`
    DROP TABLE IF EXISTS workflow_checkpoints;
    DROP TABLE IF EXISTS task_outcomes;
    DROP TABLE IF EXISTS routing_decisions;
    DROP TABLE IF EXISTS agent_capability_stats;
    DROP TABLE IF EXISTS agent_capability_versions;
    DROP TABLE IF EXISTS router_config_versions;
    DELETE FROM schema_migrations WHERE version = 9;
  `);

  // Re-run migrations twice on the existing DB
  db.runMigrations();
  db.runMigrations();

  const v9 = db.prepare('SELECT version FROM schema_migrations WHERE version = 9;').get();
  assert.strictEqual(Number(v9?.version), 9);

  // Existing rows must remain intact
  const pRow = db.prepare('SELECT id, name FROM projects WHERE id = ?;').get(project.id);
  const mRow = db.prepare('SELECT id, title FROM missions WHERE id = ?;').get(mission.id);
  const tRow = db.prepare('SELECT id, title FROM tasks WHERE id = ?;').get(task.id);
  const aRow = db.prepare('SELECT id, name FROM agents WHERE id = ?;').get(cursor.id);

  assert.strictEqual(pRow?.name, 'Phase0 Test Project');
  assert.strictEqual(mRow?.title, 'Phase0 Mission');
  assert.strictEqual(tRow?.title, 'Sample Task');
  assert.strictEqual(aRow?.name, 'Cursor');

  db.close();
});

test('Router config & policy versioning and agent configuration fingerprints are deterministic and isolated', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  const { cursor } = seedBaseEntities(db);
  const repo = new RoutingTelemetryRepository(db);

  // 1. Router config versioning
  const v1Id = computeRouterConfigVersionId(
    'BASELINE',
    DEFAULT_ROUTER_POLICY_VERSION,
    DEFAULT_ROUTER_POLICY_CONFIG
  );
  const v1 = repo.registerRouterConfigVersion({
    routerMode: 'BASELINE',
    policyVersion: DEFAULT_ROUTER_POLICY_VERSION,
    policy: DEFAULT_ROUTER_POLICY_CONFIG,
    createdBy: 'phase0-test'
  });
  assert.strictEqual(v1.versionId, v1Id);
  assert.strictEqual(v1.isActive, true);
  assert.strictEqual(v1.routerMode, 'BASELINE');

  // Rotate to SHADOW policy version -> old version preserved, new becomes active
  const v2 = repo.registerRouterConfigVersion({
    routerMode: 'SHADOW',
    policyVersion: 'pagbr-policy-v1.1',
    policy: { ...DEFAULT_ROUTER_POLICY_CONFIG, canaryRate: 0.15 },
    createdBy: 'phase0-test'
  });
  assert.notStrictEqual(v2.versionId, v1.versionId);
  assert.strictEqual(repo.getActiveRouterConfigVersion()?.versionId, v2.versionId);
  assert.strictEqual(repo.listRouterConfigVersions().length, 2);

  // 2. Agent configuration fingerprint
  const promptHash1 = computePromptConfigHash(['role-dev-v1', 'brief-template-v1']);
  const promptHash2 = computePromptConfigHash(['role-dev-v2', 'brief-template-v1']);

  const fp1 = computeAgentConfigFingerprint({
    agentId: cursor.id,
    provider: 'cursor',
    providerVersion: '2026.11',
    modelId: 'claude-4-sonnet',
    adapterVersion: '1.0.0',
    promptConfigHash: promptHash1
  });
  const fp2 = computeAgentConfigFingerprint({
    agentId: cursor.id,
    provider: 'cursor',
    providerVersion: '2026.11',
    modelId: 'claude-4-sonnet',
    adapterVersion: '1.0.0',
    promptConfigHash: promptHash2
  });
  assert.notStrictEqual(fp1, fp2);

  repo.registerAgentConfigVersion({
    agentId: cursor.id,
    provider: 'cursor',
    providerVersion: '2026.11',
    modelId: 'claude-4-sonnet',
    adapterVersion: '1.0.0',
    promptConfigHash: promptHash1
  });
  repo.registerAgentConfigVersion({
    agentId: cursor.id,
    provider: 'cursor',
    providerVersion: '2026.11',
    modelId: 'claude-4-sonnet',
    adapterVersion: '1.0.0',
    promptConfigHash: promptHash2
  });

  const activeFp = repo.getActiveAgentConfigVersion(cursor.id);
  assert.strictEqual(activeFp?.configFingerprint, fp2);
  assert.strictEqual(repo.listAgentConfigVersions(cursor.id).length, 2);

  db.close();
});

test('Telemetry enforces 5 invariants: propensity, non-self-review, parallel checks, pending human, and idempotency', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  const { mission, task, anti, cursor } = seedBaseEntities(db);
  const repo = new RoutingTelemetryRepository(db);

  const routerVer = repo.registerRouterConfigVersion({
    routerMode: 'BASELINE',
    policyVersion: DEFAULT_ROUTER_POLICY_VERSION,
    policy: DEFAULT_ROUTER_POLICY_CONFIG
  });
  const promptHash = computePromptConfigHash(['role-v1']);
  const cursorVer = repo.registerAgentConfigVersion({
    agentId: cursor.id,
    provider: 'cursor',
    promptConfigHash: promptHash
  });

  // Invariant 3: Canary propensity must be in (0, 1]
  assert.throws(() => {
    repo.recordRoutingDecision({
      missionId: mission.id,
      taskId: task.id,
      routerVersionId: routerVer.versionId,
      routingMode: 'CANARY',
      selectionKind: 'SINGLE',
      bucketKey: 'TYPESCRIPT:CODE_EDIT:MEDIUM',
      chosenAgentIds: [cursor.id],
      propensity: 0
    });
  }, /Invalid routing propensity/);

  const canaryDecision = repo.recordRoutingDecision({
    missionId: mission.id,
    taskId: task.id,
    routerVersionId: routerVer.versionId,
    routingMode: 'CANARY',
    selectionKind: 'SINGLE',
    bucketKey: 'TYPESCRIPT:CODE_EDIT:MEDIUM',
    chosenAgentIds: [cursor.id],
    baselineAgentId: cursor.id,
    propensity: 0.925
  });
  assert.strictEqual(canaryDecision.propensity, 0.925);

  // Invariant 2: Independent Reviewer cannot self-review author
  assert.throws(() => {
    repo.recordRoutingDecision({
      missionId: mission.id,
      taskId: task.id,
      routerVersionId: routerVer.versionId,
      routingMode: 'SHADOW',
      selectionKind: 'INDEPENDENT_REVIEW',
      bucketKey: 'TYPESCRIPT:CODE_REVIEW:HIGH',
      chosenAgentIds: [cursor.id],
      authorAgentId: cursor.id,
      propensity: 1.0
    });
  }, /cannot act as INDEPENDENT_REVIEW reviewer/);

  const validReviewDecision = repo.recordRoutingDecision({
    missionId: mission.id,
    taskId: task.id,
    routerVersionId: routerVer.versionId,
    routingMode: 'SHADOW',
    selectionKind: 'INDEPENDENT_REVIEW',
    bucketKey: 'TYPESCRIPT:CODE_REVIEW:HIGH',
    chosenAgentIds: [anti.id],
    authorAgentId: cursor.id,
    propensity: 1.0
  });
  assert.deepStrictEqual(validReviewDecision.chosenAgentIds, [anti.id]);

  // Invariant 4: Parallel execution requires constraint checks
  assert.throws(() => {
    repo.recordRoutingDecision({
      missionId: mission.id,
      taskId: task.id,
      routingMode: 'SHADOW',
      selectionKind: 'PARALLEL_INDEPENDENT',
      bucketKey: 'TYPESCRIPT:CODE_EDIT:LOW',
      chosenAgentIds: [cursor.id, anti.id],
      propensity: 1.0
    });
  }, /must include parallelChecks/);

  const parallelDecision = repo.recordRoutingDecision({
    missionId: mission.id,
    taskId: task.id,
    routingMode: 'SHADOW',
    selectionKind: 'PARALLEL_INDEPENDENT',
    bucketKey: 'TYPESCRIPT:CODE_EDIT:LOW',
    chosenAgentIds: [cursor.id, anti.id],
    propensity: 1.0,
    parallelChecks: {
      dependencyReady: true,
      quotaOk: true,
      concurrencyOk: true,
      fileLeaseOk: true,
      resourceOk: true
    }
  });
  assert.strictEqual(parallelDecision.parallelChecks?.fileLeaseOk, true);

  // Invariant 1 & 5: WAITING_FOR_HUMAN creates PENDING_HUMAN, resolves once, and is idempotent
  const humanKey = `${task.id}:attempt-1:WAITING_FOR_HUMAN`;
  const firstInsert = repo.recordTaskOutcomeIdempotent({
    idempotencyKey: humanKey,
    taskId: task.id,
    routingDecisionId: canaryDecision.id,
    agentId: cursor.id,
    configFingerprint: cursorVer.configFingerprint,
    terminalStatus: 'WAITING_FOR_HUMAN',
    riskScore: 0.65,
    durationMs: 12000
  });
  assert.strictEqual(firstInsert.inserted, true);
  assert.strictEqual(firstInsert.record.outcomeState, 'PENDING_HUMAN');
  assert.strictEqual(firstInsert.record.rewardApplied, false);

  // Duplicate retry/restart insert must be ignored
  const dupInsert = repo.recordTaskOutcomeIdempotent({
    idempotencyKey: humanKey,
    taskId: task.id,
    routingDecisionId: canaryDecision.id,
    agentId: cursor.id,
    configFingerprint: cursorVer.configFingerprint,
    terminalStatus: 'WAITING_FOR_HUMAN'
  });
  assert.strictEqual(dupInsert.inserted, false);

  // Resolve human decision exactly once
  const firstResolve = repo.resolvePendingHumanOutcome({
    idempotencyKey: humanKey,
    humanDecision: 'APPROVED',
    rewardValue: 0.88
  });
  assert.strictEqual(firstResolve.updated, true);
  assert.strictEqual(firstResolve.record?.outcomeState, 'FINALIZED');
  assert.strictEqual(firstResolve.record?.rewardApplied, true);
  assert.strictEqual(firstResolve.record?.rewardValue, 0.88);

  // Second resolution attempt must NOT update reward again
  const secondResolve = repo.resolvePendingHumanOutcome({
    idempotencyKey: humanKey,
    humanDecision: 'REJECTED_AGENT_FAULT',
    rewardValue: 0.0
  });
  assert.strictEqual(secondResolve.updated, false);
  assert.strictEqual(secondResolve.record?.rewardValue, 0.88);

  db.close();
});
