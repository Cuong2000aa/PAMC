/**
 * PAMC Cursor Database MCP & Auto-Connector Integration Tests
 * Verifies JSON-RPC 2.0 stdio protocol, tool registration, SQL query execution,
 * DatabasePolicyGuard (Decision Q14) safety enforcement, task lifecycle tracking,
 * and Cursor IDE mcp.json configuration injection.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { SQLiteDatabase } from '../../src/db/database.js';
import { ProjectRepository, TaskRepository, AuditRepository } from '../../src/db/repositories.js';
import { CursorDbMcpServer } from '../../src/mcp/cursor-db-mcp.js';
import { CursorConnector } from '../../src/mcp/cursor-connector.js';

describe('Cursor Database MCP Integration Suite', () => {
  let db: SQLiteDatabase;
  let server: CursorDbMcpServer;
  let projectRepo: ProjectRepository;
  let taskRepo: TaskRepository;
  let auditRepo: AuditRepository;
  let tempDir: string;

  beforeEach(() => {
    db = new SQLiteDatabase(':memory:');
    db.runMigrations();

    projectRepo = new ProjectRepository(db);
    taskRepo = new TaskRepository(db);
    auditRepo = new AuditRepository(db);

    server = new CursorDbMcpServer({
      db,
      role: 'operator',
      environment: 'development'
    });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-cursor-test-'));
  });

  afterEach(() => {
    db.close();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('handles MCP initialize protocol handshake correctly', async () => {
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        clientInfo: { name: 'cursor-client', version: '0.42.0' }
      }
    });

    assert.ok(response);
    assert.strictEqual(response.jsonrpc, '2.0');
    assert.strictEqual(response.id, 1);
    const result = response.result as any;
    assert.strictEqual(result.protocolVersion, '2024-11-05');
    assert.strictEqual(result.serverInfo.name, 'pamc-cursor-db');
    assert.strictEqual(result.serverInfo.version, '1.0.0');
  });

  it('exposes all required database and task control tools', async () => {
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list'
    });

    assert.ok(response);
    const result = response.result as any;
    assert.ok(Array.isArray(result.tools));
    const toolNames = result.tools.map((t: any) => t.name);

    assert.ok(toolNames.includes('pamc_db_query'));
    assert.ok(toolNames.includes('pamc_db_tables'));
    assert.ok(toolNames.includes('pamc_db_schema'));
    assert.ok(toolNames.includes('pamc_task_get'));
    assert.ok(toolNames.includes('pamc_task_report_progress'));
    assert.ok(toolNames.includes('pamc_task_list_waiting'));
    assert.ok(toolNames.includes('pamc_task_approve'));
    assert.ok(toolNames.includes('pamc_audit_log'));
  });

  it('executes pamc_db_tables and returns table statistics', async () => {
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'pamc_db_tables',
        arguments: {}
      }
    });

    assert.ok(response);
    const result = response.result as any;
    const content = JSON.parse(result.content[0].text);
    assert.ok(Array.isArray(content));

    const tableNames = content.map((c: any) => c.table);
    assert.ok(tableNames.includes('projects'));
    assert.ok(tableNames.includes('tasks'));
    assert.ok(tableNames.includes('agents'));
    assert.ok(tableNames.includes('audit_logs'));
  });

  it('executes pamc_db_schema for a specific table', async () => {
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'pamc_db_schema',
        arguments: { table: 'tasks' }
      }
    });

    assert.ok(response);
    const result = response.result as any;
    const schema = JSON.parse(result.content[0].text);
    assert.strictEqual(schema.table, 'tasks');
    assert.ok(Array.isArray(schema.columns));

    const colNames = schema.columns.map((c: any) => c.name);
    assert.ok(colNames.includes('id'));
    assert.ok(colNames.includes('status'));
    assert.ok(colNames.includes('title'));
    assert.ok(colNames.includes('assigned_agent_id'));
  });

  it('executes pamc_db_query with safe SELECT and param binding', async () => {
    // Seed a project
    projectRepo.create({
      name: 'Cursor MCP Project',
      slug: 'cursor-mcp-project',
      description: 'Testing Cursor integration',
      repoPath: '/tmp/repo',
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: true,
        requireTypecheckPass: true,
        requireUnitTestPass: true,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: false
      }
    });

    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'pamc_db_query',
        arguments: {
          sql: 'SELECT id, name, slug FROM projects WHERE slug = ?',
          params: ['cursor-mcp-project']
        }
      }
    });

    assert.ok(response);
    const result = response.result as any;
    const queryResult = JSON.parse(result.content[0].text);
    assert.strictEqual(queryResult.rowCount, 1);
    assert.strictEqual(queryResult.rows[0].name, 'Cursor MCP Project');
  });

  it('enforces DatabasePolicyGuard Q14 and rejects destructive statements from Cursor', async () => {
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'pamc_db_query',
        arguments: {
          sql: 'DROP TABLE tasks;'
        }
      }
    });

    assert.ok(response);
    assert.ok((response as any).error, 'Should return JSON-RPC error for prohibited statement');
    assert.match((response as any).error.message, /DROP|policy|forbidden/i);
  });

  it('fetches tasks and records execution progress logs from Cursor', async () => {
    const project = projectRepo.create({
      name: 'Progress Test',
      slug: 'progress-test',
      description: 'Test',
      repoPath: '/tmp/repo',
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

    const task = taskRepo.create({
      projectId: project.id,
      title: 'Cursor Dev Task',
      description: 'Implement database connection in Cursor',
      status: 'READY',
      priority: 'HIGH',
      riskLevel: 'LOW',
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: 'TYPESCRIPT',
      dependencies: [],
      acceptanceCriteria: ['Connect Cursor to SQLite'],
      filesAffected: ['src/mcp/*.ts']
    });

    // 1. pamc_task_get
    const getRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'pamc_task_get',
        arguments: { taskId: task.id }
      }
    });
    const taskData = JSON.parse((getRes as any).result.content[0].text);
    assert.strictEqual(taskData.id, task.id);
    assert.strictEqual(taskData.title, 'Cursor Dev Task');

    // 2. pamc_task_report_progress
    const progressRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'pamc_task_report_progress',
        arguments: {
          taskId: task.id,
          message: 'Implemented MCP listener and verified schema inspection'
        }
      }
    });
    const progressData = JSON.parse((progressRes as any).result.content[0].text);
    assert.strictEqual(progressData.success, true);

    // Verify logs in database
    const refreshed = taskRepo.findById(task.id);
    assert.ok(refreshed);
    assert.ok(refreshed?.executionLogs.some((l) => l.message.includes('[Cursor IDE] Implemented MCP listener')));
  });

  it('lists WAITING_FOR_HUMAN and approves via PAMC API (pamc_task_approve)', async () => {
    const project = projectRepo.create({
      name: 'Approve Test',
      slug: 'approve-test',
      description: 'Test',
      repoPath: '/tmp/repo-approve',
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

    const waiting = taskRepo.create({
      projectId: project.id,
      title: 'Phase 1 Architecture',
      description: 'Needs human signoff',
      status: 'WAITING_FOR_HUMAN',
      priority: 'HIGH',
      riskLevel: 'MEDIUM',
      requiredRole: 'ARCHITECT',
      requiredSpecialization: 'TYPESCRIPT',
      dependencies: [],
      acceptanceCriteria: ['Plan OK'],
      filesAffected: ['docs/'],
      resolutionSummary: 'WAITING_FOR_HUMAN: Plan review'
    });

    const listRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 81,
      method: 'tools/call',
      params: { name: 'pamc_task_list_waiting', arguments: { limit: 10 } }
    });
    const listData = JSON.parse((listRes as any).result.content[0].text);
    assert.ok(listData.tasks.some((t: any) => t.taskId === waiting.id));

    const approveServer = new CursorDbMcpServer({
      db,
      role: 'operator',
      environment: 'development',
      apiFetch: async (url, init) => {
        if (url.includes('/api/auth/login')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ token: 'mock' }),
            json: async () => ({ token: 'mock' })
          };
        }
        assert.match(url, new RegExp(`/api/tasks/${waiting.id}/approve`));
        assert.equal(init?.method, 'POST');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              task: { id: waiting.id, status: 'DONE' },
              missionResumed: true
            }),
          json: async () => ({
            task: { id: waiting.id, status: 'DONE' },
            missionResumed: true
          })
        };
      }
    });

    const approveRes = await approveServer.handleRequest({
      jsonrpc: '2.0',
      id: 82,
      method: 'tools/call',
      params: {
        name: 'pamc_task_approve',
        arguments: { taskId: waiting.id, summary: 'OK via MCP test' }
      }
    });
    const approveData = JSON.parse((approveRes as any).result.content[0].text);
    assert.equal(approveData.success, true);
    assert.equal(approveData.missionResumed, true);
  });

  it('queries audit logs via pamc_audit_log', async () => {
    auditRepo.log('cursor-agent', 'AGENT', 'DATABASE_CONNECT', 'database', 'pamc.db', { client: 'Cursor' });

    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'pamc_audit_log',
        arguments: { limit: 5 }
      }
    });

    assert.ok(response);
    const logs = JSON.parse((response as any).result.content[0].text);
    assert.ok(Array.isArray(logs));
    assert.ok(logs.some((l: any) => l.action === 'DATABASE_CONNECT'));
  });

  describe('CursorConnector Auto-Configuration', () => {
    it('safely discovers, configures, and creates backup of Cursor mcp.json', () => {
      // Create initial mcp.json with an existing tool
      const cursorDir = path.join(tempDir, '.cursor');
      fs.mkdirSync(cursorDir, { recursive: true });
      const initialConfig = {
        mcpServers: {
          figma: { command: 'node', args: ['/path/to/figma'] }
        }
      };
      fs.writeFileSync(path.join(cursorDir, 'mcp.json'), JSON.stringify(initialConfig, null, 2), 'utf8');

      // Connect
      const result = CursorConnector.connect({
        scope: 'workspace',
        workspacePath: tempDir,
        dbPath: '/test/data/pamc.db',
        role: 'operator'
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.mcpServerName, 'pamc-database');
      assert.ok(result.backupPath, 'Should create a backup file');
      assert.ok(fs.existsSync(result.backupPath!));

      // Verify mcp.json contents
      const updated = JSON.parse(fs.readFileSync(result.configPath, 'utf8'));
      assert.ok(updated.mcpServers.figma, 'Should preserve existing servers');
      assert.ok(updated.mcpServers['pamc-database'], 'Should add pamc-database');
      assert.strictEqual(updated.mcpServers['pamc-database'].env.PAMC_DB_PATH, '/test/data/pamc.db');
      assert.strictEqual(updated.mcpServers['pamc-database'].env.PAMC_ROLE, 'operator');

      // Check status
      const status = CursorConnector.getStatus({ scope: 'workspace', workspacePath: tempDir });
      assert.strictEqual(status.connected, true);
      assert.strictEqual(status.details.env.PAMC_ROLE, 'operator');

      // Disconnect
      const disResult = CursorConnector.disconnect({ scope: 'workspace', workspacePath: tempDir });
      assert.strictEqual(disResult.success, true);
      assert.strictEqual(disResult.removed, true);

      const afterDisconnect = JSON.parse(fs.readFileSync(result.configPath, 'utf8'));
      assert.strictEqual(afterDisconnect.mcpServers['pamc-database'], undefined);
      assert.ok(afterDisconnect.mcpServers.figma, 'Existing servers remain untouched');
    });
  });
});
