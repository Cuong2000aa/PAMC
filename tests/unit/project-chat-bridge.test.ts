import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendMissionRequirementDelta,
  formatProjectChatBridgeBlock,
  isMissionOpenForChatBridge,
  chatSpeaker,
  mergeRequirementIntoDescription
} from '../../src/missions/project-chat-bridge.js';

describe('project-chat-bridge', () => {
  it('treats incomplete missions as bridgeable', () => {
    assert.equal(isMissionOpenForChatBridge('RUNNING'), true);
    assert.equal(isMissionOpenForChatBridge('WAITING_APPROVAL'), true);
    assert.equal(isMissionOpenForChatBridge('COMPLETED'), false);
    assert.equal(isMissionOpenForChatBridge('CANCELLED'), false);
  });

  it('keeps agent identities in conversation history', () => {
    for (const [agentId, speaker] of [['agent-codex','Codex'], ['agent-cursor-1','Grok Build 1'],
      ['agent-cursor-2','Grok Build 2'], ['agent-cursor','Grok Build'], ['custom-id','custom-id']]) {
      assert.equal(chatSpeaker({ sender: 'AGENT', agentId }), speaker);
    }
  });

  it('formats project chat bridge with attachments hint', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-bridge-'));
    const chatDir = path.join(tmp, 'docs', 'missions', 'project-chat');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, 'paste-sheet.png'), 'x');

    const block = formatProjectChatBridgeBlock({
      projectRepoPath: tmp,
      messages: [
        {
          id: '1',
          projectId: 'p',
          sender: 'USER',
          agentId: null,
          content: 'ở phần loyalty icon còn tracking GA4, đọc ảnh',
          filesChanged: ['docs/missions/project-chat/paste-sheet.png'],
          metadata: {},
          createdAt: Date.now()
        },
        {
          id: '2',
          projectId: 'p',
          sender: 'AGENT',
          agentId: 'agent-cursor',
          content: JSON.stringify({
            type: 'result',
            result: 'OK mình hiểu sheet tracking.\n\n```pamc-action\n{"action":"create_mission"}\n```'
          }),
          filesChanged: [],
          metadata: {},
          createdAt: Date.now() + 1
        }
      ]
    });

    assert.match(block, /PROJECT CHAT BRIDGE/);
    assert.match(block, /paste-sheet\.png/);
    assert.match(block, /loyalty icon/);
    assert.match(block, /\[pamc-action omitted\]/);
    assert.doesNotMatch(block, /"type":"result"/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('appends REQUIREMENTS.md and merges description', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-req-'));
    const mission = { id: 'm1', title: 'GA4 tracking', context: {} };
    const written = appendMissionRequirementDelta({
      mission,
      projectRepoPath: tmp,
      text: 'chỉ làm phần tracking source có app thôi',
      source: 'mission-chat'
    });
    assert.match(written.relativePath, /REQUIREMENTS\.md$/);
    assert.ok(fs.existsSync(written.absolutePath));
    const body = fs.readFileSync(written.absolutePath, 'utf8');
    assert.match(body, /tracking source/);

    const desc = mergeRequirementIntoDescription('Base desc', 'chỉ làm app');
    assert.match(desc, /Base desc/);
    assert.match(desc, /chỉ làm app/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
