# PAMC — Architecture & Design Decisions (Phase 1)

**Date**: 2026-11-24  
**Architect**: Principal Software Architect & Technical Lead  
**Scope**: Full Hardening, Layer Decoupling & Multi-Agent Engineering Architecture  

---

## 1. Architectural Philosophy & Layer Decoupling

PAMC is designed as a **Modular Control Plane Monolith** with explicit boundaries between domain logic, application orchestration services, infrastructure adapters, data persistence, and API transport.

```
+---------------------------------------------------------------------------------------+
|                                    PRESENTATION LAYER                                 |
|         Web Dashboard SPA (src/web/index.html) | WebSocket Realtime Telemetry         |
+---------------------------------------------------------------------------------------+
|                                      API GATEWAY                                      |
|    HTTP Server (src/api/server.ts) | Token Auth Middleware | RBAC Guard | Rate Limit  |
+---------------------------------------------------------------------------------------+
|                                APPLICATION SERVICES LAYER                             |
|  - MissionEngine: Mission lifecycle, status aggregation, delivery tracking            |
|  - Planner: Repo inspection, architecture-aware decomposition into task DAG          |
|  - TaskDispatcher: Push/pull matching, priority scheduling, backpressure, leases      |
|  - TaskLifecycleManager: 14 explicit states, quality & approval transition rules      |
|  - ReviewEngine: Independent risk scoring, requirements coverage, signoff checkpoints |
|  - QualityVerificationEngine: Whitelisted binary execution, secret redaction, 3-state |
|  - WorkspaceManager: File scope enforcement, TTL file locking, collision prevention   |
|  - GitManager: Scope-aware staging (no blind add -A), diff hashing, pre-push, real PR|
+---------------------------------------------------------------------------------------+
|                               AGENT RUNTIME & ADAPTER LAYER                           |
|  - IIDEAdapter: Standardized 14-method agent lifecycle                                |
|  - AcpTransport: JSON-RPC 2.0 stdio stream with correlation, timeout & crash handling|
|  - AntigravityAdapter: Native agentapi process integration                            |
|  - CursorAdapter: Native Cursor app CLI / process transport                           |
|  - ClaudeAdapter: Host CLI terminal subsystem                                         |
+---------------------------------------------------------------------------------------+
|                                   PERSISTENCE LAYER                                   |
|   Node 22 native SQLite (WAL mode) | Durable Event History | Atomic Backup & Restore   |
+---------------------------------------------------------------------------------------+
```

---

## 2. Core Architectural Decisions

### ADR-01: Mission Management & Technical Planning Subsystem
- **Context**: A developer needs to submit high-level engineering objectives (e.g., "Add ACP transport with timeout protection and test coverage").
- **Decision**: Introduce a first-class `Mission` entity. The `Planner` inspects the repository (structure, package dependencies, git branch), decomposes the mission into an ordered DAG of `Task` records with explicit dependencies, required roles, risk levels, and file scopes.
- **Consequence**: Missions provide macro-level traceability, while tasks provide micro-level lease-controlled agent execution.

### ADR-02: Explicit 14-State Task Lifecycle (Decision Q3, Q10)
- **Context**: Agents cannot declare themselves "completed" without independent verification.
- **Decision**: Define explicit validated lifecycle states:
  `DRAFT` ➔ `PLANNED` ➔ `READY` ➔ `QUEUED` ➔ `ASSIGNED` ➔ `DISPATCHING` ➔ `RUNNING` ➔ `VERIFYING` ➔ `REVIEWING` ➔ `WAITING_FOR_HUMAN` ➔ `APPROVED` ➔ `COMMITTING` ➔ `PUSHING` ➔ `DELIVERED`.
  Failure states: `FAILED`, `BLOCKED`, `CANCELLED`, `TIMED_OUT`, `REJECTED`.
- **Consequence**: Transitions are verified independently. Moving to `VERIFYING` requires workspace changes; moving to `APPROVED` requires quality gates; moving to `DELIVERED` requires verified Git commit and PR creation.

### ADR-03: Scope-Aware Git Staging (Decision Q9, Section 11)
- **Context**: Running `git add -A` blindly stages unrelated developer edits or temporary files.
- **Decision**: Implement task-scoped staging: `gitManager.stageTaskFiles(repoPath, allowedFiles, modifiedFiles)`. Only files claimed by the task and approved within `filesAffected` are staged. Unrelated modifications remain untouched in the working directory.
- **Consequence**: Guarantees zero contamination of user work.

### ADR-04: Hardened Execution Whitelist (Decision Q15, Section 9.3)
- **Context**: Including `sh` in the execution whitelist creates command injection risks.
- **Decision**: Remove `sh` from the allowed tools whitelist. Only concrete compilers, runtimes, and build tools (`npm`, `npx`, `node`, `tsc`, `git`, `python3`, `pytest`, `cargo`, `go`, `dotnet`, `flutter`, `echo`) are permitted. All arguments are parsed into arrays without shell interpolation.
- **Consequence**: Prevents arbitrary shell injection attacks from untrusted AI agent outputs.

### ADR-05: Secure Dynamic First-Run Authentication (Decision Q15, Section 9.1)
- **Context**: Pre-seeded hardcoded tokens in source code violate production security standards.
- **Decision**: Implement secure first-run administrator provisioning. When the database is initialized with zero users, generate a secure dynamic bootstrap token logged once to the terminal, and require the administrator to set an initial password during setup.
- **Consequence**: Zero hardcoded production credentials.
