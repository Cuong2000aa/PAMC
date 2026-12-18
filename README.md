# PAMC — Personal AI Mission Control

[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Built--in-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> **Local-first Multi-Agent Engineering Control Plane** — điều phối **Grok Build (Brain)** + **Codex (Hands)** (và tùy chọn Antigravity / Claude) thành một IT department trên máy bạn: **PAGBR V2** routing, **`git worktree`** song song, grounding/scope gates, và Mission Control UI realtime.

**Setup máy mới (clone → chạy → MCP):** [`docs/SETUP.md`](./docs/SETUP.md) · Windows: [`docs/SETUP_WINDOWS.md`](./docs/SETUP_WINDOWS.md) · Agent notes: [`AGENTS.md`](./AGENTS.md)

---

## Why PAMC?

Most multi-agent frameworks require separate API keys, heavy Docker/Redis stacks, and custom file-editing tools. **PAMC** orchestrates the AI IDEs & CLIs you already use locally with strict engineering guardrails:

- **Adaptive Routing (`PAGBR V2` — `ACTIVE`)**: No hardcoded agent-to-role locks. Selects agents & model tiers (`FAST` / `BALANCED` / `DEEP`) by prioritizing **Speed & Accuracy → Flexibility → Token Cost**, with persistent SQLite quota cooldowns and automatic failover on quota exhaustion or adapter crashes.
- **Safe Parallel Execution (`git worktree`)**: Automatically splits disjoint workstreams (`Phase 2a / 2b / 2c`) into isolated `.worktrees/pamc-<id>` directories and syncs only scoped files back to the main repo.
- **Anti-Hallucination & Scope Guardrails**:
  - **Deterministic Grounding Gate**: Verifies file paths cited in AI Plans exist on disk before coding starts.
  - **`STRICT_ALLOWLIST` & `non-self-review`**: Prevents agents from editing unrelated files or reviewing their own code when another agent is available.
  - **Scoped Git Delivery & Auto-Sync**: Stages/pushes only the mission's own files (never `git add -A` on a shared working tree) and detects external pushes from chat/CLI.
- **IT Department Role-Pack Skills (`data/role-packs/`)**: Provider-agnostic `SKILL.md` packs for `brain`, `pm`, `ba`, `techlead`, `dev`, `mobile-ui`, `qc`, `db`, `docs`, and `html-design-reader`.
- **Zero-Bloat Cross-Platform Runtime**: Runs on **macOS, Linux, and Windows** using Node.js `v22+` built-in `node:sqlite` and a single external runtime dependency (`ws`).

### Fleet (display vs technical ids)

| Display | Role | Technical id |
| :--- | :--- | :--- |
| **Grok Build (Brain)** | Plan / Review / Memory / Push+MR | `provider: cursor`, `agent-cursor` |
| **Codex (Hands)** | Code / QA | `provider: codex`, `agent-codex` |

---

## Quick Start

- **Prerequisites**: `Node.js >= 22.0.0`, `Git >= 2.20`
- **Full guide** (`.env`, MCP, Codex login, migrate máy): [`docs/SETUP.md`](./docs/SETUP.md)

```bash
git clone https://github.com/Cuong2000aa/PAMC.git
cd PAMC
cp .env.example .env    # gitignored — never commit secrets
npm install
npm run lint
npm run build
npm start               # http://127.0.0.1:3000  ·  login admin/admin
```

Background (macOS / Linux / Git Bash): `npm run start:bg` · `npm run status` · `npm run stop` (`scripts/pamc-ctl.sh`).

IDE MCP after build: `npm run cursor:connect` (writes `pamc-database` into `~/.cursor/mcp.json`), then reload MCP in the IDE.

> **Do not commit**: `.env`, `data/*.db`, `node_modules/`, `dist/`, `.worktrees/`, `evidence/`.

---

## Architecture

| Module | Path | Responsibility |
| :--- | :--- | :--- |
| **API Gateway & Web UI** | [`src/api/server.ts`](./src/api/server.ts), [`src/web/`](./src/web) | REST API, WebSocket real-time stream, modular Tactile Paper UI (`index.html` + `pipeline.js`), Scoped Git Delivery & External Push Sync |
| **Mission Engine & Runner** | [`src/missions/`](./src/missions) | DAG decomposition, parallel `git worktree` execution, quota/crash failover, Mission Brief & Project Memory continuity |
| **Planner & IDE Watcher** | [`src/planning/`](./src/planning) | Stack profiling, Smart Plan generation, parallel workstream detection, cross-OS IDE session discovery |
| **PAGBR V2 Routing** | [`src/routing/`](./src/routing) | Capability Extractor, Hard Gates, Hierarchical Bayesian Scorer, Team Selector, Reward Classifier, SQLite Telemetry |
| **IT Role-Pack Skills** | [`data/role-packs/`](./data/role-packs), [`src/roles/role-packs.ts`](./src/roles/role-packs.ts) | Provider-agnostic `SKILL.md` role packs with automatic grounding rules |
| **Quality, Grounding & Git** | [`src/quality/`](./src/quality), [`src/review/`](./src/review), [`src/git/git-manager.ts`](./src/git/git-manager.ts) | Deterministic test/lint gates (`UNKNOWN ≠ PASS`), `verifyPlanGrounding`, `createScopedCommit`, `createTaskWorktree`, PR/MR CLI (`gh`/`glab`) |
| **Artifact Store (R2 / S3)** | [`src/storage/artifact-store.ts`](./src/storage/artifact-store.ts), [`.env.example`](./.env.example) | Zero-dependency AWS SigV4 upload to Cloudflare R2 / S3 with private presigned URLs, immediate local cleanup, and `evidence/` TTL pruning |

---

## Testing

```bash
npm run build
npm run test:unit

# Core integration & routing
NODE_ENV=test node --test dist/tests/e2e-api.test.js dist/tests/mission-engine.test.js dist/tests/unit/pagbr-routing.test.js
```

Architecture notes (VI): [`docs/PAMC_OVERVIEW.md`](./docs/PAMC_OVERVIEW.md).
