import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePamcActionBlock,
  parsePamcMemoryBlock,
  stripPamcProtocolBlocks,
  unwrapAgentVisibleText
} from '../../src/adapters/agent-output.js';

describe('agent-output unwrap', () => {
  it('unwraps Cursor stream-json result envelope', () => {
    const envelope = JSON.stringify({
      type: 'result',
      subtype: 'success',
      result:
        'OK tạo mission.\n\n```pamc-action\n{"action":"create_mission","title":"GA4 tracking","autoRun":false}\n```',
      usage: { inputTokens: 10, outputTokens: 5 }
    });
    const visible = unwrapAgentVisibleText(envelope);
    assert.match(visible, /^OK tạo mission/);
    assert.doesNotMatch(visible, /"type":"result"/);

    const act = parsePamcActionBlock(envelope);
    assert.ok(act);
    assert.equal(act.action, 'create_mission');
    assert.equal(act.title, 'GA4 tracking');
  });

  it('returns plain text unchanged', () => {
    assert.equal(unwrapAgentVisibleText('hello plan'), 'hello plan');
    assert.equal(parsePamcActionBlock('no action here'), null);
  });

  it('parses pamc-memory and strips protocol fences for display', () => {
    const text = [
      'Alice only on TEST.',
      '',
      '```pamc-memory',
      '{"gotchas":["Alice only on BuildType.TEST"],"keyFiles":[{"path":"lib/main_uat.dart","why":"UAT entry"}]}',
      '```'
    ].join('\n');
    const mem = parsePamcMemoryBlock(text);
    assert.ok(mem);
    assert.deepEqual(mem.gotchas, ['Alice only on BuildType.TEST']);
    const cleaned = stripPamcProtocolBlocks(text);
    assert.match(cleaned, /Alice only on TEST/);
    assert.doesNotMatch(cleaned, /pamc-memory/);
  });
});
