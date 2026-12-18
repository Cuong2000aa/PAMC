/**
 * PAMC Model Context Protocol (MCP) Database Server for Grok Build
 * Exposes PAMC SQLite / PostgreSQL database and task control plane to Grok Build IDE via MCP (JSON-RPC 2.0 stdio).
 * Enforces DatabasePolicyGuard (Decision Q14) and SecretManager masking on all queries.
 */

import * as readline from 'node:readline';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SQLiteDatabase, type IDatabase } from '../db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  AuditRepository,
  MissionRepository,
  MissionDirectiveRepository
} from '../db/repositories.js';
import { BrainService } from '../brain/brain-service.js';
import {
  getProjectMemory,
  refreshMemoryFreshness
} from '../memory/project-memory.js';
import { summarizeBrainForUi } from '../brain/anti-brain.js';
import { DatabasePolicyGuard } from '../security/db-policy.js';
import { secretManager } from '../security/secret-manager.js';
import type { Role } from '../security/auth.js';
import {
  pamcApproveTaskViaApi,
  pamcCreateMissionViaApi,
  type PamcApiFetch
} from './pamc-api-client.js';
import { deriveMissionProgress } from '../missions/mission-progress.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export class CursorDbMcpServer {
  private db: IDatabase;
  private taskRepo: TaskRepository;
  private projectRepo: ProjectRepository;
  private agentRepo: AgentRepository;
  private auditRepo: AuditRepository;
  private missionRepo: MissionRepository;
  private brainService: BrainService;
  private policyGuard: DatabasePolicyGuard;
  private role: Role = 'operator';
  private environment: 'development' | 'production' = 'development';
  private apiFetch?: PamcApiFetch;

  private static resolveDefaultDbPath(): string {
    if (process.env.PAMC_DB_PATH) {
      return path.resolve(process.env.PAMC_DB_PATH);
    }
    try {
      let cur = path.dirname(fileURLToPath(import.meta.url));
      while (cur !== path.dirname(cur)) {
        if (fs.existsSync(path.join(cur, 'package.json'))) {
          return path.join(cur, 'data', 'pamc.db');
        }
        cur = path.dirname(cur);
      }
    } catch {}
    return path.resolve(process.cwd(), 'data', 'pamc.db');
  }

  constructor(options?: {
    dbPath?: string;
    db?: IDatabase;
    role?: Role;
    environment?: 'development' | 'production';
    /** Override fetch for pamc_task_approve (tests / custom transport). */
    apiFetch?: PamcApiFetch;
  }) {
    if (options?.db) {
      this.db = options.db;
    } else {
      const dbPath = options?.dbPath || CursorDbMcpServer.resolveDefaultDbPath();
      this.db = new SQLiteDatabase(dbPath);
      this.db.runMigrations();
    }

    this.role = options?.role || (process.env.PAMC_ROLE as Role) || 'operator';
    this.environment = options?.environment || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
    this.apiFetch = options?.apiFetch;

    this.auditRepo = new AuditRepository(this.db);
    this.taskRepo = new TaskRepository(this.db);
    this.projectRepo = new ProjectRepository(this.db);
    this.agentRepo = new AgentRepository(this.db);
    this.missionRepo = new MissionRepository(this.db);
    this.brainService = new BrainService(new MissionDirectiveRepository(this.db), this.missionRepo);
    this.policyGuard = new DatabasePolicyGuard(this.auditRepo);
  }

  /**
   * Tool definitions exposed to Grok Build IDE
   */
  getTools(): McpToolDefinition[] {
    return [
      {
        name: 'pamc_db_query',
        description: 'Execute an SQL query against PAMC database with safety policy enforcement and secret masking.',
        inputSchema: {
          type: 'object',
          properties: {
            sql: {
              type: 'string',
              description: 'The SQL query to execute (SELECT, INSERT, UPDATE). Destructive DDL requires admin.'
            },
            params: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional query parameter values'
            }
          },
          required: ['sql']
        }
      },
      {
        name: 'pamc_db_tables',
        description: 'List all user tables in the PAMC database along with column counts and row counts.',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      },
      {
        name: 'pamc_db_schema',
        description: 'Inspect table schema, column definitions, data types, primary keys, and foreign keys.',
        inputSchema: {
          type: 'object',
          properties: {
            table: {
              type: 'string',
              description: 'Optional table name to inspect. Omit to view entire database schema DDL.'
            }
          }
        }
      },
      {
        name: 'pamc_task_get',
        description: 'Fetch detailed task specifications, assigned file scope, dependencies, and acceptance criteria.',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The UUID of the task to retrieve.'
            }
          },
          required: ['taskId']
        }
      },
      {
        name: 'pamc_task_report_progress',
        description: 'Record an execution progress log or status transition from Grok Build IDE into PAMC database.',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The UUID of the task.'
            },
            message: {
              type: 'string',
              description: 'Progress update or execution milestone message.'
            },
            status: {
              type: 'string',
              description: 'Optional target status (e.g. IN_PROGRESS, REVIEW).'
            }
          },
          required: ['taskId', 'message']
        }
      },
      {
        name: 'pamc_task_list_waiting',
        description:
          'List tasks in WAITING_FOR_HUMAN (CEO signoff / REQUIREMENTS_STALE). Use before pamc_task_approve. Optional missionId filter.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: {
              type: 'string',
              description: 'Optional mission UUID to scope the list'
            },
            limit: {
              type: 'number',
              description: 'Max rows (default 20, max 100)'
            }
          }
        }
      },
      {
        name: 'pamc_task_approve',
        description:
          'Human-approve a WAITING_FOR_HUMAN task via PAMC API (same as UI Duyệt): clears REQUIREMENTS_STALE / completes Plan checkpoint and resumes the mission. Requires PAMC server running. Auth: PAMC_TOKEN or login admin.',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'Task UUID (from pamc_task_list_waiting or pamc_task_get)'
            },
            summary: {
              type: 'string',
              description: 'Optional approval note'
            }
          },
          required: ['taskId']
        }
      },
      {
        name: 'pamc_audit_log',
        description: 'Query recent audit log entries to inspect execution history and security actions.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: {
              type: 'number',
              description: 'Maximum number of audit entries to return (default: 10).'
            }
          }
        }
      },
      {
        name: 'pamc_project_memory_get',
        description:
          'Read Project Memory from PAMC (shared source understanding). Antigravity plans from this; Grok Build should read before updating.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: 'PAMC project UUID' },
            repoPath: { type: 'string', description: 'Absolute repo path (alternative to projectId)' }
          }
        }
      },
      {
        name: 'pamc_project_memory_warm',
        description:
          'Run PAMC baseline harvest (stack/modules/HARD rules) into Project Memory. Prefer this before first put.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string' },
            repoPath: { type: 'string' }
          }
        }
      },
      {
        name: 'pamc_project_memory_put',
        description:
          'Grok Build writes deep source understanding into PAMC Project Memory (architecture notes, modules, gotchas, do-not-touch). Antigravity will read this for planning — do not skip.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string' },
            repoPath: { type: 'string' },
            architectureNotes: {
              type: 'string',
              description: 'Deep architecture / how-the-codebase-works notes for other bots'
            },
            summary: { type: 'string' },
            gotchas: { type: 'array', items: { type: 'string' } },
            doNotTouch: { type: 'array', items: { type: 'string' } },
            moduleMap: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  role: { type: 'string' },
                  notes: { type: 'string' }
                }
              }
            },
            keyFiles: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  why: { type: 'string' }
                }
              }
            },
            glossary: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  term: { type: 'string' },
                  meaning: { type: 'string' }
                }
              }
            },
            merge: {
              type: 'boolean',
              description: 'Merge with existing memory (default true)'
            }
          }
        }
      },
      {
        name: 'pamc_mission_create',
        description:
          'IDE → PAMC: create a Mission (auto-plan task DAG) and optionally start pipeline (async). Use when user asks to implement/fix/làm đi a multi-step change. Grok Build=brain Plan/Review/Push+MR, Codex=hands Code. Returns missionId + controlPlaneUrl to track progress.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short mission title' },
            description: {
              type: 'string',
              description: 'Technical scope: what to change, files/paths, acceptance, constraints'
            },
            projectId: { type: 'string', description: 'PAMC project UUID (optional if repoPath set)' },
            repoPath: {
              type: 'string',
              description: 'Absolute workspace path. Mobile siblings: /Users/it/Documents/Mobile_ACFC | .../dominos-app | .../PPApp'
            },
            autoRun: {
              type: 'boolean',
              description: 'Start pipeline in background (default true). Set false to only create+plan.'
            },
            priority: { type: 'string', description: 'LOW|MEDIUM|HIGH|CRITICAL' },
            riskLevel: { type: 'string', description: 'LOW|MEDIUM|HIGH|CRITICAL' },
            acceptanceCriteria: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional acceptance checklist'
            }
          },
          required: ['title', 'description']
        }
      },
      {
        name: 'pamc_mission_status',
        description:
          'Track PAMC mission progress: mission status + each task (Plan/Code/QA/Review), assigned agent, summary. Use after pamc_mission_create or when user asks what AI is doing.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string', description: 'Mission UUID' },
            projectId: {
              type: 'string',
              description: 'If set without missionId, return recent missions for project'
            },
            limit: { type: 'number', description: 'Max missions when listing by project (default 5)' }
          }
        }
      },
      {
        name: 'pamc_role_packs_list',
        description:
          'List PAMC department role packs (BA, Dev, QC, Tech Lead) injected into mission phases.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'pamc_brain_status',
        description:
          'Observe Anti Brain (Chief of Staff) status for a mission: active directive, memory warmth, suggested next order.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' }
          },
          required: ['missionId']
        }
      },
      {
        name: 'pamc_brain_order',
        description:
          'Antigravity (brain) issues a directive: WARM_MEMORY | PLAN | IMPLEMENT | VERIFY | REWORK | REVIEW_DELIVER | ESCALATE_HUMAN | COMPLETE. Grok Build executes WARM/IMPLEMENT/VERIFY/REWORK/REVIEW_DELIVER (Push+MR).',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
            order: {
              type: 'string',
              description: 'WARM_MEMORY | PLAN | IMPLEMENT | VERIFY | REWORK | REVIEW_DELIVER | ESCALATE_HUMAN | COMPLETE'
            },
            rationale: { type: 'string' },
            targetTaskId: { type: 'string' },
            createdBy: { type: 'string', description: 'Default antigravity' }
          },
          required: ['missionId', 'order', 'rationale']
        }
      },
      {
        name: 'pamc_brain_observe',
        description:
          'Full brain observation pack for Anti: status + Chief of Staff prompt preview.',
        inputSchema: {
          type: 'object',
          properties: { missionId: { type: 'string' } },
          required: ['missionId']
        }
      }
    ];
  }

  /**
   * Handle an MCP JSON-RPC request and return JSON-RPC response
   */
  async handleRequest(request: {
    jsonrpc: string;
    id?: number | string;
    method: string;
    params?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null> {
    const { id, method, params } = request;

    // Notifications (no id) require no response
    if (id === undefined && method.startsWith('notifications/')) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: {
                tools: {}
              },
              serverInfo: {
                name: 'pamc-cursor-db',
                version: '1.0.0'
              }
            }
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: this.getTools()
            }
          };

        case 'tools/call':
          const toolName = (params?.name as string) || '';
          const args = (params?.arguments as Record<string, any>) || {};
          const toolResult = await this.executeTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2)
                }
              ]
            }
          };

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`
            }
          };
      }
    } catch (err: any) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err.message || 'Internal MCP server error'
        }
      };
    }
  }

  /**
   * Execute tool with safety policies and database access
   */
  async executeTool(name: string, args: Record<string, any>): Promise<unknown> {
    switch (name) {
      case 'pamc_db_query': {
        const sql = String(args.sql || '').trim();
        const params = Array.isArray(args.params) ? args.params : [];

        if (!sql) {
          throw new Error('SQL query parameter is required');
        }

        // 1. Enforce DatabasePolicyGuard (Decision Q14)
        this.policyGuard.assertQueryAllowed(sql, this.role, this.environment, 'cursor-ide');

        // 2. Execute query
        const isSelect = sql.toUpperCase().startsWith('SELECT') || sql.toUpperCase().startsWith('PRAGMA');
        if (isSelect) {
          const rows = this.db.prepare(sql).all(...params);
          // Mask secrets in output
          const maskedRows = rows.map((row) => {
            const cleanRow: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              cleanRow[k] = typeof v === 'string' ? secretManager.redact(v) : v;
            }
            return cleanRow;
          });
          return {
            rowCount: maskedRows.length,
            rows: maskedRows
          };
        } else {
          const info = this.db.prepare(sql).run(...params);
          return {
            success: true,
            changes: Number(info.changes),
            lastInsertRowid: Number(info.lastInsertRowid)
          };
        }
      }

      case 'pamc_db_tables': {
        const tables = this.db.prepare(`
          SELECT name FROM sqlite_master
          WHERE type='table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name ASC;
        `).all();

        const summary: Array<{ table: string; rowCount: number }> = [];
        for (const t of tables) {
          const tableName = String(t.name);
          const countRow = this.db.prepare(`SELECT count(*) as count FROM "${tableName}";`).get() as any;
          summary.push({
            table: tableName,
            rowCount: Number(countRow?.count || 0)
          });
        }
        return summary;
      }

      case 'pamc_db_schema': {
        const tableName = args.table ? String(args.table).trim() : null;
        if (tableName) {
          const columns = this.db.prepare(`PRAGMA table_info("${tableName}");`).all();
          const fks = this.db.prepare(`PRAGMA foreign_key_list("${tableName}");`).all();
          return {
            table: tableName,
            columns,
            foreignKeys: fks
          };
        } else {
          const schemas = this.db.prepare(`
            SELECT name, sql FROM sqlite_master
            WHERE type='table' AND name NOT LIKE 'sqlite_%'
            ORDER BY name ASC;
          `).all();
          return schemas;
        }
      }

      case 'pamc_task_get': {
        const taskId = String(args.taskId || '').trim();
        const task = this.taskRepo.findById(taskId);
        if (!task) {
          throw new Error(`Task ${taskId} not found`);
        }
        return task;
      }

      case 'pamc_task_report_progress': {
        const taskId = String(args.taskId || '').trim();
        const message = String(args.message || '').trim();
        const targetStatus = args.status ? String(args.status).trim() : null;

        const task = this.taskRepo.findById(taskId);
        if (!task) {
          throw new Error(`Task ${taskId} not found`);
        }

        this.taskRepo.appendLog(taskId, {
          timestamp: Date.now(),
          source: 'AGENT',
          level: 'INFO',
          message: `[Grok Build IDE] ${message}`,
          metadata: { provider: 'cursor', ide: 'Grok Build' }
        });

        if (targetStatus && targetStatus !== task.status) {
          this.taskRepo.updateStatus(taskId, targetStatus as any, message);
        }

        return {
          success: true,
          taskId,
          currentStatus: targetStatus || task.status,
          message: 'Progress recorded successfully'
        };
      }

      case 'pamc_task_list_waiting': {
        const missionId = args.missionId ? String(args.missionId).trim() : '';
        const limit = Math.min(
          100,
          Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 20)
        );
        const waiting = (
          missionId && typeof (this.taskRepo as any).listByMission === 'function'
            ? this.taskRepo.listByMission(missionId)
            : this.taskRepo.list({ status: 'WAITING_FOR_HUMAN' as any })
        )
          .filter((t) => t.status === 'WAITING_FOR_HUMAN')
          .slice(0, limit);

        return {
          count: waiting.length,
          tasks: waiting.map((t) => {
            const mission = t.missionId ? this.missionRepo.findById(t.missionId) : null;
            const project = this.projectRepo.findById(t.projectId);
            return {
              taskId: t.id,
              title: t.title,
              status: t.status,
              requiredRole: t.requiredRole,
              missionId: t.missionId,
              missionTitle: mission?.title || null,
              missionStatus: mission?.status || null,
              projectId: t.projectId,
              projectName: project?.name || null,
              resolutionSummary: t.resolutionSummary || null,
              requirementsStale: Boolean(mission?.context?.requirementsStale),
              updatedAt: t.updatedAt || t.completedAt || t.startedAt || null
            };
          })
        };
      }

      case 'pamc_task_approve': {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) throw new Error('taskId is required');
        const summary = args.summary ? String(args.summary).trim() : undefined;

        const local = this.taskRepo.findById(taskId);
        if (local && local.status !== 'WAITING_FOR_HUMAN') {
          throw new Error(
            `Task ${taskId} is not WAITING_FOR_HUMAN (current: ${local.status}). Use pamc_task_list_waiting.`
          );
        }

        const result = await pamcApproveTaskViaApi(taskId, {
          summary,
          fetcher: this.apiFetch
        });

        this.auditRepo.log('cursor-mcp', 'USER', 'APPROVE_HUMAN_CHECKPOINT', 'tasks', taskId, {
          summary,
          via: 'pamc_task_approve',
          missionResumed: result.missionResumed
        });

        return {
          success: true,
          taskId,
          missionResumed: result.missionResumed,
          task: result.task,
          message: result.missionResumed
            ? 'Approved — mission resume triggered on PAMC server'
            : 'Approved'
        };
      }

      case 'pamc_mission_create': {
        const title = String(args.title || '').trim();
        const description = String(args.description || '').trim();
        if (!title || !description) throw new Error('title and description are required');
        const autoRun = args.autoRun !== false && args.autoRun !== 'false';
        const result = await pamcCreateMissionViaApi({
          title,
          description,
          projectId: args.projectId ? String(args.projectId) : undefined,
          repoPath: args.repoPath ? String(args.repoPath) : undefined,
          autoRun,
          priority: args.priority ? String(args.priority) : undefined,
          riskLevel: args.riskLevel ? String(args.riskLevel) : undefined,
          acceptanceCriteria: Array.isArray(args.acceptanceCriteria)
            ? args.acceptanceCriteria.map((x: unknown) => String(x))
            : undefined,
          fetcher: this.apiFetch
        });
        this.auditRepo.log('cursor-mcp', 'USER', 'CREATE_MISSION', 'missions', result.mission?.id, {
          via: 'pamc_mission_create',
          autoRun,
          runStarted: result.runStarted,
          title
        });
        return {
          success: true,
          missionId: result.mission?.id,
          missionTitle: result.mission?.title,
          missionStatus: result.mission?.status,
          taskCount: Array.isArray(result.tasks) ? result.tasks.length : 0,
          tasks: (result.tasks || []).map((t: any) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            requiredRole: t.requiredRole
          })),
          runStarted: result.runStarted,
          controlPlaneUrl: result.controlPlaneUrl,
          message: result.runStarted
            ? 'Mission created + pipeline started. Theo dõi trên PAMC (missions / timeline).'
            : 'Mission created (not started). Open PAMC or call run manually.'
        };
      }

      case 'pamc_mission_status': {
        const missionId = String(args.missionId || '').trim();
        const projectId = String(args.projectId || '').trim();
        if (missionId) {
          const mission = this.missionRepo.findById(missionId);
          if (!mission) throw new Error(`Mission ${missionId} not found`);
          const tasks = this.taskRepo.listByMission(missionId);
          const progress = deriveMissionProgress(mission, tasks);
          return {
            mission: {
              id: mission.id,
              title: mission.title,
              status: mission.status,
              effectiveStatus: progress.effectiveStatus,
              statusDrift: progress.statusDrift,
              projectId: mission.projectId,
              updatedAt: mission.updatedAt
            },
            progress,
            tasks: tasks.map((t) => ({
              id: t.id,
              title: t.title,
              status: t.status,
              assignedAgentId: t.assignedAgentId,
              requiredRole: t.requiredRole,
              resolutionSummary: (t.resolutionSummary || '').slice(0, 240),
              filesAffected: t.filesAffected || []
            })),
            waitingForHuman: tasks.filter((t) => t.status === 'WAITING_FOR_HUMAN').map((t) => t.id),
            controlPlaneUrl: `http://${process.env.PAMC_HOST || '127.0.0.1'}:${process.env.PAMC_PORT || '3000'}/#missions`
          };
        }
        if (!projectId) throw new Error('missionId or projectId is required');
        const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
        const missions = this.missionRepo
          .list({ projectId })
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, limit);
        return {
          projectId,
          missions: missions.map((m) => {
            const tasks = this.taskRepo.listByMission(m.id);
            return {
              id: m.id,
              title: m.title,
              status: m.status,
              updatedAt: m.updatedAt,
              taskSummary: {
                total: tasks.length,
                running: tasks.filter((t) => t.status === 'RUNNING').length,
                done: tasks.filter((t) =>
                  t.status === 'DELIVERED' || t.status === 'DONE' || t.status === 'APPROVED' ||
                  t.status === 'COMMITTING' || t.status === 'PUSHING' || t.status === 'VERIFIED'
                ).length,
                failed: tasks.filter((t) => t.status === 'FAILED').length,
                waiting: tasks.filter((t) => t.status === 'WAITING_FOR_HUMAN').length
              }
            };
          })
        };
      }

      case 'pamc_audit_log': {
        const limit = typeof args.limit === 'number' ? Math.min(args.limit, 100) : 10;
        return this.auditRepo.list(limit);
      }

      case 'pamc_brain_status':
      case 'pamc_brain_observe':
      case 'pamc_brain_order': {
        const missionId = String(args.missionId || '').trim();
        if (!missionId) throw new Error('missionId is required');
        const mission = this.missionRepo.findById(missionId);
        if (!mission) throw new Error(`Mission ${missionId} not found`);
        const project = this.projectRepo.findById(mission.projectId);
        const memory = project
          ? refreshMemoryFreshness(getProjectMemory(project), project.repoPath)
          : null;
        const tasks = this.taskRepo.list({ projectId: mission.projectId }).filter(
          (t) => t.missionId === missionId
        );
        // Prefer mission-scoped list if available
        const missionTasks =
          typeof (this.taskRepo as any).listByMission === 'function'
            ? this.taskRepo.listByMission(missionId)
            : tasks;

        if (name === 'pamc_brain_order') {
          const directive = this.brainService.recordAntiOrder({
            missionId,
            order: String(args.order || ''),
            rationale: String(args.rationale || ''),
            targetTaskId: args.targetTaskId ? String(args.targetTaskId) : null,
            createdBy: args.createdBy ? String(args.createdBy) : 'antigravity'
          });
          this.auditRepo.log('mcp', 'AGENT', 'BRAIN_ORDER', 'missions', missionId, {
            order: directive.order,
            rationale: directive.rationale
          });
          return { ok: true, directive };
        }

        const status = this.brainService.getStatus({
          mission,
          tasks: missionTasks,
          memory
        });
        if (name === 'pamc_brain_status') {
          return { ...status, summary: summarizeBrainForUi(status) };
        }
        return {
          ...status,
          summary: summarizeBrainForUi(status),
          prompt: this.brainService.formatPrompt({ mission, tasks: missionTasks, memory })
        };
      }

      case 'pamc_role_packs_list': {
        const { listRolePackSummaries, loadRolePacks } = await import('../roles/role-packs.js');
        loadRolePacks(true);
        return {
          packs: listRolePackSummaries(),
          staffing:
            'Brain = Grok Build (Plan/Review/Memory/Push+MR); Codex = Hands; PAMC = bus'
        };
      }

      case 'pamc_project_memory_get':
      case 'pamc_project_memory_warm':
      case 'pamc_project_memory_put': {
        const {
          getProjectMemory,
          harvestProjectMemoryBaseline,
          applyCursorMemoryWarm,
          refreshMemoryFreshness,
          formatProjectMemoryForPrompt,
          isMemoryReadyForPlanning
        } = await import('../memory/project-memory.js');

        const projectId = args.projectId ? String(args.projectId).trim() : '';
        const repoPathArg = args.repoPath ? String(args.repoPath).trim() : '';
        let project = projectId ? this.projectRepo.findById(projectId) : undefined;
        if (!project && repoPathArg) {
          project = this.projectRepo.findByRepoPath(repoPathArg);
        }
        if (!project) {
          throw new Error('Project not found — pass projectId or repoPath for an imported PAMC project');
        }
        const repoPath = repoPathArg || project.repoPath;

        if (name === 'pamc_project_memory_get') {
          const memory = refreshMemoryFreshness(getProjectMemory(project), repoPath);
          return {
            projectId: project.id,
            ready: isMemoryReadyForPlanning(memory),
            memory,
            promptPreview: formatProjectMemoryForPrompt(memory).slice(0, 2500)
          };
        }

        if (name === 'pamc_project_memory_warm') {
          let memory = await harvestProjectMemoryBaseline(repoPath);
          const prior = getProjectMemory(project);
          if (prior.architectureNotes) {
            memory = applyCursorMemoryWarm(memory, {
              architectureNotes: prior.architectureNotes,
              gotchas: prior.gotchas,
              doNotTouch: prior.doNotTouch,
              glossary: prior.glossary,
              moduleMap: prior.moduleMap,
              keyFiles: prior.keyFiles,
              summary: prior.summary,
              merge: false,
              updatedBy: 'cursor'
            }, repoPath);
            memory.status = 'WARMED';
          }
          this.projectRepo.updateProjectMemory(project.id, memory);
          this.auditRepo.log('cursor', 'AGENT', 'PROJECT_MEMORY_WARM', 'projects', project.id, {
            version: memory.version,
            status: memory.status
          });
          return { success: true, projectId: project.id, memory };
        }

        // pamc_project_memory_put
        let current = getProjectMemory(project);
        if (current.status === 'EMPTY' || current.version === 0) {
          current = await harvestProjectMemoryBaseline(repoPath);
        }
        const memory = applyCursorMemoryWarm(current, {
          architectureNotes: args.architectureNotes,
          summary: args.summary,
          gotchas: args.gotchas,
          doNotTouch: args.doNotTouch,
          moduleMap: args.moduleMap,
          keyFiles: args.keyFiles,
          glossary: args.glossary,
          merge: args.merge !== false,
          updatedBy: 'cursor',
          warmAgentId: 'agent-cursor'
        }, repoPath);
        this.projectRepo.updateProjectMemory(project.id, memory);
        this.auditRepo.log('cursor', 'AGENT', 'PROJECT_MEMORY_PUT', 'projects', project.id, {
          version: memory.version,
          status: memory.status
        });
        return {
          success: true,
          projectId: project.id,
          memory,
          message: 'Project Memory updated. Antigravity will read this for planning.'
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  /**
   * Start listening on standard input / output for Cursor IDE MCP connections
   */
  startStdio(): void {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false
    });

    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      try {
        const request = JSON.parse(trimmed);
        const response = await this.handleRequest(request);
        if (response) {
          process.stdout.write(JSON.stringify(response) + '\n');
        }
      } catch (err: any) {
        const errResponse = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err.message}`
          }
        };
        process.stdout.write(JSON.stringify(errResponse) + '\n');
      }
    });

    process.on('SIGTERM', () => process.exit(0));
    process.on('SIGINT', () => process.exit(0));
  }
}

// Direct CLI execution entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new CursorDbMcpServer();
  server.startStdio();
}
