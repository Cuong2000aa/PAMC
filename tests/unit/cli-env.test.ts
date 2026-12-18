import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCleanCliEnv } from '../../src/adapters/cli-env.js';

describe('buildCleanCliEnv', () => {
  it('strips Cursor sandbox proxy vars', () => {
    const env = buildCleanCliEnv({
      PATH: '/usr/bin',
      ALL_PROXY: 'http://127.0.0.1:52750',
      HTTPS_PROXY: 'http://127.0.0.1:52750',
      CURSOR_AGENT: '1',
      HOME: '/Users/it'
    });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.HOME, '/Users/it');
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.CURSOR_AGENT, undefined);
  });

  it('keeps proxy when PAMC_KEEP_PROXY=1', () => {
    const env = buildCleanCliEnv({
      PAMC_KEEP_PROXY: '1',
      ALL_PROXY: 'http://127.0.0.1:52750'
    });
    assert.equal(env.ALL_PROXY, 'http://127.0.0.1:52750');
  });
});
