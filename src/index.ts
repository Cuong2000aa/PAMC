/**
 * PAMC (Personal AI Mission Control) — Main Application Entry Point
 * Orchestrates database initialization, migrations, domain services, and local web server.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SQLiteDatabase } from './db/database.js';
import { PamcServer } from './api/server.js';
import type { Agent, Project } from './core/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function bootstrapServer(customDbPath?: string, customPort?: number) {
  const port = customPort ?? parseInt(process.env.PAMC_PORT || '3000', 10);
  const host = process.env.PAMC_HOST || '127.0.0.1';
  const dbPath = customDbPath ?? process.env.PAMC_DB_PATH ?? path.join(process.cwd(), 'data', 'pamc.db');

  // Resolve web UI directory
  const possibleWebDirs = [
    path.join(__dirname, 'web'),
    path.join(__dirname, '..', 'src', 'web'),
    path.join(process.cwd(), 'dist', 'web'),
    path.join(process.cwd(), 'src', 'web')
  ];
  let staticDir: string | undefined;
  for (const dir of possibleWebDirs) {
    if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'index.html'))) {
      staticDir = dir;
      break;
    }
  }

  // 1. Initialize persistent SQLite database
  const db = new SQLiteDatabase(dbPath);

  // 2. Execute schema migrations
  db.runMigrations();

  // 3. Create PAMC server instance
  const server = new PamcServer(db, { port, host, staticDir });

  // 4. Seed default project if empty
  const existingProjects = server.projectRepo.list();
  if (existingProjects.length === 0) {
    server.projectRepo.create({
      name: 'PAMC Core (Local Workspace)',
      slug: 'pamc-core',
      description: 'Default personal development mission control workspace',
      repoPath: process.cwd(),
      defaultBranch: 'main',
      qualityPolicy: {
        requireLintPass: true,
        requireTypecheckPass: true,
        requireUnitTestPass: true,
        requireSecretScanPass: true,
        requireDiffInspectionPass: true,
        requireHumanSignoffOnHighRisk: true
      }
    });
  }

  // 5. Upsert IT Department fleet (Antigravity = Architecture bay, Cursor = Engineering bay)
  // Claude seat stays OFFLINE until installed — 2-bot staffing model.
  {
    const now = Date.now();
    const preserveBusy = (id: string, fallback: Agent['status']): { status: Agent['status']; currentTaskId?: string | null } => {
      const existing = server.agentRepo.findById(id);
      if (existing?.status === 'BUSY') {
        return { status: 'BUSY', currentTaskId: existing.currentTaskId };
      }
      return { status: fallback, currentTaskId: null };
    };

    const antiBusy = preserveBusy('agent-antigravity', 'IDLE');
    server.agentRepo.register({
      id: 'agent-antigravity',
      name: 'Antigravity',
      provider: 'antigravity',
      runtime: 'acp',
      ideAssociation: 'antigravity',
      role: 'ARCHITECT',
      specializations: ['NODEJS', 'TYPESCRIPT', 'FLUTTER', 'REACT', 'SYSTEMS', 'DOTNET'],
      capabilities: [
        'ACP_PROTOCOL',
        'SESSION_CONTROL',
        'WORKSPACE_ACCESS',
        'TOOL_CALLS',
        'TECH_LEAD',
        'CODE_REVIEW',
        'BRAIN_CHIEF_OF_STAFF'
      ],
      status: antiBusy.status,
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: now,
      currentTaskId: antiBusy.currentTaskId
    });

    const cursorBusy = preserveBusy('agent-cursor', 'IDLE');
    server.agentRepo.register({
      id: 'agent-cursor',
      name: 'Cursor',
      provider: 'cursor',
      runtime: 'mcp',
      ideAssociation: 'cursor',
      role: 'SOFTWARE_ENGINEER',
      specializations: [
        'REACT',
        'NEXTJS',
        'TYPESCRIPT',
        'NODEJS',
        'FLUTTER',
        'SQL',
        'POSTGRESQL',
        'ORACLE',
        'MONGODB',
        'REDIS',
        'DOTNET'
      ],
      capabilities: [
        'MCP_SERVER',
        'WORKSPACE_ACCESS',
        'TOOL_CALLS',
        'DBEAVER_DB_ACCESS',
        'DATABASE_INSPECTION',
        'SQL_QUERY',
        'QA_EXECUTION',
        'MOBILE_DEV'
      ],
      status: cursorBusy.status,
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: now,
      currentTaskId: cursorBusy.currentTaskId
    });

    // Keep Claude row for schema compatibility but mark OFFLINE (not in active IT fleet)
    server.agentRepo.register({
      id: 'agent-claude',
      name: 'Claude Code — (Chưa cài / OFFLINE)',
      provider: 'claude_code',
      runtime: 'cli',
      ideAssociation: 'claude',
      role: 'QA_ENG',
      specializations: ['NODEJS', 'PYTHON', 'SYSTEMS'],
      capabilities: ['CLI_PROCESS', 'TERMINAL_STREAM', 'EXECUTE_COMMAND'],
      status: 'OFFLINE',
      permissionPolicy: 'READ_WRITE_ALLOWED',
      lastHeartbeat: now,
      currentTaskId: null
    });
  }

  // 6. Resume any running workflows persisted across restarts (Decision Q12, Q13)
  const resumeStats = server.workflowEngine.resumeRunningWorkflows();
  if (resumeStats.resumed > 0 || resumeStats.completed > 0) {
    console.log(`[PAMC] Resumed workflows: ${resumeStats.resumed} in progress, ${resumeStats.completed} completed.`);
  }

  return { server, db, port, host, dbPath, staticDir, resumeStats };
}

// Run server directly when executed as main module
const isMain =
  Boolean(process.argv[1]) &&
  (import.meta.url === `file://${process.argv[1]}` ||
   process.argv[1].endsWith('index.js') ||
   process.argv[1].endsWith('index.ts'));

if (isMain) {
  bootstrapServer()
    .then(async ({ server, db, port, host, dbPath, staticDir }) => {
      await server.start();

      console.log('╔══════════════════════════════════════════════════════════════════════╗');
      console.log('║               PAMC — PERSONAL AI MISSION CONTROL                     ║');
      console.log('║                 Central AI Engineering Control Plane                 ║');
      console.log('╠══════════════════════════════════════════════════════════════════════╣');
      console.log(`║  Web Control Plane:   http://${host}:${port}                       ║`);
      console.log(`║  Realtime WebSocket:  ws://${host}:${port}/ws                      ║`);
      console.log(`║  Local SQLite DB:     ${dbPath.padEnd(46)} ║`);
      console.log(`║  Static Web Assets:   ${(staticDir || 'embedded').padEnd(46)} ║`);
      console.log('╠══════════════════════════════════════════════════════════════════════╣');
      console.log('║  Connected IDE Integrations:                                         ║');
      console.log('║    • Cursor:        Native MCP Server + Workspace Sync               ║');
      console.log('║    • Antigravity:   Native ACP Protocol Stream (Active)              ║');
      console.log('║    • Claude Code:   CLI Process Subsystem                            ║');
      console.log('╚══════════════════════════════════════════════════════════════════════╝');
      console.log('PAMC is ready and listening for agent operations.');

      const handleShutdown = async (signal: string) => {
        console.log(`\nReceived ${signal}. Gracefully stopping PAMC server...`);
        try {
          await server.stop();
          db.close();
          console.log('PAMC shutdown complete.');
          process.exit(0);
        } catch (err) {
          console.error('Error during shutdown:', err);
          process.exit(1);
        }
      };

      process.on('SIGINT', () => handleShutdown('SIGINT'));
      process.on('SIGTERM', () => handleShutdown('SIGTERM'));
      process.on('SIGHUP', () => handleShutdown('SIGHUP'));
      process.on('uncaughtException', (err) => {
        console.error('[PAMC] uncaughtException:', err);
      });
      process.on('unhandledRejection', (reason) => {
        console.error('[PAMC] unhandledRejection:', reason);
      });
      process.on('exit', (code) => {
        // sync only — last chance breadcrumb when SIGKILL skipped graceful handlers
        try {
          require('fs').appendFileSync(
            require('path').join(process.cwd(), 'data', 'pamc.log'),
            `\n[${new Date().toISOString()}] process.exit code=${code}\n`
          );
        } catch {
          /* ignore */
        }
      });
    })
    .catch((err) => {
      console.error('Fatal initialization error:', err);
      process.exit(1);
    });
}
