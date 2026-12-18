import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCursorDuoConfigured,
  resolveCursorApiKey,
  slotForAgentId,
  defaultExecutionModeFromEnv
} from '../../src/adapters/cursor-keys.js';

describe('cursor duo keys', () => {
  const prev: Record<string, string | undefined> = {};
  const keys = [
    'CURSOR_API_KEY',
    'CURSOR_API_KEY_A',
    'CURSOR_API_KEY_B',
    'CURSOR_API_KEY_1',
    'CURSOR_API_KEY_2',
    'PAMC_DEFAULT_EXECUTION_MODE'
  ];

  before(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
  });

  after(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it('maps agent ids to slots', () => {
    assert.equal(slotForAgentId('agent-cursor-1'), 'A');
    assert.equal(slotForAgentId('agent-cursor-2'), 'B');
    assert.equal(slotForAgentId('agent-cursor'), 'LEGACY');
  });

  it('detects duo when A+B present', () => {
    process.env.CURSOR_API_KEY_A = 'aaa';
    process.env.CURSOR_API_KEY_B = 'bbb';
    assert.equal(isCursorDuoConfigured(), true);
    assert.equal(defaultExecutionModeFromEnv(), 'CURSOR_DUO');
    assert.equal(resolveCursorApiKey('agent-cursor-1').apiKey, 'aaa');
    assert.equal(resolveCursorApiKey('agent-cursor-1').label, 'Grok Build 1');
    assert.equal(resolveCursorApiKey('agent-cursor-2').apiKey, 'bbb');
    assert.equal(resolveCursorApiKey('agent-cursor-2').label, 'Grok Build 2');
    delete process.env.CURSOR_API_KEY_A;
    delete process.env.CURSOR_API_KEY_B;
  });

  it('legacy falls back to single CURSOR_API_KEY', () => {
    process.env.CURSOR_API_KEY = 'legacy';
    assert.equal(isCursorDuoConfigured(), false);
    assert.equal(resolveCursorApiKey('agent-cursor').apiKey, 'legacy');
    assert.equal(resolveCursorApiKey('agent-cursor').label, 'Grok Build');
    delete process.env.CURSOR_API_KEY;
  });
});
