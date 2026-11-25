/**
 * Project Memory — Cursor-warmed shared understanding tests
 */

import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  applyCursorMemoryWarm,
  emptyProjectMemory,
  formatProjectMemoryForPrompt,
  harvestProjectMemoryBaseline,
  isMemoryReadyForPlanning,
  memoryContentHash
} from '../../src/memory/project-memory.js';

describe('Unit Test: Project Memory (Cursor → PAMC → Anti)', () => {
  const repoDir = path.resolve('data', 'test-unit-project-memory-repo');

  before(() => {
    if (fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'pubspec.yaml'),
      'name: mem_app\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\nflutter:\n  uses-material-design: true\n'
    );
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'mandatory-development-workflow.mdc'),
      '---\nalwaysApply: true\n---\nMANDATORY: Analysis then Planning then Approval.\n'
    );
  });

  after(() => {
    if (fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('baseline harvest is ready for planning but marked BASELINE', async () => {
    const mem = await harvestProjectMemoryBaseline(repoDir);
    assert.equal(mem.status, 'BASELINE');
    assert.ok(isMemoryReadyForPlanning(mem));
    assert.ok(mem.stack.includes('FLUTTER') || mem.frameworks.includes('Flutter'));
    assert.ok(mem.moduleMap.some((m) => m.path.startsWith('lib')));
    assert.ok(mem.rulesDigest.length > 0 || mem.rulesFingerprint.length > 0);
  });

  it('Cursor put upgrades to WARMED and appears in Anti prompt pack', async () => {
    const baseline = await harvestProjectMemoryBaseline(repoDir);
    const warmed = applyCursorMemoryWarm(
      baseline,
      {
        architectureNotes:
          'ACFC uses GetX. Address 2-level lives under lib/ui/address. Do not invent DigiRunner modules.',
        gotchas: ['Alice only on BuildType.TEST'],
        doNotTouch: ['ios/ci_scripts'],
        keyFiles: [{ path: 'lib/main_uat.dart', why: 'UAT entry' }],
        glossary: [{ term: 'Select Cart', meaning: 'acfc_select_cart_items' }],
        merge: true,
        updatedBy: 'cursor'
      },
      repoDir
    );

    assert.equal(warmed.status, 'WARMED');
    assert.ok(warmed.architectureNotes.includes('GetX'));
    assert.ok(warmed.gotchas.includes('Alice only on BuildType.TEST'));
    assert.notEqual(memoryContentHash(baseline), memoryContentHash(warmed));

    const prompt = formatProjectMemoryForPrompt(warmed);
    assert.ok(prompt.includes('Project Memory'));
    assert.ok(prompt.includes('GetX'));
    assert.ok(prompt.includes('Alice only on BuildType.TEST'));
    assert.ok(prompt.includes('Select Cart'));
  });

  it('empty memory prompts agents not to invent architecture', () => {
    const prompt = formatProjectMemoryForPrompt(emptyProjectMemory(repoDir));
    assert.ok(prompt.includes('MISSING'));
  });
});
