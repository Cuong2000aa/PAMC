# Audit Scorecard: Repository A – Kandev

## 1. Quantitative Evaluation

| Category | Category Weight | Raw Score (0 - 5) | Weighted Score | Confidence Level | Evidence Summary |
|---|---:|---:|---:|---|---|
| **License and private-source compatibility** | 20% | 1.0 / 5.0 | 4.0 / 20.0 | Verified Implementation | Governed by AGPL-3.0-only. Section 13 copyleft poses critical risk to private source Q18 under Stage 2 team network use. |
| **Accuracy, evidence and quality gates** | 25% | 4.5 / 5.0 | 22.5 / 25.0 | Verified Implementation | Line-anchored diff verification (`internal/review/diff.go`), commit hashing, 10900 test files, automated CI verification. |
| **Agent orchestration and IDE integration** | 20% | 5.0 / 5.0 | 20.0 / 20.0 | Verified Implementation | Out-of-the-box native Cursor MCP discovery, Antigravity ACP SDK and login streaming, Claude Code PTY runner. |
| **Workspace safety and Git workflow** | 15% | 4.5 / 5.0 | 13.5 / 15.0 | Verified Implementation | 178 worktree management files, ownership locks for shared workspace, GitHub/GitLab PR/MR automation. |
| **Team security and database policy** | 10% | 4.5 / 5.0 | 9.0 / 10.0 | Verified Implementation | Dual SQLite/PostgreSQL dialects, SQLGuard query AST policy, secrets manager, RBAC with org scoping. |
| **Architecture and maintainability** | 10% | 2.5 / 5.0 | 5.0 / 10.0 | Verified Implementation | Excellent internal architecture but massive scale (>33,000 files) creates an extreme long-term fork maintenance burden. |
| **TOTAL** | **100%** | **3.70 / 5.0** | **74.0 / 100.0** | | |

## 2. Hard Rejection Assessment
- **Hard Rejection Condition 1 (Incompatible License)**: **TRIGGERED / CONDITIONAL**. AGPL-3.0-only conflicts with PAMC Decision Q18 (Private Source) when deployed in multi-user network environments.
- **Hard Rejection Condition 4 (Unmaintainable Architecture)**: **PARTIALLY TRIGGERED**. Maintaining a 33,000-file fork requires high engineering effort.
- **Final Status**: **CONDITIONAL REJECTION (LEGAL REVIEW REQUIRED)**.
