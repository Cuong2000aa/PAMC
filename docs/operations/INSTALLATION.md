# PAMC — Production Installation & Operations Guide (V2)

**Target Environment**: macOS Darwin (Apple Silicon & Intel)  
**Version**: 1.0.0-prod (Mandate V2 Hardened)  
**Architecture**: Autonomous AI Software Engineering Mission Control Plane  

---

## 1. Prerequisites & Host Requirements

Before deploying PAMC, ensure your macOS host system meets the following verified requirements:

| Component | Minimum Version | Host Location | Purpose |
|---|---|---|---|
| **Node.js** | `>= 22.12.0` | `/Users/it/.nvm/versions/node/v22.17.0/bin/node` | Runtime with native `node:sqlite` WAL engine |
| **npm** | `>= 10.0.0` | `/Users/it/.nvm/versions/node/v22.17.0/bin/npm` | Package manager and verification runner |
| **Git** | `>= 2.39.0` | `/usr/bin/git` | Repository management, scoped staging & diff hashing |
| **GitHub CLI (`gh`)** | `>= 2.40.0` | `gh` (PATH) | Automated Pull Request creation |
| **Cursor IDE** | Latest | `/Applications/Cursor.app` or `cursor` CLI | Coding agent environment (Direct / CLI driver) |
| **Google Antigravity** | Latest | `/Applications/Antigravity.app` or `agentapi` | Coding agent environment (ACP JSON-RPC stream) |

---

## 2. Installation & Build

### Step 1: Clone / Navigate to PAMC Workspace
```bash
cd /Users/it/Documents/PAMC
```

### Step 2: Install Node Dependencies
```bash
npm install
```

### Step 3: Compile TypeScript & Package Web Assets
```bash
npm run build
```
This runs TypeScript compilation (`tsc`) and asset copying (`scripts/copy-assets.js`), staging `schema.sql` and `index.html` into `dist/`.

### Step 4: Run Complete Test Suite
```bash
npm test
```
Verifies all **39 tests pass across 7 suites** with 0 failures:
1. Real Agent Integration & ACP Transport Suite
2. Control Plane & Task Lifecycle Suite
3. Database & SQLite Mutual Exclusion Suite
4. End-to-End API Suite
5. Master 15-Step Workflow Suite
6. Git Workflow & Safety Suite
7. Master 20-Step Mission Scenario Suite
8. Mission Management, Technical Planning & Review Engine Suite
9. Security, RBAC & Brute-Force Lockout Suite

---

## 3. Starting the Control Plane

### Development Mode (with Watcher)
```bash
npm run dev
```

### Production Mode
```bash
npm start
```
Default listen address: `http://127.0.0.1:3000` (WebSocket: `ws://127.0.0.1:3000/ws`).

### Custom Host and Port Configuration
```bash
PAMC_PORT=3998 PAMC_HOST=127.0.0.1 npm start
```

---

## 4. Authentication & RBAC Provisioning

PAMC seeds secure initial authentication profiles managed by `SessionManager`:

| Username | Local Token | Role | Scope |
|---|---|---|---|
| `admin` | `pamc_admin_token_local` | `ADMIN` | Complete control plane, settings, user & database policy admin |
| `architect` | `pamc_operator_token_local` | `LEAD_ARCHITECT` | Mission planning, task approval, git delivery, quality signoff |
| `engineer` | `pamc_engineer_token_local` | `ENGINEER` | Task execution, file locking, test verification |
| `viewer` | `pamc_viewer_token_local` | `VIEWER` | Read-only board, DAG visualizer, and audit log inspection |

### Authentication Security Features:
- **Brute-Force Lockout**: 5 consecutive failed login attempts automatically locks the account for 15 minutes.
- **Header Authentication**: Requests accept `Authorization: Bearer <token>` or `X-PAMC-Token: <token>`.
- **WebSocket Handshake Guard**: WebSockets validate token on connection handshake or require an initial `AUTH` frame within 5 seconds.

---

## 5. Launching an Autonomous Engineering Mission

### Option A: Via Web UI
1. Open `http://127.0.0.1:3000` in your browser.
2. Click **Missions & Planning** in the left sidebar.
3. Click **New Mission**.
4. Select the target project, title, objectives, and branch.
5. Check "Automatically analyze repo and generate Task DAG immediately".
6. Click **Create Mission**.
7. Observe the decomposed task DAG with roles, risk levels, and dependencies.
8. Follow task execution and click **Deliver (PR)** upon verification.

### Option B: Via REST API
```bash
curl -X POST http://127.0.0.1:3000/api/missions \
  -H "Authorization: Bearer pamc_admin_token_local" \
  -H "Content-Type: application/json" \
  -d '{
    "projectId": "proj-default",
    "title": "Harden Subsystem",
    "description": "Implement authentication and database layers",
    "targetBranch": "main"
  }'
```
