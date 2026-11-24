# Master Repository Comparison: Kandev vs AgentBase vs Mission Control Dashboard

## 1. Executive Summary & Comparative Overview

| Dimension | Repository A: Kandev | Repository B: AgentBase | Repository C: Mission Control |
|---|---|---|---|
| **Repository URL** | [kdlbs/kandev](https://github.com/kdlbs/kandev) | [AgentOrchestrator/AgentBase](https://github.com/AgentOrchestrator/AgentBase) | [crates/mission-control-dashboard](https://github.com/crates/mission-control-dashboard) |
| **Commit SHA** | `4b7c8fb6c509794e3bf3afe1e3659456e5efe6b5` | `5c26fc2935d4db34b801267af5994a14170f4f3f` | `69e89a97a1131049de336c1b14f344f7a25fe473` |
| **Primary Language** | Go (12,108 files) + TS (10,645 files) | TypeScript / React (370 files) | TypeScript / React (479 files) |
| **Architecture** | Native Go daemon + embedded Next.js web | Electron Desktop application | Next.js 16 fullstack web application |
| **Primary License** | GNU AGPLv3 (`AGPL-3.0-only`) | MIT License (with commercial EE notice) | MIT License |
| **Private Source (Q18)** | **FAIL (Critical Risk on Team Deployment)** | **PASS** | **PASS** |
| **Cursor Integration** | **Native Execution & MCP Resolution** | Read-Only Chat History Parser | None (CSS classes only) |
| **Antigravity Support** | **Native ACP SDK & CLI Session Streams** | None (0 occurrences) | None (0 occurrences) |
| **Claude Code Support** | **PTY Terminal Runner & Model Policy** | **Anthropic Agent SDK Execution** | Read-Only Session History Discovery |
| **Git & Worktree Layer** | **178 Worktree files + Ownership Locks** | Isolated Worktrees (334-line manager) | None (0 Git / Worktree features) |
| **Quality Gates** | **Commit-level diff hashing & CI gates** | None | Prompt-only LLM check ("Aegis") |
| **Database** | **Dual SQLite + PostgreSQL Dialects** | Raw SQLite3 (desktop single-user) | Raw SQLite via better-sqlite3 |
| **Overall Score** | **74.0 / 100** | **41.0 / 100** | **47.0 / 100** |
| **Audit Verdict** | **CONDITIONAL REJECTION (LEGAL HOLD)** | **REJECTED** | **REJECTED** |

## 2. In-Depth Comparative Analysis

### 2.1 License and Private-Source Strategy (PAMC Decision Q18)
- **Repository A (Kandev)**: High technical capability overshadowed by the **GNU Affero General Public License v3**. While single-user personal local execution is legally permissible, deploying Kandev across a team network in Stage 2 triggers Section 13 copyleft obligations. For a private-source product (Decision Q18), this represents an existential legal barrier unless PAMC either licenses its modifications as AGPLv3 or obtains a formal corporate legal exception.
- **Repositories B and C (AgentBase & Mission Control)**: Both use the permissive **MIT License**. They completely avoid network copyleft, permitting proprietary private-source modifications and unrestricted commercial team deployment.

### 2.2 Agent Orchestration & IDE Integration (PAMC Decision Q4)
- **Repository A** is the only candidate with production-ready multi-IDE support. It natively discovers Cursor, resolves Cursor MCP profiles, implements the Coder ACP protocol SDK, connects to Antigravity CLI sessions, and runs Claude Code in interactive PTYs.
- **Repository B** hardcodes support strictly for Claude Code (`AdapterFactory.ts`), completely ignoring Antigravity and treating Cursor merely as a read-only chat file on disk.
- **Repository C** does not orchestrate IDEs at all; it acts as an administrative dashboard calling out to the external OpenClaw gateway daemon.

### 2.3 Workspace Safety & Git Automation (PAMC Decisions Q7, Q8, Q9)
- **Repository A** provides an enterprise-grade Git worktree management layer (178 files) combined with granular file ownership locks (`apps/backend/internal/backendapp/ownershiplock`), allowing safe shared-workspace execution by default (Q7) and isolated worktrees for parallel agents (Q8). It also features 343 Go files for GitHub and 142 Go files for GitLab automated PR/MR creation (Q9).
- **Repository B** supports isolated worktrees but has no shared-workspace locks, no git push, and no PR automation.
- **Repository C** has zero Git infrastructure.

### 2.4 Evidence, Quality Verification & Testing (PAMC Decisions Q3, Q10, Q11)
- **Repository A** enforces commit-level diff normalization and hashing (`internal/review/diff.go`), integrates with automated CI workflows, and contains 10,900 unit and integration test files.
- **Repository B** contains zero quality gates and only 19 test files.
- **Repository C** includes a task review gate called "Aegis", but investigation revealed Aegis is purely an LLM prompt evaluation asking an agent if text looks acceptable (`task-dispatch.ts:188`). It executes no unit tests, no linters, and no git diff verification, directly violating PAMC Decision Q3.

## 3. Score Breakdown by Weighted Category

```
Category Weightings:
- License (20%)
- Quality & Evidence (25%)
- Agent/IDE (20%)
- Workspace/Git (15%)
- Security/DB (10%)
- Architecture (10%)
```

| Category | Kandev (A) | AgentBase (B) | Mission Control (C) |
|---|---:|---:|---:|
| License & Private Source (20%) | 4.0 | 18.0 | **20.0** |
| Quality & Evidence (25%) | **22.5** | 5.0 | 10.0 |
| Agent Orchestration & IDE (20%) | **20.0** | 6.0 | 4.0 |
| Workspace Safety & Git (15%) | **13.5** | 6.0 | 0.0 |
| Security & Database Policy (10%) | **9.0** | 2.0 | 7.0 |
| Architecture & Maintainability (10%) | 5.0 | 4.0 | **6.0** |
| **Weighted Total** | **74.0** | **41.0** | **47.0** |
