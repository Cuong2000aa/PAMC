import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { SQLiteDatabase } from '../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository
} from '../src/db/repositories.js';
import { WorkspaceManager, ConcurrentModificationError } from '../src/workspace/workspace-manager.js';
import { createDefaultAdapterRegistry } from '../src/adapters/registry.js';
import { GitManager } from '../src/git/git-manager.js';

describe('PAMC Execution & Workspace Concurrency Suite', () => {
  test('Multi-IDE Adapter Registry and Adapter capabilities', async () => {
    const registry = createDefaultAdapterRegistry({ useMockTransport: true });
    const adapters = registry.list();

    assert.strictEqual(adapters.length, 4); // cursor, antigravity, claude, codex

    const cursor = registry.getById('cursor-adapter');
    assert.ok(cursor);
    assert.strictEqual(cursor?.provider, 'cursor');
    const cursorCaps = cursor.getCapabilities();
    assert.ok(cursorCaps.includes('MCP_SERVER'));
    assert.ok(cursorCaps.includes('WORKSPACE_ACCESS'));

    const antigravity = registry.getById('antigravity-adapter');
    assert.ok(antigravity);
    assert.strictEqual(antigravity?.provider, 'antigravity');
    const agyCaps = antigravity.getCapabilities();
    assert.ok(agyCaps.includes('ACP_PROTOCOL'));
    assert.ok(agyCaps.includes('SESSION_CONTROL'));

    // Test session lifecycle on Antigravity adapter
    const session = await antigravity.createSession('agent-agy-1', '/tmp/workspace');
    assert.strictEqual(session.status, 'ACTIVE');

    const execution = await antigravity.sendTask(session.sessionId, {
      taskId: 'task-123',
      title: 'Run Analysis',
      prompt: 'Check architecture',
      workspacePath: '/tmp/workspace'
    });
    assert.strictEqual(execution.status, 'COMPLETED');

    const events = [];
    for await (const evt of antigravity.streamEvents(session.sessionId)) {
      events.push(evt);
    }
    assert.ok(events.length > 0);

    await antigravity.cancelSession(session.sessionId);
    const statusAfter = await antigravity.getSessionStatus(session.sessionId);
    assert.strictEqual(statusAfter, 'COMPLETED');
  });

test('WorkspaceManager shared file locking and concurrent collision prevention', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const agentRepo = new AgentRepository(db);
  const lockRepo = new WorkspaceLockRepository(db);
  const wsManager = new WorkspaceManager(lockRepo);

  const project = projectRepo.create({
    name: 'WS Lock Project',
    slug: 'ws-lock',
    description: '',
    repoPath: '/tmp/ws-lock',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const agentA = agentRepo.register({
    id: 'agent-a',
    name: 'Agent A',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    role: 'BACKEND_DEV',
    specializations: ['TYPESCRIPT'],
    capabilities: [],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const agentB = agentRepo.register({
    id: 'agent-b',
    name: 'Agent B',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'FRONTEND_DEV',
    specializations: ['REACT'],
    capabilities: [],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const task1 = taskRepo.create({
    projectId: project.id,
    title: 'Task 1',
    description: '',
    status: 'IN_PROGRESS',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'BACKEND_DEV',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: ['src/db/schema.sql']
  });

  const task2 = taskRepo.create({
    projectId: project.id,
    title: 'Task 2',
    description: '',
    status: 'IN_PROGRESS',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'FRONTEND_DEV',
    requiredSpecialization: 'REACT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: ['src/db/schema.sql']
  });

  const testFile = 'src/db/schema.sql';

  // Agent A acquires exclusive file lock
  const lockA = wsManager.acquireLock(testFile, agentA.id, task1.id, project.id, 10000);
  assert.strictEqual(lockA.agentId, 'agent-a');

  // Agent A can assert file modification safety
  assert.doesNotThrow(() => {
    wsManager.assertFilesCanBeModified([testFile], agentA.id);
  });

  // Agent B attempts to assert modification on same file -> MUST THROW ConcurrentModificationError
  assert.throws(() => {
    wsManager.assertFilesCanBeModified([testFile], agentB.id);
  }, ConcurrentModificationError);

  // Agent B attempts to acquire lock -> MUST THROW ConcurrentModificationError
  assert.throws(() => {
    wsManager.acquireLock(testFile, agentB.id, task2.id, project.id, 10000);
  }, ConcurrentModificationError);

  // Agent A releases lock
  wsManager.releaseLock(testFile, agentA.id);

  // Now Agent B can safely modify and lock
  assert.doesNotThrow(() => {
    wsManager.assertFilesCanBeModified([testFile], agentB.id);
  });

  db.close();
});

test('GitManager diff hashing and pre-push safety verification', async () => {
  const git = new GitManager();

  // 1. Diff Hash determinism
  const diff1 = '--- a/file.ts\n+++ b/file.ts\n@@ -1,3 +1,4 @@\n+const a = 1;\n';
  const diff2 = '--- a/file.ts\n+++ b/file.ts\n@@ -1,3 +1,4 @@\n+const a = 1;\n';
  const hash1 = git.computeDiffHash(diff1);
  const hash2 = git.computeDiffHash(diff2);
  assert.strictEqual(hash1, hash2, 'Diff hashes must be deterministic');

  // 2. Pre-push check blocks direct push to protected branch 'main'
  const currentRepo = process.cwd();
  const mainCheck = await git.prePushSafetyCheck(currentRepo, 'main');
  assert.strictEqual(mainCheck.passed, false);
  assert.ok(mainCheck.reasons.some((r) => r.includes('protected branch')));

  // 3. Pre-push check on feature branch passes
  const featureCheck = await git.prePushSafetyCheck(currentRepo, 'feature/new-agent');
  assert.strictEqual(featureCheck.passed, true);
});

test('WorkspaceSnapshotTracker cryptographic attribution delta calculation', async () => {
  const wsManager = new WorkspaceManager(new WorkspaceLockRepository(new SQLiteDatabase(':memory:')));
  const tempDir = path.resolve('data', 'test-snapshot-attribution');
  if (fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  fs.mkdirSync(tempDir, { recursive: true });

  // 1. Initial workspace state
  fs.writeFileSync(path.join(tempDir, 'existing.ts'), 'const existing = 1;\n');
  fs.writeFileSync(path.join(tempDir, 'will_modify.ts'), 'const initial = "hello";\n');
  fs.writeFileSync(path.join(tempDir, 'will_delete.ts'), 'const goodbye = true;\n');

  // Take Pre-execution snapshot
  const preSnapshot = await wsManager.takeSnapshot(tempDir);
  assert.strictEqual(preSnapshot.files.size, 3);
  assert.ok(preSnapshot.files.has('existing.ts'));
  assert.ok(preSnapshot.files.has('will_modify.ts'));
  assert.ok(preSnapshot.files.has('will_delete.ts'));

  // 2. Perform file operations (simulate agent turn)
  fs.writeFileSync(path.join(tempDir, 'will_modify.ts'), 'const modified = "world";\n');
  fs.writeFileSync(path.join(tempDir, 'created.ts'), 'export const newFeature = 42;\n');
  fs.unlinkSync(path.join(tempDir, 'will_delete.ts'));

  // Take Post-execution snapshot
  const postSnapshot = await wsManager.takeSnapshot(tempDir);
  assert.strictEqual(postSnapshot.files.size, 3);
  assert.ok(postSnapshot.files.has('existing.ts'));
  assert.ok(postSnapshot.files.has('will_modify.ts'));
  assert.ok(postSnapshot.files.has('created.ts'));
  assert.strictEqual(postSnapshot.files.has('will_delete.ts'), false);

  // Compute delta
  const delta = wsManager.computeDelta(preSnapshot, postSnapshot);
  assert.deepStrictEqual(delta.created, ['created.ts']);
  assert.deepStrictEqual(delta.modified, ['will_modify.ts']);
  assert.deepStrictEqual(delta.deleted, ['will_delete.ts']);
  assert.deepStrictEqual(delta.unmodified, ['existing.ts']);
  assert.strictEqual(delta.isIdentical, false);

  // Assert identical delta when no changes occur
  const identicalDelta = wsManager.computeDelta(postSnapshot, postSnapshot);
  assert.strictEqual(identicalDelta.isIdentical, true);
  assert.strictEqual(identicalDelta.created.length, 0);
  assert.strictEqual(identicalDelta.modified.length, 0);
  assert.strictEqual(identicalDelta.deleted.length, 0);

  fs.rmSync(tempDir, { recursive: true, force: true });
  });
});
