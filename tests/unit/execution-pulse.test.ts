import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  startPulse,
  touchPulse,
  endPulse,
  getPulse,
  clearPulse
} from '../../src/execution/execution-pulse.js';

describe('Unit Test: Execution pulse', () => {
  it('tracks LIVE → DONE lifecycle', () => {
    clearPulse('task-pulse-1');
    const started = startPulse({
      taskId: 'task-pulse-1',
      executionId: 'exec-1',
      provider: 'cursor',
      pid: process.pid
    });
    assert.equal(started.liveness, 'LIVE');
    assert.equal(started.alive, true);

    touchPulse('task-pulse-1', { chunk: 'hello from agent stdout' });
    const mid = getPulse('task-pulse-1');
    assert.ok(mid);
    assert.match(mid!.lastChunkPreview, /hello from agent/);
    assert.equal(mid!.liveness, 'LIVE');

    endPulse('task-pulse-1', 'DONE', 'exit 0');
    const done = getPulse('task-pulse-1');
    assert.equal(done!.liveness, 'DONE');
    assert.equal(done!.alive, false);
    clearPulse('task-pulse-1');
  });
});
