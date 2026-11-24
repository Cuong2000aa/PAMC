# PAMC — V3 EVIDENCE INDEX
## Comprehensive Evidence Map, File Links & Verification Artifacts

**Date:** 2026-11-24  
**Audit Standard:** MASTER ENGINEERING MANDATE V3 — SECTION 18  
**Working Branch:** `v3-hardening`  
**Base Backup Branch:** `backup/pre-v2-transformation` (`7d7073e`)  
**Repository Path:** `/Users/it/Documents/PAMC`

---

## 1. Primary Documentation & Audit Reports

| Deliverable | Path | Summary |
|---|---|---|
| **Phase 0 Baseline Audit** | [docs/audit/V3_BASELINE_AUDIT.md](file:///Users/it/Documents/PAMC/docs/audit/V3_BASELINE_AUDIT.md) | Pre-remediation inspection identifying findings F-01 through F-08 across Security, Adapters, Tests, Git, and Attribution. |
| **V3 Implementation Report** | [V3_IMPLEMENTATION_REPORT.md](file:///Users/it/Documents/PAMC/V3_IMPLEMENTATION_REPORT.md) | Architectural transformation log detailing code changes, file inventory, and remediation mapping. |
| **V3 Security Audit** | [V3_SECURITY_AUDIT.md](file:///Users/it/Documents/PAMC/V3_SECURITY_AUDIT.md) | Proof of P0 security vulnerability eradication, scrypt hashing, WebSocket AUTH frames, and RBAC matrix. |
| **V3 Provider Verification** | [V3_PROVIDER_VERIFICATION.md](file:///Users/it/Documents/PAMC/V3_PROVIDER_VERIFICATION.md) | Host binary inspections, Cursor `Not logged in` status, Claude absence, Antigravity `agentapi`, gh/glab status. |
| **V3 Test Report** | [V3_TEST_REPORT.md](file:///Users/it/Documents/PAMC/V3_TEST_REPORT.md) | Categorized 4-tier test execution metrics (58 tests, 100% pass rate, elimination of fake file writing). |
| **V3 Release Readiness** | [V3_RELEASE_READINESS.md](file:///Users/it/Documents/PAMC/V3_RELEASE_READINESS.md) | Honest classification (`INTEGRATION_VERIFIED`) with actionable checklist to reach `PRODUCTION_READY`. |
| **V3 Evidence Index** | [V3_EVIDENCE_INDEX.md](file:///Users/it/Documents/PAMC/V3_EVIDENCE_INDEX.md) | This master evidence catalog. |

---

## 2. Hardened Source Code Inventory

| Subsystem | Source File | Key Architectural Hardening in V3 |
|---|---|---|
| **Security & Auth** | [src/security/auth.ts](file:///Users/it/Documents/PAMC/src/security/auth.ts) | Removed static default tokens (`pamc_admin_token_local`, etc.) and predictable passwords. Added `bootstrapAdmin()`, random 32-byte tokens, salt+scrypt, constant-time `safeCompare`, brute-force lockout, and SQLite `UserRepository`. |
| **API Gateway & WebSockets** | [src/api/server.ts](file:///Users/it/Documents/PAMC/src/api/server.ts) | Disallowed token query parameters in URLs. Implemented mandatory WebSocket `AUTH` frame protocol with 3000ms grace period and code 4001 termination. Wired `UserRepository`. |
| **Secret Sanitization** | [src/security/secret-manager.ts](file:///Users/it/Documents/PAMC/src/security/secret-manager.ts) | Hardened secret scrubbing regexes for API keys, tokens, and private keys. |
| **Database Repositories** | [src/db/repositories.ts](file:///Users/it/Documents/PAMC/src/db/repositories.ts) | Added `UserRepository` implementing persistent user lookup, creation, and password updates in SQLite. |
| **Cursor Adapter** | [src/adapters/cursor.adapter.ts](file:///Users/it/Documents/PAMC/src/adapters/cursor.adapter.ts) | Removed fake ACP transport. Resolved official Cursor CLI binary. Added `checkAuthStatus()` running `cursor agent status`. Truthfully blocks dispatch when unauthenticated. |
| **Antigravity Adapter** | [src/adapters/antigravity.adapter.ts](file:///Users/it/Documents/PAMC/src/adapters/antigravity.adapter.ts) | Connected to native `agentapi` CLI. Removed fake immediate success; tracks conversation ID and steps asynchronously. |
| **Claude Code Adapter** | [src/adapters/claude.adapter.ts](file:///Users/it/Documents/PAMC/src/adapters/claude.adapter.ts) | Purged fake in-memory execution and simulated files. Truthfully reports `UNSUPPORTED on this host` because binary is missing. |
| **Adapter Registry** | [src/adapters/registry.ts](file:///Users/it/Documents/PAMC/src/adapters/registry.ts) | `discoverAll()` reports truthful provider connection status, versions, endpoints, and diagnostic details. |
| **Workspace & Attribution** | [src/workspace/workspace-manager.ts](file:///Users/it/Documents/PAMC/src/workspace/workspace-manager.ts) | Added `WorkspaceSnapshotTracker` computing cryptographic SHA-256 pre/post execution attribution deltas. |
| **Git Delivery** | [src/git/git-manager.ts](file:///Users/it/Documents/PAMC/src/git/git-manager.ts) | Added GitLab REST API client (`POST /api/v4/projects/:id/merge_requests`) with structured BLOCKED error when credentials missing. |
| **Mission Engine** | [src/missions/mission-engine.ts](file:///Users/it/Documents/PAMC/src/missions/mission-engine.ts) | Enforces that missions cannot be marked `COMPLETED` or delivered unless all underlying tasks are `DONE` or `DELIVERED`. |
| **Web Control Plane UI** | [src/web/index.html](file:///Users/it/Documents/PAMC/src/web/index.html) | Removed static fallback tokens. Added Login Modal. Updated WebSocket to connect to `/ws` and send `AUTH` frame. Truthful provider status badges. |

---

## 3. Test Suites & Verification Execution Map

| Tier | Test Suite File | Test Count | Pass Rate | Duration |
|---|---|:---:|:---:|---:|
| **Tier 1: Unit** | [tests/unit/diff-hashing.test.ts](file:///Users/it/Documents/PAMC/tests/unit/diff-hashing.test.ts) | 2 | 100% | ~1 ms |
| **Tier 1: Unit** | [tests/unit/planner.test.ts](file:///Users/it/Documents/PAMC/tests/unit/planner.test.ts) | 2 | 100% | ~3 ms |
| **Tier 1: Unit** | [tests/unit/scope-validation.test.ts](file:///Users/it/Documents/PAMC/tests/unit/scope-validation.test.ts) | 2 | 100% | ~3 ms |
| **Tier 1: Unit** | [tests/unit/scrypt-auth.test.ts](file:///Users/it/Documents/PAMC/tests/unit/scrypt-auth.test.ts) | 4 | 100% | ~232 ms |
| **Tier 2: Integration** | [tests/database.test.ts](file:///Users/it/Documents/PAMC/tests/database.test.ts) | 3 | 100% | ~4 ms |
| **Tier 2: Integration** | [tests/security-auth.test.ts](file:///Users/it/Documents/PAMC/tests/security-auth.test.ts) | 8 | 100% | ~160 ms |
| **Tier 2: Integration** | [tests/e2e-api.test.ts](file:///Users/it/Documents/PAMC/tests/e2e-api.test.ts) | 5 | 100% | ~242 ms |
| **Tier 2: Integration** | [tests/git-workflow.test.ts](file:///Users/it/Documents/PAMC/tests/git-workflow.test.ts) | 5 | 100% | ~528 ms |
| **Tier 3: Orchestration** | [tests/orchestration/scenario.test.ts](file:///Users/it/Documents/PAMC/tests/orchestration/scenario.test.ts) | 1 | 100% | ~168 ms |
| **Tier 3: Orchestration** | [tests/controlplane.test.ts](file:///Users/it/Documents/PAMC/tests/controlplane.test.ts) | 4 | 100% | ~5 ms |
| **Tier 3: Orchestration** | [tests/mission-engine.test.ts](file:///Users/it/Documents/PAMC/tests/mission-engine.test.ts) | 3 | 100% | ~5 ms |
| **Tier 3: Orchestration** | [tests/e2e-workflow.test.ts](file:///Users/it/Documents/PAMC/tests/e2e-workflow.test.ts) | 1 | 100% | ~283 ms |
| **Tier 3: Orchestration** | [tests/agent-integration.test.ts](file:///Users/it/Documents/PAMC/tests/agent-integration.test.ts) | 6 | 100% | ~860 ms |
| **Tier 3: Orchestration** | [tests/execution.test.ts](file:///Users/it/Documents/PAMC/tests/execution.test.ts) | 4 | 100% | ~57 ms |
| **Tier 3: Orchestration** | [tests/quality-security.test.ts](file:///Users/it/Documents/PAMC/tests/quality-security.test.ts) | 4 | 100% | ~114 ms |
| **Tier 4: Live Provider** | [tests/e2e-live/live-provider.test.ts](file:///Users/it/Documents/PAMC/tests/e2e-live/live-provider.test.ts) | 4 | 100% | ~2265 ms |
| **Total Comprehensive** | **All Suites (`npm test`)** | **58** | **100%** | **~2660 ms** |

---

## 4. Git Branch & Commit Verification

- **Current Working Branch:** `v3-hardening`
- **Target Remote/Origin:** Local workspace repository at `/Users/it/Documents/PAMC`
- **Safety Pre-Transformation Tag/Branch:** `backup/pre-v2-transformation` (`7d7073e`)
- **Git Status:** Clean tree, all changes committed on `v3-hardening`.
- **Archive Package:** `/Users/it/Documents/PAMC.zip`
