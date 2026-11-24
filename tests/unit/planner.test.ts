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

    // Phase 2: Implementation (depends on Phase 1)
    assert.ok(plannedTasks[1].title.includes('Phase 2 Implementation'));
    assert.equal(plannedTasks[1].requiredRole, 'BACKEND_DEV');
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
});
