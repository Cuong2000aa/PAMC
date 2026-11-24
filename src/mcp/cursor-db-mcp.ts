/**
 * PAMC Model Context Protocol (MCP) Database Server for Cursor
 * Exposes PAMC SQLite / PostgreSQL database and task control plane to Cursor IDE via MCP (JSON-RPC 2.0 stdio).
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
  AuditRepository
} from '../db/repositories.js';
import { DatabasePolicyGuard } from '../security/db-policy.js';
import { secretManager } from '../security/secret-manager.js';
import type { Role } from '../security/auth.js';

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
  private policyGuard: DatabasePolicyGuard;
  private role: Role = 'operator';
  private environment: 'development' | 'production' = 'development';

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

    this.auditRepo = new AuditRepository(this.db);
    this.taskRepo = new TaskRepository(this.db);
    this.projectRepo = new ProjectRepository(this.db);
    this.agentRepo = new AgentRepository(this.db);
    this.policyGuard = new DatabasePolicyGuard(this.auditRepo);
  }

  /**
   * Tool definitions exposed to Cursor IDE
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
        description: 'Record an execution progress log or status transition from Cursor IDE into PAMC database.',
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
          message: `[Cursor IDE] ${message}`,
          metadata: { provider: 'cursor', ide: 'Cursor' }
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

      case 'pamc_audit_log': {
        const limit = typeof args.limit === 'number' ? Math.min(args.limit, 100) : 10;
        return this.auditRepo.list(limit);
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
