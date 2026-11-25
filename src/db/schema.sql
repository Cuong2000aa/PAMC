-- PAMC Core Database Schema (SQLite 3.50+ / PostgreSQL Compliant DDL)

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    description TEXT,
    repo_path TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    quality_policy TEXT NOT NULL, -- JSON
    sub_projects TEXT NOT NULL DEFAULT '[]', -- JSON array of sub-repos/apps
    project_memory TEXT NOT NULL DEFAULT '{}', -- JSON: Cursor-warmed shared source understanding
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'DRAFT',
    priority TEXT NOT NULL DEFAULT 'MEDIUM',
    risk_level TEXT NOT NULL DEFAULT 'MEDIUM',
    acceptance_criteria TEXT NOT NULL DEFAULT '[]', -- JSON array
    planned_task_ids TEXT NOT NULL DEFAULT '[]',    -- JSON array
    git_branch TEXT,
    delivery_url TEXT,
    pr_number INTEGER,
    context TEXT NOT NULL DEFAULT '{}',             -- JSON object
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id);

CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    runtime TEXT NOT NULL,
    ide_association TEXT NOT NULL,
    role TEXT NOT NULL,
    specializations TEXT NOT NULL, -- JSON array
    capabilities TEXT NOT NULL,    -- JSON array
    status TEXT NOT NULL DEFAULT 'IDLE',
    permission_policy TEXT NOT NULL DEFAULT 'standard',
    last_heartbeat INTEGER NOT NULL,
    current_task_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    mission_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'BACKLOG',
    priority TEXT NOT NULL DEFAULT 'MEDIUM',
    risk_level TEXT NOT NULL DEFAULT 'MEDIUM',
    required_role TEXT NOT NULL,
    required_specialization TEXT NOT NULL,
    assigned_agent_id TEXT,
    lease_token TEXT,
    lease_expires_at INTEGER,
    dependencies TEXT NOT NULL DEFAULT '[]',         -- JSON array
    acceptance_criteria TEXT NOT NULL DEFAULT '[]',  -- JSON array
    files_affected TEXT NOT NULL DEFAULT '[]',       -- JSON array
    scope_policy TEXT DEFAULT 'STRICT_ALLOWLIST',
    git_branch TEXT,
    workspace_path TEXT,
    execution_logs TEXT NOT NULL DEFAULT '[]',       -- JSON array
    resolution_summary TEXT,
    started_at INTEGER,
    completed_at INTEGER,
    tokens_used INTEGER DEFAULT 0,
    cost_usd REAL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE SET NULL,
    FOREIGN KEY(assigned_agent_id) REFERENCES agents(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(lease_expires_at);

CREATE TABLE IF NOT EXISTS workspace_locks (
    file_path TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_locks_expires ON workspace_locks(expires_at);

CREATE TABLE IF NOT EXISTS quality_checks (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    check_type TEXT NOT NULL,
    status TEXT NOT NULL,
    command TEXT,
    exit_code INTEGER NOT NULL,
    output_summary TEXT NOT NULL,
    evidence_path TEXT,
    executed_at INTEGER NOT NULL,
    FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_quality_task ON quality_checks(task_id);
CREATE INDEX IF NOT EXISTS idx_quality_commit ON quality_checks(commit_sha);

CREATE TABLE IF NOT EXISTS workflow_instances (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    current_step_index INTEGER NOT NULL DEFAULT 0,
    steps TEXT NOT NULL,                           -- JSON array of WorkflowStep
    context TEXT NOT NULL DEFAULT '{}',            -- JSON object
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    action TEXT NOT NULL,
    resource TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    details TEXT NOT NULL,                         -- JSON
    timestamp INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_logs(resource, resource_id);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'operator',
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets_metadata (
    key_name TEXT PRIMARY KEY,
    storage_type TEXT NOT NULL,                    -- 'KEYCHAIN' | 'ENV' | 'VAULT'
    description TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    mission_id TEXT NOT NULL,
    task_id TEXT,
    sender TEXT NOT NULL,                          -- 'USER' | 'AGENT' | 'SYSTEM'
    agent_id TEXT,
    content TEXT NOT NULL,
    files_changed TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_mission ON chat_messages(mission_id, created_at);

-- Anti Brain directives (Chief of Staff orders)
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
