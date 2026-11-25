/**
 * PAMC Database Abstraction Layer
 * Supports Node 22 native SQLite with WAL mode and migration runner
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface IDatabase {
  exec(sql: string): void;
  prepare(sql: string): IPreparedStatement;
  transaction<T>(fn: () => T): T;
  close(): void;
  runMigrations(): void;
}

export interface IPreparedStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export class SQLiteDatabase implements IDatabase {
  private db: DatabaseSync;
  private readonly dbPath: string;

  constructor(dbPath: string = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    this.db = new DatabaseSync(dbPath);
    this.configurePragmas();
  }

  private configurePragmas(): void {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): IPreparedStatement {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params: unknown[]) => {
        const info = stmt.run(...(params as any));
        return {
          changes: info.changes,
          lastInsertRowid: info.lastInsertRowid
        };
      },
      get: (...params: unknown[]) => {
        return stmt.get(...(params as any)) as Record<string, unknown> | undefined;
      },
      all: (...params: unknown[]) => {
        return stmt.all(...(params as any)) as Array<Record<string, unknown>>;
      }
    };
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE TRANSACTION;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  runMigrations(): void {
    // 1. Ensure migrations tracking table exists
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);

    // 2. Check if initial schema (v1) is applied
    const row = this.prepare('SELECT version FROM schema_migrations WHERE version = 1;').get();
    if (!row) {
      // Find schema.sql file
      const possiblePaths = [
        path.join(__dirname, 'schema.sql'),
        path.join(__dirname, '..', '..', 'src', 'db', 'schema.sql'),
        path.join(process.cwd(), 'src', 'db', 'schema.sql'),
        path.join(process.cwd(), 'dist', 'src', 'db', 'schema.sql'),
        path.join(process.cwd(), 'dist', 'db', 'schema.sql')
      ];

      let schemaSql = '';
      for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
          schemaSql = fs.readFileSync(p, 'utf-8');
          break;
        }
      }

      if (!schemaSql) {
        throw new Error('PAMC Schema migration file schema.sql could not be found');
      }

      this.transaction(() => {
        this.db.exec(schemaSql);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(1, '001_initial_schema', Date.now());
      });
    }

    // 3. Check migration v2 (Missions & Task scopes)
    const v2Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 2;').get();
    if (!v2Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS missions (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL,
              title TEXT NOT NULL,
              description TEXT,
              status TEXT NOT NULL DEFAULT 'DRAFT',
              priority TEXT NOT NULL DEFAULT 'MEDIUM',
              risk_level TEXT NOT NULL DEFAULT 'MEDIUM',
              acceptance_criteria TEXT NOT NULL DEFAULT '[]',
              planned_task_ids TEXT NOT NULL DEFAULT '[]',
              git_branch TEXT,
              delivery_url TEXT,
              pr_number INTEGER,
              context TEXT NOT NULL DEFAULT '{}',
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              completed_at INTEGER,
              FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
          CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id);
        `);

        try {
          this.db.exec('ALTER TABLE tasks ADD COLUMN mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL;');
        } catch {}
        try {
          this.db.exec("ALTER TABLE tasks ADD COLUMN scope_policy TEXT DEFAULT 'STRICT_ALLOWLIST';");
        } catch {}

        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(2, '002_missions_and_task_scopes', Date.now());
      });
    }

    // 4. Check migration v3 (Task timing & token/cost telemetry)
    const v3Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 3;').get();
    if (!v3Row) {
      this.transaction(() => {
        for (const ddl of [
          'ALTER TABLE tasks ADD COLUMN started_at INTEGER;',
          'ALTER TABLE tasks ADD COLUMN completed_at INTEGER;',
          'ALTER TABLE tasks ADD COLUMN tokens_used INTEGER DEFAULT 0;',
          'ALTER TABLE tasks ADD COLUMN cost_usd REAL DEFAULT 0;'
        ]) {
          try {
            this.db.exec(ddl);
          } catch {}
        }
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(3, '003_task_telemetry_and_cost', Date.now());
      });
    }

    // 5. Check migration v4 (Project sub-modules / multi-repo workspaces)
    const v4Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 4;').get();
    if (!v4Row) {
      this.transaction(() => {
        try {
          this.db.exec("ALTER TABLE projects ADD COLUMN sub_projects TEXT NOT NULL DEFAULT '[]';");
        } catch {}
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(4, '004_project_sub_modules', Date.now());
      });
    }

    // 6. Check migration v5 (Mission interactive chat history)
    const v5Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 5;').get();
    if (!v5Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS chat_messages (
              id TEXT PRIMARY KEY,
              mission_id TEXT NOT NULL,
              task_id TEXT,
              sender TEXT NOT NULL,
              agent_id TEXT,
              content TEXT NOT NULL,
              files_changed TEXT NOT NULL DEFAULT '[]',
              created_at INTEGER NOT NULL,
              FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_chat_mission ON chat_messages(mission_id, created_at);
        `);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(5, '005_mission_chat_messages', Date.now());
      });
    }

    // 7. Check migration v6 (Project Memory — Cursor-warmed shared understanding)
    const v6Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 6;').get();
    if (!v6Row) {
      this.transaction(() => {
        try {
          this.db.exec("ALTER TABLE projects ADD COLUMN project_memory TEXT NOT NULL DEFAULT '{}';");
        } catch {}
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(6, '006_project_memory', Date.now());
      });
    }

    // 8. Check migration v7 (Anti Brain mission directives)
    const v7Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 7;').get();
    if (!v7Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS mission_directives (
            id TEXT PRIMARY KEY,
            mission_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            order_kind TEXT NOT NULL,
            executor TEXT NOT NULL,
            rationale TEXT NOT NULL DEFAULT '',
            target_task_id TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            source TEXT NOT NULL DEFAULT 'POLICY_FALLBACK',
            created_by TEXT NOT NULL DEFAULT 'pamc_policy',
            payload TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_directives_mission ON mission_directives(mission_id, seq DESC);
          CREATE INDEX IF NOT EXISTS idx_directives_status ON mission_directives(mission_id, status);
        `);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(7, '007_mission_directives_anti_brain', Date.now());
      });
    }
  }
}
