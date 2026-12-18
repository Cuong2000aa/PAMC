/**
 * Unit tests for Mission Packet (slug folder, attachments import, NOTES.md, DONE.md)
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendTaskDoneLog,
  formatPacketPromptBlock,
  formatPlanHandoffPromptBlock,
  listMissionPacketFiles,
  PLAN_HANDOFF_FILENAME,
  readMissionPacketFile,
  resolveMissionPacketDir,
  saveMissionAttachments,
  slugifyMissionTitle,
  writePlanHandoffPack
} from '../../src/missions/mission-packet.js';

describe('Unit Test: Mission Packet', () => {
  it('slugifies Vietnamese mission titles cleanly', () => {
    assert.equal(slugifyMissionTitle('Địa chỉ 2 cấp'), 'dia-chi-2-cap');
    assert.equal(slugifyMissionTitle('  [Phase 1] Checkout & Payment! '), 'phase-1-checkout-payment');
  });

  it('saves attachments + NOTES.md and appends DONE.md inside docs/missions/<slug>/', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-packet-'));
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true });
    const mission = { id: 'm-1', title: 'Địa chỉ 2 cấp', context: {} };
    const { relativeDir, absoluteDir } = resolveMissionPacketDir(mission, tmp);
    assert.equal(relativeDir, 'docs/missions/dia-chi-2-cap');

    const res = saveMissionAttachments({
      absoluteDir,
      files: [
        {
          name: 'BRD.md',
          contentBase64: Buffer.from('# BRD Dia chi 2 cap\n- Ward + Province', 'utf8').toString('base64')
        },
        {
          name: 'screen 1.png',
          contentBase64: 'data:image/png;base64,' + Buffer.from([137, 80, 78, 71]).toString('base64')
        }
      ],
      noteText: 'Ưu tiên map tỉnh/phường mới',
      figmaLinks: ['https://figma.com/file/abc']
    });

    assert.deepEqual(res.savedFiles, ['BRD.md', 'screen-1.png']);
    assert.equal(res.notesUpdated, true);
    assert.ok(fs.existsSync(path.join(absoluteDir, 'BRD.md')));
    assert.ok(fs.existsSync(path.join(absoluteDir, 'screen-1.png')));
    assert.match(fs.readFileSync(path.join(absoluteDir, 'NOTES.md'), 'utf8'), /figma\.com\/file\/abc/);

    appendTaskDoneLog({
      absoluteDir,
      missionTitle: mission.title,
      task: { id: 't-1', title: 'Implement 2-level address', requiredRole: 'MOBILE_DEV' },
      agentId: 'agent-cursor',
      filesModified: ['lib/address.dart'],
      summary: 'Implemented 2-level address picker'
    });

    const doneContent = fs.readFileSync(path.join(absoluteDir, 'DONE.md'), 'utf8');
    assert.match(doneContent, /Implement 2-level address/);
    assert.match(doneContent, /lib\/address\.dart/);

    const listed = listMissionPacketFiles(absoluteDir, relativeDir);
    assert.equal(listed.length, 4);
    assert.ok(readMissionPacketFile(absoluteDir, 'BRD.md'));
    assert.equal(readMissionPacketFile(absoluteDir, '../etc/passwd'), null);

    const promptBlock = formatPacketPromptBlock(mission, tmp);
    assert.match(promptBlock, /docs\/missions\/dia-chi-2-cap\/BRD\.md/);

    const exclude = fs.readFileSync(path.join(tmp, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /docs\/missions\//);
    assert.equal(fs.existsSync(path.join(tmp, '.gitignore')), false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('writes PLAN.md handoff and injects it for Code (skips Plan phase)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-plan-handoff-'));
    const mission = { id: 'm-duo', title: 'Cursor Duo Sample', context: {} };
    const { absoluteDir, relativeDir } = resolveMissionPacketDir(mission, tmp);

    const written = writePlanHandoffPack({
      absoluteDir,
      missionTitle: mission.title,
      task: { id: 't-plan', title: 'Phase 1 Architecture', requiredRole: 'ARCHITECT' },
      agentId: 'agent-cursor-1',
      planText: '## Decision\nUse shared PLAN.md for Cursor 2 Code.\n\n### Steps\n1. Write pack\n2. Inject prompt',
      filesAllowlist: ['src/missions/mission-packet.ts']
    });

    assert.equal(written.relativeName, PLAN_HANDOFF_FILENAME);
    assert.ok(fs.existsSync(path.join(absoluteDir, PLAN_HANDOFF_FILENAME)));
    const onDisk = fs.readFileSync(path.join(absoluteDir, PLAN_HANDOFF_FILENAME), 'utf8');
    assert.match(onDisk, /CANONICAL|canonical|Cursor Duo/i);
    assert.match(onDisk, /Use shared PLAN\.md/);
    assert.match(onDisk, /mission-packet\.ts/);

    const forCode = formatPlanHandoffPromptBlock(mission, tmp);
    assert.match(forCode, /CANONICAL PLAN HANDOFF/);
    assert.match(forCode, new RegExp(`${relativeDir}/${PLAN_HANDOFF_FILENAME}`));
    assert.match(forCode, /Use shared PLAN\.md/);

    const forPlan = formatPlanHandoffPromptBlock(mission, tmp, { skip: true });
    assert.equal(forPlan, '');

    const truncated = formatPlanHandoffPromptBlock(mission, tmp, { maxChars: 80 });
    assert.match(truncated, /truncated/i);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
