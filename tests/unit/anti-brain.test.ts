/**
 * Anti Brain (Chief of Staff) unit tests
 */

import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { SQLiteDatabase } from '../../src/db/database.js';
import {
  MissionRepository,
  MissionDirectiveRepository,
  ProjectRepository,
  TaskRepository
} from '../../src/db/repositories.js';
import { BrainService } from '../../src/brain/brain-service.js';
import {
  BRAIN_PROVIDER,
  ensureMissionBrainContext,
  executorForOrder,
  isMemoryWarmedForBrain,
  isTaskAllowedByDirective,
  loadBrainSkillBody,
  parseBrainOrderKind,
  proposeNextDirective
} from '../../src/brain/anti-brain.js';
import type { Mission, Task } from '../../src/core/types.js';
import type { ProjectMemory } from '../../src/memory/project-memory.js';

function emptyMem(status: ProjectMemory['status'] = 'EMPTY'): ProjectMemory {
  return {
    version: status === 'EMPTY' ? 0 : 1,
    updatedAt: Date.now(),
    updatedBy: 'system',
    repoPath: '/tmp',
    status,
    stack: [],
    frameworks: [],
    rulesFingerprint: '',
    rulesDigest: status === 'EMPTY' ? '' : 'digest',
    moduleMap: [],
    keyFiles: [],
    architectureNotes: status === 'WARMED' ? 'App uses layered architecture' : '',
    gotchas: [],
    doNotTouch: [],
    glossary: []
  };
}

describe('Unit Test: Anti Brain Chief of Staff', () => {
  it('loads brain skill and parses orders', () => {
    const body = loadBrainSkillBody();
    assert.ok(body.includes('Chief of Staff') || body.includes('Brain'));
    assert.equal(parseBrainOrderKind('warm_memory'), 'WARM_MEMORY');
    assert.equal(parseBrainOrderKind('NOPE'), null);
  });

  it('forces WARM_MEMORY when Project Memory is not WARMED', () => {
    const mission = {
      id: 'm1',
      projectId: 'p1',
      title: 'Feature X',
      description: 'do it',
      status: 'RUNNING',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      acceptanceCriteria: [],
      plannedTaskIds: [],
      context: {},
      createdAt: 1,
      updatedAt: 1
    } as Mission;
    const tasks = [
      {
        id: 't1',
        title: '[Phase 1 Architecture] Design',
        status: 'READY',
        requiredRole: 'ARCHITECT'
      }
    ] as Task[];
    const d = proposeNextDirective({
      mission,
      tasks,
      memory: emptyMem('BASELINE'),
      seq: 1
    });
    assert.equal(d.order, 'WARM_MEMORY');
    assert.equal(d.executor, 'cursor');
  });

  it('proposes PLAN after memory is WARMED for Phase 1', () => {
    const mission = {
      id: 'm1',
      projectId: 'p1',
      title: 'Feature X',
      description: 'do it',
      status: 'RUNNING',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      acceptanceCriteria: [],
      plannedTaskIds: [],
      context: {},
      createdAt: 1,
      updatedAt: 1
    } as Mission;
    const tasks = [
      {
        id: 't1',
        title: '[Phase 1 Architecture] Design',
        status: 'READY',
        requiredRole: 'ARCHITECT'
      }
    ] as Task[];
    const d = proposeNextDirective({
      mission,
      tasks,
      memory: emptyMem('WARMED'),
      seq: 2
    });
    assert.equal(d.order, 'PLAN');
    assert.equal(d.executor, 'antigravity');
    assert.ok(isMemoryWarmedForBrain(emptyMem('WARMED')));
  });

  it('routes REVIEW_DELIVER (Push+MR) to Grok Build / cursor executor', () => {
    assert.equal(executorForOrder('REVIEW_DELIVER'), 'cursor');
    const mission = {
      id: 'm1',
      projectId: 'p1',
      title: 'Feature X',
      description: 'do it',
      status: 'RUNNING',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      acceptanceCriteria: [],
      plannedTaskIds: [],
      context: {},
      createdAt: 1,
      updatedAt: 1
    } as Mission;
    const tasks = [
      {
        id: 't4',
        title: '[Phase 4 Delivery] Ship',
        status: 'READY',
        requiredRole: 'TECH_LEAD'
      }
    ] as Task[];
    const d = proposeNextDirective({
      mission,
      tasks,
      memory: emptyMem('WARMED'),
      seq: 4
    });
    assert.equal(d.order, 'REVIEW_DELIVER');
    assert.equal(d.executor, 'cursor');
  });

  it('gates tasks by directive and attaches brain context', () => {
    const mission = ensureMissionBrainContext({
      id: 'm1',
      projectId: 'p1',
      title: 'X',
      description: '',
      status: 'DRAFT',
      priority: 'LOW',
      riskLevel: 'LOW',
      acceptanceCriteria: [],
      plannedTaskIds: [],
      context: {},
      createdAt: 1,
      updatedAt: 1
    } as Mission);
    assert.equal(mission.context?.brainProvider, BRAIN_PROVIDER);
    const directive = proposeNextDirective({
      mission,
      tasks: [
        {
          id: 't2',
          title: '[Phase 2 Implementation] Code',
          status: 'READY',
          requiredRole: 'SOFTWARE_ENGINEER'
        } as Task
      ],
      memory: emptyMem('WARMED'),
      seq: 3
    });
    assert.equal(directive.order, 'IMPLEMENT');
    assert.equal(
      isTaskAllowedByDirective(
        { id: 't2', title: '[Phase 2 Implementation] Code' },
        directive
      ),
      true
    );
    assert.equal(
      isTaskAllowedByDirective(
        { id: 't3', title: '[Phase 4 Delivery] Ship' },
        directive
      ),
      false
    );
  });

  let tmpDir = '';
  let db: SQLiteDatabase;
  let brain: BrainService;
  let missionRepo: MissionRepository;
  let projectRepo: ProjectRepository;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-brain-'));
    db = new SQLiteDatabase(path.join(tmpDir, 'test.db'));
    db.runMigrations();
    missionRepo = new MissionRepository(db);
    projectRepo = new ProjectRepository(db);
    brain = new BrainService(new MissionDirectiveRepository(db), missionRepo);
  });

  after(() => {
    try {
      db.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists Anti orders and supersedes prior ACTIVE', () => {
    const project = projectRepo.create({
      name: 'Brain Test',
      slug: `brain-${Date.now()}`,
      description: 't',
      repoPath: tmpDir,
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
    let mission = missionRepo.create({
      projectId: project.id,
      title: 'Brain mission',
      description: 'test',
      status: 'RUNNING',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      acceptanceCriteria: [],
      plannedTaskIds: []
    });
    mission = brain.attachBrain(mission);
    assert.equal(mission.context?.brainProvider, 'antigravity');

    const first = brain.recordAntiOrder({
      missionId: mission.id,
      order: 'WARM_MEMORY',
      rationale: 'Need Cursor warm'
    });
    assert.equal(first.source, 'ANTI_BRAIN');
    assert.equal(first.status, 'ACTIVE');

    const second = brain.recordAntiOrder({
      missionId: mission.id,
      order: 'PLAN',
      rationale: 'Memory ready — Anti plans'
    });
    assert.equal(second.order, 'PLAN');
    const recent = brain.getStatus({
      mission,
      tasks: [],
      memory: emptyMem('WARMED')
    }).recent;
    assert.ok(recent.length >= 2);
    assert.equal(recent.filter((d) => d.status === 'ACTIVE').length, 1);
    assert.ok(recent.some((d) => d.status === 'SUPERSEDED'));
  });

  it('supersedes stale COMPLETE directive when Phase 3 QA is still READY', () => {
    const project = projectRepo.create({
      name: 'Brain stale complete',
      slug: `brain-stale-${Date.now()}`,
      description: 't',
      repoPath: tmpDir,
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: true,
        requireTypecheckPass: true,
        requireUnitTestPass: true,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: false
      }
    });
    let mission = missionRepo.create({
      projectId: project.id,
      title: 'Desktop sync mission',
      description: 'test',
      status: 'RUNNING',
      priority: 'MEDIUM',
      riskLevel: 'LOW',
      acceptanceCriteria: [],
      plannedTaskIds: []
    });
    mission = brain.attachBrain(mission);
    brain.recordAntiOrder({
      missionId: mission.id,
      order: 'COMPLETE',
      rationale: 'Premature COMPLETE while QA pending'
    });

    const tasks = [
      {
        id: 't-impl',
        missionId: mission.id,
        title: '[Phase 2 Implementation] Sync cursor desktop',
        status: 'DONE',
        requiredRole: 'SOFTWARE_ENGINEER',
        riskLevel: 'LOW'
      },
      {
        id: 't-qa',
        missionId: mission.id,
        title: '[Phase 3 Verification] QC gates',
        status: 'READY',
        requiredRole: 'QC',
        riskLevel: 'LOW'
      }
    ] as Task[];

    const next = brain.ensureActiveDirective({
      mission,
      tasks,
      memory: emptyMem('WARMED')
    });
    assert.notEqual(next.order, 'COMPLETE', 'stale COMPLETE must not block READY QA');
    assert.equal(next.order, 'VERIFY');
    assert.equal(next.targetTaskId, 't-qa');
  });
});
