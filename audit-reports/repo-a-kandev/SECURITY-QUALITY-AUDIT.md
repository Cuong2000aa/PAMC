# Security, Database and Quality Audit: Repository A – Kandev

## 1. Security Architecture
- **Authentication & RBAC**:
  - `apps/backend/internal/auth`: Session cookies, token stores, and host-level authentication.
  - `apps/backend/internal/authz`: Role-based access control with project and organization unit scoping (`apps/backend/internal/orgunit`).
- **Secret Management**:
  - `apps/backend/internal/secrets`: Supports environment variables, file mounts, macOS keychain, and external secret stores, fulfilling PAMC Decision Q15.
- **Prompt Injection & Safety Boundaries**:
  - Tool permission boundaries enforced via `apps/backend/internal/messageconstraints` and `apps/backend/internal/sysprompt`.

## 2. Quality Verification & Review Gates
- **Evidence-Based Quality Gates**:
  - `apps/backend/internal/review/diff.go`: Normalizes and hashes diffs; anchors code review findings to line numbers.
  - `apps/backend/internal/review/local_git.go`: Enforces size limits and binary file checks.
  - Quorum-gated transitions in workflow templates (e.g. `office-default.yml`).
- **Verifiable Execution vs LLM Claims**:
  - Kandev does not rely merely on LLM assertions. Workflows run actual build commands, unit tests, and CI checks via GitHub Actions integration (`apps/backend/internal/github`).
  - Complies with PAMC rule: "UNKNOWN must never be treated as PASS. An AI-generated statement is not sufficient evidence."

## 3. Test Architecture & Reliability
- **Test Suite Volume**: 10,900 test files across backend and frontend.
- **CI Workflows**:
  - `backend-tests.yml`: Extensive Go unit and race tests.
  - `e2e-tests.yml`: Playwright end-to-end tests across all UI panels.
  - `isolated-windows-tests.yml`: Windows compatibility tests.
- **Durability & Fault Tolerance**:
  - `apps/backend/internal/db/durability_barrier.go`: Ensures transaction durability before transitioning task state.
  - `apps/backend/internal/failedinbox`: Quarantines failed tasks and alerts operators (PAMC Decision Q12).

## 4. Security & Quality Findings

| Finding ID | Category | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| A-SEC-001 | Database Policy | PASS | Low | `apps/backend/cmd/sqlguard/main.go` | L1-L80 | SQLGuard AST Inspection | Enforces database policy controls (Decision Q14). |
| A-SEC-002 | Quality Gates | PASS | Low | `internal/review/diff.go` | L20-L100 | `normalizeDiffContent` | Line-anchored code review evidence. |
| A-SEC-003 | Reliability | PASS | Low | `internal/failedinbox/service.go` | L10-L65 | `FailedInbox` | Stops and notifies human on failure (Decision Q12). |
