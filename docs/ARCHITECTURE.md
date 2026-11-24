# PAMC Architecture Specification

## 1. Executive Summary & Vision
PAMC (Personal AI Mission Control) is a high-reliability engineering control plane designed to coordinate AI coding agents across multiple IDEs (Cursor, Antigravity, Claude Code), enforce engineering quality, manage Git code delivery, and protect shared workspaces from concurrent modification hazards.

PAMC acts as the central orchestrator and verification substrate while preserving existing developer workflows in Cursor and Antigravity.

## 2. Architectural Principles
1. **Accuracy First (Decision Q3)**: Evidence-based verification only. An AI assertion of success is not evidence. UNKNOWN is never treated as PASS.
2. **Modular Monolith**: Clean domain boundaries with strict internal interfaces, avoiding premature microservices and unnecessary operational overhead.
3. **Shared Workspace Safety (Decision Q7)**: File-level ownership and cooperative cross-process mutex locks protect the shared repository from concurrent overwrite. Isolated Git worktrees are supported for speculative exploration.
4. **Gradual Database Expansion (Decision Q13)**: Local-first SQLite in WAL mode initially, designed with database repository abstractions to support PostgreSQL in team deployments.
5. **Private Source Integrity (Decision Q18)**: Permissive component reuse under MIT/Apache-2.0 only; zero AGPL or viral copyleft code.

## 3. High-Level System Architecture

```
+-----------------------------------------------------------------------+
|                         PAMC Web Interface                            |
|             (React 19 / Next.js / Tailwind / WebSockets)              |
+-----------------------------------+-----------------------------------+
                                    | REST / WebSocket Events
+-----------------------------------v-----------------------------------+
|                        PAMC API Gateway / Server                      |
|                (Node.js 22 LTS / Express / WebSocket Server)           |
+-------------------+-------------------------------+-------------------+
                    |                               |
+-------------------v---------------+   +-----------v-------------------+
|          Control Plane            |   |       Security & RBAC         |
| - Task Lifecycle State Machine    |   | - Session / Token Auth        |
| - Task Dispatcher (Push + Pull)   |   | - Role Scoping (Admin/Op/View)|
| - Agent Registry & Capabilities   |   | - macOS Keychain Secrets      |
| - Workflow Engine (DAG / Leases)  |   | - Database Access Policies    |
+-------------------+---------------+   +-----------+-------------------+
                    |                               |
+-------------------v---------------+   +-----------v-------------------+
|       Workspace & Git Plane       |   |    Quality Verification Engine|
| - Shared File Ownership Locks     |   | - Test / Build Runners        |
| - Concurrent Write Detector       |   | - Commit Diff Hasher          |
| - Git Worktree Manager            |   | - Secret Detector in Diffs    |
| - Automated Push & PR Creator     |   | - PASS / FAIL / UNKNOWN Engine|
+-------------------+---------------+   +-----------+-------------------+
                    |                               |
+-------------------v-------------------------------v-------------------+
|                          IDE Adapters Layer                           |
|      +-----------------+  +------------------+  +-----------------+   |
|      | Cursor Adapter  |  | Antigravity ACP  |  | Claude Code SDK |   |
|      | (Native / MCP)  |  | (Protocol / CLI) |  | (PTY / Adapter) |   |
|      +-----------------+  +------------------+  +-----------------+   |
+-----------------------------------+-----------------------------------+
                                    |
+-----------------------------------v-----------------------------------+
|                      Database & Persistence Layer                     |
|           Repository Pattern / Dialect Abstraction                    |
|      [ SQLite (Local WAL) ]   --->   [ PostgreSQL (Team Future) ]     |
+-----------------------------------------------------------------------+
```

## 4. Subsystem Specifications

### 4.1 Control Plane & Task Dispatcher
- **Task State Machine**:
  `BACKLOG` -> `READY` -> `ASSIGNED` -> `IN_PROGRESS` -> `REVIEW` -> `VERIFIED` -> `DONE`
  (Exception states: `BLOCKED`, `FAILED`, `CANCELLED`, `WAITING_FOR_HUMAN`).
- **Atomic Task Dispatching**:
  - Implements atomic claiming with execution leases (`lease_token`, `lease_expires_at`).
  - Heartbeat maintenance by active agents (`POST /api/agents/:id/heartbeat`).
  - Automatic expiration and reclamation of abandoned tasks.
  - Idempotent task generation and execution deduplication.

### 4.2 Multi-IDE Adapter Layer
Every integration implements the unified `IIDEAdapter` contract:
```typescript
interface IIDEAdapter {
  readonly id: string;
  readonly name: string;
  discover(): Promise<boolean>;
  connect(): Promise<ConnectionResult>;
  getCapabilities(): AgentCapability[];
  createSession(params: CreateSessionParams): Promise<AgentSession>;
  sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle>;
  getSessionStatus(sessionId: string): Promise<SessionStatus>;
  streamEvents(sessionId: string): AsyncIterable<NormalizedEvent>;
  cancelSession(sessionId: string): Promise<void>;
  disconnect(): Promise<void>;
}
```

### 4.3 Workspace & Concurrency Manager
- **Shared Workspace Default (Q7)**:
  - Tracks file ownership matrix (`file_path` -> `agent_id`, `task_id`, `lock_time`, `expires_at`).
  - Grants exclusive write locks per file/directory block.
  - Automatically raises `CONCURRENT_MODIFICATION_DETECTED` and halts execution if an unauthorized process mutates a locked file.
- **Git Worktree Manager (Q8)**:
  - Supports spinning up isolated worktrees (`git worktree add`) for exploratory, destructive, or speculative tasks.

### 4.4 Quality Verification Engine (Q3, Q10)
- Execution of real test commands (`npm test`, `pytest`, `cargo test`, `go test`).
- Commit diff hashing (`git diff` normalized and hashed with SHA-256).
- Secret leakage detection scanning modified lines before any Git push.
- Verifiable state transitions: AI models cannot transition a task to `VERIFIED`; only the Quality Engine can transition based on actual execution output.
