# PAMC — Current System Architecture Specification

**Product**: PAMC (Personal AI Mission Control)  
**Version**: 1.0.0-verified  
**Target Environment**: macOS Darwin (Local Control Plane) ➔ Team Deployment  

---

## 1. System Vision & Architectural Boundary

PAMC is an autonomous AI mission control and engineering orchestration platform. PAMC is **not an IDE replacement**; instead, it coordinates AI coding agents operating across native developer tools (Cursor, Google Antigravity, and Claude Code). PAMC serves as the central control plane managing tasks, enforcing file-level concurrency, executing verifiable quality gates, reviewing diffs, and orchestrating Git delivery pipelines.

```
+-----------------------------------------------------------------------------------+
|                            PAMC MISSION CONTROL PLANE                             |
+-----------------------------------------------------------------------------------+
| [Web Dashboard UI] <---> [HTTP API & Authenticated WebSocket (Port 3000/3998)]    |
+-----------------------------------------------------------------------------------+
| Security & Policy Layer: Session Auth | RBAC | Secret Redaction | DB Policy Guard |
+-----------------------------------------------------------------------------------+
| Control Plane: Task Dispatcher (Push/Pull) | Task Lifecycle | Workflow Engine     |
+-----------------------------------------------------------------------------------+
| Quality & Safety: Quality Verification Engine | Pre-Push Safety Check | Evidence  |
+-----------------------------------------------------------------------------------+
| Multi-IDE Adapters: ACP Transport | Antigravity | Cursor MCP/CLI | Claude Code    |
+-----------------------------------------------------------------------------------+
| Workspace & Git: File Concurrency Lock Manager | Git Branch / Commit / PR Engine   |
+-----------------------------------------------------------------------------------+
| Data Layer: Node 22 Native SQLite (WAL Mode) | Repositories | Atomic Backup/Restore|
+-----------------------------------------------------------------------------------+
```

---

## 2. Core Architectural Subsystems

### 2.1 API & Presentation Subsystem
- **HTTP Server**: Node native `node:http` handling JSON REST endpoints (`/api/projects`, `/api/tasks`, `/api/agents`, `/api/workflows`, `/api/workspace/locks`, `/api/git/*`, `/api/quality/*`, `/api/audit`, `/api/integrations`).
- **WebSocket Gateway**: `ws` WebSocketServer bound to `/ws`. Requires token authentication via URL query string (`?token=...`) or header. Broadcasts typed system events (`task.created`, `task.state_changed`, `quality.checked`, `workspace.lock_acquired`, `security.alert`).
- **Static Assets**: Embedded single-page application (`src/web/index.html`) rendered with dark theme, responsive navigation across 19 operational screens, real-time WebSocket connectivity, and token-authenticated API client.

### 2.2 Security & Governance Subsystem
- **Session Management (`src/security/auth.ts`)**: Cryptographic session tokens generated via `crypto.randomBytes(32).toString('hex')`. Default pre-seeded users (`admin`, `operator`, `viewer`) with Argon2/SHA-256 password hashes, expiration tracking, and revocation.
- **Role-Based Access Control (RBAC)**: Fine-grained permissions matrix:
  - `ADMIN`: Full system administration, DB policy bypass, user management, PR merge.
  - `OPERATOR`: Task creation, agent dispatch, file locking, quality check execution, branch push.
  - `VIEWER`: Read-only telemetry, board viewing, log auditing. All write and mutation operations return `403 Forbidden`.
- **Secret Redaction (`src/security/secret-manager.ts`)**: Automatic pattern-based redaction of OpenAI tokens (`sk-...`), GitHub PATs (`ghp_...`), Google AI keys (`AIza...`), and private key blocks before logging to disk, WebSocket broadcast, or terminal output.
- **Database Policy Guard (`src/security/db-policy.ts`)**: Enforces Decision Q14: read-only policy for viewers and production write restrictions for operators without explicit admin clearance.

### 2.3 Task Control Plane & State Machine
- **Task Lifecycle (`src/controlplane/task-lifecycle.ts`)**:
  Valid state transitions: `BACKLOG` ➔ `READY` ➔ `ASSIGNED` ➔ `IN_PROGRESS` ➔ `REVIEW` ➔ `VERIFIED` ➔ `DONE`.
  Enforces quality gates before reaching `VERIFIED`. HIGH-risk tasks divert to `WAITING_FOR_HUMAN` until signed off by a human architect (Decisions Q3, Q10, Q11).
- **Task Dispatcher (`src/controlplane/dispatcher.ts`)**:
  Hybrid push and pull model (Decision Q5). Computes specialization overlap scores between agent capabilities and task requirements. Issues mutual exclusion leases with cryptographic lease tokens.
- **Workflow Engine (`src/workflow/engine.ts`)**:
  Orchestrates multi-step DAG pipelines. Features persistent state recovery across server restarts (`resumeRunningWorkflows()`), human quorum approval checkpoints, and task resolution linkages.

### 2.4 Multi-IDE Agent Adapters
- **Unified Interface (`src/adapters/adapter.interface.ts`)**:
  Defines uniform lifecycle across all AI coding assistants:
  `initialize()`, `healthCheck()`, `authenticate()`, `createSession()`, `loadSession()`, `sendTask()`, `streamEvents()`, `getResult()`, `cancelTask()`, `dispose()`.
- **ACP Transport (`src/adapters/acp-transport.ts`)**:
  Agent Client Protocol implementation over stdio using JSON-RPC 2.0 streaming. Supports request/response correlation, notification streaming, cancellation, timeout protection, and process crash recovery.
- **Antigravity Adapter (`src/adapters/antigravity.adapter.ts`)**:
  Discovers native `agentapi` binary at `~/.gemini/antigravity/bin/agentapi`. Spawns ACP protocol stream and routes session commands.
- **Cursor Adapter (`src/adapters/cursor.adapter.ts`)**:
  Discovers native Cursor binary at `/Applications/Cursor.app/Contents/Resources/app/bin/cursor`. Bridges workspace sessions and ACP/MCP transports.
- **Claude Code Adapter (`src/adapters/claude.adapter.ts`)**:
  Discovers CLI process and bridges command terminal execution.

### 2.5 Workspace & Git Management
- **Concurrency Lock Manager (`src/workspace/workspace-manager.ts`)**:
  Enforces shared workspace safety (Decision Q7). Acquires atomic file-level locks backed by SQLite with TTL expiration. Throws `ConcurrentModificationError` when concurrent agents attempt to modify conflicting files.
- **Git Manager (`src/git/git-manager.ts`)**:
  - `assertCleanWorkspace()`: guards against dirty working trees.
  - `computeDiffHash()`: generates deterministic SHA-256 hashes of normalized diffs.
  - `prePushSafetyCheck()`: strictly blocks direct pushes to protected branches (`main`, `master`, `release`), uncommitted conflict markers, and credential leaks.
  - `createPullRequest()`: invokes official `gh` CLI (`gh pr create`) or GitHub REST API. Reports actionable errors when remote origins are missing.

### 2.6 Quality Verification Engine
- **Verification Engine (`src/quality/verification-engine.ts`)**:
  - Executable binary whitelist (`npm`, `node`, `git`, `tsc`, `python3`, `pytest`, `cargo`, `go`, etc.).
  - Argument tokenization preventing raw shell injection.
  - Strict three-state evaluation: `PASS`, `FAIL`, `UNKNOWN`. `UNKNOWN` is never treated as `PASS`.
  - Evidence logs written to `evidence/*.log` with mandatory secret redaction.

### 2.7 Persistence Layer
- **SQLite Engine (`src/db/database.ts`)**:
  Uses Node 22 native `node:sqlite` in WAL (Write-Ahead Logging) mode.
- **Migrations (`src/db/schema.sql`)**:
  Fully structured tables: `projects`, `tasks`, `agents`, `workspace_locks`, `quality_checks`, `audit_logs`, `workflow_instances`.
- **Atomic Backup / Restore**:
  Native online VACUUM INTO backup with SHA-256 integrity check and restoration CLI.
