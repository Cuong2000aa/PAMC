/**
 * PAMC Scope Validation & Workspace Attribution Unit Tests
 * Verifies STRICT_ALLOWLIST enforcement and WorkspaceSnapshotTracker delta calculations.
 */

import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { WorkspaceManager, WorkspaceSnapshotTracker } from '../../src/workspace/workspace-manager.js';
import { WorkspaceLockRepository } from '../../src/db/repositories.js';
import { SQLiteDatabase } from '../../src/db/database.js';

describe('Unit Test: Scope Validation & Workspace Attribution Delta', () => {
  const wsManager = new WorkspaceManager(new WorkspaceLockRepository(new SQLiteDatabase(':memory:')));
  const tracker = new WorkspaceSnapshotTracker();
  const tempDir = path.resolve('data', 'test-unit-scope');

  before(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tempDir, { recursive: true });
  });

  after(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('validateFileScope strictly blocks out-of-scope files under STRICT_ALLOWLIST', () => {
    const allowed = ['src/auth/login.ts', 'src/auth/types.ts', 'docs/'];

    // 1. All modified files are within allowed scope
    const validCheck = wsManager.validateFileScope({
      filesAffected: allowed,
      scopePolicy: 'STRICT_ALLOWLIST',
      modifiedFiles: ['src/auth/login.ts', 'docs/architecture.md']
    });
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.outOfScopeFiles.length, 0);

    // 2. Out-of-scope files present
    const invalidCheck = wsManager.validateFileScope({
      filesAffected: allowed,
      scopePolicy: 'STRICT_ALLOWLIST',
      modifiedFiles: ['src/auth/login.ts', 'src/db/schema.sql', 'package.json']
    });
    assert.equal(invalidCheck.valid, false);
    assert.deepEqual(invalidCheck.outOfScopeFiles, ['src/db/schema.sql', 'package.json']);

    // 3. OPEN_WORKSPACE allows all modifications
    const openCheck = wsManager.validateFileScope({
      filesAffected: allowed,
      scopePolicy: 'OPEN_WORKSPACE',
      modifiedFiles: ['src/db/schema.sql', 'random/file.txt']
    });
    assert.equal(openCheck.valid, true);
    assert.equal(openCheck.outOfScopeFiles.length, 0);
  });

  test('WorkspaceSnapshotTracker captures file hashes and computes exact delta', async () => {
    // 1. Initial workspace state
    fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'version 1');
    fs.writeFileSync(path.join(tempDir, 'file2.txt'), 'to be deleted');
    fs.writeFileSync(path.join(tempDir, 'file3.txt'), 'unchanged');

    const preSnapshot = await tracker.takeSnapshot(tempDir);
    assert.equal(preSnapshot.files.size, 3);

    // 2. Perform file edits
    fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'version 2 (modified)');
    fs.unlinkSync(path.join(tempDir, 'file2.txt'));
    fs.writeFileSync(path.join(tempDir, 'file4.txt'), 'newly created');

    const postSnapshot = await tracker.takeSnapshot(tempDir);
    assert.equal(postSnapshot.files.size, 3);

    // 3. Compute delta
    const delta = tracker.computeDelta(preSnapshot, postSnapshot);
    assert.deepEqual(delta.created, ['file4.txt']);
    assert.deepEqual(delta.modified, ['file1.txt']);
    assert.deepEqual(delta.deleted, ['file2.txt']);
    assert.deepEqual(delta.unmodified, ['file3.txt']);
    assert.equal(delta.isIdentical, false);
  });
});
