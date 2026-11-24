# PAMC — Project Vision & Mission Statement

## 1. Executive Summary
**PAMC (Personal AI Mission Control)** is an autonomous, truthful, high-reliability software engineering control plane designed to coordinate AI coding agents operating across modern execution environments (Cursor, Google Antigravity, and extensible agent runners).

PAMC serves as the central mission control, engineering governor, and verification substrate for developers and teams using multiple AI agents. It bridges the gap between raw AI code generation and disciplined software engineering.

---

## 2. What PAMC IS and IS NOT

### What PAMC IS:
- **An AI Engineering Mission Control**: A single plane of glass to monitor, orchestrate, steer, and audit multiple AI coding agents simultaneously.
- **A Multi-Agent Coordination Platform**: Decomposes high-level engineering objectives into structured directed acyclic graphs (DAGs) and sequences parallel/dependent tasks to specialized agents.
- **A Strict Quality & Review Governor**: Enforces deterministic, evidence-based quality gates (`npm test`, typecheck, lint, diff hashing, secret scanning) and autonomous risk-based code reviews before any change touches version control.
- **A Shared Workspace & Concurrency Safety Manager**: Protects shared repositories from concurrent file overwrite hazards through file-level ownership leases and cryptographic attribution tracking.
- **A Continuous Software Delivery Pipeline**: Automates clean Git branching, atomic commits with cryptographic diff signatures, and automated GitHub PR / GitLab MR creation.
- **Local-First, Team-Ready**: Zero-external-dependency embedded SQLite (WAL) operation on local developer workstations, architected with repository abstractions for multi-user PostgreSQL team deployments.

### What PAMC IS NOT:
- **NOT an IDE Replacement**: PAMC does not replace Cursor, VS Code, or Antigravity. Developers and agents continue writing code in their native environments. PAMC coordinates them from the outside.
- **NOT a Generic Chatbot**: PAMC does not engage in casual chat; it receives engineering missions, plans technical tasks, dispatches execution, and inspects real artifacts.
- **NOT a Blind Command Runner**: PAMC never blindly runs arbitrary unvetted AI shell commands; commands must pass whitelist validation, secret redaction, and strict sandbox constraints.
- **NOT a Simulation or Mock Store**: PAMC operates on real processes, real filesystem snapshots, real Git repositories, and truthful status reporting. If an agent is unauthenticated or missing, PAMC reports `BLOCKED` or `UNSUPPORTED`.

---

## 3. Core Principles

1. **Truthfulness Over Optimism**:
   Evidence is required for every claim. An agent saying "I fixed it" is an assertion, not evidence. UNKNOWN is never treated as PASS.
2. **Deterministic Quality Gates**:
   Verification must execute actual compilers, test runners, and static analyzers. Test exit codes and diff signatures determine task progression.
3. **Defense-in-Depth & Non-Repudiation**:
   Every file mutation is attributed to a specific agent session using SHA-256 recursive tree snapshots. Diffs are cryptographically hashed and scanned for secrets.
4. **Cooperative Concurrency**:
   Shared repositories are safeguarded by granular mutex locks. Multiple agents working in the same workspace cannot collide or overwrite each other's work.
5. **Human-in-the-Loop Safeguards**:
   High-risk actions (e.g. database schema migrations, protected branch pushes, destructive refactoring, sensitive auth file changes) enforce human sign-off checkpoints.

---

## 4. Target User Personas & Use Cases

### 4.1 Solo Staff / Principal Engineer
- Assigns a multi-file refactoring mission to Cursor while assigning test coverage generation to Antigravity.
- Monitors progress in real-time from the PAMC Mission Dashboard.
- Reviews automated risk assessments and quality evidence before one-click merging.

### 4.2 Engineering Teams (Future Horizon)
- Team leads define mission templates with mandatory compliance and security verification gates.
- Distributed agents claim tasks via atomic leases from central queue.
- Cryptographic attribution logs provide compliance audits of all AI-authored code.
