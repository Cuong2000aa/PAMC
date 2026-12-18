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
  memoryContentHash,
  memoryPatchFromHeuristicText,
  memoryPatchFromPamcBlock,
  shareAgentInsightsIntoMemory
} from '../../src/memory/project-memory.js';

describe('Unit Test: Project Memory (Cursor → PAMC → Anti)', () => {
  const repoDir = path.join(
    process.env.TMPDIR || '/tmp',
    'pamc-test-unit-project-memory-repo'
  );

  before(() => {
    if (fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
    // Avoid creating `.cursor/` — some environments block that path name.
    fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'pubspec.yaml'),
      'name: mem_app\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\nflutter:\n  uses-material-design: true\n'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      'MANDATORY: Analysis then Planning then Approval.\n'
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'ARCHITECTURE.md'),
      '# Arch\nGetX app layers.\n'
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

  it('shareAgentInsights merges pamc-memory block from any agent', async () => {
    const baseline = await harvestProjectMemoryBaseline(repoDir);
    const block = memoryPatchFromPamcBlock(
      {
        architectureNotes:
          'Checkout uses Payoo SDK; log events via payoo_firebase_log.dart only.',
        gotchas: ['Never enable Alice on PRODUCT builds'],
        doNotTouch: ['.gitignore for E2E local only'],
        keyFiles: [{ path: 'lib/helper/firebase/payoo_firebase_log.dart', why: 'Payoo analytics' }]
      },
      'agent-codex'
    );
    assert.ok(block);
    const share = shareAgentInsightsIntoMemory({
      current: baseline,
      repoPath: repoDir,
      agentText: 'ignored when block present',
      agentId: 'agent-codex',
      pamcBlock: {
        architectureNotes: block!.architectureNotes,
        gotchas: block!.gotchas,
        doNotTouch: block!.doNotTouch,
        keyFiles: block!.keyFiles
      }
    });
    assert.equal(share.shared, true);
    assert.equal(share.source, 'pamc-memory');
    assert.ok(share.memory.gotchas.includes('Never enable Alice on PRODUCT builds'));
    assert.ok(share.memory.architectureNotes.includes('Payoo'));
    assert.ok(share.versionAfter > share.versionBefore);
  });

  it('heuristic share only picks Gotchas / Do not touch sections', () => {
    const text = [
      'Here is the plan for GA4.',
      '',
      '## Gotchas',
      '- Alice / flutter_alice only when BuildType.TEST',
      '- Select Cart badge uses sellable lines not total_quantity',
      '',
      '## Do not touch',
      '- ios/ci_scripts must stay untouched for E2E',
      '',
      '## Key files',
      '- `lib/ui/screen/cart/SELECT_CART.md` — cart rules doc'
    ].join('\n');
    const patch = memoryPatchFromHeuristicText(text, 'agent-cursor');
    assert.ok(patch);
    assert.ok(patch!.gotchas?.some((g) => /Alice/.test(g)));
    assert.ok(patch!.doNotTouch?.some((g) => /ci_scripts/.test(g)));
    assert.ok(patch!.keyFiles?.some((f) => f.path.includes('SELECT_CART')));

    const casual = memoryPatchFromHeuristicText('Looks good, ship it tomorrow.', 'agent-cursor');
    assert.equal(casual, null);
  });
});
