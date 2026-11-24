# PAMC — Authoritative Technical Decisions & Architecture Decision Records (ADRs)

This document contains the authoritative engineering decisions approved for PAMC. These decisions govern all architectural evolution and must not be reversed without an explicit, documented Architecture Decision Record (ADR).

---

## 1. Approved Architectural Decisions (Q1–Q18)

| Decision | Topic | Chosen Strategy | Architectural Rationale |
|---|---|---|---|
| **Q1** | Base Architecture | **Fork & Transform** | Fork existing solid foundation rather than writing from scratch. Refactor modularly, preserving working patterns. |
| **Q2** | User Model | **Team-Oriented Foundation** | Multi-role RBAC (`admin`, `operator`, `viewer`) built from day one. Single-user local experience works out of the box with `bootstrapAdmin()`. |
| **Q3** | Execution Verification | **Accuracy First** | Strict evidence-based verification. UNKNOWN is never PASS. Real process exit codes, compiler output, and SHA-256 diff hashes required. |
| **Q4** | Multi-IDE Integration | **Hybrid Native + Custom Adapters** | Official protocols (e.g. Antigravity ACP) where supported; native CLI/process wrappers (Cursor `/Applications/Cursor.app/.../cursor`) where CLI is available. |
| **Q5** | Task Dispatch Model | **Hybrid Push + Pull** | Push tasks to known persistent agents; allow distributed agents to poll and claim ready tasks using atomic leases with timeouts. |
| **Q6** | Workflow Resumption | **Persistent State Machine** | Workflows and tasks persist in SQLite (WAL). Interrupted tasks can be resumed or safely failed after server restarts without data loss. |
| **Q7** | Workspace Strategy | **Shared Workspace Default** | Shared repository with granular, cooperative file locks (`WorkspaceManager`). Protects against concurrent write conflicts without massive disk replication. |
| **Q8** | Isolation Fallback | **Git Worktrees for Speculative Work** | For high-risk, experimental, or destructive multi-file tasks, spin up an isolated `git worktree` and merge back upon verification. |
| **Q9** | Task Granularity | **Composable Multi-File Tasks** | Tasks specify concrete file scopes (`targetFiles`, `allowedDirectories`). Scopes are strictly enforced before and during execution. |
| **Q10** | Quality Gates | **Strict Multi-Stage Gates** | Multi-tier gates: Syntax -> Build -> Unit Test -> Static Analysis / Linter -> Secret Scan -> Review Approval. |
| **Q11** | Code Delivery | **Automated Branch + PR/MR** | Autonomous creation of feature branches, signed atomic commits, and automated GitHub PR (`gh`) or GitLab MR (`glab` / REST API). |
| **Q12** | Event Architecture | **Internal Event Bus + WebSockets** | In-process typed `EventEmitter` for local pub/sub; WebSocket broadcast with initial AUTH handshake for real-time UI streaming. |
| **Q13** | Persistence Strategy | **Gradual Expansion (SQLite -> Postgres)** | Local-first SQLite in WAL mode with repository pattern abstractions. Zero-dependency local setup, seamless path to PostgreSQL. |
| **Q14** | Database Safety | **Production Write Restrictions** | Read-only enforcement for viewer roles; destructive schema operations blocked outside migrations; atomic backup/restore tools included. |
| **Q15** | Secrets Management | **OS Keychain + Masking** | System secrets stored via secure store / environment; runtime regex masking redacts API keys, tokens, and private keys from prompts and logs. |
| **Q16** | Frontend Stack | **Next.js / Modern React + WebSockets** | Fast, responsive mission dashboard with real-time DAG visualization, live execution logs, and one-click approvals. |
| **Q17** | Testing Strategy | **4-Tier Test Architecture** | Distinct test tiers: Unit Tests (`tests/unit/`), Integration Tests (`tests/integration/`), Orchestration Tests (`tests/orchestration/`), and Live Host Tests (`tests/e2e-live/`). Zero fake mocks in production code. |
| **Q18** | Dependency License Policy | **Permissive Only (MIT / Apache-2.0)** | Strict licensing check. Zero GPL, AGPL, or viral copyleft libraries to protect private source code and proprietary enterprise extensions. |

---

## 2. Architecture Decision Records (ADRs)

### ADR-001: Scrypt Password Hashing & Dynamic Admin Bootstrapping
- **Status**: Implemented & Verified in V3
- **Context**: V2 had static fallback passwords and hardcoded tokens (`pamc_admin_token_local`).
- **Decision**: All hardcoded tokens removed. On first boot, `bootstrapAdmin()` generates a cryptographically secure random 32-byte API token and 16-character random password hashed with `crypto.scrypt` (N=16384, r=8, p=1) and a 16-byte random salt. Constant-time comparison prevents timing attacks.

### ADR-002: WebSocket AUTH Initial Frame Handshake
- **Status**: Implemented & Verified in V3
- **Context**: Query parameter tokens (`/ws?token=...`) leak credentials in web server logs, proxy logs, and browser history.
- **Decision**: Removed `?token=` parameter. Connection opens unauthenticated. Client must send `{ "type": "AUTH", "token": "..." }` within 3,000 milliseconds. Unauthenticated sockets are forcibly terminated with WebSocket close code 4001.

### ADR-003: Truthful Provider Status Reporting
- **Status**: Implemented & Verified in V3
- **Context**: Previous iterations simulated provider successes when IDEs were unauthenticated or missing.
- **Decision**: Every adapter reports real operational state:
  - If binary is missing: Return status `UNSUPPORTED / NOT_INSTALLED` with actionable install instructions.
  - If binary is present but unauthenticated: Return status `BLOCKED` with explicit login command instructions.
  - Zero fake mocks in adapter production code.

### ADR-004: Recursive Cryptographic Workspace Attribution Delta
- **Status**: Implemented & Verified in V3
- **Context**: Knowing which files changed and attributing them accurately to a specific agent session.
- **Decision**: `WorkspaceSnapshotTracker` captures full recursive directory SHA-256 state pre-execution and compares post-execution. Computes exact `createdFiles`, `modifiedFiles`, `deletedFiles`, and raises `UNAUTHORIZED_SCOPE_VIOLATION` if files outside the assigned lease were modified.

### ADR-005: Autonomous DAG Mission Engine with Resumption
- **Status**: Implemented in V3.1
- **Context**: Tasks were previously manually triggered or tested via scripts without an autonomous orchestrator that automatically steps through a DAG.
- **Decision**: Implement `MissionRunner` as a background execution coordinator that continuously inspects task dependencies, claims file leases, dispatches to agents, evaluates quality gates and code reviews, and delivers completed missions.
