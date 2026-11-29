import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { detectQuotaExhaustion } from '../../src/adapters/quota-guard.js';

describe('Unit Test: Quota Guard', () => {
  it('detects quota and rate-limit errors for Antigravity and Cursor', () => {
    const q1 = detectQuotaExhaustion('antigravity', 'rpc error: ResourceExhausted: model quota exceeded (429)');
    assert.equal(q1.isQuotaError, true);
    assert.match(q1.summary, /Antigravity đã hết hạn mức/);

    const q2 = detectQuotaExhaustion('cursor', 'Error: usage limit reached for your plan');
    assert.equal(q2.isQuotaError, true);
    assert.match(q2.summary, /Cursor đã hết hạn mức/);

    const q3 = detectQuotaExhaustion('cursor', 'SyntaxError: unexpected token');
    assert.equal(q3.isQuotaError, false);
  });
});
