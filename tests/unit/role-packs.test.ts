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
  it('loads department role pack skills from data/role-packs', () => {
    const packs = loadRolePacks(true);
    assert.equal(packs.size, 8);
    assert.ok(packs.get('ba')?.body.includes('Business Analyst') || packs.get('ba')?.description);
    assert.ok(packs.get('dev')?.body.includes('Software Engineer') || packs.get('dev')?.body);
    assert.ok(packs.get('qc')?.body.includes('UNKNOWN'));
    assert.ok(packs.get('techlead')?.body.includes('Tech Lead') || packs.get('techlead')?.body);
    assert.ok(packs.has('pm'));
    assert.ok(packs.has('db'));
    assert.ok(packs.has('docs'));
    assert.ok(packs.has('mobile-ui'));
  });

  it('maps phases to the correct department personas', () => {
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 1 Architecture] Design specification for X',
        requiredRole: 'ARCHITECT'
      }),
      ['ba', 'techlead', 'pm']
    );
    assert.deepEqual(
      resolveRolePackIdsForTask({
        title: '[Phase 2 Implementation] X',
        requiredRole: 'MOBILE_DEV'
      }),
      ['dev', 'mobile-ui']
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
      ['ba', 'techlead', 'pm', 'dev', 'qc']
    );
  });

  it('formats role pack prompt blocks for agents', () => {
    const block = formatRolePacksForPrompt(['dev', 'qc'], 5000);
    assert.ok(block.includes('PAMC Department Role Pack'));
    assert.ok(block.includes('DEV'));
    assert.ok(block.includes('QC'));
    const summaries = listRolePackSummaries();
    assert.equal(summaries.length, 8);
  });
});
