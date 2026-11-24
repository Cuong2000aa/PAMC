# PAMC — Implementation Status & Feature Matrix

This document provides a truthful, audited inventory of PAMC features and their exact operational status.

---

## Status Classification
- **VERIFIED**: Implemented, automated tests passing against real systems, verified on host.
- **IMPLEMENTED**: Fully coded and unit/integration tested; requires host configuration or external credentials for live execution.
- **BLOCKED**: Implementation complete, but host environment lacks credentials (e.g. Cursor unauthenticated).
- **UNSUPPORTED**: CLI or environment tool is not installed on the host (e.g. Claude Code CLI).
- **IN_PROGRESS**: Active engineering development.
- **PLANNED**: On roadmap.

---

## 1. Core Architecture & Control Plane

| Capability | Status | Evidence / Notes |
|---|---|---|
| Task State Machine | **VERIFIED** | Canonical states (`BACKLOG` -> `READY` -> `RUNNING` -> `REVIEW` -> `VERIFIED` -> `DONE`). Strict state machine tests passing. |
| Task Dispatcher (Push/Pull) | **VERIFIED** | Hybrid model. Specialization matching and atomic lease claiming passing. |
| Workspace File Mutex Locking | **VERIFIED** | `WorkspaceManager` and `WorkspaceLockRepository` prevent concurrent file modifications. |
| Directory Delta Attribution | **VERIFIED** | `WorkspaceSnapshotTracker` computes SHA-256 recursive snapshot deltas (`created`, `modified`, `deleted`). |
| Workflow Engine | **VERIFIED** | Step sequence, DAG transitions, and checkpoint persistence tested in SQLite. |
| Technical Planner | **VERIFIED** | Analyzes repository languages/frameworks and decomposes missions into 4-phase DAGs. |
| Review Engine | **VERIFIED** | Scans diffs, detects scope escalations, flags sensitive paths, evaluates risk score. |
| Quality Verification Engine | **VERIFIED** | Executes real test commands, parses exit codes, hashes diffs, scans for secrets. |
| Autonomous Mission DAG Runner | **VERIFIED** | `MissionRunner` executes multi-task DAGs autonomously, coordinates file locks, verifies quality gates, evaluates reviews, pauses on human signoff checkpoints, and delivers Git commits. Verified in `mission-runner.test.ts`. |
| Real-Time Process Streaming | **VERIFIED** | `CursorAdapter` uses `spawn` with chunk-by-chunk streaming over WebSocket bus (`agent.stream_chunk`). Antigravity ACP streaming verified. |
| Crash Recovery & In-Flight Rehydration | **VERIFIED** | Server rehydrates on boot, prunes expired leases across all running/dispatching tasks, clears stale file locks, and resumes active missions. Verified in `mission-runner.test.ts`. |
| Cursor Database MCP Server (`pamc-database`) | **VERIFIED** | Model Context Protocol stdio JSON-RPC 2.0 server (`src/mcp/cursor-db-mcp.ts`). Exposes `pamc_db_query`, `pamc_db_tables`, `pamc_db_schema`, `pamc_task_get`, `pamc_task_report_progress`, `pamc_audit_log` directly to Cursor IDE. Enforces `DatabasePolicyGuard` (Q14) and `SecretManager` redaction. Verified in `cursor-db-mcp.test.ts` (9 tests passing). |
| Cursor Auto-Connector & Config Injection | **VERIFIED** | `CursorConnector` (`src/mcp/cursor-connector.ts`) safely discovers, backs up, and updates `~/.cursor/mcp.json` or workspace config. Wired to `npm run cursor:connect` and REST endpoints. |
| Database & Policy Console UI | **VERIFIED** | Interactive console in `src/web/index.html` with real-time SQLite metrics, one-click Cursor connection, interactive SQL Query Console, and schema explorer. |

---

## 2. Multi-IDE & Agent Adapters

| Provider | Status | Host Status & Evidence |
|---|---|---|
| **Google Antigravity** | **VERIFIED** | Native binary discovered at `/Users/it/.gemini/antigravity/bin/agentapi`. Unified ACP session, async step tracking, real-time chunk streaming. |
| **Cursor** | **BLOCKED (Auth)** | Binary discovered at `/Applications/Cursor.app/Contents/Resources/app/bin/cursor`. Host `cursor agent status` reports `Not logged in`. Truthfully blocks execution with actionable message. Mock transport verified for integration tests. |
| **Claude Code** | **UNSUPPORTED** | CLI absent from system PATH. Truthfully reports `UNSUPPORTED / NOT INSTALLED`. Zero fake mocks. |

---

## 3. Git Management & Delivery

| Capability | Status | Host Status & Evidence |
|---|---|---|
| Git Status & Clean Tree Check | **VERIFIED** | Uses real `git status --porcelain`. Detects untracked and modified files. |
| Branch & Commit Operations | **VERIFIED** | Atomic branch creation, staging, and commit with diff metadata. |
| Pre-Push Safety Verification | **VERIFIED** | Blocks protected branches (`main`, `master`), merge conflicts, and uncommitted secrets. |
| GitHub Pull Request Creation | **VERIFIED** | Integration via GitHub CLI `gh` (authenticated on host as `Cuong2000aa`). Fails cleanly with actionable message if remote is missing. |
| GitLab Merge Request Creation | **IMPLEMENTED** | Implemented via REST API client (`POST /api/v4/projects/:id/merge_requests`). Truthfully reports blocked when `GITLAB_TOKEN` or `glab` is missing. |

---

## 4. Security & Persistence

| Capability | Status | Evidence / Notes |
|---|---|---|
| Scrypt Password Hashing | **VERIFIED** | N=16384, r=8, p=1 with random salt, constant-time comparison. Legacy plaintext passwords rejected. |
| Dynamic Admin Bootstrapping | **VERIFIED** | `bootstrapAdmin()` generates random 32-byte tokens on first launch. Stored in SQLite. |
| WebSocket AUTH Handshake | **VERIFIED** | Requires `{ "type": "AUTH", "token": "..." }` frame within 3s. Code 4001 termination. |
| Role-Based Access Control | **VERIFIED** | `admin`, `operator`, `viewer` roles strictly enforced across REST endpoints and DB queries. |
| SQLite WAL Storage | **VERIFIED** | Tables with foreign keys, indexes, atomic transactions, and backup/restore utilities. |
| Secret Masking & Redaction | **VERIFIED** | Regex detector automatically redacts Google API keys, GitHub tokens, AWS secrets, and private keys. |
| Live Web Mission Control Console | **VERIFIED** | Single-page UI with real-time DAG visualizer, one-click Autonomous Mission dispatch, sign-off approval modals, and live streaming console. |
