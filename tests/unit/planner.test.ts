/**
 * PAMC Technical Planner Unit Tests
 * Verifies repository analysis, stack profiling, deterministic task decomposition,
 * phase ordering, and dependency sequencing.
 */

import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { TechnicalPlanner } from '../../src/planning/planner.js';
import type { Mission } from '../../src/core/types.js';

describe('Unit Test: TechnicalPlanner Stack Profiling & DAG Generation', () => {
  const planner = new TechnicalPlanner();
  const testRepoDir = path.resolve('data', 'test-unit-planner-repo');

  before(() => {
    if (fs.existsSync(testRepoDir)) {
      fs.rmSync(testRepoDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testRepoDir, { recursive: true });

    // Mock package.json with TypeScript and React dependencies
    fs.writeFileSync(
      path.join(testRepoDir, 'package.json'),
      JSON.stringify({
        name: 'test-app',
        dependencies: { react: '^18.2.0' },
        devDependencies: { typescript: '^5.0.0' },
        scripts: { test: 'node --test', lint: 'tsc --noEmit', build: 'tsc' }
      })
    );
    fs.writeFileSync(path.join(testRepoDir, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(testRepoDir, 'src'), { recursive: true });
  });

  after(() => {
    if (fs.existsSync(testRepoDir)) {
      fs.rmSync(testRepoDir, { recursive: true, force: true });
    }
  });

  test('analyzeRepository accurately detects Node, TypeScript, React and npm commands', async () => {
    const profile = await planner.analyzeRepository(testRepoDir);

    assert.ok(profile.languages.includes('NODEJS'));
    assert.ok(profile.languages.includes('TYPESCRIPT'));
    assert.ok(profile.languages.includes('REACT'));
    assert.equal(profile.testCommand, 'npm test');
    assert.equal(profile.lintCommand, 'npm run lint');
    assert.equal(profile.buildCommand, 'npm run build');
    assert.ok(profile.manifests.includes('package.json'));
    assert.ok(profile.topLevelDirectories.includes('src'));
  });

  test('decomposeMission produces a 4-phase ordered DAG with dependencies', async () => {
    const profile = await planner.analyzeRepository(testRepoDir);

    const mockMission: Mission = {
      id: 'mission-unit-test',
      projectId: 'proj-123',
      title: 'Harden Authentication and Deliver PR',
      description: 'Implement token security and audit logs',
      status: 'DRAFT',
      priority: 'HIGH',
      riskLevel: 'HIGH',
      acceptanceCriteria: ['Pass unit tests', 'No token leaks'],
      plannedTaskIds: [],
      gitBranch: 'feature/auth-hardening',
      deliveryUrl: null,
      prNumber: null,
      context: {},
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    const plannedTasks = planner.decomposeMission({
      mission: mockMission,
      repoProfile: profile
    });

    assert.equal(plannedTasks.length, 4, 'Must produce 4 phased engineering tasks');

    // Phase 1: Architecture
    assert.ok(plannedTasks[0].title.includes('Phase 1 Architecture'));
    assert.equal(plannedTasks[0].requiredRole, 'ARCHITECT');
    assert.deepEqual(plannedTasks[0].dependencyIndices, [], 'Phase 1 has no dependencies');
    assert.equal(plannedTasks[0].scopePolicy, 'STRICT_ALLOWLIST');

    // Phase 2: Implementation (React stack → FRONTEND_DEV, depends on Phase 1)
    assert.ok(plannedTasks[1].title.includes('Phase 2 Implementation'));
    assert.equal(plannedTasks[1].requiredRole, 'FRONTEND_DEV');
    assert.equal(plannedTasks[1].requiredSpecialization, 'REACT');
    assert.deepEqual(plannedTasks[1].dependencyIndices, [0], 'Phase 2 depends on Phase 1');

    // Phase 3: Verification (depends on Phase 2)
    assert.ok(plannedTasks[2].title.includes('Phase 3 Verification'));
    assert.equal(plannedTasks[2].requiredRole, 'QA_ENG');
    assert.deepEqual(plannedTasks[2].dependencyIndices, [1], 'Phase 3 depends on Phase 2');

    // Phase 4: Delivery (depends on Phase 3)
    assert.ok(plannedTasks[3].title.includes('Phase 4 Delivery'));
    assert.equal(plannedTasks[3].requiredRole, 'TECH_LEAD');
    assert.deepEqual(plannedTasks[3].dependencyIndices, [2], 'Phase 4 depends on Phase 3');
  });

  test('decomposeMission adds Phase 1b Database task for DB/DBeaver missions', async () => {
    const profile = await planner.analyzeRepository(testRepoDir);

    const dbMission: Mission = {
      id: 'mission-db-test',
      projectId: 'proj-123',
      title: 'Inspect PostgreSQL schema via DBeaver and add orders table',
      description: 'Use database schema from DBeaver to add orders migration',
      status: 'DRAFT',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      acceptanceCriteria: ['Verify orders schema'],
      plannedTaskIds: [],
      gitBranch: 'feature/orders-db',
      deliveryUrl: null,
      prNumber: null,
      context: {},
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    const plannedTasks = planner.decomposeMission({
      mission: dbMission,
      repoProfile: profile
    });

    assert.equal(plannedTasks.length, 5, 'Must include Phase 1b Database inspection task');
    assert.ok(plannedTasks[1].title.includes('Phase 1b Database'));
    assert.equal(plannedTasks[1].requiredRole, 'DATABASE_ENG');
    assert.equal(plannedTasks[1].requiredSpecialization, 'POSTGRESQL');
    assert.deepEqual(plannedTasks[1].dependencyIndices, [0]);
    assert.deepEqual(plannedTasks[2].dependencyIndices, [1], 'Implementation depends on DB inspection');
  });

  test('decomposeMission SIMPLE yields 4-step Solo Anti pipeline', async () => {
    const profile = await planner.analyzeRepository(testRepoDir);
    const simpleMission: Mission = {
      id: 'mission-simple',
      projectId: 'proj-123',
      title: 'Fix typo in docs',
      description: 'docs only typo',
      status: 'DRAFT',
      priority: 'LOW',
      riskLevel: 'LOW',
      acceptanceCriteria: ['Typo fixed'],
      plannedTaskIds: [],
      gitBranch: 'chore/typo',
      deliveryUrl: null,
      prNumber: null,
      context: { executionMode: 'SOLO_ANTIGRAVITY' },
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    const planned = planner.decomposeMission({ mission: simpleMission, repoProfile: profile });
    assert.equal(planned.length, 4);
    assert.ok(planned.every((p) => p.title.includes('Solo Anti')));
    assert.ok(planned.every((p) => p.requiredRole === 'ARCHITECT' || p.requiredRole === 'TECH_LEAD'));
    assert.deepEqual(planned.map((p) => p.dependencyIndices), [[], [0], [1], [2]]);
  });

  test('analyzeRepository + decomposeMission map Flutter stack to MOBILE_DEV / FLUTTER', async () => {
    const flutterRepo = path.resolve('data', 'test-unit-planner-flutter');
    if (fs.existsSync(flutterRepo)) fs.rmSync(flutterRepo, { recursive: true, force: true });
    fs.mkdirSync(path.join(flutterRepo, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(flutterRepo, 'pubspec.yaml'),
      'name: demo_app\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\nflutter:\n  uses-material-design: true\n'
    );

    try {
      const profile = await planner.analyzeRepository(flutterRepo);
      assert.ok(profile.languages.includes('FLUTTER'));
      assert.ok(profile.manifests.includes('pubspec.yaml'));

      const mission: Mission = {
        id: 'mission-flutter',
        projectId: 'proj-flutter',
        title: 'Địa chỉ 2 cấp',
        description: 'Implement 2-level address on Flutter mobile app',
        status: 'DRAFT',
        priority: 'HIGH',
        riskLevel: 'MEDIUM',
        acceptanceCriteria: ['Pass flutter analyze'],
        plannedTaskIds: [],
        gitBranch: 'feature/address',
        deliveryUrl: null,
        prNumber: null,
        context: {},
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      const planned = planner.decomposeMission({ mission, repoProfile: profile });
      assert.equal(planned[0].requiredRole, 'ARCHITECT');
      assert.equal(planned[0].requiredSpecialization, 'FLUTTER');
      assert.equal(planned[1].requiredRole, 'MOBILE_DEV');
      assert.equal(planned[1].requiredSpecialization, 'FLUTTER');
      assert.ok(planned[1].filesAffected.some((f) => f.startsWith('lib/')));
      assert.ok(planned[1].filesAffected.includes('pubspec.yaml'));
      assert.ok(planned[1].filesAffected.includes('pubspec.lock'));
      assert.ok(planned[1].filesAffected.includes('android/'));
      assert.ok(planned[1].filesAffected.includes('ios/'));
      assert.equal(planned[2].requiredRole, 'QA_ENG');
      assert.equal(planned[3].requiredRole, 'TECH_LEAD');
    } finally {
      fs.rmSync(flutterRepo, { recursive: true, force: true });
    }
  });
});
