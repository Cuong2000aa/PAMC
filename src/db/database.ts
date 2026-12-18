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

    // 9. Check migration v8 (Project-level IDE chat)
    const v8Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 8;').get();
    if (!v8Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS project_chat_messages (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            sender TEXT NOT NULL,
            agent_id TEXT,
            content TEXT NOT NULL,
            files_changed TEXT NOT NULL DEFAULT '[]',
            metadata TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_project_chat ON project_chat_messages(project_id, created_at);
        `);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(8, '008_project_chat_messages', Date.now());
      });
    }

    // 10. Check migration v9 (PAGBR Phase 0: config versioning, agent fingerprints & routing telemetry)
    const v9Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 9;').get();
    if (!v9Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS router_config_versions (
            version_id TEXT PRIMARY KEY,
            router_mode TEXT NOT NULL DEFAULT 'BASELINE',
            policy_version TEXT NOT NULL,
            policy_json TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_by TEXT NOT NULL DEFAULT 'system',
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_rc_active ON router_config_versions(is_active, created_at DESC);

          CREATE TABLE IF NOT EXISTS agent_capability_versions (
            config_fingerprint TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            provider_version TEXT NOT NULL DEFAULT 'unknown',
            model_id TEXT NOT NULL DEFAULT 'default',
            adapter_version TEXT NOT NULL DEFAULT '1.0.0',
            prompt_config_hash TEXT NOT NULL,
            metadata_json TEXT NOT NULL DEFAULT '{}',
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_acv_agent_active ON agent_capability_versions(agent_id, is_active);

          CREATE TABLE IF NOT EXISTS agent_capability_stats (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            config_fingerprint TEXT NOT NULL,
            hierarchy_level TEXT NOT NULL,
            bucket_key TEXT NOT NULL,
            alpha REAL NOT NULL DEFAULT 2.0,
            beta REAL NOT NULL DEFAULT 1.0,
            sample_count INTEGER NOT NULL DEFAULT 0,
            ewma_latency_ms REAL NOT NULL DEFAULT 0,
            ewma_cost_usd REAL NOT NULL DEFAULT 0,
            infra_fail_count INTEGER NOT NULL DEFAULT 0,
            policy_violation_count INTEGER NOT NULL DEFAULT 0,
            last_updated_at INTEGER NOT NULL,
            UNIQUE(agent_id, config_fingerprint, hierarchy_level, bucket_key),
            FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE,
            FOREIGN KEY(config_fingerprint) REFERENCES agent_capability_versions(config_fingerprint) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_acs_lookup ON agent_capability_stats(config_fingerprint, hierarchy_level, bucket_key);

          CREATE TABLE IF NOT EXISTS routing_decisions (
            id TEXT PRIMARY KEY,
            mission_id TEXT,
            task_id TEXT NOT NULL,
            router_version_id TEXT,
            routing_mode TEXT NOT NULL DEFAULT 'BASELINE',
            selection_kind TEXT NOT NULL DEFAULT 'SINGLE',
            bucket_key TEXT NOT NULL,
            chosen_agent_ids TEXT NOT NULL DEFAULT '[]',
            baseline_agent_id TEXT,
            author_agent_id TEXT,
            propensity REAL NOT NULL DEFAULT 1.0,
            parallel_checks_json TEXT NOT NULL DEFAULT '{}',
            hard_gate_filtered TEXT NOT NULL DEFAULT '[]',
            candidate_scores TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL,
            FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_rd_task ON routing_decisions(task_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_rd_mode ON routing_decisions(routing_mode, created_at DESC);

          CREATE TABLE IF NOT EXISTS task_outcomes (
            id TEXT PRIMARY KEY,
            idempotency_key TEXT NOT NULL UNIQUE,
            task_id TEXT NOT NULL,
            routing_decision_id TEXT,
            agent_id TEXT NOT NULL,
            config_fingerprint TEXT NOT NULL,
            outcome_state TEXT NOT NULL DEFAULT 'FINALIZED',
            terminal_status TEXT NOT NULL,
            human_decision TEXT,
            quality_score REAL,
            risk_score REAL,
            policy_compliant INTEGER NOT NULL DEFAULT 1,
            infra_failure_kind TEXT NOT NULL DEFAULT 'NONE',
            reward_applied INTEGER NOT NULL DEFAULT 0,
            reward_value REAL,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            finalized_at INTEGER,
            FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
            FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_to_agent_fp ON task_outcomes(agent_id, config_fingerprint, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_to_state ON task_outcomes(outcome_state, reward_applied);

          CREATE TABLE IF NOT EXISTS workflow_checkpoints (
            checkpoint_id TEXT PRIMARY KEY,
            mission_id TEXT NOT NULL,
            superstep_index INTEGER NOT NULL,
            graph_signature_hash TEXT NOT NULL,
            state_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_wc_mission ON workflow_checkpoints(mission_id, superstep_index DESC);
        `);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(9, '009_pagbr_phase0_foundation', Date.now());
      });
    }

    // 11. Check migration v10 (Phase SI-1: Skill Registry & Execution Instrumentation)
    const v10Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 10;').get();
    if (!v10Row) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS skill_registry (
            skill_id TEXT PRIMARY KEY,
            version TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            description TEXT NOT NULL,
            supported_roles_json TEXT NOT NULL DEFAULT '[]',
            specializations_json TEXT NOT NULL DEFAULT '[]',
            supported_task_types_json TEXT NOT NULL DEFAULT '[]',
            required_capabilities_json TEXT NOT NULL DEFAULT '[]',
            risk_constraints_json TEXT NOT NULL DEFAULT '[]',
            dependencies_json TEXT NOT NULL DEFAULT '[]',
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS skill_executions (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            mission_id TEXT,
            attempt_no INTEGER NOT NULL DEFAULT 1,
            agent_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            model_id TEXT NOT NULL,
            config_fingerprint TEXT NOT NULL,
            task_context_json TEXT NOT NULL DEFAULT '{}',
            skill_ids_json TEXT NOT NULL DEFAULT '[]',
            skill_versions_json TEXT NOT NULL DEFAULT '{}',
            skill_hashes_json TEXT NOT NULL DEFAULT '{}',
            selection_rationale TEXT NOT NULL DEFAULT '',
            execution_outcome TEXT NOT NULL DEFAULT 'RUNNING',
            created_at INTEGER NOT NULL,
            completed_at INTEGER,
            FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_se_task ON skill_executions(task_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_se_agent ON skill_executions(agent_id, model_id, created_at DESC);
        `);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(10, '010_skill_registry_instrumentation', Date.now());
      });
    }

    // 12. Dual CEO cost telemetry (API list-price + subscription amortization)
    const v11Row = this.prepare('SELECT version FROM schema_migrations WHERE version = 11;').get();
    if (!v11Row) {
      this.transaction(() => {
        for (const ddl of [
          'ALTER TABLE tasks ADD COLUMN cost_api_usd REAL DEFAULT 0;',
          'ALTER TABLE tasks ADD COLUMN cost_subscription_usd REAL DEFAULT 0;',
          "ALTER TABLE tasks ADD COLUMN usage_telemetry TEXT DEFAULT NULL;"
        ]) {
          try {
            this.db.exec(ddl);
          } catch {}
        }
        // Backfill API column from legacy cost_usd where present
        try {
          this.db.exec(
            'UPDATE tasks SET cost_api_usd = COALESCE(cost_usd, 0) WHERE cost_api_usd IS NULL OR cost_api_usd = 0;'
          );
        } catch {}
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);')
          .run(11, '011_dual_cost_usage_telemetry', Date.now());
      });
    }
    if (!this.prepare('SELECT version FROM schema_migrations WHERE version = 12').get()) {
      this.transaction(() => {
        if (!this.prepare('PRAGMA table_info(quality_checks)').all().some(c => c.name === 'criterion')) {
          this.exec('ALTER TABLE quality_checks ADD COLUMN criterion TEXT');
        }
        this.exec(`UPDATE quality_checks SET status = CASE
          WHEN output_summary LIKE '%docs/markdown-only%' THEN 'SKIPPED' ELSE 'UNKNOWN' END,
          exit_code = -1 WHERE status = 'PASS' AND command = 'none'
          AND check_type IN ('LINT', 'UNIT_TEST')`);
        this.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(12, '012_quality_evidence', Date.now());
      });
    }
  }
}
