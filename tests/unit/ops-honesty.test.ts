import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectDeliveryBlocked, isDeliveryOrReviewPhase } from '../../src/missions/delivery-honesty.js';
import { assessSpecInventory } from '../../src/missions/spec-inventory.js';

describe('ops honesty gates', () => {
  it('detects DELIVERY BLOCKED in agent prose', () => {
    const msg = detectDeliveryBlocked('## Tech Lead — **DELIVERY BLOCKED**\nNo PR until tests pass');
    assert.ok(msg);
    assert.match(msg!, /Delivery bị chặn/i);
  });

  it('ignores clean delivery success', () => {
    assert.equal(detectDeliveryBlocked('PR created successfully at https://example.com/mr/1'), null);
  });

  it('flags delivery/review phases', () => {
    assert.equal(isDeliveryOrReviewPhase('[Phase 4 Delivery] Push'), true);
    assert.equal(isDeliveryOrReviewPhase('Implement feature', 'SOFTWARE_ENGINEER'), false);
    assert.equal(isDeliveryOrReviewPhase('Review', 'TECH_LEAD'), true);
  });

  it('assessSpecInventory requires APIs + fields + nav and no NEEDS_HUMAN', () => {
    const bad = assessSpecInventory('# SPEC\n## APIs\n- GET /V1/x\n');
    assert.equal(bad.passed, false);
    assert.equal(bad.hasApis, true);
    assert.equal(bad.hasFields, false);

    const good = assessSpecInventory(`# SPEC
## APIs
- GET rest/V1/customers/me/ — profile_service.dart
## BE fields
- custom_attributes.city_id
## Nav
- AccountPage → MyAddressScreen
`);
    assert.equal(good.passed, true);

    const needs = assessSpecInventory(`# SPEC
## APIs
- GET /V1/x — a.dart
## BE fields
- id
## Nav
- A → B
NEEDS_HUMAN: confirm BE
`);
    assert.equal(needs.passed, false);
    assert.equal(needs.needsHuman, true);
  });
});
