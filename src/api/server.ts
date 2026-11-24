/**
 * PAMC Local Web Server & API Gateway
 * Exposes REST endpoints, static web assets, and real-time WebSocket event streams
 */

import * as http from 'node:http';
import * as url from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import type { IDatabase } from '../db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository,
  QualityRepository,
  WorkflowRepository,
  AuditRepository
} from '../db/repositories.js';
import { TaskDispatcher } from '../controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../controlplane/task-lifecycle.js';
import { WorkflowEngine } from '../workflow/engine.js';
import { WorkspaceManager } from '../workspace/workspace-manager.js';
import { GitManager } from '../git/git-manager.js';
import { QualityVerificationEngine } from '../quality/verification-engine.js';
import { AdapterRegistry, createDefaultAdapterRegistry } from '../adapters/registry.js';
import { RBACManager } from '../security/auth.js';
import { SecretManager, secretManager } from '../security/secret-manager.js';
import { DatabasePolicyGuard } from '../security/db-policy.js';
import { eventBus } from '../core/event-bus.js';

export interface ServerConfig {
  port: number;
  host: string;
  staticDir?: string;
}

export class PamcServer {
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private connectedSockets = new Set<WebSocket>();

  // Repositories
  public projectRepo: ProjectRepository;
  public taskRepo: TaskRepository;
  public agentRepo: AgentRepository;
  public lockRepo: WorkspaceLockRepository;
  public qualityRepo: QualityRepository;
  public workflowRepo: WorkflowRepository;
  public auditRepo: AuditRepository;

  // Services
  public dispatcher: TaskDispatcher;
  public lifecycle: TaskLifecycleManager;
  public workflowEngine: WorkflowEngine;
  public workspaceManager: WorkspaceManager;
  public gitManager: GitManager;
  public qualityEngine: QualityVerificationEngine;
  public adapterRegistry: AdapterRegistry;
  public policyGuard: DatabasePolicyGuard;

  constructor(private db: IDatabase, private config: ServerConfig = { port: 3000, host: '127.0.0.1' }) {
    // Initialize repositories
    this.projectRepo = new ProjectRepository(db);
    this.taskRepo = new TaskRepository(db);
    this.agentRepo = new AgentRepository(db);
    this.lockRepo = new WorkspaceLockRepository(db);
    this.qualityRepo = new QualityRepository(db);
    this.workflowRepo = new WorkflowRepository(db);
    this.auditRepo = new AuditRepository(db);

    // Initialize domain services
    this.dispatcher = new TaskDispatcher(this.taskRepo, this.agentRepo);
    this.lifecycle = new TaskLifecycleManager(this.taskRepo, this.qualityRepo);
    this.workflowEngine = new WorkflowEngine(this.workflowRepo, this.taskRepo, this.projectRepo);
    this.workspaceManager = new WorkspaceManager(this.lockRepo);
    this.gitManager = new GitManager();
    this.qualityEngine = new QualityVerificationEngine(this.qualityRepo, this.auditRepo);
    this.adapterRegistry = createDefaultAdapterRegistry();
    this.policyGuard = new DatabasePolicyGuard(this.auditRepo);

    // Create HTTP Server
    this.httpServer = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    // Create WebSocket Server
    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
    this.setupWebSockets();
    this.setupEventBroadcaster();
  }

  private setupWebSockets(): void {
    this.wss.on('connection', (ws) => {
      this.connectedSockets.add(ws);
      ws.send(JSON.stringify({ type: 'CONNECTED', timestamp: Date.now() }));

      ws.on('close', () => {
        this.connectedSockets.delete(ws);
      });
    });
  }

  private setupEventBroadcaster(): void {
    eventBus.subscribe('*', (envelope) => {
      const message = JSON.stringify(envelope);
      for (const client of this.connectedSockets) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(message);
        }
      }
    });
  }

  private async parseJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (!body) return resolve({});
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('Invalid JSON payload'));
        }
      });
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: any): void {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end(JSON.stringify(data));
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end();
      return;
    }

    const parsedUrl = url.parse(req.url || '/', true);
    const pathname = parsedUrl.pathname || '/';
    const method = req.method || 'GET';

    try {
      // -------------------------------------------------------------
      // REST API Routes
      // -------------------------------------------------------------

      // GET /api/health
      if (pathname === '/api/health' && method === 'GET') {
        const integrations = await this.adapterRegistry.discoverAll();
        return this.sendJson(res, 200, {
          status: 'HEALTHY',
          uptime: process.uptime(),
          version: '1.0.0',
          database: 'SQLite (WAL Mode)',
          integrations
        });
      }

      // Projects
      if (pathname === '/api/projects' && method === 'GET') {
        return this.sendJson(res, 200, this.projectRepo.list());
      }
      if (pathname === '/api/projects' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const created = this.projectRepo.create(body);
        return this.sendJson(res, 201, created);
      }
      if (pathname.startsWith('/api/projects/') && method === 'GET') {
        const id = pathname.replace('/api/projects/', '');
        const p = this.projectRepo.findById(id);
        if (!p) return this.sendJson(res, 404, { error: 'Project not found' });
        return this.sendJson(res, 200, p);
      }

      // Tasks
      if (pathname === '/api/tasks' && method === 'GET') {
        const projectId = parsedUrl.query.projectId as string | undefined;
        const status = parsedUrl.query.status as any;
        return this.sendJson(res, 200, this.taskRepo.list({ projectId, status }));
      }
      if (pathname === '/api/tasks' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const created = this.taskRepo.create(body);
        return this.sendJson(res, 201, created);
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/status') && method === 'PATCH') {
        const taskId = pathname.replace('/api/tasks/', '').replace('/status', '');
        const body = await this.parseJsonBody(req);
        const task = this.taskRepo.findById(taskId);
        if (!task) return this.sendJson(res, 404, { error: 'Task not found' });
        const project = this.projectRepo.findById(task.projectId);
        if (!project) return this.sendJson(res, 404, { error: 'Project not found' });

        const updated = this.lifecycle.transitionTask(taskId, body.status, project, {
          resolutionSummary: body.resolutionSummary,
          leaseToken: body.leaseToken,
          humanApproved: body.humanApproved
        });
        return this.sendJson(res, 200, updated);
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/dispatch') && method === 'POST') {
        const taskId = pathname.replace('/api/tasks/', '').replace('/dispatch', '');
        const body = await this.parseJsonBody(req);
        const result = this.dispatcher.pushTask(taskId, body.agentId);
        return this.sendJson(res, result.success ? 200 : 400, result);
      }
      if ((pathname === '/api/tasks/pull' || pathname === '/api/dispatch/pull') && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const result = this.dispatcher.pullTask(body.agentId);
        return this.sendJson(res, result.success ? 200 : 400, result);
      }
      if ((pathname === '/api/tasks/renew' || pathname === '/api/dispatch/renew') && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const extensionMs = (body.durationSeconds || 300) * 1000;
        const success = this.taskRepo.renewLease(body.taskId, body.leaseToken, extensionMs);
        const task = this.taskRepo.findById(body.taskId);
        return this.sendJson(res, success ? 200 : 400, { success, expiresAt: task?.leaseExpiresAt });
      }
      if (pathname.startsWith('/api/tasks/') && method === 'GET') {
        const id = pathname.replace('/api/tasks/', '');
        const t = this.taskRepo.findById(id);
        if (!t) return this.sendJson(res, 404, { error: 'Task not found' });
        return this.sendJson(res, 200, t);
      }

      // Agents
      if (pathname === '/api/agents' && method === 'GET') {
        return this.sendJson(res, 200, this.agentRepo.list());
      }
      if ((pathname === '/api/agents' || pathname === '/api/agents/register') && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const agent = this.agentRepo.register(body);
        return this.sendJson(res, 201, agent);
      }
      if (pathname.startsWith('/api/agents/') && pathname.endsWith('/heartbeat') && method === 'POST') {
        const agentId = pathname.replace('/api/agents/', '').replace('/heartbeat', '');
        const body = await this.parseJsonBody(req);
        this.agentRepo.recordHeartbeat(agentId, body.currentTaskId);
        return this.sendJson(res, 200, { ok: true });
      }

      // Workflows
      if (pathname === '/api/workflows' && method === 'GET') {
        return this.sendJson(res, 200, this.workflowRepo.list());
      }
      if (pathname === '/api/workflows/start' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const instance = this.workflowEngine.startWorkflow(body);
        return this.sendJson(res, 201, instance);
      }
      if (pathname.startsWith('/api/workflows/') && pathname.endsWith('/approve') && method === 'POST') {
        const wfId = pathname.replace('/api/workflows/', '').replace('/approve', '');
        const body = await this.parseJsonBody(req);
        const updated = this.workflowEngine.approveStep(wfId, body.stepId, body.approverId || 'human-operator');
        return this.sendJson(res, 200, updated);
      }

      // Workspace Locks
      if (pathname === '/api/workspace/locks' && method === 'GET') {
        return this.sendJson(res, 200, this.lockRepo.listActive());
      }
      if (pathname === '/api/workspace/locks/acquire' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const lock = this.workspaceManager.acquireLock(body.filePath, body.agentId, body.taskId, body.projectId, body.ttlMs);
        return this.sendJson(res, 200, lock);
      }
      if (pathname === '/api/workspace/locks/release' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const released = this.workspaceManager.releaseLock(body.filePath, body.agentId);
        return this.sendJson(res, 200, { released });
      }

      // Git Operations
      if (pathname === '/api/git/status' && method === 'GET') {
        const repoPath = (parsedUrl.query.repoPath as string) || process.cwd();
        const status = await this.gitManager.getStatus(repoPath);
        return this.sendJson(res, 200, status);
      }
      if (pathname === '/api/git/diff' && method === 'GET') {
        const repoPath = (parsedUrl.query.repoPath as string) || process.cwd();
        const diff = await this.gitManager.getDiff(repoPath);
        const diffHash = this.gitManager.computeDiffHash(diff);
        return this.sendJson(res, 200, { diff, diffHash });
      }
      if (pathname === '/api/git/commit' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        const commitSha = await this.gitManager.createCommit(repoPath, body.message, body.author);
        return this.sendJson(res, 200, { commitSha });
      }
      if (pathname === '/api/git/push' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        const result = await this.gitManager.push(repoPath, body.remote, body.branch);
        return this.sendJson(res, 200, { result });
      }
      if (pathname === '/api/git/pr' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const resPr = await this.gitManager.createPullRequest(body);
        return this.sendJson(res, resPr.success ? 200 : 400, resPr);
      }

      // Quality Engine
      if (pathname === '/api/quality/verify' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        const task = this.taskRepo.findById(body.taskId);
        if (!task) return this.sendJson(res, 404, { error: 'Task not found' });
        const project = this.projectRepo.findById(task.projectId);
        if (!project) return this.sendJson(res, 404, { error: 'Project not found' });

        const report = await this.qualityEngine.verifyTask({
          task,
          project,
          commitSha: body.commitSha || 'latest-head',
          commands: body.commands
        });
        return this.sendJson(res, 200, report);
      }
      if (pathname.startsWith('/api/quality/checks/') && method === 'GET') {
        const taskId = pathname.replace('/api/quality/checks/', '');
        const checks = this.qualityRepo.listByTask(taskId);
        return this.sendJson(res, 200, checks);
      }

      // Audit Logs
      if (pathname === '/api/audit' && method === 'GET') {
        return this.sendJson(res, 200, this.auditRepo.list(100));
      }

      // Integrations
      if (pathname === '/api/integrations' && method === 'GET') {
        const status = await this.adapterRegistry.discoverAll();
        return this.sendJson(res, 200, status);
      }

      // -------------------------------------------------------------
      // Static Web App Serving
      // -------------------------------------------------------------
      if (this.config.staticDir && fs.existsSync(this.config.staticDir)) {
        const filePath = pathname === '/' ? path.join(this.config.staticDir, 'index.html') : path.join(this.config.staticDir, pathname);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mimeTypes: Record<string, string> = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.json': 'application/json',
            '.svg': 'image/svg+xml',
            '.png': 'image/png'
          };
          res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
          return fs.createReadStream(filePath).pipe(res) as any;
        } else {
          // SPA fallback to index.html
          const indexPath = path.join(this.config.staticDir, 'index.html');
          if (fs.existsSync(indexPath)) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return fs.createReadStream(indexPath).pipe(res) as any;
          }
        }
      }

      // 404 Route
      this.sendJson(res, 404, { error: `Endpoint not found: ${method} ${pathname}` });
    } catch (err: any) {
      this.sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  }

  async start(): Promise<void> {
    return new Promise((resolve) => {
      this.httpServer.listen(this.config.port, this.config.host, () => {
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.connectedSockets) {
        client.terminate();
      }
      this.wss.close(() => {
        this.httpServer.close(() => {
          resolve();
        });
      });
    });
  }
}
