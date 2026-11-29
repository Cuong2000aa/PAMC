/**
 * Adapter lifecycle unit tests — Antigravity poll + Cursor terminal status + metadata parser
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AntigravityAdapter,
  extractLatestAssistantReply,
  inspectConversationDatabase,
  interpretConversationMetadata
} from '../../src/adapters/antigravity.adapter.js';
import {
  formatProjectConversationTitle,
  projectFolderName,
  resolveWorkspaceConversation,
  toWorkspaceUri
} from '../../src/adapters/antigravity-projects.js';
import { CursorAdapter } from '../../src/adapters/cursor.adapter.js';
import { GitManager } from '../../src/git/git-manager.js';
import { technicalPlanner } from '../../src/planning/planner.js';
import type { Mission } from '../../src/core/types.js';

describe('Unit Test: Adapter lifecycle & git scoped commit', () => {
  let testEnvDir = '';
  let prevMapPath: string | undefined;
  let prevSummariesPath: string | undefined;

  beforeEach(() => {
    testEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-env-'));
    prevMapPath = process.env.PAMC_ANTI_PROJECT_MAP_PATH;
    prevSummariesPath = process.env.PAMC_ANTI_SUMMARIES_DB_PATH;
    process.env.PAMC_ANTI_PROJECT_MAP_PATH = path.join(testEnvDir, 'project-map.json');
    process.env.PAMC_ANTI_SUMMARIES_DB_PATH = path.join(testEnvDir, 'missing-summaries.db');
  });

  afterEach(() => {
    if (prevMapPath === undefined) delete process.env.PAMC_ANTI_PROJECT_MAP_PATH;
    else process.env.PAMC_ANTI_PROJECT_MAP_PATH = prevMapPath;
    if (prevSummariesPath === undefined) delete process.env.PAMC_ANTI_SUMMARIES_DB_PATH;
    else process.env.PAMC_ANTI_SUMMARIES_DB_PATH = prevSummariesPath;
    fs.rmSync(testEnvDir, { recursive: true, force: true });
  });

  it('interpretConversationMetadata maps terminal states', () => {
    assert.equal(interpretConversationMetadata(JSON.stringify({ status: 'completed' })).state, 'COMPLETED');
    assert.equal(interpretConversationMetadata(JSON.stringify({ status: 'failed' })).state, 'FAILED');
    assert.equal(interpretConversationMetadata(JSON.stringify({ status: 'running' })).state, 'RUNNING');
  });

  it('formats Antigravity titles with workspace folder prefix (OMS-style)', () => {
    assert.equal(projectFolderName('/Users/it/Documents/Mobile_ACFC'), 'Mobile_ACFC');
    assert.equal(toWorkspaceUri('/tmp/foo'), 'file:///tmp/foo');
    assert.equal(
      formatProjectConversationTitle('/Users/it/Documents/OMS', 'Reviewing Source Code'),
      '[OMS] Reviewing Source Code'
    );
  });

  it('Antigravity reuses mission conversation via send-message (no new-conversation)', async () => {
    process.env.PAMC_ANTI_POLL_MS = '50';
    const calls: string[] = [];
    const adapter = new AntigravityAdapter({
      useMockTransport: false,
      cliRunner: async (_bin, args) => {
        calls.push(args[0]);
        if (args[0] === 'send-message') return { stdout: '{}', stderr: '' };
        if (args[0] === 'get-conversation-metadata') {
          return { stdout: JSON.stringify({ status: 'completed' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });
    (adapter as any).binaryPath = '/fake/agentapi';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-reuse-'));
    const session = await adapter.createSession('agent-antigravity', tmp);
    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 't-reuse',
      title: 'Continue review',
      prompt: 'keep going',
      workspacePath: tmp,
      context: { antigravityConversationId: 'conv-reuse-1' }
    });
    assert.equal(handle.status, 'COMPLETED');
    assert.ok(!calls.includes('new-conversation'));
    assert.ok(calls.includes('send-message'));
    const result = await adapter.getResult(handle.executionId);
    assert.match(result.output || '', /PAMC_ANTI_CONVERSATION_ID=conv-reuse-1/);
    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('inspectConversationDatabase returns UNKNOWN for missing conversation id', () => {
    const r = inspectConversationDatabase('00000000-0000-0000-0000-000000000000');
    assert.equal(r.state, 'UNKNOWN');
    assert.equal(r.stepCount, 0);
  });

  it('Antigravity does not succeed on new-conversation alone; waits for metadata COMPLETED', async () => {
    process.env.PAMC_ANTI_POLL_MS = '50';
    let calls: string[] = [];
    const adapter = new AntigravityAdapter({
      useMockTransport: false,
      cliRunner: async (_bin, args) => {
        const cmd = args[0];
        calls.push(cmd);
        if (cmd === 'new-conversation') {
          return {
            stdout: JSON.stringify({ conversationId: 'conv-test-1' }),
            stderr: ''
          };
        }
        if (cmd === 'send-message') {
          return { stdout: '{}', stderr: '' };
        }
        if (cmd === 'get-conversation-metadata') {
          // First poll running, second completed
          const polls = calls.filter((c) => c === 'get-conversation-metadata').length;
          if (polls < 2) {
            return { stdout: JSON.stringify({ status: 'running' }), stderr: '' };
          }
          return { stdout: JSON.stringify({ status: 'completed' }), stderr: '' };
        }
        if (cmd === '--help') return { stdout: 'Usage: agentapi', stderr: '' };
        return { stdout: '', stderr: '' };
      }
    });
    // Force binary path
    (adapter as any).binaryPath = '/fake/agentapi';

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-life-'));
    const session = await adapter.createSession('agent-antigravity', tmp);
    // createSession may start mock transport because binary is fake path - force useMockTransport false still
    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 't1',
      title: 'Plan architecture',
      prompt: 'Design the module boundaries',
      workspacePath: tmp
    });

    assert.equal(handle.status, 'COMPLETED');
    assert.ok(calls.includes('new-conversation'));
    assert.ok(calls.includes('send-message'));
    assert.ok(calls.includes('get-conversation-metadata'));
    assert.ok(calls.filter((c) => c === 'get-conversation-metadata').length >= 2);
    const result = await adapter.getResult(handle.executionId);
    assert.equal(result.success, true);
    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Antigravity returns FAILED when metadata reports failure (never success at create)', async () => {
    process.env.PAMC_ANTI_POLL_MS = '50';
    const adapter = new AntigravityAdapter({
      useMockTransport: false,
      cliRunner: async (_bin, args) => {
        const cmd = args[0];
        if (cmd === 'new-conversation') {
          return { stdout: JSON.stringify({ conversationId: 'conv-fail' }), stderr: '' };
        }
        if (cmd === 'send-message') return { stdout: '{}', stderr: '' };
        if (cmd === 'get-conversation-metadata') {
          return { stdout: JSON.stringify({ status: 'failed', error: 'boom' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });
    (adapter as any).binaryPath = '/fake/agentapi';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fail-'));
    const session = await adapter.createSession('agent-antigravity', tmp);
    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 't2',
      title: 'Fail task',
      prompt: 'x',
      workspacePath: tmp
    });
    assert.equal(handle.status, 'FAILED');
    const result = await adapter.getResult(handle.executionId);
    assert.equal(result.success, false);
    assert.match(result.output || '', /PAMC_ANTI_CONVERSATION_ID=conv-fail/);
    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Antigravity reuses 1 conversation per workspacePath across tasks without context id', async () => {
    process.env.PAMC_ANTI_POLL_MS = '30';
    const cliArgs: string[][] = [];
    let newCount = 0;
    const adapter = new AntigravityAdapter({
      useMockTransport: false,
      cliRunner: async (_bin, args) => {
        cliArgs.push(args);
        if (args[0] === 'new-conversation') {
          newCount += 1;
          return { stdout: JSON.stringify({ conversationId: `conv-ws-${newCount}` }), stderr: '' };
        }
        if (args[0] === 'send-message') return { stdout: '{}', stderr: '' };
        if (args[0] === 'get-conversation-metadata') {
          return { stdout: JSON.stringify({ status: 'completed' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });
    (adapter as any).binaryPath = '/fake/agentapi';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-reuse-'));
    const s1 = await adapter.createSession('agent-antigravity', tmp);
    const h1 = await adapter.sendTask(s1.sessionId, {
      taskId: 't-1',
      title: 'Task 1',
      prompt: 'first',
      workspacePath: tmp
    });
    assert.equal(h1.status, 'COMPLETED');

    const s2 = await adapter.createSession('agent-antigravity', tmp);
    const h2 = await adapter.sendTask(s2.sessionId, {
      taskId: 't-2',
      title: 'Task 2',
      prompt: 'second',
      workspacePath: tmp
    });
    assert.equal(h2.status, 'COMPLETED');
    assert.equal(newCount, 1);

    const sendCalls = cliArgs.filter((a) => a[0] === 'send-message');
    assert.equal(sendCalls.length, 2);
    assert.equal(sendCalls[1][1], 'conv-ws-1');
    assert.ok(!sendCalls[1].includes('--title'), 'reuse send-message must not overwrite conversation title');

    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Antigravity serializes concurrent sendTask calls on same workspacePath to 1 conversation', async () => {
    process.env.PAMC_ANTI_POLL_MS = '30';
    let newCount = 0;
    const adapter = new AntigravityAdapter({
      useMockTransport: false,
      cliRunner: async (_bin, args) => {
        if (args[0] === 'new-conversation') {
          newCount += 1;
          await new Promise((r) => setTimeout(r, 40));
          return { stdout: JSON.stringify({ conversationId: `conv-conc-${newCount}` }), stderr: '' };
        }
        if (args[0] === 'send-message') return { stdout: '{}', stderr: '' };
        if (args[0] === 'get-conversation-metadata') {
          return { stdout: JSON.stringify({ status: 'completed' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });
    (adapter as any).binaryPath = '/fake/agentapi';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conc-'));
    const s1 = await adapter.createSession('agent-antigravity', tmp);
    const s2 = await adapter.createSession('agent-antigravity', tmp);
    const [h1, h2] = await Promise.all([
      adapter.sendTask(s1.sessionId, { taskId: 'c1', title: 'A', prompt: 'a', workspacePath: tmp }),
      adapter.sendTask(s2.sessionId, { taskId: 'c2', title: 'B', prompt: 'b', workspacePath: tmp })
    ]);
    assert.equal(h1.status, 'COMPLETED');
    assert.equal(h2.status, 'COMPLETED');
    assert.equal(newCount, 1);
    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('resolveWorkspaceConversation auto-upgrades unfoldered id to real Project-folder conversation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-'));
    const dbPath = path.join(testEnvDir, 'summaries.db');
    process.env.PAMC_ANTI_SUMMARIES_DB_PATH = dbPath;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        killed NUMERIC NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        raw_summary BLOB
      );
    `);
    const wsUri = toWorkspaceUri(tmp);
    const realProjId = '11111111-2222-3333-4444-555555555555';
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, project_id, workspace_uris, status, killed, last_modified_time, raw_summary)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    ).run('unfoldered-conv', 'Old Flat Chat', '', '', 'CASCADE_RUN_STATUS_IDLE', '2026-11-26 01:00:00', Buffer.from('Old Flat Chat'));
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, project_id, workspace_uris, status, killed, last_modified_time, raw_summary)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
      'folder-conv',
      'Project Brain Chat',
      realProjId,
      JSON.stringify([wsUri]),
      'CASCADE_RUN_STATUS_IDLE',
      '2026-11-26 02:00:00',
      Buffer.from(`Project Brain Chat ${wsUri} ${realProjId}`)
    );
    db.close();

    const resolved = resolveWorkspaceConversation(tmp, 'unfoldered-conv');
    assert.equal(resolved.conversationId, 'folder-conv');
    assert.equal(resolved.source, 'discovered_folder');
    assert.equal(resolved.inProjectFolder, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('extractLatestAssistantReply returns real PLANNER_RESPONSE after latest USER_INPUT', () => {
    const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'));
    const logsDir = path.join(brainRoot, 'conv-123', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'old question' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old answer' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', content: 'new question' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: '' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Đây là câu trả lời thật!' })
      ].join('\n'),
      'utf8'
    );
    assert.equal(extractLatestAssistantReply('conv-123', brainRoot), 'Đây là câu trả lời thật!');
    assert.equal(extractLatestAssistantReply('conv-123', brainRoot, 4), '');
    assert.equal(extractLatestAssistantReply('conv-123', brainRoot, 1), 'Đây là câu trả lời thật!');
    fs.rmSync(brainRoot, { recursive: true, force: true });
  });

  it('Cursor mock transport returns COMPLETED not RUNNING', async () => {
    const adapter = new CursorAdapter({ useMockTransport: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cur-life-'));
    const session = await adapter.createSession('agent-cursor', tmp);
    const handle = await adapter.sendTask(session.sessionId, {
      taskId: 'c1',
      title: 'Impl',
      prompt: 'edit file',
      workspacePath: tmp
    });
    assert.equal(handle.status, 'COMPLETED');
    await adapter.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('GitManager createScopedCommit throws on empty filesToStage (no git add -A)', async () => {
    const git = new GitManager();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-scope-'));
    await git.runGit(tmp, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'a');
    await assert.rejects(
      () => git.createScopedCommit({ repoPath: tmp, filesToStage: [], message: 'x' }),
      /filesToStage is empty|refused/
    );
    await assert.rejects(
      () => git.createScopedCommit({ repoPath: tmp, message: 'x' }),
      /filesToStage is empty|refused/
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Planner maps Node API / RBAC mission to BACKEND_DEV not FRONTEND_DEV', () => {
    const profile = {
      languages: ['NODEJS', 'TYPESCRIPT'] as any[],
      frameworks: [] as string[],
      manifests: ['package.json'],
      topLevelDirectories: ['src'],
      testCommand: 'npm test',
      lintCommand: 'npm run lint',
      buildCommand: 'npm run build'
    };
    const backendMission = {
      id: 'm1',
      projectId: 'p',
      title: 'Implement Multi-User RBAC Audit Subsystem',
      description: 'Deliver secure RBAC role enforcement and durable audit log persistence for the API server.',
      status: 'DRAFT',
      priority: 'HIGH',
      riskLevel: 'HIGH',
      acceptanceCriteria: [],
      plannedTaskIds: [],
      context: {},
      createdAt: 1,
      updatedAt: 1
    } as Mission;
    assert.equal(technicalPlanner.resolveImplementationRole(profile as any, backendMission), 'BACKEND_DEV');

    const feMission = {
      ...backendMission,
      title: 'Build React dashboard UI',
      description: 'Implement frontend React components and Figma layouts'
    } as Mission;
    const feProfile = { ...profile, languages: ['NODEJS', 'TYPESCRIPT', 'REACT'] };
    assert.equal(technicalPlanner.resolveImplementationRole(feProfile as any, feMission), 'FRONTEND_DEV');
  });
});
