/**
 * Mission Brief handoff continuity unit tests
 */

import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  appendHandoff,
  buildInitialBrief,
  computeRulesFingerprint,
  detectMissionComplexity,
  formatBriefForPrompt,
  resolveConventionsForTask
} from '../../src/missions/mission-brief.js';
import type { Mission, Project, Task } from '../../src/core/types.js';

describe('Unit Test: Mission Brief handoff continuity', () => {
  const repoDir = path.resolve('data', 'test-unit-mission-brief-repo');

  before(() => {
    if (fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"brief-demo"}');
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'mandatory-development-workflow.mdc'),
      '---\nalwaysApply: true\n---\nMANDATORY: never invent APIs.\n'
    );
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'style-soft.md'),
      'Prefer short names. ' + 'x'.repeat(500)
    );
  });

  after(() => {
    if (fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const project: Project = {
    id: 'p1',
    name: 'Brief Demo',
    slug: 'brief-demo',
    description: '',
    repoPath: repoDir,
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: true,
      requireTypecheckPass: true,
      requireUnitTestPass: true,
      requireSecretScanPass: true,
      requireDiffInspectionPass: true,
      requireHumanSignoffOnHighRisk: true
    },
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  function mission(partial: Partial<Mission> = {}): Mission {
    return {
      id: 'm1',
      projectId: 'p1',
      title: partial.title || 'Fix typo in README',
      description: partial.description || 'docs only typo fix',
      status: 'DRAFT',
      priority: 'LOW',
      riskLevel: partial.riskLevel || 'LOW',
      acceptanceCriteria: ['README fixed'],
      plannedTaskIds: [],
      context: partial.context || {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...partial
    };
  }

  it('detects SIMPLE complexity for low-risk / solo / pattern missions', () => {
    assert.equal(detectMissionComplexity(mission({ riskLevel: 'LOW' })), 'SIMPLE');
    assert.equal(
      detectMissionComplexity(
        mission({
          riskLevel: 'HIGH',
          context: { executionMode: 'SOLO_ANTIGRAVITY' }
        })
      ),
      'SIMPLE'
    );
    assert.equal(
      detectMissionComplexity(
        mission({
          riskLevel: 'MEDIUM',
          title: 'Rename helper',
          description: 'rename util file only'
        })
      ),
      'SIMPLE'
    );
    assert.equal(
      detectMissionComplexity(
        mission({
          riskLevel: 'MEDIUM',
          title: 'Add orders API',
          description: 'Inspect PostgreSQL schema via DBeaver'
        })
      ),
      'STANDARD'
    );
  });

  it('builds initial brief with rules fingerprint and digest', () => {
    const brief = buildInitialBrief({
      mission: mission(),
      project,
      repoPath: repoDir,
      stack: ['NODEJS']
    });
    assert.equal(brief.complexity, 'SIMPLE');
    assert.ok(brief.rulesFingerprint.length > 8);
    assert.ok(brief.rulesDigest.includes('MANDATORY') || brief.rulesDigest.length > 0);
    assert.equal(brief.acStatus.length, 1);
  });

  it('reuses brief without reload when fingerprint unchanged', () => {
    const m = mission();
    const brief = buildInitialBrief({ mission: m, project, repoPath: repoDir, stack: ['NODEJS'] });
    const first = resolveConventionsForTask({ brief, repoPath: repoDir });
    // Second call with same fingerprint must not reload
    const second = resolveConventionsForTask({
      brief: first.brief,
      repoPath: repoDir
    });
    assert.equal(second.reloaded, false);
    assert.equal(second.conventionsPrompt, '');
    assert.equal(second.brief.rulesFingerprint, first.brief.rulesFingerprint);
  });

  it('formatBriefForPrompt includes handoff sections and appendHandoff updates notes', () => {
    let brief = buildInitialBrief({
      mission: mission({ riskLevel: 'MEDIUM', title: 'Feature X', description: 'build feature', context: {} }),
      project,
      repoPath: repoDir,
      stack: ['TYPESCRIPT']
    });

    const task: Task = {
      id: 't1',
      projectId: 'p1',
      missionId: 'm1',
      title: '[Phase 1 Architecture] Design specification for Feature X',
      description: 'plan',
      status: 'DONE',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      requiredRole: 'ARCHITECT',
      requiredSpecialization: 'TYPESCRIPT',
      dependencies: [],
      acceptanceCriteria: [],
      filesAffected: ['docs/'],
      executionLogs: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    brief = appendHandoff(brief, {
      agentId: 'agent-antigravity',
      task,
      filesModified: ['docs/architecture/plan.md'],
      resolutionSummary: 'Use existing CartService; touch lib/cart only.',
      qualityPassed: true
    });

    assert.ok(brief.architectureNotes.includes('CartService'));
    assert.ok(brief.touchedFiles.includes('docs/architecture/plan.md'));
    const prompt = formatBriefForPrompt(brief);
    assert.ok(prompt.includes('Mission Brief'));
    assert.ok(prompt.includes('CartService'));
    assert.ok(!prompt.toLowerCase().includes('re-scan full soft rules dump'));
  });

  it('computeRulesFingerprint is stable for unchanged tree', () => {
    const a = computeRulesFingerprint(repoDir);
    const b = computeRulesFingerprint(repoDir);
    assert.equal(a, b);
  });
});
