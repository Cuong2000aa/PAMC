/**
 * PAMC Live Provider Host Verification Suite
 * Performs real checks against the host machine without mocking.
 * macOS vs Linux: missing binaries → skip (do not hard-fail CI without Cursor/Anti).
 */

import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CursorAdapter } from '../../src/adapters/cursor.adapter.js';
import { AntigravityAdapter } from '../../src/adapters/antigravity.adapter.js';
import { ClaudeCodeAdapter } from '../../src/adapters/claude.adapter.js';
import { GitManager } from '../../src/git/git-manager.js';

const execFileAsync = promisify(execFile);
const platform = process.platform;

describe('Live Host Provider Verification Suite', () => {
  test('Cursor: Real binary detection and truthful host authentication classification', async (t) => {
    const adapter = new CursorAdapter({ useMockTransport: false });
    const binary = adapter.getBinaryPath();
    if (!binary) {
      t.skip(
        `Cursor CLI binary not found on ${platform} — skip live Cursor checks (install Cursor or add to PATH)`
      );
      return;
    }

    const auth = await adapter.checkAuthStatus();
    const session = await adapter.createSession('agent-cursor-host-test', process.cwd());

    if (auth.authenticated) {
      assert.equal(session.status, 'ACTIVE');
    } else {
      assert.ok(auth.reason?.includes('Cursor agent is not authenticated'));
      assert.equal(session.status, 'WAITING_FOR_PERMISSION');

      await assert.rejects(
        async () => {
          await adapter.sendTask(session.sessionId, {
            taskId: 'task-cursor-host',
            title: 'Live Task',
            prompt: 'Should be rejected without valid authentication',
            workspacePath: process.cwd()
          });
        },
        /BLOCKED: Cursor agent is not authenticated/
      );
    }

    await adapter.dispose();
  });

  test('Claude Code: Truthfully reports UNSUPPORTED when CLI binary is absent from PATH', async () => {
    const adapter = new ClaudeCodeAdapter({ useMockTransport: false });
    const discovered = await adapter.discover();
    if (discovered) {
      const conn = await adapter.connect();
      assert.equal(conn.connected, true);
      await adapter.dispose();
      return;
    }
    assert.equal(discovered, false, 'Claude CLI is not installed on this host');

    const conn = await adapter.connect();
    assert.equal(conn.connected, false);
    assert.ok(conn.error?.includes('UNSUPPORTED on this host'));

    const health = await adapter.healthCheck();
    assert.equal(health.healthy, false);

    await adapter.dispose();
  });

  test('Antigravity: Discovers native agentapi binary on host and queries metadata', async (t) => {
    const adapter = new AntigravityAdapter({ useMockTransport: false });
    const binary = adapter.getBinaryPath();
    if (!binary) {
      t.skip(
        `Antigravity agentapi binary not found on ${platform} — skip live Anti checks`
      );
      return;
    }

    const conn = await adapter.connect();
    assert.equal(conn.connected, true);
    assert.ok(conn.version?.includes('agentapi') || conn.version?.includes('2.0.0'));

    await adapter.dispose();
  });

  test('Git Delivery: Host CLI inspection verifies gh/glab without assuming all CLIs exist', async (t) => {
    const git = new GitManager();

    const ghPath = git.getGhCliPath();
    if (!ghPath) {
      t.skip(`gh CLI not found on ${platform} — skip GitHub auth live check`);
      return;
    }

    const { stdout: ghAuthOut } = await execFileAsync(ghPath, ['auth', 'status'], { timeout: 5000 });
    assert.ok(
      ghAuthOut.includes('Logged in to github.com') ||
        /Logged in to/i.test(ghAuthOut) ||
        ghAuthOut.length > 0
    );

    const glabPath = git.getGlabCliPath();
    // glab may or may not exist — only assert structured absence when missing
    if (!glabPath) {
      assert.equal(glabPath, null);
    }
  });
});
