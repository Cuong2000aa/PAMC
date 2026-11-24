# Executive Summary: Repository A – Kandev

## 1. Audit Metadata
- **Repository Name**: Kandev
- **Repository URL**: [https://github.com/kdlbs/kandev](https://github.com/kdlbs/kandev)
- **Default Branch**: `main`
- **Exact Commit SHA**: `4b7c8fb6c509794e3bf3afe1e3659456e5efe6b5`
- **Commit Date**: `2026-11-24 11:11:26 +0000`
- **Commit Subject**: `fix(promptsync): let automatic syncs wait out GitHub admission (#5471)`
- **Audit Date & Timestamp**: `2026-11-24T13:01:15Z`
- **Auditor Role**: Principal Software Architect, Open-Source Auditor, AI Infrastructure Engineer, Security Auditor & Technical Due Diligence Lead

## 2. Project Overview
Kandev is an advanced AI agent orchestration system and developer workspace control plane. It coordinates parallel coding agents across multiple IDEs and runtimes (including Cursor, Antigravity, Claude Code, Codex, and OpenCode), manages Git worktrees with file ownership locking, executes multi-stage workflow pipelines with quality review gates, and provides an integrated web and desktop interface.

## 3. High-Level Audit Verdict
- **Weighted Overall Score**: **74.0 / 100**
- **Audit Decision**: **CONDITIONAL REJECTION / LEGAL HOLD**
- **Hard Rejection Trigger**: **License Incompatibility with Decision Q18 (Private Source) under Stage 2 (Team Deployment)**. Governed by the GNU Affero General Public License v3 (AGPL-3.0-only). Section 13 mandates offering corresponding source code over the network.
- **Secondary Barrier**: **Extreme Long-Term Fork Burden**. The repository contains over 33,000 files (>12,000 Go backend files, >10,000 frontend files), representing a massive monolithic codebase that diverged at a rapid cadence (4,570 commits).

## 4. Key Strengths
1. **Unrivaled Multi-IDE Support**: Native integration for Cursor (native MCP resolution, darwin keychain discovery) and Antigravity (ACP protocol SDK, login session streaming, CLI probe), fulfilling PAMC Decision Q4.
2. **Robust Concurrency & Worktree Engine**: 178 Go files in `apps/backend/internal/worktree` combined with mutex locks in `apps/backend/internal/backendapp/ownershiplock` supporting shared workspace coordination and isolated worktrees (PAMC Decisions Q7, Q8).
3. **Database Architecture**: Implements dual SQLite (local single-user) and PostgreSQL (team multi-user) dialect abstractions (`apps/backend/internal/db/dialect`), directly fulfilling PAMC Decision Q13.
4. **Engineering Rigor**: Over 10,900 unit and integration test files, extensive CI pipelines (`backend-tests.yml`, `e2e-tests.yml`), and line-anchored code review diffing (`apps/backend/internal/review/diff.go`).

## 5. Critical Risks & Gaps
1. **AGPL-3.0-only Network Copyleft**: Section 13 triggers source code disclosure obligations when deployed over a network to team members. Incompatible with private source requirement Q18 unless explicit legal sign-off or relicensing is secured.
2. **Monorepo Complexity**: Managing a long-term private fork of a 33,000-file repository requires substantial ongoing merge engineering. Upstream changes will cause frequent, high-friction merge conflicts.
