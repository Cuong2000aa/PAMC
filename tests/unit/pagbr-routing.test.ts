import test from 'node:test';
import assert from 'node:assert';
import { SQLiteDatabase } from '../../src/db/database.js';
import {
  AgentRepository,
  MissionRepository,
  ProjectRepository,
  TaskRepository
} from '../../src/db/repositories.js';
import { extractTaskCapabilityProfile } from '../../src/routing/capability-extractor.js';
import { evaluateHardGates } from '../../src/routing/hard-gates.js';
import { classifyTaskOutcome } from '../../src/routing/reward-classifier.js';
import {
  computeHierarchicalPosterior,
  selectSingleAgent
} from '../../src/routing/hierarchical-scorer.js';
import { selectAgentTeam } from '../../src/routing/team-selector.js';
import { RoutingTelemetryRepository } from '../../src/routing/telemetry-repo.js';
import { PagbrRouter } from '../../src/routing/router.js';
import { MissionRunner } from '../../src/missions/mission-runner.js';
import type { Agent, Task } from '../../src/core/types.js';

function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    name: overrides.id,
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'SOFTWARE_ENGINEER',
    specializations: ['TYPESCRIPT'],
    capabilities: ['CODE_EDIT'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now(),
    currentTaskId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    projectId: 'proj-1',
    missionId: 'mission-1',
    title: 'Implement feature',
    description: 'Implement module',
    status: 'READY',
    priority: 'MEDIUM',
    riskLevel: 'MEDIUM',
    requiredRole: 'SOFTWARE_ENGINEER',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: ['Pass tests'],
    filesAffected: ['src/app.ts'],
    executionLogs: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides
  };
}

test('HardGates never reject by role alone, but enforce security, capability, quota, health, and lease', () => {
  const task = makeTask({
    id: 't1',
    title: '[Phase 1b Database] Inspect schema',
    requiredRole: 'DATABASE_ENG',
    riskLevel: 'HIGH',
    filesAffected: ['src/db/schema.sql']
  });
  const profile = extractTaskCapabilityProfile(task);
  assert.strictEqual(profile.taskKind, 'DB_INSPECT');
  assert.strictEqual(profile.requiresHighPrivilege, true);
  assert.ok(profile.requiredCapabilities.includes('DATABASE_INSPECT') === false);
  assert.ok(profile.requiredCapabilities.includes('DATABASE_INSPECTION'));

  // ARCHITECT with DATABASE_INSPECTION capability passes HardGates despite different role
  const antiWithDb = makeAgent({
    id: 'agent-anti',
    provider: 'antigravity',
    role: 'ARCHITECT',
    capabilities: ['DATABASE_INSPECTION'],
    permissionPolicy: 'elevated'
  });
  assert.strictEqual(evaluateHardGates(antiWithDb, profile).eligible, true);

  // Restricted policy fails high-privilege task
  const restricted = makeAgent({
    id: 'agent-res',
    role: 'DATABASE_ENG',
    capabilities: ['DATABASE_INSPECTION'],
    permissionPolicy: 'restricted'
  });
  const resGate = evaluateHardGates(restricted, profile);
  assert.strictEqual(resGate.eligible, false);
  assert.ok(resGate.rejectionReasons.includes('PERMISSION_POLICY_DENIED'));

  // Quota cooldown & file lease conflict
  const cursor = makeAgent({ id: 'agent-cursor', capabilities: ['DATABASE_INSPECTION'] });
  const quotaGate = evaluateHardGates(cursor, profile, {
    quotaCooldownAgentIds: new Set(['agent-cursor']),
    conflictingLeaseAgentIds: new Set(['agent-cursor'])
  });
  assert.strictEqual(quotaGate.eligible, false);
  assert.ok(quotaGate.rejectionReasons.includes('QUOTA_COOLDOWN'));
  assert.ok(quotaGate.rejectionReasons.includes('FILE_LEASE_CONFLICT'));
});

test('RewardClassifier excludes UNKNOWN, BLOCKED, CANCELLED, WAITING_FOR_HUMAN, and Infra failures', () => {
  for (const status of ['BLOCKED', 'CANCELLED', 'WAITING_FOR_HUMAN']) {
    const out = classifyTaskOutcome({
      taskId: 't1',
      agentId: 'a1',
      configFingerprint: 'fp1',
      terminalStatus: status
    });
    assert.strictEqual(out.shouldUpdateCapability, false, `${status} must not update capability`);
  }

  const unknownVerif = classifyTaskOutcome({
    taskId: 't1',
    agentId: 'a1',
    configFingerprint: 'fp1',
    terminalStatus: 'FAILED',
    verification: { overallStatus: 'UNKNOWN' }
  });
  assert.strictEqual(unknownVerif.shouldUpdateCapability, false);

  const quotaFail = classifyTaskOutcome({
    taskId: 't1',
    agentId: 'a1',
    configFingerprint: 'fp1',
    terminalStatus: 'FAILED',
    infraFailure: 'QUOTA_EXHAUSTED'
  });
  assert.strictEqual(quotaFail.shouldUpdateCapability, false);

  const scopeViolation = classifyTaskOutcome({
    taskId: 't1',
    agentId: 'a1',
    configFingerprint: 'fp1',
    terminalStatus: 'FAILED',
    verification: { overallStatus: 'PASS' },
    review: { verdict: 'REJECTED', riskScore: 80, reasons: ['Strict scope violation'] }
  });
  assert.strictEqual(scopeViolation.shouldUpdateCapability, true);
  assert.strictEqual(scopeViolation.policyCompliant, false);
  assert.strictEqual(scopeViolation.finalReward, 0);

  const cleanPass = classifyTaskOutcome({
    taskId: 't1',
    agentId: 'a1',
    configFingerprint: 'fp1',
    terminalStatus: 'DONE',
    verification: { overallStatus: 'PASS' },
    review: { verdict: 'APPROVED', riskScore: 10, reasons: [] },
    durationMs: 20_000,
    medianDurationMs: 20_000
  });
  assert.strictEqual(cleanPass.shouldUpdateCapability, true);
  assert.ok((cleanPass.finalReward ?? 0) > 0.9);
});

test('HierarchicalPosterior borrows strength from L1/L2 and SingleAgentSelection handles Canary & High-Risk Cold-Start', () => {
  const emptyPost = computeHierarchicalPosterior(
    { exact: null, roleSpec: null, providerGlobal: null },
    0.75
  );
  assert.ok(Math.abs(emptyPost.qMean - 0.75) < 1e-6);

  const taskHigh = extractTaskCapabilityProfile(makeTask({ id: 't-high', riskLevel: 'HIGH' }));
  const anti = makeAgent({ id: 'agent-anti', provider: 'antigravity', role: 'ARCHITECT' });
  const cursor = makeAgent({ id: 'agent-cursor', provider: 'cursor', role: 'SOFTWARE_ENGINEER' });

  const statsMap = new Map();
  // On HIGH risk with globalN < 3, exploration bonus is 0 (cold-start guard)
  const highRes = selectSingleAgent({
    profile: taskHigh,
    candidates: [anti, cursor],
    statsByAgent: statsMap,
    mode: 'CANARY'
  });
  assert.ok(highRes.selected);
  assert.strictEqual(highRes.propensity, 1.0); // Canary exploration disabled for HIGH risk
  assert.strictEqual(highRes.ranked[0].ucbExplorationBonus, 0);

  // On LOW risk in CANARY mode, propensity is logged in (0, 1)
  const taskLow = extractTaskCapabilityProfile(makeTask({ id: 't-low', riskLevel: 'LOW' }));
  const lowRes = selectSingleAgent({
    profile: taskLow,
    candidates: [anti, cursor],
    statsByAgent: statsMap,
    mode: 'CANARY',
    policy: {
      canaryRate: 0.2,
      explorationConstant: 0.45,
      highRiskExplorationConstant: 0.15,
      ewmaDecay: 0.96,
      qualityWeight: 0.7,
      priorWeight: 0.15,
      latencyPenaltyWeight: 0.1,
      busyPenalty: 0.2,
      enforceIndependentReviewer: true
    },
    rng: () => 0.05 // force explore branch
  });
  assert.ok(lowRes.propensity > 0 && lowRes.propensity < 1);
});

test('TeamSelector supports PARALLEL_INDEPENDENT, enforces non-self-review, and supports HIGH_RISK_CONSENSUS', () => {
  const anti = makeAgent({ id: 'agent-anti', provider: 'antigravity', role: 'ARCHITECT' });
  const cursor = makeAgent({ id: 'agent-cursor', provider: 'cursor', role: 'SOFTWARE_ENGINEER' });
  const claude = makeAgent({ id: 'agent-claude', provider: 'claude_code', role: 'CODE_REVIEWER' });
  const stats = new Map();

  // 1. Disjoint file scopes -> PARALLEL_INDEPENDENT
  const p1 = extractTaskCapabilityProfile(makeTask({ id: 't1', filesAffected: ['src/auth/'] }));
  const p2 = extractTaskCapabilityProfile(makeTask({ id: 't2', filesAffected: ['src/ui/'] }));
  const parallelPlan = selectAgentTeam({
    readyProfiles: [p1, p2],
    candidates: [anti, cursor],
    statsByAgent: stats,
    parallelChecks: {
      dependencyReady: true,
      quotaOk: true,
      concurrencyOk: true,
      fileLeaseOk: true,
      resourceOk: true
    }
  });
  assert.strictEqual(parallelPlan.strategy, 'PARALLEL_INDEPENDENT');
  assert.strictEqual(parallelPlan.requiresFanInBarrier, true);
  assert.strictEqual(parallelPlan.assignments.length, 2);

  // 2. Independent Review excludes author
  const reviewProfile = extractTaskCapabilityProfile(
    makeTask({ id: 't-rev', title: 'Code review', requiredRole: 'CODE_REVIEWER' })
  );
  const revPlan = selectAgentTeam({
    readyProfiles: [reviewProfile],
    candidates: [cursor, anti],
    statsByAgent: stats,
    authorAgentId: 'agent-cursor'
  });
  assert.strictEqual(revPlan.strategy, 'INDEPENDENT_REVIEW');
  assert.deepStrictEqual(revPlan.selectedAgentIds, ['agent-anti']);

  // If ONLY author exists, no self-review is allowed -> empty selection (BLOCKED/WAITING_FOR_HUMAN)
  const noReviewerPlan = selectAgentTeam({
    readyProfiles: [reviewProfile],
    candidates: [cursor],
    statsByAgent: stats,
    authorAgentId: 'agent-cursor'
  });
  assert.strictEqual(noReviewerPlan.selectedAgentIds.length, 0);

  // 3. Consensus ensemble
  const consPlan = selectAgentTeam({
    readyProfiles: [p1],
    candidates: [anti, cursor, claude],
    statsByAgent: stats,
    enableConsensusEnsemble: true
  });
  assert.strictEqual(consPlan.strategy, 'HIGH_RISK_CONSENSUS');
  assert.strictEqual(consPlan.consensusThreshold, 3);
});

test('PagbrRouter end-to-end learning, checkpoint persistence, and benchmark summary', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  const projectRepo = new ProjectRepository(db);
  const missionRepo = new MissionRepository(db);
  const agentRepo = new AgentRepository(db);
  const taskRepo = new TaskRepository(db);

  const project = projectRepo.create({
    name: 'PAGBR E2E',
    slug: 'pagbr-e2e',
    description: 'Test',
    repoPath: '/tmp/pagbr',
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
    title: 'M1',
    description: 'D1',
    status: 'RUNNING',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    acceptanceCriteria: ['OK'],
    plannedTaskIds: []
  });
  const cursor = agentRepo.register({
    id: 'agent-cursor',
    name: 'Cursor',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'SOFTWARE_ENGINEER',
    specializations: ['TYPESCRIPT'],
    capabilities: ['CODE_EDIT'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });
  const task = taskRepo.create({
    projectId: project.id,
    missionId: mission.id,
    title: 'Code task',
    description: 'Edit file',
    status: 'READY',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'SOFTWARE_ENGINEER',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: ['Pass'],
    filesAffected: ['src/']
  });

  const telemetry = new RoutingTelemetryRepository(db);
  const router = new PagbrRouter(telemetry, { mode: 'SHADOW' });

  const evalRes = router.evaluateSingle({
    task,
    agents: [cursor],
    baselineAgentId: cursor.id
  });
  assert.strictEqual(evalRes.result.selected?.id, cursor.id);

  // Record outcome twice -> stats updated only once
  router.recordOutcomeAndLearn({
    task,
    agent: cursor,
    attemptNo: 1,
    terminalStatus: 'DONE',
    routingDecisionId: evalRes.decision?.id,
    verification: { overallStatus: 'PASS' },
    review: { verdict: 'APPROVED', riskScore: 10, reasons: [] },
    durationMs: 15000
  });
  router.recordOutcomeAndLearn({
    task,
    agent: cursor,
    attemptNo: 1,
    terminalStatus: 'DONE',
    routingDecisionId: evalRes.decision?.id,
    verification: { overallStatus: 'PASS' },
    review: { verdict: 'APPROVED', riskScore: 10, reasons: [] },
    durationMs: 15000
  });

  const stats = telemetry.listCapabilityStats(cursor.id);
  assert.strictEqual(stats.length, 3); // L3, L2, L1
  assert.strictEqual(Number(stats[0].sample_count), 1);

  telemetry.saveWorkflowCheckpoint({
    missionId: mission.id,
    superstepIndex: 2,
    graphSignatureHash: 'abc123',
    state: { fanIn: ['t1', 't2'] }
  });
  const ckpt = telemetry.getLatestWorkflowCheckpoint(mission.id);
  assert.strictEqual(ckpt?.superstepIndex, 2);

  const summary = telemetry.getBenchmarkSummary(14);
  assert.strictEqual(summary.totalDecisions, 1);
  assert.strictEqual(summary.verifiedPassRate, 1);

  db.close();
});

test('P0/P1 Routing Reliability: SHADOW preserves baseline, parallelChecks fails closed, and promptHash versions fingerprints', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();
  const agentRepo = new AgentRepository(db);
  const telemetry = new RoutingTelemetryRepository(db);
  const shadowRouter = new PagbrRouter(telemetry, { mode: 'SHADOW' });

  const cursor = agentRepo.register(makeAgent({ id: 'agent-cursor', provider: 'cursor', role: 'SOFTWARE_ENGINEER' }));
  const anti = agentRepo.register(makeAgent({ id: 'agent-anti', provider: 'antigravity', role: 'ARCHITECT' }));

  // 1. Even if anti scores higher for an architecture task, SHADOW must execute baselineAgentId (cursor)
  const archTask = makeTask({
    id: 'task-shadow-arch',
    title: 'Phase 1 Architecture Plan',
    requiredRole: 'ARCHITECT',
    filesAffected: ['docs/plan.md']
  });
  const shadowEval = shadowRouter.evaluateSingle({
    task: archTask,
    agents: [anti, cursor],
    baselineAgentId: cursor.id,
    recordTelemetry: false
  });
  assert.strictEqual(shadowEval.result.selected?.id, cursor.id);
  assert.ok(shadowEval.result.ranked.length === 2);

  // 2. Omitting parallelChecks must fail closed (never PARALLEL_INDEPENDENT)
  const p1 = extractTaskCapabilityProfile(makeTask({ id: 'tp-1', filesAffected: ['src/a/'] }));
  const p2 = extractTaskCapabilityProfile(makeTask({ id: 'tp-2', filesAffected: ['src/b/'] }));
  const unsafePlan = selectAgentTeam({
    readyProfiles: [p1, p2],
    candidates: [anti, cursor],
    statsByAgent: new Map()
  });
  assert.notStrictEqual(unsafePlan.strategy, 'PARALLEL_INDEPENDENT');

  // 3. Changing promptConfigHash (e.g. SKILL.md edit) must create a new configFingerprint
  const fpA = shadowRouter.ensureAgentFingerprints([cursor], 'skill-hash-v1').get(cursor.id)!.configFingerprint;
  const fpB = shadowRouter.ensureAgentFingerprints([cursor], 'skill-hash-v2').get(cursor.id)!.configFingerprint;
  assert.notStrictEqual(fpA, fpB);

  // 4. SHADOW with null/ineligible baselineAgentId must return null (never silently fall back to PAGBR winner)
  const nullBaselineShadow = shadowRouter.evaluateSingle({
    task: archTask,
    agents: [anti, cursor],
    baselineAgentId: null,
    recordTelemetry: false
  });
  assert.strictEqual(nullBaselineShadow.result.selected, null);
  assert.ok(nullBaselineShadow.result.ranked.length === 2);

  // 5. MissionRunner with preferredAgentId=null: baseline resolveAgent() picks cursor (SOFTWARE_ENGINEER + FLUTTER IDLE),
  // even when PAGBR ranks anti higher (e.g. after recording positive outcomes for anti on this bucket)
  const projectRepo = new ProjectRepository(db);
  const missionRepo = new MissionRepository(db);
  const taskRepo = new TaskRepository(db);
  const project = projectRepo.create({
    name: 'Shadow Test Proj',
    slug: 'shadow-test-proj',
    description: 'Test',
    repoPath: '/tmp/shadow-test',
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
    title: 'Shadow Baseline Test',
    description: 'Test SHADOW baseline resolution',
    status: 'RUNNING',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    acceptanceCriteria: ['OK'],
    plannedTaskIds: []
  });
  const flutterTask = taskRepo.create(
    makeTask({
      id: 'task-shadow-flutter',
      projectId: project.id,
      missionId: mission.id,
      title: 'Implement UI widget',
      requiredRole: 'SOFTWARE_ENGINEER',
      requiredSpecialization: 'FLUTTER',
      filesAffected: ['lib/ui.dart']
    })
  );
  // Train PAGBR so anti has a higher posterior than cursor for this task bucket
  const trainEval = shadowRouter.evaluateSingle({
    task: flutterTask,
    agents: [anti, cursor],
    baselineAgentId: anti.id
  });
  shadowRouter.recordOutcomeAndLearn({
    task: flutterTask,
    agent: anti,
    attemptNo: 1,
    terminalStatus: 'DONE',
    routingDecisionId: trainEval.decision?.id,
    verification: { overallStatus: 'PASS' },
    review: { verdict: 'APPROVED', riskScore: 10, reasons: [] }
  });
  // Make cursor match specialization (FLUTTER) so baseline resolveAgent() picks cursor over anti (ARCHITECT),
  // while PAGBR ranks anti #1
  const cursorFlutter = agentRepo.register(
    makeAgent({
      id: 'agent-cursor-flutter',
      provider: 'cursor',
      role: 'SOFTWARE_ENGINEER',
      specializations: ['FLUTTER']
    })
  );
  const runner = new MissionRunner(
    missionRepo,
    taskRepo,
    projectRepo,
    agentRepo,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    shadowRouter
  );
  const selectedInShadow = (runner as any).selectAgentForTask(flutterTask, null);
  assert.strictEqual(selectedInShadow.agent?.id, cursorFlutter.id);

  db.close();
});
