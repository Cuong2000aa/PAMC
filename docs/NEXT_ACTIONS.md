# PAMC — Active Engineering Backlog & Next Actions

This document tracks immediate, prioritized engineering work items for PAMC.

---

## Sprint 1 (Completed)
- [x] **Autonomous Mission Execution Runner (`MissionRunner`)**:
  - Implemented continuous DAG execution runner (`src/missions/mission-runner.ts`).
  - Coordinated workspace file leases via `WorkspaceManager`.
  - Integrated with `QualityVerificationEngine` and `ReviewEngine`.
  - Supported human-in-the-loop signoff checkpoints on high-risk tasks.
  - Added full test coverage in `tests/orchestration/mission-runner.test.ts`.
- [x] **Real-Time Streaming in Agent Adapters**:
  - Refactored `CursorAdapter` from buffered `execFile` to streaming `child_process.spawn`.
  - Published normalized `agent.stream_chunk` events over WebSocket bus.
  - Implemented graceful process cancellation with `SIGTERM`.
- [x] **Crash Recovery & In-Flight Rehydration**:
  - Added `rehydrate()` to prune expired leases, clean up stale file locks, and resume interrupted missions.
  - Auto-invoked on `PamcServer.start()`.
- [x] **Web Dashboard Mission Control**:
  - Added "Run Autonomous Mission" and "Sign Off & Resume" buttons.
  - Added live streaming terminal console in `src/web/index.html`.
- [x] **Repository Layer Enhancements**:
  - Expanded `TaskRepository.update()` to support all task fields including leases and agent assignments.
  - Updated `reclaimExpiredLeases()` to cover `RUNNING` and `DISPATCHING` states.

- [x] **Cursor Database MCP Bridge & Auto-Connector**:
  - Implemented `CursorDbMcpServer` (`src/mcp/cursor-db-mcp.ts`) exposing 6 MCP tools to Cursor IDE via stdio JSON-RPC 2.0.
  - Enforced `DatabasePolicyGuard` (Q14) and `SecretManager` redaction on all Cursor queries.
  - Built `CursorConnector` (`src/mcp/cursor-connector.ts`) for safe discovery, backup, and injection into `~/.cursor/mcp.json`.
  - Added REST APIs (`/api/database/*` and `/api/integrations/cursor/*`) and CLI script `npm run cursor:connect`.
  - Enhanced Web Dashboard with Database & Policy Console and interactive SQL Console.
  - 100% verified by `tests/integration/cursor-db-mcp.test.ts`.

---

## Sprint 2 Priorities (Upcoming)

### 1. [P0] Host Provider Authentication & Live Verification
- **Objective**: Assist developer in authenticating Cursor CLI on the workstation (`cursor login` or exporting `CURSOR_API_KEY`) so that live production dispatch to Cursor can be transitioned from `BLOCKED` to `VERIFIED`.
- **Tasks**:
  - Provide interactive login guide in UI Settings screen.
  - Add API endpoint `POST /api/integrations/cursor/login` or credential test verification.

### 2. [P1] Antigravity Deep Step Streaming & Transcript Watcher
- **Objective**: Stream granular Antigravity thought processes and tool actions directly into PAMC Live Console by tailing active conversation transcripts (`transcript.jsonl`).
- **Tasks**:
  - Add file watcher in `AntigravityAdapter` for active conversation transcript directory.
  - Stream delta entries as structured JSON-RPC notifications.

### 3. [P2] Multi-User Team Deployment & PostgreSQL Storage Adapter
- **Objective**: Implement PostgreSQL repository implementation behind the existing `IDatabase` abstraction for team deployments.
- **Tasks**:
  - Add PostgreSQL schema migration script.
  - Support `DATABASE_URL=postgres://...` configuration.
