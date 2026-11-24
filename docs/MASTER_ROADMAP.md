# PAMC — Master Engineering Roadmap

This living roadmap charts the engineering milestones for PAMC as an enterprise-grade AI software engineering control plane.

---

## Roadmap Overview

```
Phase 1: Architecture & Hardening  [COMPLETED]
   └── Decisions Q1–Q18, Security Hardening, Dynamic Scrypt Auth, WS Handshake, V3 Baseline.

Phase 2: Autonomous Mission Orchestration  [IN PROGRESS]
   └── Autonomous Mission DAG Runner, File Lease Coordination, Quality Gate Verification.

Phase 3: Real-Time Observability & Agent Streaming  [NEXT]
   └── Process-level event streaming (Cursor spawn, Antigravity watcher), WebSocket live logs.

Phase 4: Persistence, Crash Recovery & Multi-Tenant RBAC  [PLANNED]
   └── Interrupted task rehydration, active session recovery, team role policies.

Phase 5: Production Delivery & Enterprise Ecosystem  [HORIZON]
   └── GitLab/GitHub CI/CD sync, PostgreSQL cluster backend, distributed agent fleet.
```

---

## Detailed Milestone Breakdown

### Phase 1: Security, Baseline Hardening & Truthfulness (Completed — V3)
- [x] **P0 Security Remediations**: Purged static tokens, implemented scrypt password hashing, timing-safe auth, and WebSocket AUTH frames.
- [x] **Truthful Provider Reporting**: Real Cursor macOS binary discovery and unauthenticated `BLOCKED` classification; real Antigravity ACP discovery; Claude Code missing binary classified as `UNSUPPORTED`.
- [x] **Attribution & Snapshot Engine**: Cryptographic pre/post execution directory snapshots with SHA-256 attribution.
- [x] **Git Delivery Integration**: Real Git branch, diff hashing, commit creation, and GitHub/GitLab PR/MR dispatch.
- [x] **4-Tier Test Architecture**: Categorized unit, integration, orchestration, and live-host suites (58 tests passing).

### Phase 2: Autonomous Mission Orchestration (Current Focus)
- [x] **Mission Decomposition & DAG Planning**: `TechnicalPlanner` analyzes repository stack and produces ordered tasks with explicit dependencies.
- [ ] **Autonomous DAG Runner (`MissionRunner`)**: Background runner that polls ready tasks in topological order, leases files via `WorkspaceManager`, dispatches to target agents, and awaits execution handles.
- [ ] **Automated Quality Gate Pipeline**: Invokes `QualityVerificationEngine` upon task completion (build, test, lint, diff verification).
- [ ] **Automated Risk-Based Code Review**: Evaluates diffs via `ReviewEngine`, detecting sensitive file escalations, and pauses for human approval on high-risk changes.
- [ ] **Autonomous Delivery Transition**: Marks mission `DELIVERED` and creates Git Pull Request once all DAG nodes verify.

### Phase 3: Real-Time Observability & Streaming
- [ ] **Cursor Spawn Streaming**: Refactor `CursorAdapter.sendTask` from buffered `execFileAsync` to `child_process.spawn`, streaming stdout/stderr JSON chunks to the WebSocket bus in real time.
- [ ] **Antigravity Live Transcript Watcher**: Tail active conversation transcripts to stream step-by-step reasoning and tool calls into the mission control UI.
- [ ] **Mission DAG Visualizer in UI**: Interactive DAG graph showing real-time task nodes (`PENDING` -> `LEASED` -> `EXECUTING` -> `VERIFYING` -> `VERIFIED`).

### Phase 4: Crash Recovery & Resilience
- [ ] **In-Flight Task Rehydration**: On server restart, scan SQLite for in-flight tasks and re-attach or safely recover state.
- [ ] **Agent Heartbeat & Lease Eviction**: Automatically release workspace file locks and reschedule tasks when an agent crashes or loses connection.
- [ ] **Database WAL Backup & Health Probe**: Automated scheduled backups and SQLite consistency validation.

### Phase 5: Multi-User Team Control Plane
- [ ] **PostgreSQL Storage Dialect**: Seamless migration script from SQLite WAL to PostgreSQL for multi-developer teams.
- [ ] **Distributed Agent Fleet**: Allow remote agents on different machines to connect securely via ACP/gRPC.
- [ ] **Enterprise Audit & Compliance Logs**: Tamper-proof hash-chained audit trail of all AI-generated code changes.
