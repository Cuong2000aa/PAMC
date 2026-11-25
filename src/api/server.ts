/**
 * PAMC Local Web Server & API Gateway
 * Exposes REST endpoints, static web assets, and real-time WebSocket event streams.
 * Hardened with token authentication middleware, route-level RBAC guards,
 * explicit CORS origin whitelisting, and authenticated WebSocket streams.
 */

import * as http from 'node:http';
import * as url from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';
import type { IDatabase } from '../db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository,
  QualityRepository,
  WorkflowRepository,
  AuditRepository,
  MissionRepository,
  UserRepository,
  ChatRepository,
  MissionDirectiveRepository
} from '../db/repositories.js';
import { BrainService } from '../brain/brain-service.js';
import {
  getProjectMemory,
  refreshMemoryFreshness
} from '../memory/project-memory.js';
import { summarizeBrainForUi } from '../brain/anti-brain.js';
import { TaskDispatcher } from '../controlplane/dispatcher.js';
import { TaskLifecycleManager } from '../controlplane/task-lifecycle.js';
import { WorkflowEngine } from '../workflow/engine.js';
import { WorkspaceManager } from '../workspace/workspace-manager.js';
import { GitManager } from '../git/git-manager.js';
import { QualityVerificationEngine } from '../quality/verification-engine.js';
import { MissionEngine } from '../missions/mission-engine.js';
import { MissionRunner } from '../missions/mission-runner.js';
import { ReviewEngine } from '../review/review-engine.js';
import { AdapterRegistry, createDefaultAdapterRegistry } from '../adapters/registry.js';
import { RBACManager, sessionManager, type Role, type UserSession } from '../security/auth.js';
import { SecretManager, secretManager } from '../security/secret-manager.js';
import { DatabasePolicyGuard } from '../security/db-policy.js';
import { CursorConnector } from '../mcp/cursor-connector.js';
import { scanProjectsDirectory, loadProjectConventions } from '../planning/project-scanner.js';
import { jiraImporter } from '../planning/jira-importer.js';
import { ideSessionWatcher } from '../planning/ide-session-watcher.js';
import { eventBus } from '../core/event-bus.js';

export interface ServerConfig {
  port: number;
  host: string;
  staticDir?: string;
  allowedOrigins?: string[];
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
  public missionRepo: MissionRepository;
  public userRepo: UserRepository;
  public chatRepo: ChatRepository;
  public directiveRepo: MissionDirectiveRepository;
  public brainService: BrainService;

  // Services
  public dispatcher: TaskDispatcher;
  public lifecycle: TaskLifecycleManager;
  public workflowEngine: WorkflowEngine;
  public workspaceManager: WorkspaceManager;
  public gitManager: GitManager;
  public qualityEngine: QualityVerificationEngine;
  public adapterRegistry: AdapterRegistry;
  public policyGuard: DatabasePolicyGuard;
  public missionEngine: MissionEngine;
  public missionRunner: MissionRunner;
  public reviewEngine: ReviewEngine;

  constructor(private db: IDatabase, private config: ServerConfig = { port: 3000, host: '127.0.0.1' }) {
    // Initialize repositories
    this.projectRepo = new ProjectRepository(db);
    this.taskRepo = new TaskRepository(db);
    this.agentRepo = new AgentRepository(db);
    this.lockRepo = new WorkspaceLockRepository(db);
    this.qualityRepo = new QualityRepository(db);
    this.workflowRepo = new WorkflowRepository(db);
    this.auditRepo = new AuditRepository(db);
    this.missionRepo = new MissionRepository(db);
    this.userRepo = new UserRepository(db as any);
    this.chatRepo = new ChatRepository(db);
    this.directiveRepo = new MissionDirectiveRepository(db);
    this.brainService = new BrainService(this.directiveRepo, this.missionRepo);

    // Wire user store into session manager
    sessionManager.setUserStore(this.userRepo);

    // Initialize domain services
    this.dispatcher = new TaskDispatcher(this.taskRepo, this.agentRepo);
    this.lifecycle = new TaskLifecycleManager(this.taskRepo, this.qualityRepo);
    this.workflowEngine = new WorkflowEngine(this.workflowRepo, this.taskRepo, this.projectRepo);
    this.workspaceManager = new WorkspaceManager(this.lockRepo);
    this.gitManager = new GitManager();
    this.qualityEngine = new QualityVerificationEngine(this.qualityRepo, this.auditRepo);
    this.adapterRegistry = createDefaultAdapterRegistry();
    this.policyGuard = new DatabasePolicyGuard(this.auditRepo);
    this.reviewEngine = new ReviewEngine(this.workspaceManager);
    this.missionEngine = new MissionEngine(
      this.missionRepo,
      this.taskRepo,
      this.projectRepo,
      this.auditRepo,
      this.brainService
    );
    this.missionRunner = new MissionRunner(
      this.missionRepo,
      this.taskRepo,
      this.projectRepo,
      this.agentRepo,
      this.qualityRepo,
      this.auditRepo,
      this.missionEngine,
      this.dispatcher,
      this.lifecycle,
      this.workspaceManager,
      this.qualityEngine,
      this.reviewEngine,
      this.adapterRegistry,
      this.gitManager,
      this.brainService
    );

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
    this.wss.on('connection', (ws, req) => {
      // Disallow URL query parameter token (Finding F-02 security hardening)
      // Require explicit AUTH frame message within 3 seconds grace period.
      let authenticated = false;
      const authTimer = setTimeout(() => {
        if (!authenticated) {
          try {
            ws.close(4001, 'Unauthorized: Missing or invalid token');
          } catch {}
        }
      }, 3000);

      ws.on('message', (raw) => {
        try {
          const data = JSON.parse(raw.toString());
          if (data.type === 'AUTH') {
            const token = typeof data.token === 'string' ? data.token.trim() : '';
            const authSession = sessionManager.validateToken(token);
            if (authSession) {
              authenticated = true;
              clearTimeout(authTimer);
              (ws as any).session = authSession;
              this.connectedSockets.add(ws);
              ws.send(JSON.stringify({
                type: 'CONNECTED',
                authenticated: true,
                role: authSession.role,
                timestamp: Date.now()
              }));
            } else {
              clearTimeout(authTimer);
              ws.close(4001, 'Unauthorized: Invalid token');
            }
          }
        } catch {
          clearTimeout(authTimer);
          ws.close(4001, 'Unauthorized: Invalid message format');
        }
      });

      ws.on('close', () => {
        clearTimeout(authTimer);
        this.connectedSockets.delete(ws);
      });

      ws.on('error', () => {
        clearTimeout(authTimer);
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

  private getCorsHeaders(req: http.IncomingMessage): Record<string, string> {
    const origin = req.headers.origin || '';
    const allowed = this.config.allowedOrigins || [
      'http://127.0.0.1:3000',
      'http://localhost:3000',
      'http://127.0.0.1:3998',
      'http://localhost:3998'
    ];
    const isAllowed = allowed.includes(origin) || (!origin && process.env.NODE_ENV !== 'production');
    const finalOrigin = isAllowed ? (origin || 'http://127.0.0.1:3000') : 'http://127.0.0.1:3000';

    return {
      'Access-Control-Allow-Origin': finalOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-PAMC-Token',
      'Access-Control-Allow-Credentials': 'true'
    };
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

  private sendJson(req: http.IncomingMessage, res: http.ServerResponse, statusCode: number, data: any): void {
    const headers = {
      'Content-Type': 'application/json',
      ...this.getCorsHeaders(req)
    };
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(data));
  }

  /**
   * Extract and validate user session from HTTP request
   */
  private authenticateRequest(req: http.IncomingMessage): UserSession | null {
    // 1. Authorization: Bearer <token>
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return sessionManager.validateToken(authHeader.substring(7).trim());
    }
    // 2. X-PAMC-Token: <token>
    const tokenHeader = req.headers['x-pamc-token'];
    if (typeof tokenHeader === 'string') {
      return sessionManager.validateToken(tokenHeader.trim());
    }
    return null;
  }

  /**
   * Enforces that request is authenticated and has required RBAC permission
   */
  private checkPermission(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    permission: string
  ): UserSession | null {
    const session = this.authenticateRequest(req);
    if (!session) {
      this.sendJson(req, res, 401, {
        error: 'Unauthorized: Authentication required. Provide a valid Bearer token.',
        code: 'UNAUTHORIZED'
      });
      return null;
    }

    if (!RBACManager.hasPermission(session.role, permission)) {
      this.sendJson(req, res, 403, {
        error: `Forbidden: Role "${session.role}" lacks required permission "${permission}"`,
        code: 'FORBIDDEN'
      });
      return null;
    }

    (req as any).userSession = session;
    return session;
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, this.getCorsHeaders(req));
      res.end();
      return;
    }

    const parsedUrl = url.parse(req.url || '/', true);
    const pathname = parsedUrl.pathname || '/';
    const method = req.method || 'GET';

    try {
      // -------------------------------------------------------------
      // PUBLIC ROUTES (No Authentication Required)
      // -------------------------------------------------------------

      // GET /api/health
      if (pathname === '/api/health' && method === 'GET') {
        const integrations = await this.adapterRegistry.discoverAll();
        return this.sendJson(req, res, 200, {
          status: 'HEALTHY',
          uptime: process.uptime(),
          version: '1.0.0',
          database: 'SQLite (WAL Mode)',
          integrations
        });
      }

      // POST /api/auth/login
      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await this.parseJsonBody(req);
        if (!body.username || !body.password) {
          return this.sendJson(req, res, 400, { error: 'Username and password are required' });
        }
        const session = sessionManager.authenticate(body.username, body.password);
        if (!session) {
          return this.sendJson(req, res, 401, { error: 'Invalid username or password' });
        }
        return this.sendJson(req, res, 200, {
          success: true,
          token: session.token,
          role: session.role,
          userId: session.userId,
          expiresAt: session.expiresAt
        });
      }

      // POST /api/auth/logout
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const session = this.authenticateRequest(req);
        if (session) {
          sessionManager.revokeToken(session.token);
        }
        return this.sendJson(req, res, 200, { success: true });
      }

      // GET /api/auth/me
      if (pathname === '/api/auth/me' && method === 'GET') {
        const session = this.authenticateRequest(req);
        if (!session) {
          return this.sendJson(req, res, 401, { error: 'Unauthorized' });
        }
        return this.sendJson(req, res, 200, {
          userId: session.userId,
          role: session.role,
          token: session.token
        });
      }

      // -------------------------------------------------------------
      // PROTECTED REST API ROUTES (RBAC Guarded)
      // -------------------------------------------------------------

      // Projects
      if (pathname === '/api/projects' && method === 'GET') {
        if (!this.checkPermission(req, res, 'project:read')) return;
        return this.sendJson(req, res, 200, this.projectRepo.list());
      }
      if (pathname === '/api/projects' && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:create')) return;
        const body = await this.parseJsonBody(req);
        const created = this.projectRepo.create(body);
        return this.sendJson(req, res, 201, created);
      }
      if (pathname === '/api/projects/scan' && method === 'POST') {
        if (!this.checkPermission(req, res, 'project:read')) return;
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const rootPath = typeof body.rootPath === 'string' && body.rootPath.trim()
          ? body.rootPath.trim()
          : path.join(os.homedir(), 'Documents');
        const maxDepth = typeof body.maxDepth === 'number' ? Math.min(Math.max(body.maxDepth, 1), 3) : 2;
        const existingPaths = new Set(this.projectRepo.list().map((p) => path.resolve(p.repoPath)));
        const scanned = scanProjectsDirectory(rootPath, maxDepth).map((sp) => ({
          ...sp,
          alreadyImported: existingPaths.has(path.resolve(sp.repoPath))
        }));
        return this.sendJson(req, res, 200, { rootPath: path.resolve(rootPath), projects: scanned });
      }
      if (pathname === '/api/projects/import-batch' && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:create')) return;
        const body = await this.parseJsonBody(req);
        const items = Array.isArray(body.projects) ? body.projects : [];
        const existing = this.projectRepo.list();
        const existingPaths = new Set(existing.map((p) => path.resolve(p.repoPath)));
        const existingSlugs = new Set(existing.map((p) => p.slug));
        const imported: any[] = [];
        const skipped: string[] = [];

        for (const item of items) {
          const resolvedPath = path.resolve(String(item.repoPath || ''));
          if (!resolvedPath || existingPaths.has(resolvedPath)) {
            skipped.push(String(item.name || resolvedPath));
            continue;
          }
          let slug = String(item.slug || item.name || 'project')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'project';
          if (existingSlugs.has(slug)) {
            slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
          }
          const created = this.projectRepo.create({
            name: String(item.name || path.basename(resolvedPath)),
            slug,
            description: String(item.description || `Imported from ${resolvedPath}`),
            repoPath: resolvedPath,
            defaultBranch: String(item.defaultBranch || 'main'),
            subProjects: Array.isArray(item.subProjects) ? item.subProjects : [],
            qualityPolicy: {
              requireLintPass: true,
              requireTypecheckPass: true,
              requireUnitTestPass: true,
              requireSecretScanPass: true,
              requireDiffInspectionPass: true,
              requireHumanSignoffOnHighRisk: true
            }
          });
          existingPaths.add(resolvedPath);
          existingSlugs.add(slug);
          imported.push(created);
        }
        return this.sendJson(req, res, 201, { imported, skipped });
      }
      // Department role packs (BA / Dev / QC / Tech Lead)
      if (pathname === '/api/role-packs' && method === 'GET') {
        if (!this.checkPermission(req, res, 'project:read')) return;
        const { listRolePackSummaries, loadRolePacks } = await import('../roles/role-packs.js');
        loadRolePacks(true);
        return this.sendJson(req, res, 200, {
          packs: listRolePackSummaries(),
          staffing:
            'Anti ≈ BA + Tech Lead; Cursor ≈ Dev + QC; shared Project Memory keeps continuity.'
        });
      }

      // Project Memory — Cursor warms source understanding into PAMC for Anti/others
      if (pathname.match(/^\/api\/projects\/[^/]+\/memory$/) && method === 'GET') {
        if (!this.checkPermission(req, res, 'project:read')) return;
        const id = pathname.split('/')[3];
        const p = this.projectRepo.findById(id);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const {
          getProjectMemory,
          refreshMemoryFreshness,
          formatProjectMemoryForPrompt,
          isMemoryReadyForPlanning
        } = await import('../memory/project-memory.js');
        const memory = refreshMemoryFreshness(getProjectMemory(p), p.repoPath);
        return this.sendJson(req, res, 200, {
          projectId: p.id,
          ready: isMemoryReadyForPlanning(memory),
          memory,
          promptPreview: formatProjectMemoryForPrompt(memory).slice(0, 2000)
        });
      }
      if (pathname.match(/^\/api\/projects\/[^/]+\/memory\/warm$/) && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:create')) return;
        const id = pathname.split('/')[3];
        const p = this.projectRepo.findById(id);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const {
          getProjectMemory,
          harvestProjectMemoryBaseline,
          applyCursorMemoryWarm
        } = await import('../memory/project-memory.js');
        let memory = await harvestProjectMemoryBaseline(
          typeof body.repoPath === 'string' && body.repoPath.trim() ? body.repoPath.trim() : p.repoPath
        );
        // Preserve prior Cursor deep notes when re-warming baseline
        const prior = getProjectMemory(p);
        if (prior.architectureNotes || prior.gotchas?.length || prior.status === 'WARMED') {
          memory = applyCursorMemoryWarm(
            { ...memory, architectureNotes: '', gotchas: [], doNotTouch: [], glossary: [] },
            {
              architectureNotes: prior.architectureNotes,
              gotchas: prior.gotchas,
              doNotTouch: prior.doNotTouch,
              glossary: prior.glossary,
              moduleMap: prior.moduleMap,
              keyFiles: prior.keyFiles,
              summary: prior.summary,
              merge: false,
              updatedBy: prior.updatedBy === 'cursor' ? 'cursor' : 'pamc_harvest',
              warmAgentId: prior.warmAgentId || undefined
            },
            memory.repoPath
          );
          if (prior.architectureNotes) memory.status = 'WARMED';
        }
        this.projectRepo.updateProjectMemory(p.id, memory);
        this.auditRepo.log('system', 'SYSTEM', 'PROJECT_MEMORY_WARM', 'projects', p.id, {
          status: memory.status,
          version: memory.version
        });
        return this.sendJson(req, res, 200, { projectId: p.id, memory });
      }
      if (pathname.match(/^\/api\/projects\/[^/]+\/memory$/) && method === 'PUT') {
        if (!this.checkPermission(req, res, 'task:create')) return;
        const id = pathname.split('/')[3];
        const p = this.projectRepo.findById(id);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const body = await this.parseJsonBody(req);
        const { getProjectMemory, applyCursorMemoryWarm, harvestProjectMemoryBaseline } = await import(
          '../memory/project-memory.js'
        );
        let current = getProjectMemory(p);
        if (current.status === 'EMPTY' || current.version === 0) {
          current = await harvestProjectMemoryBaseline(p.repoPath);
        }
        const memory = applyCursorMemoryWarm(current, body, p.repoPath);
        this.projectRepo.updateProjectMemory(p.id, memory);
        this.auditRepo.log('cursor', 'AGENT', 'PROJECT_MEMORY_PUT', 'projects', p.id, {
          status: memory.status,
          version: memory.version,
          updatedBy: memory.updatedBy
        });
        return this.sendJson(req, res, 200, { projectId: p.id, memory });
      }

      if (pathname.startsWith('/api/projects/') && method === 'GET') {
        if (!this.checkPermission(req, res, 'project:read')) return;
        const id = pathname.replace('/api/projects/', '');
        const p = this.projectRepo.findById(id);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        return this.sendJson(req, res, 200, p);
      }

      // Missions (Section 6.1)
      if (pathname === '/api/missions' && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const projectId = parsedUrl.query.projectId as string | undefined;
        const status = parsedUrl.query.status as any;
        return this.sendJson(req, res, 200, this.missionRepo.list({ projectId, status }));
      }
      if (pathname === '/api/missions' && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:create')) return;
        const body = await this.parseJsonBody(req);
        const result = await this.missionEngine.createMission(body);
        return this.sendJson(req, res, 201, result);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/plan') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:plan')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/plan', '');
        const result = await this.missionEngine.planMission(missionId);
        return this.sendJson(req, res, 200, result);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/run') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/run', '');
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const result = await this.missionRunner.executeMission(missionId, body);
        return this.sendJson(req, res, 200, result);
      }
      if (pathname === '/api/missions/rehydrate' && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const result = await this.missionRunner.rehydrate();
        return this.sendJson(req, res, 200, result);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/sync') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/sync', '');
        const updated = this.missionEngine.syncMissionStatus(missionId);
        return this.sendJson(req, res, 200, updated);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/deliver') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:deliver')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/deliver', '');
        const body = await this.parseJsonBody(req);
        const updated = this.missionEngine.deliverMission({
          missionId,
          deliveryUrl: body.deliveryUrl,
          prNumber: body.prNumber
        });
        return this.sendJson(req, res, 200, updated);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/chat') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/chat', '');
        const m = this.missionRepo.findById(missionId);
        if (!m) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        return this.sendJson(req, res, 200, this.chatRepo.listByMission(missionId));
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/chat') && method === 'DELETE') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/chat', '');
        this.chatRepo.clearByMission(missionId);
        return this.sendJson(req, res, 200, { success: true });
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/chat') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/chat', '');
        const m = this.missionRepo.findById(missionId);
        if (!m) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const project = this.projectRepo.findById(m.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const body = await this.parseJsonBody(req);
        const text = String(body.message || '').trim();
        if (!text) return this.sendJson(req, res, 400, { error: 'message is required' });

        const requestedAgentId = String(body.agentId || 'agent-antigravity');
        const agent = this.agentRepo.findById(requestedAgentId) || this.agentRepo.list()[0];
        const targetWorkspace = typeof body.subProjectPath === 'string' && body.subProjectPath.trim() && fs.existsSync(body.subProjectPath.trim())
          ? body.subProjectPath.trim()
          : project.repoPath;

        const userMessage = this.chatRepo.addMessage({
          missionId,
          taskId: body.taskId || null,
          sender: 'USER',
          agentId: agent?.id || null,
          content: text,
          filesChanged: []
        });

        let agentMessage: any;
        try {
          const adapter = agent ? this.adapterRegistry.getByProvider(agent.provider) : undefined;
          if (!adapter) {
            throw new Error(`Adapter for agent "${requestedAgentId}" is not registered.`);
          }

          const history = this.chatRepo.listByMission(missionId, 8);
          const historyContext = history
            .slice(-6, -1)
            .map((h) => `[${h.sender}]: ${h.content}`)
            .join('\n');
          const conventions = loadProjectConventions(targetWorkspace);
          const isUmbrellaParent = !fs.existsSync(path.join(project.repoPath, '.git'));
          const parentConventions =
            targetWorkspace !== project.repoPath && isUmbrellaParent
              ? loadProjectConventions(project.repoPath)
              : { promptBlock: '' };

          const prompt = [
            `Mission: ${m.title}`,
            `Workspace: ${targetWorkspace}`,
            historyContext ? `Recent Conversation:\n${historyContext}` : '',
            `User Instruction:\n${text}`,
            parentConventions.promptBlock,
            conventions.promptBlock
          ].filter(Boolean).join('\n\n');

          const preSnap = await this.workspaceManager.takeSnapshot(targetWorkspace);
          const session = await adapter.createSession(agent.id, targetWorkspace);
          const handle = await adapter.sendTask(session.sessionId, {
            taskId: body.taskId || `chat-${missionId}`,
            title: `Chat: ${m.title}`,
            prompt,
            workspacePath: targetWorkspace
          });

          let responseText = '';
          for await (const ev of adapter.streamEvents(handle.executionId)) {
            if (ev.content) {
              responseText += ev.content;
              eventBus.publish('agent.stream_chunk' as any, {
                missionId,
                agentId: agent.id,
                chunk: ev.content
              });
            }
          }
          const result = await adapter.getResult(handle.executionId);
          if (!responseText.trim()) {
            responseText = result.output || (result.success ? 'Completed.' : 'Agent execution failed.');
          }
          const postSnap = await this.workspaceManager.takeSnapshot(targetWorkspace);
          const delta = this.workspaceManager.computeDelta(preSnap, postSnap);
          const filesChanged = Array.from(new Set([...delta.created, ...delta.modified, ...(result.filesChanged || [])]));

          agentMessage = this.chatRepo.addMessage({
            missionId,
            taskId: body.taskId || null,
            sender: result.success ? 'AGENT' : 'SYSTEM',
            agentId: agent.id,
            content: secretManager.redact(responseText),
            filesChanged
          });
        } catch (err: any) {
          agentMessage = this.chatRepo.addMessage({
            missionId,
            taskId: body.taskId || null,
            sender: 'SYSTEM',
            agentId: agent?.id || null,
            content: `Agent không thể thực thi: ${err.message}`,
            filesChanged: []
          });
        }

        eventBus.publish('mission.chat' as any, { missionId, agentMessage });
        return this.sendJson(req, res, 200, { userMessage, agentMessage });
      }
      // Anti Brain — status / issue order
      if (pathname.match(/^\/api\/missions\/[^/]+\/brain$/) && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.split('/')[3];
        const m = this.missionRepo.findById(missionId);
        if (!m) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const project = this.projectRepo.findById(m.projectId);
        const memory = project
          ? refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          : null;
        const tasks = this.taskRepo.listByMission(missionId);
        const status = this.brainService.getStatus({ mission: m, tasks, memory });
        return this.sendJson(req, res, 200, {
          ...status,
          summary: summarizeBrainForUi(status),
          promptPreview: this.brainService.formatPrompt({ mission: m, tasks, memory }).slice(0, 2000)
        });
      }
      if (pathname.match(/^\/api\/missions\/[^/]+\/brain\/order$/) && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:write')) return;
        const missionId = pathname.split('/')[3];
        const m = this.missionRepo.findById(missionId);
        if (!m) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const body = await this.parseJsonBody(req);
        try {
          const directive = this.brainService.recordAntiOrder({
            missionId,
            order: String(body.order || ''),
            rationale: String(body.rationale || ''),
            targetTaskId: body.targetTaskId ? String(body.targetTaskId) : null,
            createdBy: String(body.createdBy || 'antigravity'),
            payload: typeof body.payload === 'object' && body.payload ? body.payload : {}
          });
          this.auditRepo.log('system', 'AGENT', 'BRAIN_ORDER', 'missions', missionId, {
            order: directive.order,
            source: directive.source,
            rationale: directive.rationale
          });
          return this.sendJson(req, res, 201, { directive });
        } catch (err: any) {
          return this.sendJson(req, res, 400, { error: err.message || 'Invalid brain order' });
        }
      }

      if (pathname.startsWith('/api/missions/') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '');
        // Avoid swallowing /brain routes (already handled above)
        if (missionId.includes('/')) {
          return this.sendJson(req, res, 404, { error: `API endpoint not found: GET ${pathname}` });
        }
        const m = this.missionRepo.findById(missionId);
        if (!m) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const tasks = this.taskRepo.listByMission(missionId);
        const project = this.projectRepo.findById(m.projectId);
        const memory = project
          ? refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          : null;
        const brain = this.brainService.getStatus({ mission: m, tasks, memory });
        return this.sendJson(req, res, 200, {
          mission: m,
          tasks,
          brain: { summary: summarizeBrainForUi(brain), active: brain.active, memoryStatus: brain.memoryStatus }
        });
      }

      // Independent Review (Section 10.3, 10.4)
      if (pathname === '/api/review/evaluate' && method === 'POST') {
        if (!this.checkPermission(req, res, 'quality:read')) return;
        const body = await this.parseJsonBody(req);
        const task = this.taskRepo.findById(body.taskId);
        if (!task) return this.sendJson(req, res, 404, { error: 'Task not found' });
        const project = this.projectRepo.findById(task.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const report = await this.qualityEngine.verifyTask({
          task,
          project,
          commitSha: body.commitSha || 'HEAD'
        });
        const diff = await this.gitManager.getDiff(project.repoPath);
        const status = await this.gitManager.getStatus(project.repoPath);
        const assessment = await this.reviewEngine.evaluateTaskReview({
          task,
          project,
          verificationReport: report,
          modifiedFiles: status.modifiedFiles,
          diffContent: diff
        });
        return this.sendJson(req, res, 200, { assessment, verificationReport: report });
      }

      // Tasks
      if (pathname === '/api/tasks' && method === 'GET') {
        if (!this.checkPermission(req, res, 'task:read')) return;
        const projectId = parsedUrl.query.projectId as string | undefined;
        const status = parsedUrl.query.status as any;
        return this.sendJson(req, res, 200, this.taskRepo.list({ projectId, status }));
      }
      if (pathname === '/api/tasks' && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:create')) return;
        const body = await this.parseJsonBody(req);
        const created = this.taskRepo.create(body);
        return this.sendJson(req, res, 201, created);
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/status') && method === 'PATCH') {
        if (!this.checkPermission(req, res, 'task:update')) return;
        const taskId = pathname.replace('/api/tasks/', '').replace('/status', '');
        const body = await this.parseJsonBody(req);
        const task = this.taskRepo.findById(taskId);
        if (!task) return this.sendJson(req, res, 404, { error: 'Task not found' });
        const project = this.projectRepo.findById(task.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const updated = this.lifecycle.transitionTask(taskId, body.status, project, {
          resolutionSummary: body.resolutionSummary,
          leaseToken: body.leaseToken,
          humanApproved: body.humanApproved
        });
        return this.sendJson(req, res, 200, updated);
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/dispatch') && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:dispatch')) return;
        const taskId = pathname.replace('/api/tasks/', '').replace('/dispatch', '');
        const body = await this.parseJsonBody(req);
        const result = this.dispatcher.pushTask(taskId, body.agentId);
        return this.sendJson(req, res, result.success ? 200 : 400, result);
      }
      if ((pathname === '/api/tasks/pull' || pathname === '/api/dispatch/pull') && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:dispatch')) return;
        const body = await this.parseJsonBody(req);
        const result = this.dispatcher.pullTask(body.agentId);
        return this.sendJson(req, res, result.success ? 200 : 400, result);
      }
      if ((pathname === '/api/tasks/renew' || pathname === '/api/dispatch/renew') && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:dispatch')) return;
        const body = await this.parseJsonBody(req);
        const extensionMs = (body.durationSeconds || 300) * 1000;
        const success = this.taskRepo.renewLease(body.taskId, body.leaseToken, extensionMs);
        const task = this.taskRepo.findById(body.taskId);
        return this.sendJson(req, res, success ? 200 : 400, { success, expiresAt: task?.leaseExpiresAt });
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/approve') && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:approve')) return;
        const taskId = pathname.replace('/api/tasks/', '').replace('/approve', '');
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const session = (req as any).userSession as UserSession | undefined;
        const approverId = session?.username || 'admin';
        const result = await this.missionRunner.approveTaskCheckpoint(taskId, approverId, body.summary);
        return this.sendJson(req, res, 200, result);
      }
      if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/clarify') && method === 'POST') {
        if (!this.checkPermission(req, res, 'task:update')) return;
        const taskId = pathname.replace('/api/tasks/', '').replace('/clarify', '');
        const task = this.taskRepo.findById(taskId);
        if (!task) return this.sendJson(req, res, 404, { error: 'Task not found' });
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const question = String(body.question || '').trim();
        const answer = String(body.answer || '').trim();
        const actor = String(body.actor || 'TechLead');
        if (!question) return this.sendJson(req, res, 400, { error: 'question is required' });
        const existingClarifications = task.executionLogs.filter((l) => l.metadata?.type === 'CLARIFICATION').length;
        const round = existingClarifications + 1;
        this.taskRepo.appendLog(taskId, {
          timestamp: Date.now(),
          source: 'AGENT',
          level: 'INFO',
          message: `Làm rõ #${round}: ${question}${answer ? ` -> ${answer}` : ''}`,
          metadata: {
            type: 'CLARIFICATION',
            round,
            actor,
            question,
            answer: answer || null,
            status: answer ? 'DONE' : 'PENDING'
          }
        });
        eventBus.publish('task.updated' as any, { taskId, round });
        return this.sendJson(req, res, 200, { success: true, round, task: this.taskRepo.findById(taskId) });
      }
      if (pathname === '/api/metrics/costs' && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const tasks = this.taskRepo.list({});
        const missions = this.missionRepo.list({});
        const agents = this.agentRepo.list();
        const byMission = missions.map((m) => {
          const mTasks = tasks.filter((t) => t.missionId === m.id);
          const tokensUsed = mTasks.reduce((s, t) => s + (t.tokensUsed || 0), 0);
          const costUsd = mTasks.reduce((s, t) => s + (t.costUsd || 0), 0);
          const totalDurationMs = mTasks.reduce((s, t) => s + (t.completedAt && t.startedAt ? Math.max(0, t.completedAt - t.startedAt) : 0), 0);
          return { missionId: m.id, title: m.title, status: m.status, taskCount: mTasks.length, tokensUsed, costUsd, totalDurationMs };
        });
        const byAgent = agents.map((a) => {
          const aTasks = tasks.filter((t) => t.assignedAgentId === a.id);
          return {
            agentId: a.id,
            name: a.name,
            provider: a.provider,
            role: a.role,
            tasksCompleted: aTasks.filter((t) => t.status === 'DONE').length,
            tokensUsed: aTasks.reduce((s, t) => s + (t.tokensUsed || 0), 0),
            costUsd: aTasks.reduce((s, t) => s + (t.costUsd || 0), 0)
          };
        });
        const totalTokens = tasks.reduce((s, t) => s + (t.tokensUsed || 0), 0);
        const totalCostUsd = tasks.reduce((s, t) => s + (t.costUsd || 0), 0);
        return this.sendJson(req, res, 200, { totalTokens, totalCostUsd, byMission, byAgent });
      }
      if (pathname.startsWith('/api/tasks/') && method === 'GET') {
        if (!this.checkPermission(req, res, 'task:read')) return;
        const id = pathname.replace('/api/tasks/', '');
        const t = this.taskRepo.findById(id);
        if (!t) return this.sendJson(req, res, 404, { error: 'Task not found' });
        return this.sendJson(req, res, 200, t);
      }

      // Agents
      if (pathname === '/api/agents' && method === 'GET') {
        if (!this.checkPermission(req, res, 'agent:read')) return;
        return this.sendJson(req, res, 200, this.agentRepo.list());
      }
      if ((pathname === '/api/agents' || pathname === '/api/agents/register') && method === 'POST') {
        if (!this.checkPermission(req, res, 'agent:register')) return;
        const body = await this.parseJsonBody(req);
        const agent = this.agentRepo.register(body);
        return this.sendJson(req, res, 201, agent);
      }
      if (pathname.startsWith('/api/agents/') && pathname.endsWith('/heartbeat') && method === 'POST') {
        if (!this.checkPermission(req, res, 'agent:heartbeat')) return;
        const agentId = pathname.replace('/api/agents/', '').replace('/heartbeat', '');
        const body = await this.parseJsonBody(req);
        this.agentRepo.recordHeartbeat(agentId, body.currentTaskId);
        return this.sendJson(req, res, 200, { ok: true });
      }

      // Workflows
      if (pathname === '/api/workflows' && method === 'GET') {
        if (!this.checkPermission(req, res, 'workflow:read')) return;
        return this.sendJson(req, res, 200, this.workflowRepo.list());
      }
      if (pathname === '/api/workflows/start' && method === 'POST') {
        if (!this.checkPermission(req, res, 'workflow:start')) return;
        const body = await this.parseJsonBody(req);
        const instance = this.workflowEngine.startWorkflow(body);
        return this.sendJson(req, res, 201, instance);
      }
      if (pathname.startsWith('/api/workflows/') && pathname.endsWith('/approve') && method === 'POST') {
        if (!this.checkPermission(req, res, 'workflow:approve')) return;
        const wfId = pathname.replace('/api/workflows/', '').replace('/approve', '');
        const body = await this.parseJsonBody(req);
        const updated = this.workflowEngine.approveStep(wfId, body.stepId, body.approverId || 'human-operator');
        return this.sendJson(req, res, 200, updated);
      }

      // Workspace Locks
      if (pathname === '/api/workspace/locks' && method === 'GET') {
        if (!this.checkPermission(req, res, 'workspace:read')) return;
        return this.sendJson(req, res, 200, this.lockRepo.listActive());
      }
      if (pathname === '/api/workspace/locks/acquire' && method === 'POST') {
        if (!this.checkPermission(req, res, 'workspace:lock')) return;
        const body = await this.parseJsonBody(req);
        const lock = this.workspaceManager.acquireLock(body.filePath, body.agentId, body.taskId, body.projectId, body.ttlMs);
        return this.sendJson(req, res, 200, lock);
      }
      if (pathname === '/api/workspace/locks/release' && method === 'POST') {
        if (!this.checkPermission(req, res, 'workspace:lock')) return;
        const body = await this.parseJsonBody(req);
        const released = this.workspaceManager.releaseLock(body.filePath, body.agentId);
        return this.sendJson(req, res, 200, { released });
      }

      // Git Operations
      if (pathname === '/api/git/branches' && method === 'GET') {
        if (!this.checkPermission(req, res, 'git:read')) return;
        const repoPath = (parsedUrl.query.repoPath as string) || process.cwd();
        let currentBranch = 'main';
        let branches: string[] = [];
        let remoteUrl = '';
        let provider: string = 'github';
        try {
          currentBranch = await this.gitManager.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
          const rawBranches = await this.gitManager.runGit(repoPath, ['branch', '--format=%(refname:short)']);
          branches = rawBranches ? rawBranches.split('\n').map((b) => b.trim()).filter(Boolean) : [currentBranch];
          remoteUrl = await this.gitManager.runGit(repoPath, ['remote', 'get-url', 'origin']).catch(() => '');
          provider = await this.gitManager.detectProvider(repoPath);
        } catch {}
        return this.sendJson(req, res, 200, { repoPath, currentBranch, branches, remoteUrl, provider });
      }
      if (pathname === '/api/git/status' && method === 'GET') {
        if (!this.checkPermission(req, res, 'git:read')) return;
        const repoPath = (parsedUrl.query.repoPath as string) || process.cwd();
        const status = await this.gitManager.getStatus(repoPath);
        return this.sendJson(req, res, 200, status);
      }
      if (pathname === '/api/git/diff' && method === 'GET') {
        if (!this.checkPermission(req, res, 'git:read')) return;
        const repoPath = (parsedUrl.query.repoPath as string) || process.cwd();
        const diff = await this.gitManager.getDiff(repoPath);
        const diffHash = this.gitManager.computeDiffHash(diff);
        return this.sendJson(req, res, 200, { diff, diffHash });
      }
      if (pathname === '/api/git/commit' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:commit')) return;
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        const commitSha = await this.gitManager.createCommit(repoPath, body.message, body.author);
        return this.sendJson(req, res, 200, { commitSha });
      }
      if (pathname === '/api/git/push' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:push')) return;
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        const result = await this.gitManager.push(repoPath, body.remote, body.branch);
        return this.sendJson(req, res, 200, { result });
      }
      if (pathname === '/api/git/pr' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:pr')) return;
        const body = await this.parseJsonBody(req);
        const resPr = await this.gitManager.createPullRequest(body);
        return this.sendJson(req, res, resPr.success ? 200 : 400, resPr);
      }
      if (pathname === '/api/git/pull' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:commit')) return;
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        const result = await this.gitManager.pull(repoPath, body.remote || 'origin', body.branch);
        return this.sendJson(req, res, 200, { success: true, output: result });
      }
      if (pathname === '/api/git/merge' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:push')) return;
        const body = await this.parseJsonBody(req);
        const repoPath = body.repoPath || process.cwd();
        if (!body.sourceBranch) return this.sendJson(req, res, 400, { error: 'sourceBranch is required' });
        const result = await this.gitManager.mergeBranch(repoPath, body.sourceBranch, body.targetBranch);
        return this.sendJson(req, res, 200, { success: true, output: result });
      }
      if (pathname === '/api/git/pr/merge' && method === 'POST') {
        if (!this.checkPermission(req, res, 'git:pr')) return;
        const body = await this.parseJsonBody(req);
        const resMerge = await this.gitManager.mergePullRequest({
          repoPath: body.repoPath || process.cwd(),
          prNumber: Number(body.prNumber),
          provider: body.provider,
          mergeStrategy: body.mergeStrategy,
          token: body.token
        });
        return this.sendJson(req, res, resMerge.success ? 200 : 400, resMerge);
      }

      // Quality Engine
      if (pathname === '/api/quality/verify' && method === 'POST') {
        if (!this.checkPermission(req, res, 'quality:execute')) return;
        const body = await this.parseJsonBody(req);
        const task = this.taskRepo.findById(body.taskId);
        if (!task) return this.sendJson(req, res, 404, { error: 'Task not found' });
        const project = this.projectRepo.findById(task.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const report = await this.qualityEngine.verifyTask({
          task,
          project,
          commitSha: body.commitSha || 'latest-head',
          commands: body.commands
        });
        return this.sendJson(req, res, 200, report);
      }
      if (pathname.startsWith('/api/quality/checks/') && method === 'GET') {
        if (!this.checkPermission(req, res, 'quality:read')) return;
        const taskId = pathname.replace('/api/quality/checks/', '');
        const checks = this.qualityRepo.listByTask(taskId);
        return this.sendJson(req, res, 200, checks);
      }

      // Audit Logs
      if (pathname === '/api/audit' && method === 'GET') {
        if (!this.checkPermission(req, res, 'audit:read')) return;
        return this.sendJson(req, res, 200, this.auditRepo.list(100));
      }

      // Integrations
      if (pathname === '/api/integrations' && method === 'GET') {
        if (!this.checkPermission(req, res, 'agent:read')) return;
        const status = await this.adapterRegistry.discoverAll();
        return this.sendJson(req, res, 200, status);
      }

      // Database Management & Cursor Connection
      if (pathname === '/api/database/status' && method === 'GET') {
        if (!this.checkPermission(req, res, 'database:read')) return;
        const tables = (this.db as any).prepare(`
          SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC;
        `).all();
        const cursorStatus = CursorConnector.getStatus();
        const dbPath = process.env.PAMC_DB_PATH || path.resolve(process.cwd(), 'data', 'pamc.db');
        let fileSizeBytes = 0;
        try {
          if (fs.existsSync(dbPath)) fileSizeBytes = fs.statSync(dbPath).size;
        } catch {}
        return this.sendJson(req, res, 200, {
          dialect: 'SQLite (WAL Mode)',
          dbPath,
          fileSizeBytes,
          tablesCount: tables.length,
          tables: tables.map((t: any) => t.name),
          cursorMcpConnected: cursorStatus.connected,
          cursorConfigPath: cursorStatus.configPath
        });
      }

      if (pathname === '/api/database/schema' && method === 'GET') {
        if (!this.checkPermission(req, res, 'database:read')) return;
        const schemas = (this.db as any).prepare(`
          SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC;
        `).all();
        return this.sendJson(req, res, 200, schemas);
      }

      if (pathname === '/api/database/query' && method === 'POST') {
        if (!this.checkPermission(req, res, 'database:query')) return;
        const body = await this.parseJsonBody(req);
        const sql = String(body.sql || '').trim();
        const params = Array.isArray(body.params) ? body.params : [];
        const session = (req as any).userSession as UserSession;
        const role = session?.role || 'viewer';
        const environment = process.env.NODE_ENV === 'production' ? 'production' : 'development';

        this.policyGuard.assertQueryAllowed(sql, role, environment, session?.username || 'api-user');

        const isSelect = sql.toUpperCase().startsWith('SELECT') || sql.toUpperCase().startsWith('PRAGMA');
        if (isSelect) {
          const rows = (this.db as any).prepare(sql).all(...params);
          const maskedRows = rows.map((row: any) => {
            const clean: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              clean[k] = typeof v === 'string' ? secretManager.redact(v) : v;
            }
            return clean;
          });
          return this.sendJson(req, res, 200, { rowCount: maskedRows.length, rows: maskedRows });
        } else {
          const info = (this.db as any).prepare(sql).run(...params);
          return this.sendJson(req, res, 200, {
            success: true,
            changes: Number(info.changes),
            lastInsertRowid: Number(info.lastInsertRowid)
          });
        }
      }

      if (pathname === '/api/integrations/cursor/connect-db' && method === 'POST') {
        if (!this.checkPermission(req, res, 'integration:manage')) return;
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const result = CursorConnector.connect(body);
        eventBus.publish('cursor.connected' as any, { timestamp: Date.now(), result });
        return this.sendJson(req, res, result.success ? 200 : 500, result);
      }

      if (pathname === '/api/integrations/cursor/disconnect-db' && method === 'POST') {
        if (!this.checkPermission(req, res, 'integration:manage')) return;
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const result = CursorConnector.disconnect(body);
        return this.sendJson(req, res, 200, result);
      }

      if (pathname === '/api/integrations/cursor/status' && method === 'GET') {
        if (!this.checkPermission(req, res, 'agent:read')) return;
        const mcpStatus = CursorConnector.getStatus();
        const cursorAdapter = this.adapterRegistry.getByProvider('cursor') as any;
        const authStatus = cursorAdapter?.checkAuthStatus ? await cursorAdapter.checkAuthStatus() : { authenticated: false };
        return this.sendJson(req, res, 200, {
          mcp: mcpStatus,
          cli: {
            binary: cursorAdapter?.getBinaryPath?.() || null,
            ...authStatus
          }
        });
      }

      if (pathname === '/api/integrations/jira/import' && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:create')) return;
        const body = await this.parseJsonBody(req);
        const issueKey = String(body.issueKey || '').trim().toUpperCase();
        const projectId = String(body.projectId || '').trim();
        const mode = String(body.mode || 'auto');
        if (!issueKey) return this.sendJson(req, res, 400, { error: 'issueKey is required (e.g. NTSALES-6930)' });
        if (!projectId) return this.sendJson(req, res, 400, { error: 'projectId is required' });

        const project = this.projectRepo.findById(projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const workspacePath = typeof body.subProjectPath === 'string' && body.subProjectPath.trim()
          ? body.subProjectPath.trim()
          : project.repoPath;

        let issue;
        if (mode === 'rest' || (mode === 'auto' && jiraImporter.constructor && (await import('../planning/jira-importer.js')).JiraImporter.hasDirectConfig())) {
          issue = await jiraImporter.fetchIssueDirect(issueKey);
        } else {
          const cursorAdapter = this.adapterRegistry.getByProvider('cursor');
          if (!cursorAdapter) {
            return this.sendJson(req, res, 400, { error: 'Cursor adapter not registered and JIRA_API_TOKEN not set.' });
          }
          issue = await jiraImporter.fetchIssueViaCursor(issueKey, workspacePath, cursorAdapter);
        }

        const created = await this.missionEngine.createMission({
          projectId: project.id,
          title: `${issue.key} — ${issue.summary}`,
          description: issue.description,
          priority: issue.priority,
          riskLevel: issue.riskLevel,
          acceptanceCriteria: issue.acceptanceCriteria,
          gitBranch: `feature/${issue.key.toLowerCase()}`
        });

        this.auditRepo.log('system', 'USER', 'JIRA_IMPORT', 'missions', created.mission.id, {
          issueKey: issue.key,
          source: issue.source
        });

        return this.sendJson(req, res, 201, { issue, mission: created.mission, tasks: created.tasks });
      }

      if (pathname === '/api/integrations/ide-sessions' && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const projects = this.projectRepo.list();
        const existingMissions = this.missionRepo.list({});
        const importedIds = new Set(
          existingMissions
            .map((m) => m.context?.ideSessionId)
            .filter((id): id is string => typeof id === 'string')
        );

        const antigravity = ideSessionWatcher.scanAntigravitySessions(projects, 12).map((s) => ({
          ...s,
          alreadyImported: importedIds.has(s.sessionId)
        }));
        const cursor = ideSessionWatcher.scanCursorSessions(projects, 12).map((s) => ({
          ...s,
          alreadyImported: importedIds.has(s.sessionId)
        }));

        return this.sendJson(req, res, 200, { antigravity, cursor });
      }

      if (pathname === '/api/integrations/ide-sessions/import' && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:create')) return;
        const body = await this.parseJsonBody(req);
        const sessions = Array.isArray(body.sessions) ? body.sessions : [body];
        const projects = this.projectRepo.list();
        const existingMissions = this.missionRepo.list({});
        const importedIds = new Set(
          existingMissions
            .map((m) => m.context?.ideSessionId)
            .filter((id): id is string => typeof id === 'string')
        );

        const imported: any[] = [];
        for (const s of sessions) {
          if (!s.sessionId || importedIds.has(s.sessionId)) continue;
          const projId = s.projectId || s.matchedProjectId || projects[0]?.id;
          if (!projId) continue;

          const created = await this.missionEngine.createMission({
            projectId: projId,
            title: `[${String(s.provider || 'IDE').toUpperCase()}] ${String(s.title || 'IDE Session')}`,
            description: String(s.firstPrompt || s.title || ''),
            priority: 'MEDIUM',
            riskLevel: 'LOW',
            autoPlan: false,
            context: {
              ideSessionId: s.sessionId,
              ideProvider: s.provider,
              importedFromIde: true
            }
          });

          // Create a tracked task reflecting the IDE work and save initial chat context
          const agentId = s.provider === 'cursor' ? 'agent-cursor' : 'agent-antigravity';
          this.taskRepo.create({
            projectId: projId,
            missionId: created.mission.id,
            title: `[${s.provider === 'cursor' ? 'Cursor IDE' : 'Antigravity IDE'}] ${String(s.title || 'Session Task')}`,
            description: String(s.firstPrompt || ''),
            status: 'IN_PROGRESS',
            priority: 'MEDIUM',
            riskLevel: 'LOW',
            requiredRole: s.provider === 'cursor' ? 'SOFTWARE_ENGINEER' : 'ARCHITECT',
            requiredSpecialization: 'TYPESCRIPT',
            assignedAgentId: agentId,
            dependencies: [],
            acceptanceCriteria: ['Synced from local IDE conversation'],
            filesAffected: [],
            startedAt: s.updatedAt || Date.now()
          });

          this.chatRepo.addMessage({
            missionId: created.mission.id,
            sender: 'USER',
            agentId,
            content: String(s.firstPrompt || s.title || ''),
            filesChanged: []
          });

          importedIds.add(s.sessionId);
          imported.push(created.mission);
        }

        return this.sendJson(req, res, 201, { importedCount: imported.length, imported });
      }

      if (pathname === '/api/system/shutdown' && method === 'POST') {
        const session = this.checkPermission(req, res, 'system:manage');
        if (!session) return;
        this.auditRepo.log(session.username, 'USER', 'SYSTEM_SHUTDOWN', 'system', 'pamc-server', {
          reason: 'Requested via Web/API control'
        });
        this.sendJson(req, res, 200, { success: true, message: 'PAMC server is shutting down...' });
        setTimeout(async () => {
          try {
            const pidFile = path.resolve(process.cwd(), 'data', 'pamc.pid');
            if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
            await this.stop();
            this.db.close();
          } catch {}
          if (process.env.NODE_ENV !== 'test') {
            process.exit(0);
          }
        }, 150);
        return;
      }

      if (pathname.startsWith('/api/')) {
        return this.sendJson(req, res, 404, { error: `API endpoint not found: ${method} ${pathname}` });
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
      this.sendJson(req, res, 404, { error: `Endpoint not found: ${method} ${pathname}` });
    } catch (err: any) {
      this.sendJson(req, res, 500, { error: err.message || 'Internal Server Error' });
    }
  }

  async start(): Promise<void> {
    // Ensure administrator account is securely bootstrapped with accessible credentials
    const adminPassword = process.env.PAMC_ADMIN_PASSWORD || 'admin';
    sessionManager.bootstrapAdmin({
      username: 'admin',
      password: adminPassword,
      forceReset: true
    });

    // Rehydrate and recover in-flight tasks and expired leases on boot
    await this.missionRunner.rehydrate().catch(() => {});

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
