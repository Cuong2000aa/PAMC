# Architecture Audit: Repository C – Mission Control Dashboard

## 1. Technical Stack & Topology
- **Fullstack Web Framework**: Next.js 16.1.6 (App Router), React 19.0.1, TypeScript 5.7.
- **Styling & UI**: Tailwind CSS 3.4, Radix UI slots, Lucide React icons, `@xyflow/react` / `reagraph` (graph visualization), Recharts 3.7.
- **Database**: SQLite in WAL mode via `better-sqlite3` 12.6.
- **Real-Time Communication**: WebSocket server (`ws` 8.19) and Server-Sent Events (SSE) via in-memory `event-bus.ts`.
- **Validation & Logging**: Zod 4.3, Pino 10.3 logger.

## 2. Core Subsystems

### 2.1 Backend / API Route Layer
- Located under `src/app/api/`:
  - `tasks/route.ts`: CRUD endpoints for task board items.
  - `claude-tasks/route.ts`: Discovers Claude Code tasks from `~/.claude/projects/`.
  - `gateway-config/route.ts`: Configures OpenClaw gateway connection.
  - `settings/route.ts`: Application configuration.

### 2.2 Database Layer
- `src/lib/db.ts` & `src/lib/schema.sql`:
  - 9 database tables: `tasks`, `agents`, `comments`, `activities`, `notifications`, `task_subscriptions`, `standup_reports`, `quality_reviews`, `gateway_health_logs`.
  - Single SQLite database file (`mission-control.db`).
  - **Limitation**: No database abstraction or ORM. Raw SQL queries executed directly with `db.prepare()`. No PostgreSQL support (failing PAMC Decision Q13).

### 2.3 Task Dispatch Engine
- `src/lib/task-dispatch.ts`:
  - Dispatches tasks to OpenClaw agents by running `runOpenClaw(['gateway', 'call', 'agent', ...])`.
  - Does **not** execute agents directly; delegates entirely to an external OpenClaw daemon.

## 3. Architectural Findings

| Finding ID | Category | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| C-ARC-001 | Web Interface | PASS | Low | `package.json` | L20-L35 | Next.js 16 + React 19 | Excellent modern local web interface (Decision Q17). |
| C-ARC-002 | Database | PARTIAL | High | `src/lib/db.ts` | L1-L85 | Raw `better-sqlite3` | Lacks PostgreSQL dialect abstraction (Decision Q13). |
| C-ARC-003 | Coupling | FAIL | Critical | `src/lib/task-dispatch.ts` | L1-L50 | `runOpenClaw` dependency | Tightly coupled to OpenClaw gateway; lacks IDE control plane. |
