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
    criterion TEXT,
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

CREATE TABLE IF NOT EXISTS project_chat_messages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    sender TEXT NOT NULL,                          -- 'USER' | 'AGENT' | 'SYSTEM'
    agent_id TEXT,
    content TEXT NOT NULL,
    files_changed TEXT NOT NULL DEFAULT '[]',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_project_chat ON project_chat_messages(project_id, created_at);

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

-- PAGBR Phase 0: Router Config Versioning, Agent Fingerprints, Stats & Telemetry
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

-- ==========================================
-- Phase SI-1: Skill Registry & Instrumentation
-- ==========================================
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

CREATE INDEX IF NOT EXISTS idx_wc_mission ON workflow_checkpoints(mission_id, superstep_index DESC);
