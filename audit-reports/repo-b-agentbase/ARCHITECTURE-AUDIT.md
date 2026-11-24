# Architecture Audit: Repository B – AgentBase

## 1. Technical Stack & Topology
- **Application Framework**: Electron 39 (`apps/desktop/package.json`), Vite, Vitest.
- **Frontend / Renderer**: React 18, `@xyflow/react` 12 (interactive node canvas), `@xterm/xterm` & `node-pty` (terminal emulator), Zustand (state management).
- **Backend / Main Process**: Node.js in Electron Main process (`apps/desktop/src/main/main.ts`), IPC bridges (`preload.ts`), SQLite (`sqlite3` via `DatabaseFactory.ts`), macOS Keychain (`keytar`).
- **Agent Integration**: Anthropic Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` 0.2.7), Model Context Protocol SDK (`@modelcontextprotocol/sdk` 1.25.3).

## 2. Core Subsystems

### 2.1 Monorepo Structure
- `packages/shared/`: Cross-cutting types (`workspace.ts`, `worktree.ts`, `canvas.ts`), readers (`cursor-reader.ts`, `claude-code-reader.ts`), and notification server logic.
- `apps/desktop/`: The Electron application containing `main/` (Node runtime services) and `renderer/` (React visual canvas).

### 2.2 IPC & Service Communication
- Electron IPC channels connect renderer canvas nodes to main process services:
  - `WorktreeManager`: Manages git worktree allocation.
  - `CodingAgent`: Manages local Claude Code execution via the Anthropic Agent SDK.
  - `GitBranchService`: Inspects repository branches.

### 2.3 Limitations for PAMC
- **Lack of Web Server**: AgentBase cannot run headlessly or serve a local browser interface on `localhost:PORT`. It requires an Electron window.
- **Single-User Architecture**: Built strictly for a single local developer on a single desktop machine. No user authentication, session tokens, or multi-tenant database partitioning.

## 3. Architectural Findings

| Finding ID | Category | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| B-ARC-001 | Framework | FAIL | Critical | `apps/desktop/package.json` | L25-L45 | Electron Desktop Architecture | Violates Decision Q17 (Web Interface) and blocks Decision Q2 (Team Product). |
| B-ARC-002 | State | PASS | Informational | `apps/desktop/src/renderer/` | Full package | `@xyflow/react` Canvas | Excellent visual UI model for workflow inspection. |
| B-ARC-003 | Database | PARTIAL | High | `apps/desktop/src/main/database/SQLiteDatabase.ts` | L1-L90 | Raw `sqlite3` driver | Lacks PostgreSQL abstraction required by Decision Q13. |
