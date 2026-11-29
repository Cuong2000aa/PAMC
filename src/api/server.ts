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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  ProjectChatRepository,
  MissionDirectiveRepository
} from '../db/repositories.js';
import { BrainService } from '../brain/brain-service.js';
import { RoutingTelemetryRepository } from '../routing/telemetry-repo.js';
import { PagbrRouter } from '../routing/router.js';
import { computePromptConfigHash } from '../routing/versioning.js';

const execFileAsync = promisify(execFile);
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
import { listPulses } from '../execution/execution-pulse.js';
import { ZombieWatchdog } from '../execution/zombie-watchdog.js';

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
  public projectChatRepo: ProjectChatRepository;
  public directiveRepo: MissionDirectiveRepository;
  public brainService: BrainService;
  public routingTelemetryRepo: RoutingTelemetryRepository;
  public pagbrRouter: PagbrRouter;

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
  private zombieWatchdog: ZombieWatchdog;
  private externalPushCheckCache = new Map<string, number>();

  private getMissionScopedFiles(mission: any, tasks: any[]): string[] {
    const candidateSet = new Set<string>();
    const addIfFilePath = (p: string) => {
      const clean = p.trim().replace(/^\.\//, '');
      if (!clean || clean.endsWith('/')) return;
      candidateSet.add(clean);
    };
    const descMatches =
      (mission.description || '').match(
        /\b(?:lib|src|test|integration_test|docs|scripts|android|ios)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+\b/g
      ) || [];
    for (const mPath of descMatches) addIfFilePath(mPath);

    // Only include task-level specific paths (skip generic template root manifests like pubspec.yaml unless mentioned in description)
    for (const t of tasks) {
      for (const f of t.filesAffected || []) {
        const clean = String(f || '').trim().replace(/^\.\//, '');
        if (!clean || clean.endsWith('/')) continue;
        if (!clean.includes('/') && descMatches.length > 0) continue;
        candidateSet.add(clean);
      }
    }
    return Array.from(candidateSet);
  }

  private async detectAndRecordExternalPush(mission: any, forceCheck: boolean = false): Promise<any> {
    if (!mission || mission.deliveryUrl) return mission;
    const now = Date.now();
    const lastCheck = this.externalPushCheckCache.get(mission.id) || 0;
    if (!forceCheck && now - lastCheck < 10_000) return mission;
    this.externalPushCheckCache.set(mission.id, now);

    const tasks = this.taskRepo.listByMission(mission.id);
    const allTasksDone = tasks.length > 0 && tasks.every((t) => t.status === 'DONE' || t.status === 'DELIVERED');
    if (!allTasksDone && mission.status !== 'COMPLETED') return mission;

    const project = this.projectRepo.findById(mission.projectId);
    if (!project) return mission;
    const repoPath =
      (typeof mission.context?.targetRepoPath === 'string' && mission.context.targetRepoPath.trim()) ||
      project.repoPath;
    if (!repoPath || !fs.existsSync(path.join(repoPath, '.git'))) return mission;

    const scopedFiles = this.getMissionScopedFiles(mission, tasks);
    if (scopedFiles.length === 0) return mission;

    try {
      const gitStatus = await this.gitManager.getStatus(repoPath);
      const dirtyFiles = new Set<string>([...gitStatus.modifiedFiles, ...gitStatus.untrackedFiles]);
      // Only consider pushed if none of the mission's scoped files remain dirty locally
      const anyScopedDirty = scopedFiles.some((f) => dirtyFiles.has(f));
      if (anyScopedDirty) return mission;

      const branch = gitStatus.branch || mission.gitBranch || 'main';
      const remoteRef = `origin/${branch}`;
      const sinceEpoch = Math.floor((mission.createdAt || now) / 1000) - 3600;
      const logOut = await this.gitManager
        .runGit(repoPath, [
          'log',
          remoteRef,
          '-n',
          '15',
          `--since=${sinceEpoch}`,
          '--format=%H|%s',
          '--',
          ...scopedFiles
        ])
        .catch(() => '');

      const firstLine = logOut.split('\n').find((l) => l.trim().length > 0);
      if (!firstLine) return mission;

      const [sha, ...msgParts] = firstLine.split('|');
      const commitMsg = msgParts.join('|').trim();
      const deliveryUrl = `git://${remoteRef}#${sha.slice(0, 7)}`;

      mission.context = {
        ...(mission.context || {}),
        externalPushDetected: {
          sha,
          branch,
          remoteRef,
          message: commitMsg,
          detectedAt: now,
          scopedFiles
        }
      };
      this.missionRepo.update(mission);

      return this.missionEngine.deliverMission({
        missionId: mission.id,
        deliveryUrl
      });
    } catch {
      return mission;
    }
  }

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
    this.projectChatRepo = new ProjectChatRepository(db);
    this.directiveRepo = new MissionDirectiveRepository(db);
    this.brainService = new BrainService(this.directiveRepo, this.missionRepo);
    this.routingTelemetryRepo = new RoutingTelemetryRepository(db);
    this.pagbrRouter = new PagbrRouter(this.routingTelemetryRepo, {
      mode: (process.env.PAMC_ROUTING_MODE as any) || 'ACTIVE'
    });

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
      this.brainService,
      this.pagbrRouter
    );
    this.zombieWatchdog = new ZombieWatchdog(this.taskRepo, this.agentRepo, this.lockRepo);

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

      // PAGBR Routing Control & Benchmark Endpoints (authenticated)
      if (pathname === '/api/routing/mode' && method === 'GET') {
        if (!this.checkPermission(req, res, 'system:read')) return;
        return this.sendJson(req, res, 200, {
          mode: this.pagbrRouter.getMode(),
          policy: this.pagbrRouter.getPolicy(),
          activeConfigVersion: this.routingTelemetryRepo.getActiveRouterConfigVersion() || null
        });
      }

      if (pathname === '/api/routing/mode' && method === 'POST') {
        if (!this.checkPermission(req, res, 'system:admin')) return;
        const body = await this.parseJsonBody(req);
        const mode = String(body.mode || '').toUpperCase();
        if (!['BASELINE', 'SHADOW', 'CANARY', 'ACTIVE'].includes(mode)) {
          return this.sendJson(req, res, 400, { error: 'Invalid mode; expected BASELINE | SHADOW | CANARY | ACTIVE' });
        }
        const canaryRate = typeof body.canaryRate === 'number' ? body.canaryRate : undefined;
        this.pagbrRouter.setMode(mode as any, canaryRate, 'api');
        return this.sendJson(req, res, 200, {
          mode: this.pagbrRouter.getMode(),
          policy: this.pagbrRouter.getPolicy(),
          activeConfigVersion: this.routingTelemetryRepo.getActiveRouterConfigVersion() || null
        });
      }

      if (pathname === '/api/routing/stats' && method === 'GET') {
        if (!this.checkPermission(req, res, 'system:read')) return;
        const agentId = parsedUrl.query.agentId ? String(parsedUrl.query.agentId) : undefined;
        return this.sendJson(req, res, 200, {
          stats: this.routingTelemetryRepo.listCapabilityStats(agentId)
        });
      }

      if (pathname === '/api/routing/decisions' && method === 'GET') {
        if (!this.checkPermission(req, res, 'system:read')) return;
        const limit = Math.min(200, Math.max(1, Number(parsedUrl.query.limit || 50)));
        return this.sendJson(req, res, 200, {
          decisions: this.routingTelemetryRepo.listRecentDecisions(limit)
        });
      }

      if (pathname === '/api/routing/benchmark' && method === 'GET') {
        if (!this.checkPermission(req, res, 'system:read')) return;
        const windowDays = Math.min(90, Math.max(1, Number(parsedUrl.query.windowDays || 14)));
        return this.sendJson(req, res, 200, this.routingTelemetryRepo.getBenchmarkSummary(windowDays));
      }

      if (pathname === '/api/routing/simulate' && method === 'POST') {
        if (!this.checkPermission(req, res, 'system:read')) return;
        const body = await this.parseJsonBody(req);
        const simTask: any = {
          id: `sim-${Date.now()}`,
          projectId: String(body.projectId || 'sim'),
          title: String(body.title || 'Simulated Task'),
          description: String(body.description || ''),
          status: 'READY',
          priority: String(body.priority || 'MEDIUM'),
          riskLevel: String(body.riskLevel || 'MEDIUM'),
          requiredRole: String(body.requiredRole || 'SOFTWARE_ENGINEER'),
          requiredSpecialization: String(body.requiredSpecialization || 'TYPESCRIPT'),
          dependencies: [],
          acceptanceCriteria: [],
          filesAffected: Array.isArray(body.filesAffected) ? body.filesAffected : [],
          executionLogs: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        const agents = this.agentRepo.list();
        const evalRes = this.pagbrRouter.evaluateSingle({
          task: simTask,
          agents,
          recordTelemetry: false
        });
        return this.sendJson(req, res, 200, {
          profile: evalRes.profile,
          selectedAgentId: evalRes.result.selected?.id || null,
          propensity: evalRes.result.propensity,
          ranked: evalRes.result.ranked,
          hardGateFiltered: evalRes.result.hardGateFiltered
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

      // POST /api/auth/local-session (opt-in local loopback UI convenience; never enabled in tests/remote)
      if (pathname === '/api/auth/local-session' && method === 'POST') {
        const remote = req.socket.remoteAddress || '';
        const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        const isLocalHost = this.config.host === '127.0.0.1' || this.config.host === 'localhost';
        if (process.env.PAMC_LOCAL_AUTO_LOGIN !== '1' || !isLoopback || !isLocalHost) {
          return this.sendJson(req, res, 403, { error: 'Local auto-login is disabled' });
        }
        const session = sessionManager.authenticate('admin', process.env.PAMC_ADMIN_PASSWORD || 'admin');
        if (!session) {
          return this.sendJson(req, res, 401, { error: 'Auto-login failed; please sign in manually' });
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

      // Project-level IDE Chat (Anti / Cursor direct command & mission dispatch)
      if (pathname.startsWith('/api/projects/') && pathname.endsWith('/chat') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const projectId = pathname.replace('/api/projects/', '').replace('/chat', '');
        const p = this.projectRepo.findById(projectId);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        return this.sendJson(req, res, 200, this.projectChatRepo.listByProject(projectId, 100));
      }
      if (pathname.startsWith('/api/projects/') && pathname.endsWith('/chat') && method === 'DELETE') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const projectId = pathname.replace('/api/projects/', '').replace('/chat', '');
        this.projectChatRepo.clearByProject(projectId);
        return this.sendJson(req, res, 200, { success: true });
      }
      if (pathname.startsWith('/api/projects/') && pathname.endsWith('/chat/dispatch-mission') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:create')) return;
        const projectId = pathname.replace('/api/projects/', '').replace('/chat/dispatch-mission', '');
        const p = this.projectRepo.findById(projectId);
        if (!p) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const body = await this.parseJsonBody(req);
        const title = String(body.title || 'Task từ Chat IDE').trim().slice(0, 120);
        const description = String(body.description || title).trim();
        const autoRun = Boolean(body.autoRun);
        const targetWorkspace =
          typeof body.subProjectPath === 'string' && body.subProjectPath.trim() && fs.existsSync(body.subProjectPath.trim())
            ? body.subProjectPath.trim()
            : p.repoPath;
        const mem = getProjectMemory(p);
        const wsKey = path.resolve(targetWorkspace);
        const antiId = mem.antigravityConversationsByPath?.[wsKey] || mem.antigravityConversationId || undefined;
        const created = await this.missionEngine.createMission({
          projectId: p.id,
          title,
          description,
          priority: body.priority || 'HIGH',
          riskLevel: body.riskLevel || 'MEDIUM',
          context: {
            ...(targetWorkspace !== p.repoPath ? { targetRepoPath: targetWorkspace } : {}),
            ...(antiId ? { antigravityConversationId: antiId } : {}),
            ...(mem.cursorChatId ? { cursorChatId: mem.cursorChatId } : {}),
            ...(mem.cursorChatName ? { cursorChatName: mem.cursorChatName } : {})
          }
        });
        if (autoRun) {
          this.missionRunner.executeMission(created.mission.id, { autoDeliver: false }).catch(() => {});
        }
        const sysMsg = this.projectChatRepo.addMessage({
          projectId: p.id,
          sender: 'SYSTEM',
          agentId: null,
          content: `Đã tạo Mission "${created.mission.title}" (${created.tasks.length} tasks)${autoRun ? ' và đang kích chạy tự động.' : '.'}`,
          metadata: {
            missionId: created.mission.id,
            missionTitle: created.mission.title,
            taskCount: created.tasks.length,
            autoRun
          }
        });
        eventBus.publish('project.chat' as any, { projectId: p.id, agentMessage: sysMsg });
        return this.sendJson(req, res, 201, { mission: created.mission, tasks: created.tasks, systemMessage: sysMsg });
      }
      if (pathname.startsWith('/api/projects/') && pathname.endsWith('/chat') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const projectId = pathname.replace('/api/projects/', '').replace('/chat', '');
        const project = this.projectRepo.findById(projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const body = await this.parseJsonBody(req);
        const text = String(body.message || '').trim();
        const incomingFiles = Array.isArray(body.files) ? body.files : [];
        if (!text && incomingFiles.length === 0) {
          return this.sendJson(req, res, 400, { error: 'message or files is required' });
        }

        const requestedAgentId = String(body.agentId || 'agent-antigravity');
        const agent = this.agentRepo.findById(requestedAgentId) || this.agentRepo.list()[0];
        const targetWorkspace =
          typeof body.subProjectPath === 'string' && body.subProjectPath.trim() && fs.existsSync(body.subProjectPath.trim())
            ? body.subProjectPath.trim()
            : project.repoPath;

        const { resolveMissionPacketDir, saveMissionAttachments } = await import('../missions/mission-packet.js');
        const chatPacket = resolveMissionPacketDir(
          { id: `proj-${project.id}`, title: 'project-chat', context: { packetDir: 'docs/missions/project-chat' } },
          project.repoPath,
          targetWorkspace
        );
        let savedFiles: string[] = [];
        if (incomingFiles.length > 0) {
          const saved = saveMissionAttachments({
            absoluteDir: chatPacket.absoluteDir,
            files: incomingFiles,
            noteText: text
          });
          savedFiles = saved.savedFiles;
        }

        const userMsg = this.projectChatRepo.addMessage({
          projectId: project.id,
          sender: 'USER',
          agentId: agent?.id || null,
          content: [text, savedFiles.length ? `[Đính kèm: ${savedFiles.map((f) => `docs/missions/project-chat/${f}`).join(', ')}]` : '']
            .filter(Boolean)
            .join('\n'),
          filesChanged: savedFiles.map((f) => `docs/missions/project-chat/${f}`)
        });

        let agentMessage: any;
        let createdMission: any = null;
        try {
          const adapter = agent ? this.adapterRegistry.getByProvider(agent.provider) : undefined;
          if (!adapter) {
            throw new Error(`Adapter for agent "${requestedAgentId}" is not registered.`);
          }

          const { formatProjectMemoryForPrompt } = await import('../memory/project-memory.js');
          const { formatGraphifyMissionSlice } = await import('../memory/graphify-reader.js');
          const { resolveWorkspaceConversation } = await import('../adapters/antigravity-projects.js');
          const { isCursorChatId } = await import('../adapters/cursor-chat-bind.js');

          const mem = refreshMemoryFreshness(getProjectMemory(project), targetWorkspace);
          const wsKey = path.resolve(targetWorkspace);
          const rootKey = path.resolve(project.repoPath);
          const candidateAntiId =
            (typeof mem.antigravityConversationsByPath?.[wsKey] === 'string' && mem.antigravityConversationsByPath[wsKey].trim()
              ? mem.antigravityConversationsByPath[wsKey].trim()
              : '') ||
            (wsKey === rootKey && typeof mem.antigravityConversationId === 'string' && mem.antigravityConversationId.trim()
              ? mem.antigravityConversationId.trim()
              : '');
          const antiResolved =
            agent.provider === 'antigravity'
              ? resolveWorkspaceConversation(targetWorkspace, candidateAntiId || undefined)
              : { conversationId: null };
          const chatCursorId =
            typeof mem.cursorChatId === 'string' && isCursorChatId(mem.cursorChatId) ? mem.cursorChatId.trim() : '';

          const history = this.projectChatRepo.listByProject(project.id, 18);
          const recentTurns = history.slice(0, -1).slice(-14);
          let budget = 12_000;
          const formattedTurns: string[] = [];
          for (let i = recentTurns.length - 1; i >= 0; i--) {
            const h = recentTurns[i];
            const speaker =
              h.sender === 'USER'
                ? 'USER'
                : h.sender === 'SYSTEM'
                  ? 'PAMC'
                  : h.agentId === 'agent-cursor'
                    ? 'Cursor'
                    : 'Antigravity';
            const maxTurnChars = i >= recentTurns.length - 4 ? 2400 : 600;
            const bodyText = h.content.length > maxTurnChars ? `${h.content.slice(0, maxTurnChars)}…` : h.content;
            const line = `[${speaker}]: ${bodyText}`;
            if (budget - line.length < 0 && formattedTurns.length > 0) break;
            budget -= line.length;
            formattedTurns.unshift(line);
          }
          const historyContext = formattedTurns.join('\n\n');
          const conventions = loadProjectConventions(targetWorkspace);
          const graphifySlice = formatGraphifyMissionSlice(targetWorkspace, text);
          const selfName = agent.provider === 'cursor' ? 'Cursor' : 'Antigravity';
          const peerName = agent.provider === 'cursor' ? 'Antigravity' : 'Cursor';

          const pamcCommandGuide = [
            '## PAMC Cross-Agent Bridge & Command Protocol',
            `Bạn là **${selfName}**, đang làm việc chung với **${peerName}** trên cùng 1 Project Chat do PAMC điều phối.`,
            `- Các dòng \`[${peerName}]:\` bên dưới là phân tích/kết quả từ agent đồng đội vừa chạy trước đó — hãy kế thừa trực tiếp ngữ cảnh, file path và quyết định đó (chỉ sửa lại nếu kiểm chứng trong code thấy sai lệch).`,
            '- Nếu User yêu cầu TẠO TASK / TẠO MISSION trên PAMC (hoặc bảo tạo và chạy luôn), hãy trả lời ngắn gọn rồi thêm ĐÚNG 1 block JSON ở cuối:',
            '```pamc-action',
            '{"action":"create_mission","title":"<tiêu đề ngắn>","description":"<mô tả kỹ thuật rõ ràng>","priority":"HIGH","riskLevel":"MEDIUM","autoRun":true}',
            '```',
            'Chỉ đặt "autoRun": true nếu User bảo chạy/làm luôn; nếu chỉ bảo tạo/lập kế hoạch thì đặt "autoRun": false.'
          ].join('\n');

          const prompt = [
            `Project: ${project.name}`,
            `Workspace: ${targetWorkspace}`,
            pamcCommandGuide,
            formatProjectMemoryForPrompt(mem),
            graphifySlice,
            savedFiles.length ? `Attached files in docs/missions/project-chat/: ${savedFiles.join(', ')}` : '',
            historyContext ? `Recent Chat:\n${historyContext}` : '',
            `User Message:\n${text || 'Đọc các file vừa đính kèm.'}`,
            conventions.promptBlock
          ]
            .filter(Boolean)
            .join('\n\n');

          const activeAgentCfg = this.routingTelemetryRepo.getActiveAgentConfigVersion(agent.id);
          const session = await adapter.createSession(agent.id, targetWorkspace);
          const handle = await adapter.sendTask(session.sessionId, {
            taskId: `pchat-${project.id}-${Date.now()}`,
            title: `Chat: ${project.name}`,
            prompt,
            workspacePath: targetWorkspace,
            context: {
              antigravityConversationId: antiResolved.conversationId || undefined,
              cursorChatId: chatCursorId || undefined,
              cursorChatName: mem.cursorChatName || undefined,
              model: activeAgentCfg?.modelId || undefined,
              reasoningEffort: activeAgentCfg?.metadata?.effort || undefined
            }
          });

          let responseText = '';
          for await (const ev of adapter.streamEvents(handle.executionId)) {
            if (ev.content) responseText += ev.content;
          }
          const result = await adapter.getResult(handle.executionId);
          if (!responseText.trim()) {
            responseText = result.output || (result.success ? 'Completed.' : 'Agent execution failed.');
          }

          // Persist updated thread IDs back to Project Memory
          if (result.output) {
            const antiMatch = result.output.match(/PAMC_ANTI_CONVERSATION_ID=([^\s\r\n]+)/i);
            const cursorMatch = result.output.match(/PAMC_CURSOR_CHAT_ID=([0-9a-f-]{36})/i);
            const nextMem = { ...getProjectMemory(project) };
            let memChanged = false;
            if (antiMatch?.[1]) {
              if (wsKey === rootKey && nextMem.antigravityConversationId !== antiMatch[1]) {
                nextMem.antigravityConversationId = antiMatch[1];
                memChanged = true;
              }
              const byPath = { ...(nextMem.antigravityConversationsByPath || {}) };
              if (byPath[wsKey] !== antiMatch[1]) {
                byPath[wsKey] = antiMatch[1];
                nextMem.antigravityConversationsByPath = byPath;
                memChanged = true;
              }
            }
            if (cursorMatch?.[1] && nextMem.cursorChatId !== cursorMatch[1]) {
              nextMem.cursorChatId = cursorMatch[1];
              memChanged = true;
            }
            if (memChanged) {
              nextMem.updatedAt = Date.now();
              nextMem.updatedBy = 'system';
              this.projectRepo.updateProjectMemory(project.id, nextMem);
            }
          }

          // Parse optional ```pamc-action { ... } ``` block to create/run Mission automatically
          let actionMeta: Record<string, unknown> = {};
          const actionMatch = responseText.match(/```pamc-action\s*([\s\S]*?)```/i);
          if (actionMatch?.[1]) {
            try {
              const act = JSON.parse(actionMatch[1].trim());
              if (act && (act.action === 'create_mission' || act.action === 'create_and_run_mission' || act.action === 'create_task')) {
                const liveMem = getProjectMemory(this.projectRepo.findById(project.id) || project);
                const boundAnti = liveMem.antigravityConversationsByPath?.[wsKey] || liveMem.antigravityConversationId || undefined;
                const autoRun = act.action === 'create_and_run_mission' || Boolean(act.autoRun);
                const created = await this.missionEngine.createMission({
                  projectId: project.id,
                  title: String(act.title || text.slice(0, 80) || 'Mission from Chat').trim(),
                  description: String(act.description || text).trim(),
                  priority: act.priority || 'HIGH',
                  riskLevel: act.riskLevel || 'MEDIUM',
                  context: {
                    ...(targetWorkspace !== project.repoPath ? { targetRepoPath: targetWorkspace } : {}),
                    ...(boundAnti ? { antigravityConversationId: boundAnti } : {}),
                    ...(liveMem.cursorChatId ? { cursorChatId: liveMem.cursorChatId } : {}),
                    ...(liveMem.cursorChatName ? { cursorChatName: liveMem.cursorChatName } : {})
                  }
                });
                createdMission = created.mission;
                if (autoRun) {
                  this.missionRunner.executeMission(created.mission.id, { autoDeliver: false }).catch(() => {});
                }
                actionMeta = {
                  missionId: created.mission.id,
                  missionTitle: created.mission.title,
                  taskCount: created.tasks.length,
                  autoRun
                };
              }
            } catch {}
          }

          const cleanReply = responseText
            .replace(/\n?PAMC_ANTI_CONVERSATION_ID=[^\s\r\n]+/gi, '')
            .replace(/\n?PAMC_CURSOR_CHAT_ID=[^\s\r\n]+/gi, '')
            .trim();

          let quotaAlert: any = null;
          if (!result.success) {
            const { detectQuotaExhaustion } = await import('../adapters/quota-guard.js');
            const quota = detectQuotaExhaustion(agent.provider, cleanReply || responseText);
            if (quota.isQuotaError) {
              quotaAlert = { provider: agent.provider, summary: quota.summary, detail: quota.detail };
              eventBus.publish('agent.quota_exhausted' as any, {
                projectId: project.id,
                agentId: agent.id,
                provider: agent.provider,
                summary: quota.summary,
                detail: quota.detail,
                timestamp: Date.now()
              });
            }
          }

          agentMessage = this.projectChatRepo.addMessage({
            projectId: project.id,
            sender: result.success ? 'AGENT' : 'SYSTEM',
            agentId: agent.id,
            content: secretManager.redact(quotaAlert ? `${quotaAlert.summary}\n\n${cleanReply || responseText}` : (cleanReply || responseText)),
            filesChanged: result.filesChanged || [],
            metadata: { ...actionMeta, ...(quotaAlert ? { quotaExhausted: true, provider: agent.provider } : {}) }
          });

          eventBus.publish('project.chat' as any, { projectId: project.id, agentMessage, createdMission, quotaAlert });
          return this.sendJson(req, res, 200, { userMessage: userMsg, agentMessage, createdMission, quotaAlert });
        } catch (err: any) {
          const { detectQuotaExhaustion } = await import('../adapters/quota-guard.js');
          const quota = detectQuotaExhaustion(agent?.provider || 'agent', err?.message || String(err));
          const quotaAlert = quota.isQuotaError
            ? { provider: agent?.provider, summary: quota.summary, detail: quota.detail }
            : null;
          if (quotaAlert) {
            eventBus.publish('agent.quota_exhausted' as any, {
              projectId: project.id,
              agentId: agent?.id,
              provider: agent?.provider,
              summary: quota.summary,
              detail: quota.detail,
              timestamp: Date.now()
            });
          }
          agentMessage = this.projectChatRepo.addMessage({
            projectId: project.id,
            sender: 'SYSTEM',
            agentId: agent?.id || null,
            content: quotaAlert ? `${quotaAlert.summary}\n\n${err.message}` : `Agent không thể thực thi: ${err.message}`,
            filesChanged: [],
            metadata: quotaAlert ? { quotaExhausted: true, provider: agent?.provider } : {}
          });
          eventBus.publish('project.chat' as any, { projectId: project.id, agentMessage, createdMission, quotaAlert });
          return this.sendJson(req, res, 200, { userMessage: userMsg, agentMessage, createdMission, quotaAlert });
        }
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
      // One-click: reset FAILED/zombie → READY + start Autonomous (non-blocking)
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/rerun') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/rerun', '');
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const result = this.missionRunner.armAndRerunMission(missionId, body);
        return this.sendJson(req, res, result.status === 'ERROR' ? 404 : 200, result);
      }
      if (pathname === '/api/missions/rehydrate' && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const result = await this.missionRunner.rehydrate();
        return this.sendJson(req, res, 200, result);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/sync') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/sync', '');
        const synced = this.missionEngine.syncMissionStatus(missionId);
        const updated = await this.detectAndRecordExternalPush(synced, true);
        return this.sendJson(req, res, 200, updated);
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/deliver') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:deliver')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/deliver', '');
        const body = await this.parseJsonBody(req);
        const mission = this.missionRepo.findById(missionId);
        if (!mission) return this.sendJson(req, res, 404, { error: 'Mission not found' });

        // Local-only confirmation or explicit external deliveryUrl
        if (typeof body.deliveryUrl === 'string' && body.deliveryUrl.trim()) {
          const updated = this.missionEngine.deliverMission({
            missionId,
            deliveryUrl: body.deliveryUrl.trim(),
            prNumber: body.prNumber
          });
          return this.sendJson(req, res, 200, updated);
        }

        // Task-scoped Git delivery: ONLY stage & push files belonging to THIS mission (never full workspace)
        const project = this.projectRepo.findById(mission.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const repoPath =
          (typeof mission.context?.targetRepoPath === 'string' && mission.context.targetRepoPath.trim()) ||
          project.repoPath;

        const tasks = this.taskRepo.listByMission(missionId);
        const scopedCandidates = this.getMissionScopedFiles(mission, tasks);

        const gitStatus = await this.gitManager.getStatus(repoPath);
        const dirtyFiles = new Set<string>([...gitStatus.modifiedFiles, ...gitStatus.untrackedFiles]);
        const scopedDirtyFiles = scopedCandidates.filter((f) => dirtyFiles.has(f));

        if (scopedDirtyFiles.length === 0 && dirtyFiles.size > 0) {
          return this.sendJson(req, res, 400, {
            error: `Không tìm thấy file thay đổi nào thuộc riêng phạm vi mission này để commit/push (working tree đang có ${dirtyFiles.size} file của task khác — từ chối push full code).`
          });
        }

        let commitHash: string | null = null;
        if (scopedDirtyFiles.length > 0) {
          commitHash = await this.gitManager.createScopedCommit({
            repoPath,
            filesToStage: scopedDirtyFiles,
            message: `feat(mission): ${mission.title.slice(0, 72)}`
          });
        }

        const branch = gitStatus.branch || mission.gitBranch || 'main';
        const safety = await this.gitManager.prePushSafetyCheck(repoPath, branch);
        if (!safety.passed) {
          return this.sendJson(req, res, 400, {
            error: `Pre-push safety check blocked push: ${safety.reasons.join('; ')}`
          });
        }

        await this.gitManager.push(repoPath, 'origin', branch);

        let prUrl = `git://origin/${branch}${commitHash ? `#${commitHash.slice(0, 7)}` : ''}`;
        let prNumber: number | undefined;
        try {
          const prRes = await this.gitManager.createPullRequest({
            repoPath,
            title: mission.title,
            body: `Mission ${mission.id}\n\nScoped files:\n${scopedDirtyFiles.map((f) => `- ${f}`).join('\n')}`,
            head: branch,
            base: 'main'
          });
          if (prRes.success && prRes.prUrl) {
            prUrl = prRes.prUrl;
            prNumber = prRes.prNumber;
          }
        } catch {
          // Remote PR CLI optional; push itself succeeded
        }

        const updated = this.missionEngine.deliverMission({
          missionId,
          deliveryUrl: prUrl,
          prNumber
        });
        return this.sendJson(req, res, 200, {
          ...updated,
          commitHash,
          scopedFiles: scopedDirtyFiles,
          pullRequest: prNumber ? { url: prUrl, number: prNumber } : null
        });
      }
      // Bind Cursor / Anti durable chats (resume history across phases)
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/agent-chats') && method === 'PATCH') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/agent-chats', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const body = await this.parseJsonBody(req);
        const { isCursorChatId } = await import('../adapters/cursor-chat-bind.js');
        const ctx = { ...(m.context || {}) };
        if (body.cursorChatId !== undefined) {
          const id = String(body.cursorChatId || '').trim();
          if (id && !isCursorChatId(id)) {
            return this.sendJson(req, res, 400, { error: 'cursorChatId must be a UUID' });
          }
          if (id) ctx.cursorChatId = id;
          else delete ctx.cursorChatId;
        }
        if (body.cursorChatName !== undefined) {
          const name = String(body.cursorChatName || '').trim();
          if (name) ctx.cursorChatName = name;
          else delete ctx.cursorChatName;
        }
        if (body.antigravityConversationId !== undefined) {
          const id = String(body.antigravityConversationId || '').trim();
          if (id) ctx.antigravityConversationId = id;
          else delete ctx.antigravityConversationId;
        }
        m.context = ctx;
        this.missionRepo.update(m);
        // Mirror onto project memory as defaults for future missions
        const project = this.projectRepo.findById(m.projectId);
        if (project) {
          const { getProjectMemory } = await import('../memory/project-memory.js');
          const { saveWorkspaceConversation } = await import('../adapters/antigravity-projects.js');
          const targetWs =
            typeof ctx.targetRepoPath === 'string' && ctx.targetRepoPath.trim()
              ? ctx.targetRepoPath.trim()
              : project.repoPath;
          const mem = { ...getProjectMemory(project) };
          if (typeof ctx.cursorChatId === 'string') mem.cursorChatId = ctx.cursorChatId;
          if (typeof ctx.cursorChatName === 'string') mem.cursorChatName = ctx.cursorChatName;
          if (typeof ctx.antigravityConversationId === 'string') {
            mem.antigravityConversationId = ctx.antigravityConversationId;
            mem.antigravityConversationsByPath = {
              ...(mem.antigravityConversationsByPath || {}),
              [path.resolve(targetWs)]: ctx.antigravityConversationId
            };
            saveWorkspaceConversation(targetWs, ctx.antigravityConversationId);
          }
          mem.updatedAt = Date.now();
          mem.updatedBy = 'system';
          this.projectRepo.updateProjectMemory(project.id, mem);
        }
        this.auditRepo.log('admin', 'USER', 'MISSION_AGENT_CHATS_BIND', 'missions', missionId, {
          cursorChatId: ctx.cursorChatId || null,
          cursorChatName: ctx.cursorChatName || null,
          antigravityConversationId: ctx.antigravityConversationId || null
        });
        return this.sendJson(req, res, 200, {
          missionId,
          cursorChatId: ctx.cursorChatId || null,
          cursorChatName: ctx.cursorChatName || null,
          antigravityConversationId: ctx.antigravityConversationId || null
        });
      }
      if (
        pathname.startsWith('/api/missions/') &&
        pathname.endsWith('/agent-chats/create-cursor') &&
        method === 'POST'
      ) {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname
          .replace('/api/missions/', '')
          .replace('/agent-chats/create-cursor', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const cursorAdapter = this.adapterRegistry.getByProvider('cursor') as any;
        const binary = cursorAdapter?.getBinaryPath?.();
        if (!binary) return this.sendJson(req, res, 500, { error: 'Cursor CLI not found' });
        const { createCursorChatId } = await import('../adapters/cursor-chat-bind.js');
        const chatId = createCursorChatId(binary);
        if (!chatId) return this.sendJson(req, res, 500, { error: 'create-chat failed' });
        const body = await this.parseJsonBody(req).catch(() => ({}));
        const name = String((body as any)?.cursorChatName || 'PAMC').trim() || 'PAMC';
        m.context = { ...(m.context || {}), cursorChatId: chatId, cursorChatName: name };
        this.missionRepo.update(m);
        const project = this.projectRepo.findById(m.projectId);
        if (project) {
          const { getProjectMemory } = await import('../memory/project-memory.js');
          const mem = { ...getProjectMemory(project) };
          mem.cursorChatId = chatId;
          mem.cursorChatName = name;
          mem.updatedAt = Date.now();
          mem.updatedBy = 'system';
          this.projectRepo.updateProjectMemory(project.id, mem);
        }
        return this.sendJson(req, res, 200, { missionId, cursorChatId: chatId, cursorChatName: name });
      }

      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/attachments/file') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/attachments/file', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const project = this.projectRepo.findById(m.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const name = String(parsedUrl.query.name || '').trim();
        const subProj = typeof parsedUrl.query.subProjectPath === 'string' ? parsedUrl.query.subProjectPath : undefined;
        const { resolveMissionPacketDir, readMissionPacketFile } = await import('../missions/mission-packet.js');
        const { absoluteDir } = resolveMissionPacketDir(m, project.repoPath, subProj);
        const file = readMissionPacketFile(absoluteDir, name);
        if (!file) return this.sendJson(req, res, 404, { error: 'Attachment not found' });
        res.writeHead(200, {
          'Content-Type': file.mimeType,
          'Content-Length': String(file.buffer.length),
          ...this.getCorsHeaders(req)
        });
        res.end(file.buffer);
        return;
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/attachments') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/attachments', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const project = this.projectRepo.findById(m.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const subProj = typeof parsedUrl.query.subProjectPath === 'string' ? parsedUrl.query.subProjectPath : undefined;
        const { resolveMissionPacketDir, listMissionPacketFiles } = await import('../missions/mission-packet.js');
        const { relativeDir, absoluteDir } = resolveMissionPacketDir(m, project.repoPath, subProj);
        return this.sendJson(req, res, 200, {
          packetDir: relativeDir,
          absoluteDir,
          files: listMissionPacketFiles(absoluteDir, relativeDir)
        });
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/attachments') && method === 'POST') {
        if (!this.checkPermission(req, res, 'mission:run')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/attachments', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const project = this.projectRepo.findById(m.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });
        const body = await this.parseJsonBody(req);
        const subProj =
          typeof body.subProjectPath === 'string' && body.subProjectPath.trim() && fs.existsSync(body.subProjectPath.trim())
            ? body.subProjectPath.trim()
            : undefined;
        const { resolveMissionPacketDir, saveMissionAttachments, listMissionPacketFiles } = await import(
          '../missions/mission-packet.js'
        );
        const { relativeDir, absoluteDir } = resolveMissionPacketDir(m, project.repoPath, subProj);
        const files = Array.isArray(body.files) ? body.files : [];
        const noteText = typeof body.noteText === 'string' ? body.noteText : '';
        const figmaLinks = Array.isArray(body.figmaLinks) ? body.figmaLinks : [];
        const saved = saveMissionAttachments({ absoluteDir, files, noteText, figmaLinks });
        if (m.context?.packetDir !== relativeDir) {
          m.context = { ...(m.context || {}), packetDir: relativeDir };
          this.missionRepo.update(m);
        }
        return this.sendJson(req, res, 200, {
          packetDir: relativeDir,
          absoluteDir,
          ...saved,
          files: listMissionPacketFiles(absoluteDir, relativeDir)
        });
      }
      if (pathname.startsWith('/api/missions/') && pathname.endsWith('/chat') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '').replace('/chat', '');
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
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
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const project = this.projectRepo.findById(m.projectId);
        if (!project) return this.sendJson(req, res, 404, { error: 'Project not found' });

        const body = await this.parseJsonBody(req);
        const text = String(body.message || '').trim();
        const incomingFiles = Array.isArray(body.files) ? body.files : [];
        const importOnly = Boolean(body.importOnly);
        if (!text && incomingFiles.length === 0) {
          return this.sendJson(req, res, 400, { error: 'message or files is required' });
        }

        const requestedAgentId = String(body.agentId || 'agent-antigravity');
        const agent = this.agentRepo.findById(requestedAgentId) || this.agentRepo.list()[0];
        const targetWorkspace = typeof body.subProjectPath === 'string' && body.subProjectPath.trim() && fs.existsSync(body.subProjectPath.trim())
          ? body.subProjectPath.trim()
          : project.repoPath;

        const {
          resolveMissionPacketDir,
          saveMissionAttachments,
          formatPacketPromptBlock,
          listMissionPacketFiles
        } = await import('../missions/mission-packet.js');
        const packet = resolveMissionPacketDir(m, project.repoPath, targetWorkspace);
        let importedInfo: { savedFiles: string[]; notesUpdated: boolean } | null = null;
        if (incomingFiles.length > 0 || importOnly) {
          const figmaLinks = Array.from(new Set(text.match(/https?:\/\/(?:www\.)?figma\.com\/\S+/gi) || []));
          importedInfo = saveMissionAttachments({
            absoluteDir: packet.absoluteDir,
            files: incomingFiles,
            noteText: text,
            figmaLinks
          });
          if (m.context?.packetDir !== packet.relativeDir) {
            m.context = { ...(m.context || {}), packetDir: packet.relativeDir };
            this.missionRepo.update(m);
          }
        }

        const userSummary = [
          text,
          importedInfo?.savedFiles.length
            ? `[Đã đính kèm vào ${packet.relativeDir}/: ${importedInfo.savedFiles.join(', ')}]`
            : ''
        ].filter(Boolean).join('\n');

        const userMessage = this.chatRepo.addMessage({
          missionId,
          taskId: body.taskId || null,
          sender: 'USER',
          agentId: agent?.id || null,
          content: userSummary,
          filesChanged: (importedInfo?.savedFiles || []).map((f) => `${packet.relativeDir}/${f}`)
        });

        if (importOnly) {
          const sysMsg = this.chatRepo.addMessage({
            missionId,
            taskId: body.taskId || null,
            sender: 'SYSTEM',
            agentId: null,
            content: `Đã lưu vào ${packet.relativeDir}/ (${importedInfo?.savedFiles.length || 0} file${importedInfo?.notesUpdated ? ' + NOTES.md' : ''}). Agent sẽ đọc từ folder này khi chạy.`,
            filesChanged: (importedInfo?.savedFiles || []).map((f) => `${packet.relativeDir}/${f}`)
          });
          eventBus.publish('mission.chat' as any, { missionId, agentMessage: sysMsg });
          return this.sendJson(req, res, 200, {
            userMessage,
            agentMessage: sysMsg,
            packetDir: packet.relativeDir,
            files: listMissionPacketFiles(packet.absoluteDir, packet.relativeDir)
          });
        }

        let agentMessage: any;
        try {
          const adapter = agent ? this.adapterRegistry.getByProvider(agent.provider) : undefined;
          if (!adapter) {
            throw new Error(`Adapter for agent "${requestedAgentId}" is not registered.`);
          }

          const history = this.chatRepo.listByMission(missionId, 14);
          const historyContext = history
            .slice(0, -1)
            .slice(-10)
            .map((h) => {
              const speaker =
                h.sender === 'USER'
                  ? 'USER'
                  : h.sender === 'SYSTEM'
                    ? 'PAMC'
                    : h.agentId === 'agent-cursor'
                      ? 'Cursor'
                      : 'Antigravity';
              return `[${speaker}]: ${h.content.slice(0, 1200)}`;
            })
            .join('\n');
          const conventions = loadProjectConventions(targetWorkspace);
          const isUmbrellaParent = !fs.existsSync(path.join(project.repoPath, '.git'));
          const parentConventions =
            targetWorkspace !== project.repoPath && isUmbrellaParent
              ? loadProjectConventions(project.repoPath)
              : { promptBlock: '' };
          const packetBlock = formatPacketPromptBlock(m, targetWorkspace);

          const prompt = [
            `Mission: ${m.title}`,
            `Workspace: ${targetWorkspace}`,
            packetBlock,
            historyContext ? `Recent Conversation:\n${historyContext}` : '',
            `User Instruction:\n${text || 'Đọc các file vừa import trong Mission Packet.'}`,
            parentConventions.promptBlock,
            conventions.promptBlock
          ].filter(Boolean).join('\n\n');

          const { getProjectMemory } = await import('../memory/project-memory.js');
          const { resolveWorkspaceConversation } = await import('../adapters/antigravity-projects.js');
          const { isCursorChatId } = await import('../adapters/cursor-chat-bind.js');
          const mem = getProjectMemory(project);
          const wsKey = path.resolve(targetWorkspace);
          const rootKey = path.resolve(project.repoPath);
          const candidateAntiId =
            (typeof m.context?.antigravityConversationId === 'string' &&
            m.context.antigravityConversationId.trim()
              ? m.context.antigravityConversationId.trim()
              : '') ||
            (typeof mem.antigravityConversationsByPath?.[wsKey] === 'string' &&
            mem.antigravityConversationsByPath[wsKey].trim()
              ? mem.antigravityConversationsByPath[wsKey].trim()
              : '') ||
            (wsKey === rootKey && typeof mem.antigravityConversationId === 'string' && mem.antigravityConversationId.trim()
              ? mem.antigravityConversationId.trim()
              : '');
          const antiResolved =
            agent.provider === 'antigravity'
              ? resolveWorkspaceConversation(targetWorkspace, candidateAntiId || undefined)
              : { conversationId: null };
          const chatCursorId =
            (typeof m.context?.cursorChatId === 'string' && isCursorChatId(m.context.cursorChatId)
              ? m.context.cursorChatId.trim()
              : '') ||
            (typeof mem.cursorChatId === 'string' && isCursorChatId(mem.cursorChatId)
              ? mem.cursorChatId.trim()
              : '');
          const chatCursorName =
            (typeof m.context?.cursorChatName === 'string' && m.context.cursorChatName) ||
            mem.cursorChatName ||
            undefined;

          const preSnap = await this.workspaceManager.takeSnapshot(targetWorkspace);
          const session = await adapter.createSession(agent.id, targetWorkspace);
          const handle = await adapter.sendTask(session.sessionId, {
            taskId: body.taskId || `chat-${missionId}`,
            title: `Chat: ${m.title}`,
            prompt,
            workspacePath: targetWorkspace,
            context: {
              missionId,
              antigravityConversationId: antiResolved.conversationId || undefined,
              cursorChatId: chatCursorId || undefined,
              cursorChatName: chatCursorName
            }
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
          if (result.output) {
            const antiMatch = result.output.match(/PAMC_ANTI_CONVERSATION_ID=([^\s\r\n]+)/i);
            const cursorMatch = result.output.match(/PAMC_CURSOR_CHAT_ID=([0-9a-f-]{36})/i);
            let changed = false;
            const nextCtx = { ...(m.context || {}) };
            const nextMem = { ...getProjectMemory(project) };
            if (antiMatch?.[1] && nextCtx.antigravityConversationId !== antiMatch[1]) {
              nextCtx.antigravityConversationId = antiMatch[1];
              if (wsKey === rootKey) {
                nextMem.antigravityConversationId = antiMatch[1];
              }
              nextMem.antigravityConversationsByPath = {
                ...(nextMem.antigravityConversationsByPath || {}),
                [wsKey]: antiMatch[1]
              };
              changed = true;
            }
            if (cursorMatch?.[1] && nextCtx.cursorChatId !== cursorMatch[1]) {
              nextCtx.cursorChatId = cursorMatch[1];
              nextMem.cursorChatId = cursorMatch[1];
              changed = true;
            }
            if (changed) {
              m.context = nextCtx;
              this.missionRepo.update(m);
              nextMem.updatedAt = Date.now();
              nextMem.updatedBy = 'system';
              this.projectRepo.updateProjectMemory(project.id, nextMem);
            }
          }
          if (!responseText.trim()) {
            responseText = result.output || (result.success ? 'Completed.' : 'Agent execution failed.');
          }
          const cleanMissionReply = responseText
            .replace(/\n?PAMC_ANTI_CONVERSATION_ID=[^\s\r\n]+/gi, '')
            .replace(/\n?PAMC_CURSOR_CHAT_ID=[^\s\r\n]+/gi, '')
            .trim();
          const postSnap = await this.workspaceManager.takeSnapshot(targetWorkspace);
          const delta = this.workspaceManager.computeDelta(preSnap, postSnap);
          const filesChanged = Array.from(new Set([...delta.created, ...delta.modified, ...(result.filesChanged || [])]));

          agentMessage = this.chatRepo.addMessage({
            missionId,
            taskId: body.taskId || null,
            sender: result.success ? 'AGENT' : 'SYSTEM',
            agentId: agent.id,
            content: secretManager.redact(cleanMissionReply || responseText),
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
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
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
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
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

      if (pathname === '/api/execution/pulses' && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        return this.sendJson(req, res, 200, { pulses: listPulses() });
      }

      if (pathname.startsWith('/api/missions/') && method === 'GET') {
        if (!this.checkPermission(req, res, 'mission:read')) return;
        const missionId = pathname.replace('/api/missions/', '');
        // Avoid swallowing /brain routes (already handled above)
        if (missionId.includes('/')) {
          return this.sendJson(req, res, 404, { error: `API endpoint not found: GET ${pathname}` });
        }
        const rawMission = this.missionRepo.findById(missionId);
        if (!rawMission) return this.sendJson(req, res, 404, { error: 'Mission not found' });
        const m = await this.detectAndRecordExternalPush(rawMission, false);
        const tasks = this.taskRepo.listByMission(missionId);
        const project = this.projectRepo.findById(m.projectId);
        const memory = project
          ? refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          : null;
        const brain = this.brainService.getStatus({ mission: m, tasks, memory });
        const pulses = listPulses(tasks.map((t) => t.id));
        const allAgents = this.agentRepo.list();
        const activeCooldowns = this.pagbrRouter.getActiveQuotaCooldownIds();
        const implTask = tasks.find((t) => /phase 2|implementation/i.test(t.title || ''));
        const implAuthorId = implTask?.assignedAgentId || null;
        const projectedAssignments: Record<string, { agentId: string; agentName: string; provider: string; score: number; reason: string }> = {};
        for (const t of tasks) {
          if (t.assignedAgentId || t.status === 'DONE' || t.status === 'DELIVERED') continue;
          const isReviewQa = /phase 3|phase 4|verification|code review|\bqa\b|\breview\b/i.test(t.title || '');
          const excludeSet = new Set(activeCooldowns);
          let crossReviewApplied = false;
          if (isReviewQa && implAuthorId && !excludeSet.has(implAuthorId)) {
            excludeSet.add(implAuthorId);
            crossReviewApplied = true;
          }
          let ev = this.pagbrRouter.evaluateSingle({
            task: t,
            agents: allAgents,
            gateCtx: { quotaCooldownAgentIds: excludeSet, allowBusy: true },
            recordTelemetry: false
          });
          if (!ev.result.selected && crossReviewApplied) {
            crossReviewApplied = false;
            ev = this.pagbrRouter.evaluateSingle({
              task: t,
              agents: allAgents,
              gateCtx: { quotaCooldownAgentIds: activeCooldowns, allowBusy: true },
              recordTelemetry: false
            });
          }
          if (ev.result.selected) {
            const topScore = ev.result.ranked.find((r) => r.agentId === ev.result.selected!.id)?.finalUtility ?? 0;
            const reasonParts = [`Tier ${ev.modelTier}`, `Score ${topScore.toFixed(2)}`];
            if (crossReviewApplied) reasonParts.push('Cross-review ≠ author');
            if (activeCooldowns.size > 0) reasonParts.push('né agent hết quota');
            projectedAssignments[t.id] = {
              agentId: ev.result.selected.id,
              agentName: ev.result.selected.name,
              provider: ev.result.selected.provider,
              score: Number(topScore.toFixed(3)),
              reason: reasonParts.join(' · ')
            };
          }
        }
        return this.sendJson(req, res, 200, {
          mission: m,
          tasks,
          pulses,
          projectedAssignments,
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
        const agents = this.agentRepo.list();
        const perfMap = new Map(
          this.pagbrRouter.getAgentPerformanceSummary(agents).map((p) => [p.agentId, p])
        );
        return this.sendJson(
          req,
          res,
          200,
          agents.map((a) => ({ ...a, pagbrStats: perfMap.get(a.id) || null }))
        );
      }
      if (pathname === '/api/agents/models' && method === 'GET') {
        if (!this.checkPermission(req, res, 'agent:read')) return;
        let cursorModels: Array<{ id: string; label: string }> = [
          { id: 'auto', label: 'Auto (default)' }
        ];
        try {
          const cursorAdapter = this.adapterRegistry.getByProvider('cursor') as any;
          const bin = typeof cursorAdapter?.getBinaryPath === 'function' ? cursorAdapter.getBinaryPath() : null;
          if (bin) {
            const { stdout } = await execFileAsync(bin, ['agent', '--list-models'], { timeout: 10_000 });
            const parsed = String(stdout || '')
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !/^available models$/i.test(l) && l.includes(' - '))
              .map((l) => {
                const idx = l.indexOf(' - ');
                return { id: l.slice(0, idx).trim(), label: l.slice(idx + 3).trim() };
              });
            if (parsed.length > 0) cursorModels = parsed;
          }
        } catch {}

        return this.sendJson(req, res, 200, {
          cursor: {
            supportsRuntimeSwitch: true,
            supportsEffortParam: true,
            models: cursorModels
          },
          antigravity: {
            supportsRuntimeSwitch: false,
            note: 'agentapi CLI chỉ nhận --model=<model_id> khi tạo thread mới; chưa có cờ --effort hay API đọc View Usage của IDE gốc.',
            models: [
              { id: 'default', label: 'IDE Default (Theo Antigravity IDE)' },
              { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
              { id: 'claude-sonnet-4.6-thinking', label: 'Claude Sonnet 4.6 (Thinking)' },
              { id: 'claude-opus-4.6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
              { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
              { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Paid Pro)' },
              { id: 'gemini-4-argon', label: 'Gemini 4 Argon (Paid Pro)' },
              { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Paid Pro)' },
              { id: 'flash', label: 'Alias: flash' },
              { id: 'pro', label: 'Alias: pro' },
              { id: 'flash_lite', label: 'Alias: flash_lite' }
            ]
          }
        });
      }
      if (pathname === '/api/agents/usage' && method === 'GET') {
        if (!this.checkPermission(req, res, 'agent:read')) return;
        const agents = this.agentRepo.list();
        const taskRows = this.db
          .prepare(
            `SELECT assigned_agent_id as agent_id,
                    COUNT(*) as total_tasks,
                    SUM(CASE WHEN status IN ('DONE','APPROVED','DELIVERED') THEN 1 ELSE 0 END) as done_tasks,
                    SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed_tasks,
                    SUM(COALESCE(tokens_used, 0)) as tokens_used,
                    SUM(COALESCE(cost_usd, 0)) as cost_usd,
                    MAX(updated_at) as last_used_at
             FROM tasks
             WHERE assigned_agent_id IS NOT NULL
             GROUP BY assigned_agent_id;`
          )
          .all();
        const outcomeRows = this.db
          .prepare(
            `SELECT agent_id,
                    COUNT(*) as total_outcomes,
                    SUM(CASE WHEN infra_failure_kind = 'QUOTA_EXHAUSTED' THEN 1 ELSE 0 END) as quota_hits,
                    AVG(NULLIF(duration_ms, 0)) as avg_duration_ms
             FROM task_outcomes
             GROUP BY agent_id;`
          )
          .all();

        const taskMap = new Map(taskRows.map((r) => [String(r.agent_id), r]));
        const outMap = new Map(outcomeRows.map((r) => [String(r.agent_id), r]));

        const usage = agents.map((a) => {
          const t = taskMap.get(a.id);
          const o = outMap.get(a.id);
          const cfg = this.routingTelemetryRepo.getActiveAgentConfigVersion(a.id);
          return {
            agentId: a.id,
            provider: a.provider,
            activeConfig: cfg || null,
            totalTasks: Number(t?.total_tasks || 0),
            doneTasks: Number(t?.done_tasks || 0),
            failedTasks: Number(t?.failed_tasks || 0),
            tokensUsed: Number(t?.tokens_used || 0),
            costUsd: Number(t?.cost_usd || 0),
            lastUsedAt: t?.last_used_at ? Number(t.last_used_at) : null,
            quotaHits: Number(o?.quota_hits || 0),
            avgDurationMs: o?.avg_duration_ms ? Math.round(Number(o.avg_duration_ms)) : null
          };
        });

        return this.sendJson(req, res, 200, {
          usage,
          quotaNote: 'CLI của Cursor và Antigravity chưa cung cấp API đọc % quota còn lại của tài khoản; đây là thống kê thực tế đã chạy qua PAMC + số lần đụng QuotaGuard.'
        });
      }
      if (pathname.startsWith('/api/agents/') && pathname.endsWith('/model-config') && method === 'POST') {
        if (!this.checkPermission(req, res, 'agent:register')) return;
        const agentId = pathname.replace('/api/agents/', '').replace('/model-config', '');
        const agent = this.agentRepo.findById(agentId);
        if (!agent) return this.sendJson(req, res, 404, { error: 'Agent not found' });
        const body = await this.parseJsonBody(req);
        const modelId = String(body.modelId || 'default').trim();
        const effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : 'default';
        const fast = Boolean(body.fast);
        const promptHash = computePromptConfigHash([`agent:${agent.id}`, `model:${modelId}`, `effort:${effort}`]);
        const saved = this.routingTelemetryRepo.registerAgentConfigVersion({
          agentId: agent.id,
          provider: agent.provider,
          providerVersion: 'local',
          modelId,
          adapterVersion: '1.0.0',
          promptConfigHash: promptHash,
          metadata: { effort, fast }
        });
        return this.sendJson(req, res, 200, { ok: true, config: saved });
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
    // Drop orphan file locks left by killed agent processes
    try {
      this.workspaceManager.purgeStaleLocks();
    } catch {
      /* ignore */
    }
    // Mark zombie RUNNING tasks (no live process) then keep watching
    this.zombieWatchdog.tick();
    this.zombieWatchdog.start(15_000);

    return new Promise((resolve) => {
      this.httpServer.listen(this.config.port, this.config.host, () => {
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.zombieWatchdog.stop();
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
