/**
 * IT Department role matrix unit tests (2-bot Antigravity + Cursor fleet)
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { isRoleCompatible, isAgentEligibleForDepartmentTask } from '../../src/controlplane/role-matrix.js';
import type { Agent } from '../../src/core/types.js';

function agent(partial: Partial<Agent> & Pick<Agent, 'id' | 'role'>): Agent {
  return {
    name: partial.name || partial.id,
    provider: partial.provider || 'cursor',
    runtime: partial.runtime || 'mcp',
    ideAssociation: partial.ideAssociation || 'cursor',
    specializations: partial.specializations || ['TYPESCRIPT'],
    capabilities: partial.capabilities || [],
    status: partial.status || 'IDLE',
    permissionPolicy: 'READ_WRITE_ALLOWED',
    lastHeartbeat: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...partial
  };
}

describe('Unit Test: IT Department role matrix', () => {
  it('maps Architecture bay (ARCHITECT) to plan/delivery roles', () => {
    assert.equal(isRoleCompatible('ARCHITECT', 'ARCHITECT'), true);
    assert.equal(isRoleCompatible('ARCHITECT', 'TECH_LEAD'), true);
    assert.equal(isRoleCompatible('ARCHITECT', 'PLANNER'), true);
    assert.equal(isRoleCompatible('ARCHITECT', 'MOBILE_DEV'), false);
  });

  it('maps Engineering bay (SOFTWARE_ENGINEER) to impl + QA + DB', () => {
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'MOBILE_DEV'), true);
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'FRONTEND_DEV'), true);
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'BACKEND_DEV'), true);
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'DATABASE_ENG'), true);
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'QA_ENG'), true);
    assert.equal(isRoleCompatible('SOFTWARE_ENGINEER', 'TECH_LEAD'), false);
  });

  it('rejects OFFLINE agents and accepts Cursor for Flutter MOBILE_DEV', () => {
    const cursor = agent({
      id: 'agent-cursor',
      role: 'SOFTWARE_ENGINEER',
      specializations: ['FLUTTER', 'TYPESCRIPT'],
      status: 'IDLE'
    });
    const claudeOffline = agent({
      id: 'agent-claude',
      role: 'QA_ENG',
      provider: 'claude_code',
      status: 'OFFLINE'
    });

    assert.equal(isAgentEligibleForDepartmentTask(cursor, 'MOBILE_DEV', 'FLUTTER'), true);
    assert.equal(isAgentEligibleForDepartmentTask(cursor, 'QA_ENG', 'FLUTTER'), true);
    assert.equal(isAgentEligibleForDepartmentTask(claudeOffline, 'QA_ENG', 'FLUTTER'), false);
  });
});
