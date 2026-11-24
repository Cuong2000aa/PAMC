# PAMC — Transformation Baseline Audit (Phase 0)

**Date**: 2026-11-24  
**Auditor**: Principal Software Architect & Technical Lead  
**Current Branch**: `main`  
**Baseline Commit**: `7d7073e`  
**Dedicated Backup Branch**: `backup/pre-v2-transformation`  
**Git Working Tree Status**: Clean  

---

## 1. Executive Environment Baseline

| Component | Target Requirement | Host Detected Status | Path / Version |
|---|---|---|---|
| **OS Platform** | macOS Darwin (Decision Q16) | macOS Darwin 24.x | System Kernel |
| **Node.js** | `>= 22.12.0` (native `node:sqlite`) | Verified v22.17.0 | `/Users/it/.nvm/versions/node/v22.17.0/bin/node` |
| **npm** | `>= 10.0.0` | Verified v10.8.2 | `/Users/it/.nvm/versions/node/v22.17.0/bin/npm` |
| **Git** | `>= 2.39.0` | Verified v2.39.5 | `/usr/bin/git` |
| **GitHub CLI (`gh`)** | Native CLI (Decision Q9) | Verified v2.81.0 (Auth: `Cuong2000aa`) | `/Users/it/.local/bin/gh` |
| **Cursor IDE** | Mandatory Integration (Q4) | Verified v3.27.22 | `/Applications/Cursor.app/Contents/Resources/app/bin/cursor` |
| **Google Antigravity** | Mandatory Integration (Q4) | Discovered native `agentapi` | `/Users/it/.gemini/antigravity/bin/agentapi` |

---

## 2. Codebase Module Inventory & Classification

Each module in PAMC is classified according to the Master Prompt V2 Mandate:
- **`KEEP`**: Structurally sound, compliant with architecture.
- **`REFACTOR`**: Core concept correct, but needs hardening, typing, or expansion.
- **`REPLACE`**: Incomplete or misaligned implementation requiring replacement.
- **`REMOVE`**: Redundant, fake, or insecure component.
- **`MISSING`**: Required by Master Prompt V2 but not yet implemented.

| Module / Component | File Path | Current Status | Classification | Remediation Plan |
|---|---|---|---|---|
| **Core Types** | `src/core/types.ts` | Missing `Mission`, expanded lifecycle | **REFACTOR** | Add `Mission`, expanded 14-state task lifecycle, file scope constraints |
| **Event Bus** | `src/core/event-bus.ts` | In-memory typed pub/sub | **REFACTOR** | Add event persistence to SQLite for durable replay across server restarts |
| **Mission Engine** | *Not implemented* | Lacks top-level mission concept | **MISSING** | Create `src/missions/mission-engine.ts` (planning, decomposition, delivery tracking) |
| **Task Lifecycle** | `src/controlplane/task-lifecycle.ts` | 7-state model | **REFACTOR** | Expand to 14 explicit validated states (`DRAFT` ➔ `DELIVERED` + failure states) |
| **Dispatcher** | `src/controlplane/dispatcher.ts` | Push/pull lease matching | **REFACTOR** | Add backpressure, priority scheduling, resource concurrency, lease expiry cleanup |
| **Planner & Tech Lead** | *Not implemented* | No project analysis engine | **MISSING** | Create `src/planning/planner.ts` (repo analysis, task decomposition, dependency DAG) |
| **ACP Transport** | `src/adapters/acp-transport.ts` | JSON-RPC 2.0 stdio stream | **KEEP** | Verify robust timeout and process crash handling |
| **Antigravity Adapter** | `src/adapters/antigravity.adapter.ts` | Invokes ACP/agentapi | **REFACTOR** | Deepen real process streaming, independent diff collection (no filesAllowed guessing) |
| **Cursor Adapter** | `src/adapters/cursor.adapter.ts` | Discovers Cursor binary | **REFACTOR** | Implement real execution transport, task dispatch, and result extraction |
| **Claude Adapter** | `src/adapters/claude.adapter.ts` | Basic CLI runner | **REFACTOR** | Standardize unified adapter lifecycle |
| **Workspace Concurrency**| `src/workspace/workspace-manager.ts`| File locking with TTL | **REFACTOR** | Add change ownership tracking, file scope validation (prevent out-of-scope edits) |
| **Security & Auth** | `src/security/auth.ts` | Session tokens & RBAC | **REFACTOR** | Eliminate pre-seeded default tokens, implement secure first-run setup & dynamic sessions |
| **Command Whitelist** | `src/quality/verification-engine.ts` | Allowed binaries | **REFACTOR** | Remove `sh` from whitelist; enforce strict argument tokenization and timeouts |
| **Review Engine** | *Basic human signoff* | Lacks independent review model | **MISSING** | Create `src/review/review-engine.ts` (requirements coverage, risk scoring, AI reviewer) |
| **Git Engine** | `src/git/git-manager.ts` | `gh` CLI PR creation | **REFACTOR** | Implement scope-aware staging (NO blind `git add -A` when unrelated user files exist) |
| **Database & Schema** | `src/db/schema.sql`, `repositories.ts` | 7 core tables | **REFACTOR** | Add `missions`, `task_dependencies`, `audit_events_history`, safe migrations |
| **API Server** | `src/api/server.ts` | Native HTTP + WebSocket | **REFACTOR** | Add mission endpoints, secure first-run setup route, rate limiting, request validation |
| **Dashboard UI** | `src/web/index.html` | 19 functional screens | **REFACTOR** | Add Mission Overview, interactive planning UI, and real-time mission progress |

---

## 3. Test Suite Baseline

Current test count: **35 passing tests across 5 suites** (100% pass, 0 fail):
1. `tests/agent-integration.test.ts` (4 tests)
2. `tests/controlplane.test.ts` (4 tests)
3. `tests/e2e-api.test.ts` (5 tests)
4. `tests/e2e-workflow.test.ts` (1 test)
5. `tests/git-workflow.test.ts` (4 tests)
6. `tests/security-auth.test.ts` (7 tests)
7. `tests/execution.test.ts` (7 tests)
8. `tests/database.test.ts` (3 tests)

All 35 tests will be preserved and augmented with new domain test suites covering Mission Management, Planner Decomposition, Scope-Aware Git Staging, and Expanded Lifecycle Transitions.
