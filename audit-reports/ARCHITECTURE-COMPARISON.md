# Architecture and Technical Stack Comparison

## 1. System Topology & Technology Stack

| Architecture Layer | Repository A: Kandev | Repository B: AgentBase | Repository C: Mission Control |
|---|---|---|---|
| **Primary Backend Language** | Go 1.26 | Node.js (Electron Main Process) | Node.js (Next.js 16 API Routes) |
| **Web / UI Framework** | Next.js / React 19 / Tailwind / Monaco | React 18 / `@xyflow/react` / `@xterm/xterm` | Next.js 16 / React 19 / Radix / Tailwind |
| **Deployment Model** | Single native Go binary (embedded web UI) | macOS Electron desktop app (`.dmg`/`.app`)| Node.js server (`next start` on port 3000) |
| **Database Engines** | Dual SQLite + PostgreSQL (Dialect abstraction) | SQLite3 (Direct driver) | SQLite via `better-sqlite3` (WAL mode) |
| **Database Migrations** | Automated SQL migrations (`migratelog.go`) | None | Schema init (`schema.sql` + `migrations.ts`) |
| **Concurrency / Lock Engine**| Process ownership locks & durability barriers | In-memory sets & worktree directory locks | SQLite transactional locks & in-memory bus |
| **Agent Execution Engine** | Native PTY runner, ACP Go SDK, MCP Go SDK | Claude Agent SDK (`@anthropic-ai/claude...`) | External OpenClaw Gateway CLI (`runOpenClaw`) |
| **IDE Connectivity** | Cursor native MCP, Antigravity ACP, Claude | Claude SDK only; Cursor chat parser | Read-only Claude sessions directory parser |
| **Git / VCS Subsystem** | 178 Worktree files, GitHub & GitLab PR engines| 334-line WorktreeManager; no PR creation | No Git or worktree subsystem |

## 2. Component Reusability & Modification Effort

### Repository A (Kandev)
- **Directly Reusable**: `internal/editors` (IDE discovery), `internal/worktree` (worktrees), `internal/backendapp/ownershiplock` (file locking), `internal/db/dialect` (SQLite/Postgres), `internal/github` and `internal/gitlab` (PR/MR automation), `internal/review` (diff hashing).
- **Modification Required**: `internal/orchestrator` (tailor task priorities to PAMC), `apps/web` (streamline complex enterprise UI).
- **Replacement Required**: Tauri desktop wrapper (replace with direct local web server execution).
- **Maintainability Assessment**: High architectural elegance, but extreme codebase volume (>33,000 files) creates very high fork maintenance overhead.

### Repository B (AgentBase)
- **Directly Reusable**: `@xyflow/react` visual canvas components, Anthropic Claude Agent SDK query executor, macOS Keychain secret store.
- **Modification Required**: WorktreeManager (needs shared-workspace locks).
- **Replacement Required**: Electron shell must be discarded and replaced with a headless web server. AdapterFactory must be rewritten to support Cursor, Antigravity, and ACP. Database layer must be upgraded to support PostgreSQL. Entire Git push/PR layer must be built from scratch.

### Repository C (Mission Control Dashboard)
- **Directly Reusable**: Next.js 16 UI dashboard panels, RBAC auth system (`auth.ts`), secret scanner (`secret-scanner.ts`), event bus.
- **Modification Required**: Task board panels.
- **Replacement Required**: Task dispatch engine (remove OpenClaw dependency), Aegis review (replace prompt text matching with real test/diff verification), Database layer (add PostgreSQL dialect abstraction), VCS layer (entire Git worktree and PR engine must be built from scratch).
