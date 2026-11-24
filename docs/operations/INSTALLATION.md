# PAMC — Installation & Deployment Guide

**Target Environment**: macOS Darwin  
**Version**: 1.0.0-verified  

---

## 1. Prerequisites & Host Requirements

Before deploying PAMC, ensure your macOS system meets the following prerequisites:

| Component | Minimum Version | Verified Path on Host | Purpose |
|---|---|---|---|
| **Node.js** | `>= 22.12.0` | `/Users/it/.nvm/versions/node/v22.17.0/bin/node` | Native `node:sqlite` WAL engine |
| **npm** | `>= 10.0.0` | `/Users/it/.nvm/versions/node/v22.17.0/bin/npm` | Package management and script runner |
| **Git** | `>= 2.39.0` | `/usr/bin/git` | Repository management & diff hashing |
| **GitHub CLI (`gh`)** | `>= 2.40.0` | `/Users/it/.local/bin/gh` | Automated Pull Request creation |
| **Cursor IDE** | Latest | `/Applications/Cursor.app` | Coding agent environment (MCP/CLI) |
| **Antigravity** | Latest | `/Users/it/.gemini/antigravity/bin/agentapi` | Autonomous coding agent (ACP stream) |

---

## 2. Step-by-Step Installation

### Step 1: Open Terminal and Navigate to PAMC Workspace
```bash
cd /Users/it/Documents/PAMC
```

### Step 2: Install Node Dependencies
```bash
npm install
```

### Step 3: Compile TypeScript & Build Assets
```bash
npm run build
```
This runs `tsc` and `node scripts/copy-assets.js` to bundle `schema.sql` and `index.html` into `dist/`.

### Step 4: Execute Verifiable Test Suite
```bash
npm test
```
Verify all 35 tests pass across all 5 test suites (Agent Integration, API, Master E2E, Git Workflow, Security/RBAC).

---

## 3. Starting the Mission Control Server

### Development Mode (with Watcher)
```bash
npm run dev
```

### Production Mode
```bash
npm start
```
Default listen address: `http://127.0.0.1:3000` (WebSocket: `ws://127.0.0.1:3000/ws`).

To run on a custom port or host:
```bash
PAMC_PORT=3998 PAMC_HOST=127.0.0.1 npm start
```

---

## 4. Default Credentials & Authentication

Upon initial startup, PAMC pre-seeds three default security accounts in `SessionManager`:

| Username | Pre-Seeded Local Token | Role | Access Level |
|---|---|---|---|
| `admin` | `pamc_admin_token_local` | `ADMIN` | Full control plane access, settings, DB policy management |
| `operator` | `pamc_operator_token_local` | `OPERATOR` | Task creation, agent dispatch, file locking, git push |
| `viewer` | `pamc_viewer_token_local` | `VIEWER` | Read-only board and log viewing (mutations blocked) |

When connecting via the web dashboard, `pamc_admin_token_local` is used by default in `localStorage.getItem('pamc_token')`.
