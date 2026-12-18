import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectQuotaExhaustion } from '../../src/adapters/quota-guard.js';

describe('quota-guard', () => {
  it('classifies hard quota for Antigravity and long cooldown', () => {
    const q = detectQuotaExhaustion(
      'antigravity',
      'Error: you have reached your monthly usage limit / out of quota'
    );
    assert.equal(q.isQuotaError, true);
    assert.equal(q.severity, 'quota_exhausted');
    assert.ok(q.cooldownMs >= 60 * 60_000);
    assert.match(q.summary, /Antigravity/);
    assert.match(q.summary, /failover/i);
  });

  it('classifies soft rate-limit shorter cooldown', () => {
    const q = detectQuotaExhaustion('cursor', 'HTTP 429 Too Many Requests — try again later');
    assert.equal(q.isQuotaError, true);
    assert.equal(q.severity, 'rate_limit');
    assert.ok(q.cooldownMs > 0);
    assert.ok(q.cooldownMs < 60 * 60_000);
  });

  it('labels Codex provider', () => {
    const q = detectQuotaExhaustion('codex', 'quota exceeded for organization');
    assert.equal(q.severity, 'quota_exhausted');
    assert.match(q.summary, /Codex/);
  });

  it('ignores unrelated errors', () => {
    const q = detectQuotaExhaustion('cursor', 'SyntaxError: unexpected token');
    assert.equal(q.isQuotaError, false);
    assert.equal(q.severity, 'none');
  });
});
