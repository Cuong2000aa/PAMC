import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearRequirementsStale,
  isPlanLikeTask,
  markScopeBreach,
  markTimeoutFailover,
  sanitizeAgentSummary,
  staleRequirementsBlockReason
} from '../../src/missions/ops-gates.js';

describe('ops-gates', () => {
  it('blocks non-plan tasks when requirementsStale', () => {
    const mission = {
      id: 'm1',
      title: 't',
      context: { requirementsStale: true, requirementsPath: 'docs/missions/x/REQUIREMENTS.md' }
    } as any;
    assert.equal(isPlanLikeTask({ title: 'Phase 1 Architecture', requiredRole: 'ARCHITECT' }), true);
    assert.match(
      String(
        staleRequirementsBlockReason(mission, {
          title: 'Phase 2 Implementation',
          requiredRole: 'SOFTWARE_ENGINEER'
        })
      ),
      /REQUIREMENTS_STALE/
    );
    assert.equal(
      staleRequirementsBlockReason(mission, {
        title: 'Phase 1 Architecture',
        requiredRole: 'ARCHITECT'
      }),
      null
    );
  });

  it('clears stale and marks scope/failover flags', () => {
    let mission: any = { id: 'm', title: 't', context: { requirementsStale: true } };
    mission = clearRequirementsStale(mission);
    assert.equal(mission.context.requirementsStale, undefined);
    assert.ok(mission.context.requirementsClearedAt);

    mission = markScopeBreach(mission, 'task-1', ['lib/a.dart', 'lib/b.dart']);
    assert.equal(mission.context.scopeBreachTaskId, 'task-1');
    assert.equal(mission.context.scopeBreachCount, 1);

    mission = markTimeoutFailover(mission, {
      taskId: 'task-2',
      fromProvider: 'antigravity',
      toProvider: 'cursor',
      sameProvider: false
    });
    assert.equal(mission.context.lastTimeoutFailover.toProvider, 'cursor');
    assert.equal(mission.context.selfReviewRisk, undefined);

    mission = markTimeoutFailover(mission, {
      taskId: 'task-3',
      fromProvider: 'cursor',
      toProvider: 'cursor',
      sameProvider: true
    });
    assert.equal(mission.context.selfReviewRisk, true);
  });

  it('sanitizes Cursor result envelope summaries', () => {
    const raw = JSON.stringify({
      type: 'result',
      result: 'Implemented GA4 events for app source only.\nPAMC_CURSOR_CHAT_ID=11111111-1111-1111-1111-111111111111'
    });
    const s = sanitizeAgentSummary(raw, 200);
    assert.match(s, /Implemented GA4/);
    assert.doesNotMatch(s, /"type":"result"/);
    assert.doesNotMatch(s, /PAMC_CURSOR_CHAT_ID/);
  });
});
