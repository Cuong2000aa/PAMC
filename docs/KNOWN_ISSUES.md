# PAMC — Known Issues & Blocker Register

This document provides a truthful record of open issues, environmental blockers, and active mitigations.

---

## 1. Environmental Blockers (External Dependencies)

### Issue BLK-001: Cursor Host Unauthenticated
- **Severity**: HIGH
- **Component**: `src/adapters/cursor.adapter.ts`
- **Description**: The Cursor application binary is installed at `/Applications/Cursor.app/Contents/Resources/app/bin/cursor`. However, invoking `cursor agent status` on the host machine outputs:
  ```
  Not logged in. Please run `cursor login` or set the CURSOR_API_KEY environment variable.
  ```
- **Operational Impact**: Real tasks cannot be executed via Cursor CLI until credentials are provided.
- **PAMC Behavior**: Truthfully reports status `BLOCKED` with explicit remediation instructions. Does NOT simulate success.
- **Remediation**: The user must run `cursor login` in terminal or export `CURSOR_API_KEY`.

### Issue BLK-002: Claude Code CLI Not Installed
- **Severity**: MEDIUM
- **Component**: `src/adapters/claude-code.adapter.ts`
- **Description**: The `claude` executable is not found in the host `$PATH`.
- **Operational Impact**: Claude Code tasks cannot be executed on this machine.
- **PAMC Behavior**: Truthfully returns `UNSUPPORTED / NOT INSTALLED`. Does NOT simulate execution.
- **Remediation**: Install via `npm install -g @anthropic-ai/claude-code` or configure custom binary path.

### Issue BLK-003: GitLab CLI (`glab`) Not Installed
- **Severity**: LOW
- **Component**: `src/workspace/git-manager.ts`
- **Description**: `glab` is not found on the host system.
- **Operational Impact**: Automatic GitLab MR creation via CLI is unavailable.
- **PAMC Behavior**: Fallback to direct GitLab REST API client (`POST /api/v4/projects/:id/merge_requests`). If `GITLAB_TOKEN` is also absent, reports actionable configuration instructions.

---

## 2. Technical Limitations & Gaps (Being Addressed)

### Issue LIM-001: Autonomous Mission Runner Loop
- **Severity**: MEDIUM
- **Component**: `src/missions/mission-engine.ts`
- **Description**: While `MissionEngine` creates the DAG and tasks, it lacked an active autonomous execution loop to continuously advance ready tasks without external calls.
- **Resolution**: Being implemented in `src/missions/mission-runner.ts` (Phase 2).

### Issue LIM-002: Buffered CLI Execution in Cursor Adapter
- **Severity**: LOW
- **Component**: `src/adapters/cursor.adapter.ts`
- **Description**: `execFile` buffers output in memory until process termination instead of streaming realtime chunks.
- **Resolution**: Being refactored to `child_process.spawn` for streaming chunk delivery.
