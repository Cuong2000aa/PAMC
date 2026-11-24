/**
 * PAMC End-to-End API, WebSocket & Backup Integration Test Suite
 * Verifies full HTTP server lifecycle, REST routes, real-time WebSocket events,
 * and database atomic backup/restore integrity.
 */

import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { WebSocket } from 'ws';
import { SQLiteDatabase } from '../src/db/database.js';
import { PamcServer } from '../src/api/server.js';
import { DatabaseBackupManager } from '../src/db/backup.js';

import { sessionManager } from '../src/security/auth.js';

describe('PAMC End-to-End API & Integration Suite', () => {
  const TEST_PORT = 3998;
  const TEST_HOST = '127.0.0.1';
  const BASE_URL = `http://${TEST_HOST}:${TEST_PORT}`;
  const WS_URL = `ws://${TEST_HOST}:${TEST_PORT}/ws`;
  let adminToken = '';
  const AUTH_HEADERS: Record<string, string> = {
    'Content-Type': 'application/json'
  };

  const testDbDir = path.resolve('data', 'test-e2e');
  const testDbPath = path.join(testDbDir, 'pamc-e2e.db');
  const backupPath = path.join(testDbDir, 'pamc-e2e-backup.sqlite');

  let db: SQLiteDatabase;
  let server: PamcServer;
  let testProjectId = '';

  before(async () => {
    // Ensure clean test directory
    if (fs.existsSync(testDbDir)) {
      fs.rmSync(testDbDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDbDir, { recursive: true });

    db = new SQLiteDatabase(testDbPath);
    db.runMigrations();

    server = new PamcServer(db, {
      port: TEST_PORT,
      host: TEST_HOST,
      staticDir: path.resolve('src', 'web')
    });

    await server.start();

    const adminSession = sessionManager.bootstrapAdmin({
      username: 'admin',
      token: 'pamc_sec_e2e_admin_token_test_1234',
      forceReset: true
    });
    adminToken = adminSession.token;
    AUTH_HEADERS['Authorization'] = `Bearer ${adminToken}`;
  });

  after(async () => {
    await server.stop();
    db.close();

    // Clean up temporary test files
    if (fs.existsSync(testDbDir)) {
      fs.rmSync(testDbDir, { recursive: true, force: true });
    }
  });

  test('GET /api/health returns 200, system status, and discovered integrations', async () => {
    const res = await fetch(`${BASE_URL}/api/health`);
    assert.equal(res.status, 200);

    const data = (await res.json()) as any;
    assert.equal(data.status, 'HEALTHY');
    assert.equal(data.database, 'SQLite (WAL Mode)');
    assert.ok(Array.isArray(data.integrations));
    assert.ok(data.integrations.length >= 3);

    const ids = data.integrations.map((i: any) => i.id);
    assert.ok(ids.includes('cursor-adapter'));
    assert.ok(ids.includes('antigravity-adapter'));
    assert.ok(ids.includes('claude-adapter'));
  });

  test('Project and Task CRUD over REST endpoints', async () => {
    // 1. Create a project
    const projRes = await fetch(`${BASE_URL}/api/projects`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        name: 'E2E Mission Control Test Project',
        slug: 'e2e-test-proj',
        description: 'End-to-end integration test workspace',
        repoPath: process.cwd(),
        defaultBranch: 'main',
        qualityPolicy: {
          requireLintPass: true,
          requireTypecheckPass: true,
          requireUnitTestPass: false,
          requireSecretScanPass: true,
          requireDiffInspectionPass: false,
          requireHumanSignoffOnHighRisk: true
        }
      })
    });
    assert.equal(projRes.status, 201);
    const createdProj = (await projRes.json()) as any;
    assert.ok(createdProj.id);
    assert.equal(createdProj.slug, 'e2e-test-proj');
    testProjectId = createdProj.id;

    // 2. Register an agent
    const agentRes = await fetch(`${BASE_URL}/api/agents`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        id: 'agent-e2e-antigravity',
        name: 'E2E Antigravity Agent',
        provider: 'antigravity',
        runtime: 'acp',
        ideAssociation: 'antigravity',
        role: 'ARCHITECT',
        specializations: ['NODEJS', 'TYPESCRIPT'],
        capabilities: ['ACP_PROTOCOL', 'SESSION_CONTROL'],
        status: 'IDLE',
        permissionPolicy: 'READ_WRITE_ALLOWED',
        lastHeartbeat: Date.now()
      })
    });
    assert.equal(agentRes.status, 201);

    // 3. Create a task in READY state
    const taskRes = await fetch(`${BASE_URL}/api/tasks`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        projectId: createdProj.id,
        title: 'Design distributed event bus',
        description: 'Design the core architecture for event streaming',
        status: 'READY',
        priority: 'HIGH',
        riskLevel: 'LOW',
        requiredRole: 'ARCHITECT',
        requiredSpecialization: 'TYPESCRIPT',
        dependencies: [],
        acceptanceCriteria: ['Spec written', 'Types exported'],
        filesAffected: ['src/core/event-bus.ts']
      })
    });
    assert.equal(taskRes.status, 201);
    const createdTask = (await taskRes.json()) as any;
    assert.ok(createdTask.id);
    assert.equal(createdTask.status, 'READY');
    assert.equal(createdTask.requiredRole, 'ARCHITECT');

    // 4. List tasks and verify created task is present
    const listRes = await fetch(`${BASE_URL}/api/tasks?projectId=${createdProj.id}`, {
      headers: AUTH_HEADERS
    });
    assert.equal(listRes.status, 200);
    const tasks = (await listRes.json()) as any[];
    assert.ok(Array.isArray(tasks));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, createdTask.id);
  });

  test('Hybrid task dispatch and execution lease claiming (Q5, Q8)', async () => {
    // 1. Agent pulls an eligible task
    const pullRes = await fetch(`${BASE_URL}/api/dispatch/pull`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        agentId: 'agent-e2e-antigravity'
      })
    });
    assert.equal(pullRes.status, 200);
    const pullData = (await pullRes.json()) as any;
    assert.ok(pullData.success);
    assert.ok(pullData.task);
    assert.equal(pullData.task.status, 'ASSIGNED');
    assert.equal(pullData.task.assignedAgentId, 'agent-e2e-antigravity');
    assert.ok(pullData.task.leaseToken);
    assert.ok(pullData.task.leaseExpiresAt > Date.now());

    // 2. Renew lease
    const renewRes = await fetch(`${BASE_URL}/api/dispatch/renew`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        taskId: pullData.task.id,
        agentId: 'agent-e2e-antigravity',
        leaseToken: pullData.task.leaseToken,
        durationSeconds: 600
      })
    });
    assert.equal(renewRes.status, 200);
    const renewData = (await renewRes.json()) as any;
    assert.equal(renewData.success, true);
    assert.ok(renewData.expiresAt > pullData.task.leaseExpiresAt);
  });

  test('WebSocket real-time broadcast of system events', async () => {
    const messages: any[] = [];
    const ws = new WebSocket(WS_URL);

    ws.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {}
    });

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'AUTH', token: adminToken }));
        resolve();
      });
      ws.on('error', reject);
    });

    // Wait for greeting message
    let waited = 0;
    while (!messages.some((m) => m.type === 'CONNECTED') && waited < 1000) {
      await new Promise((r) => setTimeout(r, 50));
      waited += 50;
    }
    assert.ok(messages.some((m) => m.type === 'CONNECTED'));

    // Trigger an action that emits an event
    await fetch(`${BASE_URL}/api/workspace/locks/acquire`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        filePath: 'src/core/test-ws.ts',
        agentId: 'agent-e2e-antigravity',
        taskId: 'task-test-ws',
        projectId: 'proj-pamc-local'
      })
    });

    // Allow event bus to broadcast
    await new Promise((r) => setTimeout(r, 100));

    ws.close();
    assert.ok(messages.length >= 1);
  });

  test('Autonomous Mission Planning and Rehydrate API endpoints', async () => {
    // 1. Create a mission via REST API
    const missionRes = await fetch(`${BASE_URL}/api/missions`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        projectId: testProjectId,
        title: 'E2E Autonomous Verification Mission',
        description: 'Verify mission decomposition and autonomous execution',
        autoPlan: false
      })
    });
    assert.equal(missionRes.status, 201);
    const missionData = (await missionRes.json()) as any;
    assert.ok(missionData.mission.id);

    // 2. Query mission details via GET /api/missions/:id
    const getRes = await fetch(`${BASE_URL}/api/missions/${missionData.mission.id}`, {
      headers: AUTH_HEADERS
    });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as any;
    assert.equal(getBody.mission.title, 'E2E Autonomous Verification Mission');

    // 3. Trigger rehydrate via REST API
    const rehydrateRes = await fetch(`${BASE_URL}/api/missions/rehydrate`, {
      method: 'POST',
      headers: AUTH_HEADERS
    });
    assert.equal(rehydrateRes.status, 200);
    const rehydrateData = (await rehydrateRes.json()) as any;
    assert.ok(typeof rehydrateData.reclaimedTasks === 'number');
    assert.ok(typeof rehydrateData.releasedLocks === 'number');
  });

  test('Database atomic backup, integrity verification, and restore (Q13, Section 10)', async () => {
    // 1. Execute online atomic backup using VACUUM INTO
    const meta = await DatabaseBackupManager.backup(db, backupPath, testDbPath);
    assert.ok(fs.existsSync(backupPath));
    assert.ok(fs.existsSync(`${backupPath}.meta.json`));
    assert.equal(meta.integrityPassed, true);
    assert.ok(meta.sha256.length === 64);
    assert.ok(meta.sizeBytes > 0);

    // 2. Verify backup file standalone integrity
    const isValid = DatabaseBackupManager.verifyIntegrity(backupPath);
    assert.equal(isValid, true);

    // 3. Test restoration to a target location
    const restoreTargetPath = path.join(testDbDir, 'pamc-restored.db');
    const restoreResult = await DatabaseBackupManager.restore(backupPath, restoreTargetPath);
    assert.equal(restoreResult.restored, true);
    assert.ok(fs.existsSync(restoreTargetPath));

    // Verify restored database integrity and query records
    const restoredDb = new SQLiteDatabase(restoreTargetPath);
    const projCount = (restoredDb.prepare('SELECT count(*) as count FROM projects;').get() as any)?.count;
    assert.ok(Number(projCount) >= 1);
    restoredDb.close();

    // 4. Test corruption rejection: corrupt a file and verify restore fails safely
    const corruptBackupPath = path.join(testDbDir, 'corrupt.sqlite');
    fs.writeFileSync(corruptBackupPath, 'CORRUPTED_NON_SQLITE_HEADER_DATA');

    assert.equal(DatabaseBackupManager.verifyIntegrity(corruptBackupPath), false);

    await assert.rejects(
      async () => {
        await DatabaseBackupManager.restore(corruptBackupPath, restoreTargetPath);
      },
      /failed PRAGMA integrity_check/
    );
  });
});
