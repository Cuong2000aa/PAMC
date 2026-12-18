import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyOptionalProviderSoftBias } from '../../src/routing/hierarchical-scorer.js';

describe('applyOptionalProviderSoftBias', () => {
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of [
      'PAMC_PREFERRED_PROVIDER',
      'PAMC_PREFERRED_PROVIDER_UNTIL',
      'PAMC_PREFERRED_PROVIDER_SOFT_BOOST',
      'PAMC_BRAIN_PROVIDER',
      'PAMC_CODE_PROVIDER'
    ]) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('does not change prior without preferred provider', () => {
    assert.equal(applyOptionalProviderSoftBias({ provider: 'codex' } as any, 0.58), 0.58);
  });

  it('applies small boost to matching provider', () => {
    process.env.PAMC_PREFERRED_PROVIDER = 'codex';
    process.env.PAMC_PREFERRED_PROVIDER_SOFT_BOOST = '0.06';
    const v = applyOptionalProviderSoftBias({ provider: 'codex' } as any, 0.58);
    assert.ok(v > 0.58);
    assert.ok(v <= 0.82);
  });

  it('does not boost other providers', () => {
    process.env.PAMC_PREFERRED_PROVIDER = 'codex';
    assert.equal(applyOptionalProviderSoftBias({ provider: 'cursor' } as any, 0.58), 0.58);
  });

  it('expires after UNTIL date', () => {
    process.env.PAMC_PREFERRED_PROVIDER = 'codex';
    process.env.PAMC_PREFERRED_PROVIDER_UNTIL = '2020-01-01';
    assert.equal(applyOptionalProviderSoftBias({ provider: 'codex' } as any, 0.58), 0.58);
  });

  it('brain tasks soft-prefer cursor; code tasks soft-prefer codex', () => {
    process.env.PAMC_BRAIN_PROVIDER = 'cursor';
    process.env.PAMC_CODE_PROVIDER = 'codex';
    process.env.PAMC_PREFERRED_PROVIDER_SOFT_BOOST = '0.08';

    const brainCursor = applyOptionalProviderSoftBias({ provider: 'cursor' } as any, 0.58, 'PLAN_ARCH');
    const brainCodex = applyOptionalProviderSoftBias({ provider: 'codex' } as any, 0.58, 'PLAN_ARCH');
    assert.ok(brainCursor > 0.58);
    assert.equal(brainCodex, 0.58);

    const codeCodex = applyOptionalProviderSoftBias({ provider: 'codex' } as any, 0.58, 'CODE_EDIT');
    const codeCursor = applyOptionalProviderSoftBias({ provider: 'cursor' } as any, 0.58, 'CODE_EDIT');
    assert.ok(codeCodex > 0.58);
    assert.equal(codeCursor, 0.58);
  });
});
