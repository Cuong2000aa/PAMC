import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Mission, Task } from '../../src/core/types.js';
import {
  classifyTaskInterruption,
  deriveMissionProgress
} from '../../src/missions/mission-progress.js';

function baseMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'm1',
    projectId: 'p1',
    title: 'Test',
    description: '',
    status: 'RUNNING',
    priority: 'HIGH',
    riskLevel: 'MEDIUM',
    acceptanceCriteria: [],
    plannedTaskIds: [],
    gitBranch: 'main',
    context: {},
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  } as Mission;
}

function task(partial: Partial<Task> & Pick<Task, 'id' | 'title' | 'status'>): Task {
  return {
    projectId: 'p1',
    missionId: 'm1',
    description: '',
    priority: 'HIGH',
    riskLevel: 'MEDIUM',
    requiredRole: 'SOFTWARE_ENGINEER',
    dependencies: [],
    filesAllowlist: [],
    filesAffected: [],
    executionLogs: [],
    createdAt: 1,
    updatedAt: 2,
    ...partial
  } as Task;
}

describe('mission-progress', () => {
  it('detects status drift when code failed but mission still RUNNING', () => {
    const mission = baseMission({ status: 'RUNNING' });
    const tasks = [
      task({ id: 't1', title: '[Phase 1] Plan', status: 'DONE' }),
      task({
        id: 't2',
        title: '[Phase 2 Implementation] Code',
        status: 'FAILED',
        resolutionSummary: 'Agent execution failed'
      }),
      task({ id: 't3', title: '[Phase 3 Verification] QA', status: 'PLANNED' })
    ];
    const prog = deriveMissionProgress(mission, tasks);
    assert.equal(prog.effectiveStatus, 'FAILED');
    assert.equal(prog.statusDrift, true);
    assert.equal(prog.blockingTaskId, 't2');
    assert.ok(prog.pendingDownstreamTitles.some((t) => /Phase 3/i.test(t)));
    assert.equal(prog.interruption?.kind, 'AGENT_FAILURE');
  });

  it('classifies zombie as ADAPTER_INFRA', () => {
    const t = task({
      id: 'z1',
      title: 'Code',
      status: 'FAILED',
      resolutionSummary: 'Zombie: agent process chết (pid=123)'
    });
    assert.equal(classifyTaskInterruption(t).kind, 'ADAPTER_INFRA');
  });

  it('does not claim independent review when reviewer equals author', () => {
    const mission = baseMission({ status: 'RUNNING' });
    const tasks = [
      task({
        id: 'impl',
        title: '[Phase 2 Implementation] x',
        status: 'DONE',
        assignedAgentId: 'agent-cursor'
      }),
      task({
        id: 'qa',
        title: '[Phase 3 Verification] QA',
        status: 'DONE',
        assignedAgentId: 'agent-cursor'
      })
    ];
    const prog = deriveMissionProgress(mission, tasks);
    assert.equal(prog.review.independentReviewClaimable, false);
    assert.ok(prog.review.reasons.some((r) => /reviewer equals/i.test(r)));
  });

  it('claims independent review only with distinct agents and no selfReviewRisk', () => {
    const mission = baseMission({ status: 'RUNNING', context: {} });
    const tasks = [
      task({
        id: 'impl',
        title: '[Phase 2 Implementation] x',
        status: 'DONE',
        assignedAgentId: 'agent-cursor'
      }),
      task({
        id: 'qa',
        title: '[Phase 3 Verification] QA',
        status: 'DONE',
        assignedAgentId: 'agent-codex'
      })
    ];
    const prog = deriveMissionProgress(mission, tasks);
    assert.equal(prog.review.independentReviewClaimable, true);
  });

  it('blocks independent review when selfReviewRisk set', () => {
    const mission = baseMission({ context: { selfReviewRisk: true } });
    const tasks = [
      task({
        id: 'impl',
        title: '[Phase 2 Implementation] x',
        status: 'DONE',
        assignedAgentId: 'agent-cursor'
      }),
      task({
        id: 'qa',
        title: '[Phase 3 Verification] QA',
        status: 'DONE',
        assignedAgentId: 'agent-codex'
      })
    ];
    const prog = deriveMissionProgress(mission, tasks);
    assert.equal(prog.review.independentReviewClaimable, false);
  });
});