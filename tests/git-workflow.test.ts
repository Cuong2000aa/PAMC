/**
 * PAMC Git Workflow & Delivery Verification Test Suite
 * Tests repository operations, branch switching, commit history, pre-push safety gates,
 * and PR/MR creation handling without mock URLs (Phase 3).
 */

import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { GitManager } from '../src/git/git-manager.js';

describe('PAMC Git Workflow & Pre-Push Safety Verification Suite', () => {
  const testRepoDir = path.resolve('data', 'test-git-workflow');
  const gitManager = new GitManager();

  before(async () => {
    if (fs.existsSync(testRepoDir)) {
      fs.rmSync(testRepoDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testRepoDir, { recursive: true });

    // Initialize temporary Git repository
    await gitManager.runGit(testRepoDir, ['init', '-b', 'main']);
    await gitManager.runGit(testRepoDir, ['config', 'user.name', 'PAMC Test']);
    await gitManager.runGit(testRepoDir, ['config', 'user.email', 'test@pamc.local']);

    // Create initial commit
    fs.writeFileSync(path.join(testRepoDir, 'README.md'), '# PAMC Test Repo\n');
    await gitManager.createCommit(testRepoDir, 'Initial commit');
  });

  after(() => {
    if (fs.existsSync(testRepoDir)) {
      fs.rmSync(testRepoDir, { recursive: true, force: true });
    }
  });

  test('Git status and clean workspace assertion detect untracked and modified files', async () => {
    const initialStatus = await gitManager.getStatus(testRepoDir);
    assert.equal(initialStatus.isClean, true);
    assert.equal(initialStatus.branch, 'main');

    // Create uncommitted file
    const dirtyFile = path.join(testRepoDir, 'dirty.txt');
    fs.writeFileSync(dirtyFile, 'dirty content');

    const dirtyStatus = await gitManager.getStatus(testRepoDir);
    assert.equal(dirtyStatus.isClean, false);
    assert.ok(dirtyStatus.untrackedFiles.includes('dirty.txt'));

    // Assert clean workspace throws
    await assert.rejects(
      async () => {
        await gitManager.assertCleanWorkspace(testRepoDir);
      },
      /Workspace is dirty/
    );

    // Clean up
    fs.unlinkSync(dirtyFile);
    await gitManager.assertCleanWorkspace(testRepoDir);
  });

  test('Branch creation, commit, and commit history retrieval', async () => {
    // Create new working branch
    await gitManager.createBranch(testRepoDir, 'feature/auth-flow', 'main');
    const branchStatus = await gitManager.getStatus(testRepoDir);
    assert.equal(branchStatus.branch, 'feature/auth-flow');

    // Create file and commit
    fs.writeFileSync(path.join(testRepoDir, 'auth.ts'), 'export const auth = true;\n');
    const commitSha = await gitManager.createCommit(testRepoDir, 'feat: implement auth flow');
    assert.ok(commitSha.length >= 7);

    // Retrieve commit history
    const history = await gitManager.getCommitHistory(testRepoDir, 5);
    assert.ok(history.length >= 2);
    assert.equal(history[0].message, 'feat: implement auth flow');

    // Switch back to main
    await gitManager.switchBranch(testRepoDir, 'main');
    const mainStatus = await gitManager.getStatus(testRepoDir);
    assert.equal(mainStatus.branch, 'main');
  });

  test('Pre-push safety check strictly blocks protected branches, conflicts, and secrets', async () => {
    // 1. Direct push to protected branch 'main' must be blocked
    const protectedCheck = await gitManager.prePushSafetyCheck(testRepoDir, 'main');
    assert.equal(protectedCheck.passed, false);
    assert.ok(protectedCheck.reasons.some((r) => r.includes('protected branch "main" is strictly forbidden')));

    // 2. Feature branch with secret in diff must be blocked
    await gitManager.switchBranch(testRepoDir, 'feature/auth-flow');
    fs.writeFileSync(path.join(testRepoDir, 'secret.env'), 'API_KEY=sk-abcdef123456789012345678901234567890\n');
    await gitManager.runGit(testRepoDir, ['add', 'secret.env']);

    const secretCheck = await gitManager.prePushSafetyCheck(testRepoDir, 'feature/auth-flow');
    assert.equal(secretCheck.passed, false);
    assert.ok(secretCheck.reasons.some((r) => r.includes('secret or credential detected in diff')));

    // Clean up secret
    fs.unlinkSync(path.join(testRepoDir, 'secret.env'));
    await gitManager.runGit(testRepoDir, ['reset', 'HEAD']);
  });

  test('Pull Request creation fails with actionable error when remote origin is missing', async () => {
    // Repo has no remote configured
    const prResult = await gitManager.createPullRequest({
      repoPath: testRepoDir,
      title: 'Add Auth Flow',
      body: 'PR body description',
      head: 'feature/auth-flow',
      base: 'main',
      provider: 'github'
    });

    assert.equal(prResult.success, false);
    assert.ok(prResult.error?.includes('Repository has no remote "origin" configured'));
    assert.equal(prResult.prUrl, undefined);
  });

  test('GitLab Merge Request creation truthfully reports BLOCKED when glab/token missing', async () => {
    // Attempt GitLab MR on host where glab CLI is missing and no token configured
    const prevToken = process.env.GITLAB_TOKEN;
    delete process.env.GITLAB_TOKEN;

    const mrResult = await gitManager.createPullRequest({
      repoPath: testRepoDir,
      title: 'Add Auth Flow',
      body: 'MR body description',
      head: 'feature/auth-flow',
      base: 'main',
      provider: 'gitlab'
    });

    if (prevToken) process.env.GITLAB_TOKEN = prevToken;

    assert.equal(mrResult.success, false);
    assert.ok(mrResult.error?.includes('GitLab delivery blocked'));
    assert.equal(mrResult.prUrl, undefined);
  });
});
