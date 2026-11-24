# PAMC — Baseline Technical & Architectural Audit

**Audit Date**: November 24, 2026  
**Auditor**: Principal Software Engineer & Security Auditor  
**Repository**: `/Users/it/Documents/PAMC`  
**Git Commit Baseline**: `b204063`  

---

## 1. Executive Summary

This baseline audit evaluates the existing codebase of PAMC (Personal AI Mission Control) against production engineering standards, security requirements, and the 18 Official PAMC Decisions (Q1–Q18).

While the foundational domain types, SQLite schema migrations, state machines, and unit tests are solid, several critical architectural areas contain **simulated adapters, hardcoded values, missing authentication middleware, shell injection risks, and stub UI views**.

### Summary of Classification Findings

| Category | Count | Status Notes |
|---|:---:|---|
| **IMPLEMENTED_AND_VERIFIED** | 10 | SQLite WAL persistence, state machine transitions, lock repository, RBAC types, secret regex scrubbing, atomic task leases, backup/restore VACUUM INTO, event bus. |
| **IMPLEMENTED_BUT_UNVERIFIED** | 3 | Worktree isolation, database policy guard production writes, lease reaper timer. |
| **PARTIALLY_IMPLEMENTED** | 4 | Workflow DAG engine (resumption missing), Frontend 19 screens (5 screens are stub text), Git pre-push safety (diff scan works, CLI invocation missing), Secret manager (Windows DPAPI missing). |
| **MOCKED_OR_SIMULATED** | 3 | Cursor Adapter (in-memory sessions), Antigravity Adapter (in-memory sessions), Git PR/MR creation (`https://github.com/pamc-org/repo/pull/42`). |
| **SECURITY_ISSUE** | 4 | API routes lack authentication middleware, Wildcard CORS (`*`), Unauthenticated WebSocket connections, `exec` shell string interpolation in Quality Engine. |
| **NOT_IMPLEMENTED** | 2 | Real ACP stdio JSON-RPC agent subprocess spawner, GitHub/GitLab CLI or REST PR creation API. |
| **BLOCKED_BY_EXTERNAL_DEPENDENCY** | 1 | Live GitHub/GitLab remote PR creation when external tokens or network remotes are not configured. |

---

## 2. Feature-by-Feature Detailed Audit Matrix

### 2.1 Backend Architecture & API Gateway
- **File**: `src/api/server.ts`
- **Functions**: `handleHttpRequest`, `setupWebSockets`, `setupEventBroadcaster`
- **Classification**: `SECURITY_ISSUE`
- **Evidence**:
  - Line 137: `'Access-Control-Allow-Origin': '*'` allows arbitrary external origins to query endpoints.
  - Lines 160–346: No authentication middleware or token verification exists. Any unauthenticated caller can invoke `/api/tasks`, `/api/projects`, `/api/quality/verify`, and `/api/git/*`.
  - Line 89: `new WebSocketServer({ server: this.httpServer, path: '/ws' })` accepts any client connection without token authentication.
  - Line 106: Broadcasts all events (`*`) to all connected sockets without tenant/workspace or channel authorization.
- **Remediation**:
  1. Implement token-based authentication middleware (`Bearer <token>` or session cookie).
  2. Enforce explicit CORS whitelist (`http://127.0.0.1:3000`, `http://localhost:3000`).
  3. Authenticate WebSocket upgrade requests and bind socket connection to authenticated user.
  4. Authorize WebSocket event subscriptions by channel and permissions.

### 2.2 Security & RBAC Enforcement
- **Files**: `src/security/auth.ts`, `src/security/db-policy.ts`, `src/security/secret-manager.ts`
- **Functions**: `RBACManager.hasPermission`, `verifyPassword`, `SecretManager.redact`
- **Classification**: `PARTIALLY_IMPLEMENTED`
- **Evidence**:
  - `auth.ts` has constant-time password hashing (`scryptSync`) and permission maps (`admin`, `operator`, `viewer`).
  - However, `RBACManager.assertPermission` is NEVER called inside `src/api/server.ts` handlers. Endpoints rely on frontend trust.
  - `secret-manager.ts` supports macOS Keychain and regex scrubbing, but lacks Windows DPAPI or platform-agnostic secure storage fallback.
- **Remediation**:
  1. Create `SessionManager` supporting user login, token creation, validation, expiration, and revocation.
  2. Inject route-level RBAC guard on all protected endpoints (`assertPermission(user.role, 'task:create')`).
  3. Add negative automated tests verifying HTTP 401 Unauthorized and HTTP 403 Forbidden responses.

### 2.3 Agent Adapters (Cursor & Antigravity)
- **Files**: `src/adapters/cursor.adapter.ts`, `src/adapters/antigravity.adapter.ts`, `src/adapters/adapter.interface.ts`
- **Functions**: `createSession`, `sendTask`, `streamEvents`
- **Classification**: `MOCKED_OR_SIMULATED`
- **Evidence**:
  - `AntigravityAdapter.createSession`: Generates `agy-sess-${randomUUID()}` and stores in a local `Map`. Does not spawn `agy` or open JSON-RPC stdio streams.
  - `AntigravityAdapter.sendTask`: Pushes a string event to a local array. Does not execute prompts on the Antigravity ACP runtime.
  - `CursorAdapter.createSession`: Generates `cursor-sess-${randomUUID()}` in a local `Map`. Does not interact with Cursor CLI/ACP or headless agent processes.
- **Remediation**:
  1. Implement actual child process spawner using `spawn` with argument array.
  2. Implement bidirectional JSON-RPC 2.0 protocol over stdio for ACP agent interactions.
  3. Detect binary availability (`which agy`, `/Applications/Cursor.app`).
  4. Implement session lifecycle: `OFFLINE`, `INITIALIZING`, `READY`, `BUSY`, `WAITING_FOR_PERMISSION`, `COMPLETED`, `FAILED`.
  5. Provide mock transport for automated tests and real transport when executables are present.

### 2.4 Git & Code Delivery Engine
- **File**: `src/git/git-manager.ts`
- **Functions**: `getStatus`, `getDiff`, `computeDiffHash`, `prePushSafetyCheck`, `createPullRequest`
- **Classification**: `MOCKED_OR_SIMULATED` (for PR/MR) / `IMPLEMENTED_AND_VERIFIED` (for local Git operations)
- **Evidence**:
  - `getStatus`, `getDiff`, `computeDiffHash`, and `prePushSafetyCheck` execute real `git` commands via `execFile` and calculate valid SHA-256 diff hashes.
  - Line 188: `createPullRequest` returns hardcoded:
    `prUrl: 'https://github.com/pamc-org/repo/pull/42', prNumber: 42`.
    This directly violates Rule 3.1.
- **Remediation**:
  1. Implement actual GitHub PR creation via `gh pr create` CLI or GitHub REST API (`https://api.github.com/repos/:owner/:repo/pulls`).
  2. Implement actual GitLab MR creation via `glab mr create` or GitLab API (`/api/v4/projects/:id/merge_requests`).
  3. If external credentials/CLI are absent, fail gracefully with an actionable error (`GITHUB_TOKEN or gh CLI required`). Never return a fake URL.

### 2.5 Quality Verification Engine
- **File**: `src/quality/verification-engine.ts`
- **Functions**: `executeCheck`, `verifyTask`
- **Classification**: `SECURITY_ISSUE` & `PARTIALLY_IMPLEMENTED`
- **Evidence**:
  - Line 62: Uses `exec(params.command, ...)` which passes strings directly to the shell, exposing potential command injection.
  - Lines 77–83: Writes raw stdout/stderr output to evidence files without running `secretManager.redact(output)`.
- **Remediation**:
  1. Refactor command execution to validate commands against an allowed whitelist of tools (`npm`, `node`, `git`, `tsc`, `npx`).
  2. Redact sensitive tokens and credentials from stdout/stderr before persisting log evidence.
  3. Enforce execution timeouts, cancellation handles, and directory path boundaries.

### 2.6 Task Lifecycle & Workflow Engine
- **Files**: `src/controlplane/task-lifecycle.ts`, `src/workflow/engine.ts`
- **Functions**: `transitionTask`, `advanceStep`, `approveStep`
- **Classification**: `IMPLEMENTED_AND_VERIFIED`
- **Evidence**:
  - Strict state transitions are enforced; bypass attempts throw `InvalidStateTransitionError`.
  - Quality verification must pass before `VERIFIED` or `DONE`.
  - High-risk tasks divert to `WAITING_FOR_HUMAN`.
  - Limitation: If server process terminates while a workflow is `RUNNING`, workflows do not automatically resume on boot.
- **Remediation**:
  1. Add `workflowEngine.resumeActiveWorkflows()` during bootstrap in `src/index.ts`.

### 2.7 Frontend UI Consistency
- **File**: `src/web/index.html`
- **Classification**: `PARTIALLY_IMPLEMENTED`
- **Evidence**:
  - Lines 648–698: Screens 3 (`renderProjectDetail`), 5 (`renderTaskDetail`), 7 (`renderAgentMonitor`), 9 (`renderTimeline`), 12 (`renderPullRequests`), 14 (`renderReview`), 15 (`renderEvidence`) are stub text placeholders.
- **Remediation**:
  1. Implement interactive components for Task Detail, Pull Requests, Evidence viewer, and Review Center connected to live REST endpoints.

---

## 3. Remediation Action Plan (Phased Roadmap)

1. **Phase 1 (Security)**:
   - Add session & token authentication middleware in `src/security/auth.ts` and `src/api/server.ts`.
   - Implement route-level RBAC enforcement.
   - Configure explicit CORS and WebSocket connection authentication.
   - Sanitize command execution in `src/quality/verification-engine.ts` and redact secret logs.
2. **Phase 2 (Agent Integration)**:
   - Build unified Agent Process Spawner with JSON-RPC stdio protocol in `src/adapters/agent-process.ts`.
   - Update `AntigravityAdapter` and `CursorAdapter` to use real process transport when binaries exist, with graceful mock fallback for tests.
3. **Phase 3 (Git & PR Remediation)**:
   - Replace hardcoded PR URLs in `src/git/git-manager.ts` with real GitHub (`gh` / REST API) and GitLab (`glab` / REST API) integrations.
4. **Phase 4 (Quality & Workflows)**:
   - Add safe execution limits and automatic workflow resumption on startup.
5. **Phase 5 (Dashboard Consistency)**:
   - Complete missing interactive views in `src/web/index.html`.
6. **Phase 6 (Comprehensive E2E Verification)**:
   - Add security negative test suite, real adapter integration tests, and updated E2E tests.
