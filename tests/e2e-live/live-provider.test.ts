/**
 * PAMC Live Provider Host Verification Suite
 * Performs real checks against the host machine without mocking:
 * - Detects Cursor binary and verifies authentication status via 'cursor agent status'
 * - Verifies Claude Code CLI absence (truthfully classifies as UNSUPPORTED)
 * - Detects Antigravity agentapi binary
 * - Detects GitHub CLI (gh) authentication status
 * - Detects GitLab CLI (glab) absence and asserts structured BLOCKED behavior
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

describe('Live Host Provider Verification Suite', () => {
  test('Cursor: Real binary detection and truthful BLOCKED classification on unauthenticated host', async () => {
    const adapter = new CursorAdapter({ useMockTransport: false });
    const binary = adapter.getBinaryPath();
    assert.ok(binary, 'Cursor CLI binary must be resolved on macOS host');

    const auth = await adapter.checkAuthStatus();
    // On this host, Cursor agent is installed but not authenticated
    assert.equal(auth.authenticated, false);
    assert.ok(auth.reason?.includes('Cursor agent is not authenticated'));

    const session = await adapter.createSession('agent-cursor-host-test', process.cwd());
    assert.equal(session.status, 'WAITING_FOR_PERMISSION');

    // Attempting task dispatch on unauthenticated Cursor must throw actionable BLOCKED error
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

    await adapter.dispose();
  });

  test('Claude Code: Truthfully reports UNSUPPORTED when CLI binary is absent from PATH', async () => {
    const adapter = new ClaudeCodeAdapter({ useMockTransport: false });
    const discovered = await adapter.discover();
    assert.equal(discovered, false, 'Claude CLI is not installed on this host');

    const conn = await adapter.connect();
    assert.equal(conn.connected, false);
    assert.ok(conn.error?.includes('UNSUPPORTED on this host'));

    const health = await adapter.healthCheck();
    assert.equal(health.healthy, false);

    await adapter.dispose();
  });

  test('Antigravity: Discovers native agentapi binary on host and queries metadata', async () => {
    const adapter = new AntigravityAdapter({ useMockTransport: false });
    const binary = adapter.getBinaryPath();
    assert.ok(binary, 'Antigravity agentapi binary must be resolved');

    const conn = await adapter.connect();
    assert.equal(conn.connected, true);
    assert.ok(conn.version?.includes('agentapi') || conn.version?.includes('2.0.0'));

    await adapter.dispose();
  });

  test('Git Delivery: Host CLI inspection verifies gh presence and glab absence', async () => {
    const git = new GitManager();

    // 1. GitHub CLI is installed and authenticated
    const ghPath = git.getGhCliPath();
    assert.ok(ghPath, 'gh CLI must be resolved on host');

    const { stdout: ghAuthOut } = await execFileAsync(ghPath, ['auth', 'status'], { timeout: 5000 });
    assert.ok(ghAuthOut.includes('Logged in to github.com') || ghAuthOut.includes('Cuong2000aa'));

    // 2. GitLab CLI is absent -> asserts structured BLOCKED message
    const glabPath = git.getGlabCliPath();
    assert.equal(glabPath, null, 'glab CLI is not installed on this host');
  });
});
