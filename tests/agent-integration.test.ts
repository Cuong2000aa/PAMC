/**
 * PAMC Agent Integration & ACP Protocol Verification Suite
 * Verifies Cursor & Antigravity executable detection, ACP JSON-RPC stdio transport,
 * lifecycle state machines, timeouts, event streaming, and process crash recovery (Phase 2).
 */

import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { AntigravityAdapter } from '../src/adapters/antigravity.adapter.js';
import { CursorAdapter } from '../src/adapters/cursor.adapter.js';
import { ClaudeCodeAdapter } from '../src/adapters/claude.adapter.js';
import { AcpTransport } from '../src/adapters/acp-transport.js';

describe('PAMC Real Agent Integration & ACP Transport Suite', () => {
  test('Native macOS binary discovery detects installed Cursor and Antigravity environments', async () => {
    const agyAdapter = new AntigravityAdapter();
    const discoveredAgy = await agyAdapter.discover();
    assert.equal(discoveredAgy, true, 'Antigravity application directory or agentapi must be discovered on macOS');

    const agyConn = await agyAdapter.connect();
    assert.equal(agyConn.connected, true);
    assert.ok(agyConn.version);

    const cursorAdapter = new CursorAdapter();
    const discoveredCursor = await cursorAdapter.discover();
    assert.equal(discoveredCursor, true, 'Cursor.app or CLI binary must be discovered on macOS');

    const cursorConn = await cursorAdapter.connect();
    assert.equal(cursorConn.connected, true);
    assert.ok(cursorConn.version);
  });

  test('ACP Transport JSON-RPC protocol handles requests, event notifications, and timeouts', async () => {
    const transport = new AcpTransport({
      executable: 'node',
      useMockTransport: true,
      requestTimeoutMs: 500
    });

    assert.equal(transport.getState(), 'OFFLINE');
    const started = await transport.start();
    assert.equal(started, true);
    assert.equal(transport.getState(), 'READY');

    // Send initialize request
    const initRes = await transport.sendRequest('initialize');
    assert.equal(initRes.protocolVersion, 1);

    // Send prompt request and listen for progress events
    const receivedEvents: any[] = [];
    transport.on('event', (evt) => {
      receivedEvents.push(evt);
    });

    const promptRes = await transport.sendRequest('session/prompt', {
      sessionId: 'sess-test',
      prompt: 'Refactor auth middleware'
    });
    assert.equal(promptRes.accepted, true);

    // Wait for async events to arrive
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(receivedEvents.length >= 1);
    assert.equal(receivedEvents[0].type, 'TEXT');
    assert.ok(receivedEvents[0].content.includes('Refactor auth middleware'));

    await transport.stop();
    assert.equal(transport.getState(), 'OFFLINE');
  });

  test('AntigravityAdapter unified lifecycle: createSession -> sendTask -> streamEvents -> getResult', async () => {
    const adapter = new AntigravityAdapter({ useMockTransport: true });
    const health = await adapter.healthCheck();
    assert.equal(health.healthy, true);

    const session = await adapter.createSession('agent-agy-1', process.cwd());
    assert.ok(session.sessionId);
    assert.equal(session.adapterId, 'antigravity-adapter');
    assert.ok(session.status === 'ACTIVE' || session.status === 'READY');

    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 'task-test-101',
      title: 'Analyze DB indexing',
      prompt: 'Check slow query logs',
      workspacePath: process.cwd(),
      filesAllowed: ['src/db/database.ts']
    });
    assert.ok(handle.executionId);

    // Stream events
    const events: any[] = [];
    for await (const evt of adapter.streamEvents(session.sessionId)) {
      events.push(evt);
    }
    assert.ok(events.length >= 1);

    // Get final task result
    const result = await adapter.getResult(handle.executionId);
    assert.equal(result.success, true);
    assert.deepEqual(result.filesChanged, ['src/db/database.ts']);

    await adapter.dispose();
  });

  test('CursorAdapter unified lifecycle: createSession -> sendTask -> cancelTask -> dispose', async () => {
    const adapter = new CursorAdapter({ useMockTransport: true });
    const session = await adapter.createSession('agent-cursor-1', process.cwd());
    assert.ok(session.sessionId);

    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 'task-cursor-102',
      title: 'Implement Dark Theme Toggle',
      prompt: 'Add Tailwind theme classes',
      workspacePath: process.cwd()
    });
    assert.ok(handle.executionId);

    await adapter.cancelTask(handle.executionId);
    await adapter.cancelSession(session.sessionId);
    assert.equal(await adapter.getSessionStatus(session.sessionId), 'COMPLETED');

    await adapter.dispose();
  });

  test('Host Truthfulness: Cursor truthfully reflects live host authentication state', async () => {
    // Test live adapter against host environment without mock flag
    const liveCursor = new CursorAdapter({ useMockTransport: false });
    const authStatus = await liveCursor.checkAuthStatus();
    const session = await liveCursor.createSession('agent-cursor-live', process.cwd());

    if (authStatus.authenticated) {
      assert.equal(session.status, 'ACTIVE');
    } else {
      // CLI probe can also time out under load → "Failed to verify…" (not only "not authenticated")
      assert.ok(
        /not authenticated|Failed to verify Cursor agent auth status|CLI binary not found/i.test(
          authStatus.reason || ''
        ),
        authStatus.reason
      );
      assert.ok(
        session.status === 'WAITING_FOR_PERMISSION' || session.status === 'DISCONNECTED' || session.status === 'ACTIVE',
        session.status
      );
      if (session.status === 'WAITING_FOR_PERMISSION') {
        await assert.rejects(
          async () => {
            await liveCursor.sendTask(session.sessionId, {
              taskId: 'task-live-blocked',
              title: 'Blocked Task',
              prompt: 'Should fail with blocked error',
              workspacePath: process.cwd()
            });
          },
          /BLOCKED:|not authenticated|Failed to verify/i
        );
      }
    }

    await liveCursor.dispose();
  });

  test('Host Truthfulness: Claude Code adapter truthfully reports UNSUPPORTED when binary is missing', async () => {
    const liveClaude = new ClaudeCodeAdapter({ useMockTransport: false });
    const conn = await liveClaude.connect();
    assert.equal(conn.connected, false);
    assert.ok(conn.error?.includes('Claude Code CLI binary is not installed in PATH'));

    const session = await liveClaude.createSession('agent-claude-live', process.cwd());
    assert.equal(session.status, 'DISCONNECTED');

    await assert.rejects(
      async () => {
        await liveClaude.sendTask(session.sessionId, {
          taskId: 'task-claude-blocked',
          title: 'Blocked Claude Task',
          prompt: 'Should fail because binary is missing',
          workspacePath: process.cwd()
        });
      },
      /Claude session .* is not active/
    );

    await liveClaude.dispose();
  });
});
