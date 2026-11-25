/**
 * PAMC department role packs unit tests
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  formatRolePacksForPrompt,
  listRolePackSummaries,
  loadRolePacks,
  resolveRolePackIdsForTask
} from '../../src/roles/role-packs.js';

describe('Unit Test: PAMC BA/Dev/QC/TechLead role packs', () => {
  it('loads all four role pack skills from data/role-packs', () => {
    const packs = loadRolePacks(true);
    assert.equal(packs.size, 4);
    assert.ok(packs.get('ba')?.body.includes('Business Analyst'));
    assert.ok(packs.get('dev')?.body.includes('Software Engineer'));
    assert.ok(packs.get('qc')?.body.includes('UNKNOWN'));
    assert.ok(packs.get('techlead')?.body.includes('Tech Lead'));
  });

  it('maps phases to the correct department personas', () => {
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 1 Architecture] Design specification for X',
        requiredRole: 'ARCHITECT'
      }),
      ['ba', 'techlead']
    );
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 2 Implementation] X',
        requiredRole: 'MOBILE_DEV'
      }),
      ['dev']
    );
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 3 Verification] Independent test suite',
        requiredRole: 'QA_ENG'
      }),
      ['qc']
    );
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 4 Delivery] Code review',
        requiredRole: 'TECH_LEAD'
      }),
      ['techlead']
    );
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Solo Anti] Fix typo',
        requiredRole: 'ARCHITECT'
      }),
      ['ba', 'dev', 'qc', 'techlead']
    );
  });

  it('formats role pack prompt blocks for agents', () => {
    const block = formatRolePacksForPrompt(['dev', 'qc'], 5000);
    assert.ok(block.includes('PAMC Department Role Pack'));
    assert.ok(block.includes('DEV'));
    assert.ok(block.includes('QC'));
    const summaries = listRolePackSummaries();
    assert.equal(summaries.length, 4);
  });
});
