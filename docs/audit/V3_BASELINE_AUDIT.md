# PAMC Engineering Transformation V3 — Baseline Audit Report

**Date**: November 2026  
**Auditor**: Principal Engineer, Software Architect, Security Engineer & QA Lead  
**Branch**: `v3-hardening` (branched from `main` @ `a23a2df`)  
**Mandate**: Master Engineering Mandate V3 — Real Execution, Security Hardening & Production Validation  
**Current Release Classification**: **DEVELOPMENT_READY** (Downgraded from V2 claim of Production Ready due to identified P0 gaps)  

---

## 1. Executive Summary

This baseline audit was performed by independently inspecting the actual repository, installed system tools, source code, tests, and configurations without accepting prior claims or documentation as truth.

The audit identified critical gaps across security, agent adapters, git delivery, and test truthfulness that must be resolved:
1. **Security (P0)**: Static hardcoded authentication tokens (`pamc_admin_token_local`, `pamc_operator_token_local`, `pamc_viewer_token_local`) and predictable passwords (`<user>_local_secret`) are pre-seeded in production paths. WebSocket authentication exposes tokens in URL query strings.
2. **Cursor Adapter (P0)**: The adapter launches `cursor --status` and pretends it is an ACP JSON-RPC server; `cursor --status` does not speak ACP. Furthermore, Cursor's actual CLI agent (`cursor agent`) is installed on the host but reports `Not logged in`.
3. **Antigravity Adapter (P0)**: The adapter calls `agentapi new-conversation` and immediately inspects git status and marks the task as successful without waiting for the agent conversation to execute or complete.
4. **Claude Adapter (P0)**: Fake implementation. Stores synthetic success and derives `filesChanged` from `task.filesAllowed` in an in-memory Map without executing any CLI or process.
5. **E2E Testing (P0)**: The 20-step master scenario test manually wrote files to disk (`fs.writeFileSync`) and asserted that Cursor and Antigravity created them.
6. **Git Delivery (P1)**: GitLab merge request creation does not implement the GitLab REST API when `glab` CLI is missing.
7. **File Change Attribution (P1)**: Lacks pre/post execution snapshotting to attribute exact file changes to specific execution intervals.

---

## 2. Host Environment Inspection

| Tool / Binary | Expected Role | Detected Host Path | Version / Status | Verified Capabilities |
|---|---|---|---|---|
| **Node.js** | Runtime | `/Users/it/dev-tools/node/bin/node` | v22.17.0 | Native SQLite (`node:sqlite`), ES Modules |
| **npm** | Package Manager | `/Users/it/dev-tools/node/bin/npm` | 10.9.2 | Native scripts, package-lock v3 |
| **Git** | VCS Control Plane | `/usr/bin/git` | 2.54.0 (Apple Git-157) | Scoped commits, worktrees, diff hashing |
| **GitHub CLI** | PR Delivery | `/Users/it/.local/bin/gh` | 2.62.0 | **Authenticated** as `Cuong2000aa` (`repo`, `workflow`) |
| **GitLab CLI** | MR Delivery | *None* | **NOT FOUND** | `glab` binary absent from PATH |
| **Cursor** | Primary IDE | `/Applications/Cursor.app` | 3.27.22 (arm64) | CLI: `/Applications/Cursor.app/Contents/Resources/app/bin/cursor`. `cursor agent` installed; status: `Not logged in` |
| **Antigravity** | Primary IDE | `/Users/it/.gemini/antigravity/bin/agentapi` | `agentapi` CLI present | `new-conversation`, `get-conversation-metadata`, `send-message` |
| **Claude Code** | Optional IDE | *None* | **NOT FOUND** | Binary `claude` absent from PATH |

---

## 3. Detailed Baseline Findings Matrix

### Finding F-01: Hardcoded Authentication Tokens & Predictable Passwords
- **Severity**: **P0 (Critical Security)**
- **Location**: [`src/security/auth.ts`](file:///Users/it/Documents/PAMC/src/security/auth.ts#L129-L158), [`src/web/index.html`](file:///Users/it/Documents/PAMC/src/web/index.html#L218)
- **Observed Behavior**: `SessionManager.seedDefaultUsers()` hardcodes three static tokens (`pamc_admin_token_local`, `pamc_operator_token_local`, `pamc_viewer_token_local`) and passwords hashed from `${username}_local_secret`. Frontend hardcodes fallback `localStorage.getItem('pamc_token') || 'pamc_admin_token_local'`.
- **Expected Behavior**: Zero static default tokens. First-run administrator initialization flow with cryptographically secure random token generation (`crypto.randomBytes(32)`).
- **Remediation**: Remove hardcoded seed accounts and fallback tokens. Implement secure first-run provisioning CLI command (`pamc init-admin`) or automatic secure first-run setup that writes credentials to a secure local file (chmod 600) and displays credentials once.
- **Verification**: Ensure authentication fails on legacy default tokens and requires verified generated credentials.

### Finding F-02: WebSocket Authentication via URL Query Parameter
- **Severity**: **P0 (Critical Security)**
- **Location**: [`src/api/server.ts`](file:///Users/it/Documents/PAMC/src/api/server.ts#L105-L135), [`src/web/index.html`](file:///Users/it/Documents/PAMC/src/web/index.html#L193)
- **Observed Behavior**: WebSocket connection accepts `ws://127.0.0.1:3000/ws?token=<token>`. Query strings are routinely logged by HTTP proxies, web servers, and browser history.
- **Expected Behavior**: No credentials in query string. Client connects to `/ws` and must transmit an authentication frame (`{ type: "AUTH", token: "..." }`) within a 3-second grace period; failure to authenticate closes connection with code 4001.
- **Remediation**: Remove query string token parsing from `server.ts` and `index.html`. Enforce initial WebSocket `AUTH` frame protocol.
- **Verification**: Test suite confirms connecting without token succeeds initial TCP handshake but gets disconnected after timeout unless valid AUTH frame is received.

### Finding F-03: Simulated ACP Server for Cursor
- **Severity**: **P0 (False Provider Capability)**
- **Location**: [`src/adapters/cursor.adapter.ts`](file:///Users/it/Documents/PAMC/src/adapters/cursor.adapter.ts#L143-L148), [`src/adapters/acp-transport.ts`](file:///Users/it/Documents/PAMC/src/adapters/acp-transport.ts#L280-L315)
- **Observed Behavior**: `CursorAdapter` launches `cursor --status` and wraps it in `AcpTransport`. `cursor --status` does not speak ACP JSON-RPC. When the process fails or exits, `AcpTransport.handleMockRequest` synthesizes fake JSON-RPC responses.
- **Expected Behavior**: Cursor integration must use Cursor's actual supported CLI interface (`cursor agent` in Cursor 3.27.22). If Cursor is not authenticated (`cursor agent status` returns `Not logged in`), the adapter must truthfully report `BLOCKED: Provider unauthenticated`.
- **Remediation**: Re-architect `CursorAdapter` to detect `/Applications/Cursor.app/Contents/Resources/app/bin/cursor agent`. Check authentication via `cursor agent status`. When unauthenticated and no API key is provided, report status `BLOCKED` with actionable setup instructions. Remove fake mock request synthesis from production path.
- **Verification**: Adapter returns `BLOCKED` when unauthenticated; live test runs real `cursor agent --print` when API key is provided.

### Finding F-04: Premature Task Completion in Antigravity Adapter
- **Severity**: **P0 (False Completion Semantics)**
- **Location**: [`src/adapters/antigravity.adapter.ts`](file:///Users/it/Documents/PAMC/src/adapters/antigravity.adapter.ts#L233-L250)
- **Observed Behavior**: `sendTask` invokes `agentapi new-conversation`, and immediately runs `git status --porcelain` on the workspace, records `success: true`, and returns without waiting for the agent to execute or modify code.
- **Expected Behavior**: Creating a conversation is not task completion. The adapter must track the conversation's execution state and await real completion evidence before reporting `COMPLETED`.
- **Remediation**: Implement execution monitoring: poll conversation metadata / transcript logs (`transcript.jsonl`) for terminal status (`DONE`, `ERROR`).
- **Verification**: Assert that `sendTask` remains in `RUNNING` state until completion evidence is observed.

### Finding F-05: Fake Claude Code Adapter
- **Severity**: **P0 (Fake Provider)**
- **Location**: [`src/adapters/claude.adapter.ts`](file:///Users/it/Documents/PAMC/src/adapters/claude.adapter.ts#L108-L113)
- **Observed Behavior**: Returns `success: true` and sets `filesChanged: task.filesAllowed` from an in-memory Map without executing any code.
- **Expected Behavior**: Per Mandate V3 Section 7: Remove fake execution behavior. Since `claude` CLI is not installed on this host, mark adapter as `UNSUPPORTED`.
- **Remediation**: Update `ClaudeCodeAdapter.discover()` to return `false` when `claude` binary is missing. Set capability to `UNSUPPORTED`. Remove fake execution Map.
- **Verification**: Test confirms `claude` adapter reports `discovered: false` and throws `UNSUPPORTED` on task dispatch.

### Finding F-06: Manual File Authoring in E2E Master Scenario Test
- **Severity**: **P0 (Test Truthfulness Violation)**
- **Location**: [`tests/e2e-master-scenario.test.ts`](file:///Users/it/Documents/PAMC/tests/e2e-master-scenario.test.ts#L275-L281, #L360-L370)
- **Observed Behavior**: The test manually wrote files via `fs.writeFileSync` while claiming they were produced by Cursor and Antigravity.
- **Expected Behavior**: Per Mandate V3 Section 9: Tests must be categorized into:
  - A. Unit tests
  - B. Integration tests
  - C. Mocked orchestration tests (explicitly labeled `[MOCKED_ORCHESTRATION]`)
  - D. Live provider E2E tests (real installed providers; if credentials/login missing, report `BLOCKED`, not `PASS`).
- **Remediation**: Restructure test directory into `tests/unit/`, `tests/integration/`, `tests/orchestration/`, and `tests/e2e-live/`.
- **Verification**: Clean test runner reporting separate counts for unit, integration, mocked orchestration, and live E2E.

### Finding F-07: Incomplete GitLab Merge Request REST API
- **Severity**: **P1 (Incomplete Implementation)**
- **Location**: [`src/git/git-manager.ts`](file:///Users/it/Documents/PAMC/src/git/git-manager.ts#L453-L465)
- **Observed Behavior**: If `glab` CLI is missing, it returns a static error without calling the GitLab REST API.
- **Expected Behavior**: Full GitLab REST API implementation (`POST https://gitlab.com/api/v4/projects/:id/merge_requests`) when `GITLAB_TOKEN` is present, or clean `BLOCKED` status when missing.
- **Remediation**: Implement complete GitLab REST MR creation client.
- **Verification**: Integration test with mocked HTTP transport verifies GitLab REST request formatting.

### Finding F-08: Lack of Timestamped Workspace Delta Attribution
- **Severity**: **P1 (Attribution Accuracy)**
- **Location**: [`src/workspace/workspace-manager.ts`](file:///Users/it/Documents/PAMC/src/workspace/workspace-manager.ts)
- **Observed Behavior**: Scans `git status` at the end of a task, which captures pre-existing modifications or concurrent modifications by other processes.
- **Expected Behavior**: Pre-task workspace snapshot (SHA-256 hashes of tracked/untracked files) compared against post-task workspace snapshot.
- **Remediation**: Implement `WorkspaceDeltaTracker` taking pre-execution snapshot and computing delta strictly within the execution interval.
- **Verification**: Test verifying pre-existing dirty files are not attributed to the new task.

---

## 4. Baseline Action Plan (Phased Roadmap)

1. **Phase 1: P0 Security & Authentication Hardening**
   - Implement `pamc init-admin` and cryptographically random first-run credential generation.
   - Remove hardcoded static tokens (`pamc_admin_token_local`, etc.) from server and frontend.
   - Transition WebSocket authentication from URL query string to secure `AUTH` frame protocol.
2. **Phase 2 & 3: Real Cursor and Antigravity Provider Interfaces**
   - Connect `CursorAdapter` to `cursor agent` CLI with truthful authentication check (`cursor agent status`).
   - Eliminate fake `AcpTransport.handleMockRequest` from production path.
   - Refactor `AntigravityAdapter` to monitor genuine conversation lifecycle and eliminate premature success.
   - Purge fake execution from `ClaudeCodeAdapter`, marking it explicitly `UNSUPPORTED`.
3. **Phase 4 & 5: File Attribution Delta & Real Git Delivery**
   - Implement `WorkspaceDeltaTracker` for pre/post task execution snapshotting.
   - Implement complete GitLab REST API client in `GitManager`.
4. **Phase 6: Test Architecture Re-organization**
   - Separate test suites into Unit, Integration, Mocked Orchestration, and Live Provider E2E.
   - Mark unauthenticated live provider tests as `BLOCKED` rather than fake pass.
5. **Phase 7 & 8: Mission Engine, Review Engine & Frontend Truthfulness**
   - Enforce DAG validation, circular dependency checks, and accurate provider connectivity statuses in Web UI.
6. **Phase 9: Full Regression, V3 Documentation & Truthful Release Classification**
   - Generate all 7 required V3 reports with genuine evidence.
