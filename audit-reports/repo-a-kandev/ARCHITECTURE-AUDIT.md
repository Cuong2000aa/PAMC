# Architecture Audit: Repository A – Kandev

## 1. Technical Stack & Topology
- **Backend**: Go 1.26 (`apps/backend/go.mod`), Gin Web Framework, Gorillla WebSocket, PTY (`creack/pty`, `conpty`), Coder ACP Go SDK, MCP Go SDK.
- **Frontend**: Next.js 15+ / React 19 / TypeScript, Monaco Editor, Tailwind CSS, embedded directly into Go binary via `apps/backend/internal/webapp/embedded`.
- **Desktop**: Tauri (Rust) wrapper (`apps/desktop/src-tauri`).
- **Database**: SQLite (default local) and PostgreSQL (`jackc/pgx/v5`), managed via dialect abstraction (`apps/backend/internal/db/dialect`).
- **Process & Agent Management**: Native OS process trees, Windows Job Objects (`apps/backend/cmd/winjob`), Docker remote runtime (`apps/backend/internal/dockerremote`), Kubernetes worker pods (`apps/backend/internal/kubernetes`).

## 2. Core Subsystems

### 2.1 Backend Architecture
- **Entry Points**:
  - `apps/backend/cmd/kandev/main.go`: Primary daemon serving HTTP API, WebSocket gateway, and embedded web UI.
  - `apps/backend/cmd/agentctl/main.go`: Host utility agent CLI for running inside isolated containers/environments.
- **Coordinator & Orchestrator**:
  - `apps/backend/internal/coordinator`: 303 Go files managing multi-agent coordination, turn outcomes, and state ledgers.
  - `apps/backend/internal/orchestrator`: 864 Go files implementing the task message queue, event watchers, scheduling, and session states.
- **API Boundaries**:
  - RESTful HTTP API and WebSocket streams exposed under `/api/v1/` and `/ws`.

### 2.2 Database & Persistence Layer
- Dialect abstraction (`apps/backend/internal/db/dialect/dialect.go`): Supports SQLite and PostgreSQL with automated schema migrations (`migratelog.go`).
- SQLGuard (`apps/backend/cmd/sqlguard`, `apps/backend/internal/db/sqlguard`): Query AST inspection enforcing read/write/DDL security policies.
- Task Locking (`apps/backend/internal/db/tasklock.go`): Database-level concurrency controls and durability barriers.

### 2.3 Task & Workflow Engine
- Embedded workflow definitions (`apps/backend/config/workflows/*.yml`):
  - `feature-dev.yml`: Multi-stage development lifecycle (todo -> spec -> planning -> implementation -> review -> qa -> pr -> ci).
  - `office-default.yml`: Multi-agent quorum approval pipeline.
  - `architecture.yml`: Design-first review workflow.
- Event Engine (`apps/backend/internal/workflow/engine`): Compiles trigger specifications (`on_enter`, `on_turn_complete`, `on_pr_merged`).

## 3. Component Coupling & Long-Term Maintainability
- **Coupling Rating**: **Tight to Moderate**.
- The Go backend is structured into clear `internal/` packages, but deep cross-dependencies exist between `orchestrator`, `task`, `coordinator`, and `worktree`.
- **Fork Maintainability Burden**: **Extremely High**.
  - Total codebase size exceeds 33,000 files.
  - Upstream repository is very active (4,570 commits).
  - Merging upstream updates into a private fork will require resolving complex conflicts across thousands of lines of Go code.

## 4. Architectural Findings

| Finding ID | Category | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| A-ARC-001 | Backend | PASS | Informational | `apps/backend/cmd/kandev/main.go` | L1-L150 | Embedded Web & Native Go Server | Single binary deployment on macOS matching PAMC local setup. |
| A-ARC-002 | Database | PASS | Informational | `apps/backend/internal/db/dialect/dialect.go` | L1-L200 | Dual SQLite & PostgreSQL Dialect | Perfectly satisfies Decision Q13 (gradual database expansion). |
| A-ARC-003 | Maintainability | FAIL | High | `apps/backend/internal/` | 12,000+ files | Monolithic Code Scale | Fork maintenance requires dedicated engineering overhead. |
