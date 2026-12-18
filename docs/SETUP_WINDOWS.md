# PAMC — Windows Setup Guide (For Users & AI Agents)

This guide is designed so **both human developers and AI agents** (Grok Build / Cursor CLI, Codex, Antigravity, Claude Code) can set up, build, verify, and run **PAMC** on a fresh **Windows 10 / 11** machine with zero guesswork.

Cross-platform overview (macOS/Linux + MCP + fleet branding): **[`SETUP.md`](./SETUP.md)**.

**Fleet:** UI shows **Grok Build (Brain)** + **Codex (Hands)**; technical provider id for Grok remains `cursor`.

---

## Agent Quick-Start Checklist (Copy & Execute)

If you are an AI agent setting up PAMC on Windows in PowerShell:

```powershell
# 1. Verify prerequisites (Node >= 22.0.0, Git >= 2.20)
node -v
git --version

# 2. Recommended on Windows for parallel git worktrees
git config --global core.longpaths true

# 3. Install dependencies, typecheck, and build
npm install
npm run lint
npm run build

# 4. Run core verification tests (PowerShell env syntax)
$env:NODE_ENV="test"
node --test dist/tests/e2e-api.test.js dist/tests/mission-engine.test.js dist/tests/unit/pagbr-routing.test.js

# 5. Start PAMC server (foreground)
npm start
```

- **Expected Health Check**: `GET http://127.0.0.1:3000/api/health` returns `200 OK` with JSON `{ "status": "ok", ... }`.
- **Web Dashboard**: `http://127.0.0.1:3000`
- **No C++ Build Tools Required**: PAMC uses Node.js `v22+` built-in `node:sqlite` and `node:zlib`, with only `ws` as an external runtime dependency.

---

## 1. System Prerequisites

| Tool | Minimum Version | Install on Windows (`winget`) | Notes |
| :--- | :--- | :--- | :--- |
| **Node.js** | `v22.0.0+` (`v22.17+` recommended) | `winget install OpenJS.NodeJS.LTS` | Required for built-in `node:sqlite` |
| **Git for Windows** | `2.20+` | `winget install Git.Git` | Required for `git worktree` parallel execution & includes Git Bash |
| **Antigravity / Cursor / Claude Code** | Optional | — | Install whichever AI IDE/CLI you want PAMC to orchestrate |
| **GitHub / GitLab CLI** | Optional | `winget install GitHub.cli` | Needed only if you use auto PR/MR creation (`gh` / `glab`) |

After installing Node.js or Git, **restart your terminal** so `node`, `npm`, and `git` are in `PATH`.

---

## 2. Clone, Build & Run

### Option A: PowerShell (Recommended)

```powershell
git clone https://github.com/Cuong2000aa/PAMC.git
cd PAMC

# Enable long paths for isolated .worktrees/pamc-<id> directories
git config --global core.longpaths true

npm install
npm run lint
npm run build
npm start
```

### Option B: Run in Background on Windows

> **Note:** `npm run start:bg`, `npm run stop`, and `npm run status` in `package.json` invoke `bash scripts/pamc-ctl.sh`, which works in **Git Bash** / **WSL**, not native PowerShell/CMD.

In **PowerShell**, you can start PAMC in the background using:

```powershell
Start-Process -NoNewWindow -FilePath "node" -ArgumentList "dist/src/index.js" -RedirectStandardOutput "pamc.log" -RedirectStandardError "pamc.err.log"
```

Verify it is running:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

In **Git Bash**, all `npm` lifecycle scripts work identically to macOS/Linux:

```bash
npm run start:bg
npm run status
npm run stop
```

---

## 3. Running Tests on Windows

`package.json` uses POSIX `NODE_ENV=test ...`, which works in **Git Bash** (`npm test`), but in **PowerShell** or **CMD** you must set `NODE_ENV` using shell-specific syntax:

- **PowerShell**:
  ```powershell
  $env:NODE_ENV="test"
  node --test dist/tests/e2e-api.test.js dist/tests/mission-engine.test.js dist/tests/unit/pagbr-routing.test.js
  ```
- **Command Prompt (CMD)**:
  ```cmd
  set NODE_ENV=test && node --test dist/tests/e2e-api.test.js dist/tests/mission-engine.test.js dist/tests/unit/pagbr-routing.test.js
  ```
- **Git Bash**:
  ```bash
  npm test
  ```

---

## 4. Environment Variables & Windows IDE Paths

PAMC automatically resolves Windows paths for Grok Build (Cursor IDE storage) and Antigravity:
- **Grok Build / Cursor State DB**: `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
- **Antigravity Brain / Sessions**: `%USERPROFILE%\.gemini\antigravity`
- **PAMC SQLite DB**: `.\data\pamc.db` (created automatically on first start)
- **MCP**: after `npm run build`, run `npm run cursor:connect` (or UI Connect) then reload MCP in the IDE

Common optional environment variables (set in PowerShell with `$env:VAR="value"`):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PAMC_PORT` | `3000` | HTTP & WebSocket server port |
| `PAMC_HOST` | `127.0.0.1` | Bind host (`127.0.0.1` for local-only) |
| `PAMC_DB_PATH` | `./data/pamc.db` | Custom SQLite database path |
| `PAMC_ROUTING_MODE` | `ACTIVE` | PAGBR V2 routing mode (`ACTIVE` / `SHADOW` / `STATIC`) |
| `PAMC_ADMIN_PASSWORD` | `admin` | Local admin login password |
| `PAMC_EVIDENCE_TTL_DAYS` | `3` | Days before `POST /api/system/cleanup` prunes old local `evidence/` files |
| `PAMC_S3_ENDPOINT` | — | Cloudflare R2 / S3 API endpoint (e.g. `https://<account_id>.r2.cloudflarestorage.com`) |
| `PAMC_S3_BUCKET` | — | Target R2/S3 bucket name (e.g. `pamc-artifacts`) |
| `PAMC_S3_ACCESS_KEY` | — | S3/R2 Access Key ID |
| `PAMC_S3_SECRET_KEY` | — | S3/R2 Secret Access Key |
| `PAMC_S3_REGION` | `auto` | Region (`auto` for Cloudflare R2) |
| `PAMC_S3_PUBLIC_URL` | — | Optional public CDN base URL; if omitted, PAMC generates 7-day private SigV4 presigned GET URLs |
| `CURSOR_API_KEY` | — | Optional Cursor CLI API key |
| `ANTIGRAVITY_LS_ADDRESS` | Auto-discovered | Override Antigravity Language Server `host:port` |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | — | Optional Jira ticket import integration |

### Using `.env` & Cloudflare R2 (Zero Local Disk Bloat)

PAMC automatically loads a `.env` file in the repository root on startup (via built-in `loadDotEnv()`, zero extra dependencies):

1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Fill in `PAMC_S3_ENDPOINT`, `PAMC_S3_BUCKET`, `PAMC_S3_ACCESS_KEY`, and `PAMC_S3_SECRET_KEY` (keep `.env` private — it is gitignored).
3. In Cloudflare R2 **Bucket Settings → Object Lifecycle Rules**, add a 30-day expiration rule so storage stays well within the **10 GB/month Free Tier**.
4. **Endpoints**:
   - `GET /api/artifacts/status` — verify R2 configuration and local TTL days.
   - `POST /api/artifacts/upload` — upload a file from `evidence/` or a project workspace to R2, return a presigned URL, and delete the local file immediately.
   - `POST /api/system/cleanup` — prune local `evidence/` older than `PAMC_EVIDENCE_TTL_DAYS` and run SQLite `PRAGMA wal_checkpoint(TRUNCATE)`.

---

## 5. Migrating from Another Machine (macOS / Linux → Windows)

1. **Do NOT copy** `node_modules/`, `dist/`, or `.worktrees/`. Always run `npm install && npm run build` cleanly on the new machine.
2. **To preserve missions, tasks, and PAGBR telemetry**:
   - On the old machine: run `npm run backup` (or copy `data/pamc.db`).
   - On the new Windows machine: place the DB at `.\data\pamc.db` (or run `npm run restore`) before starting PAMC.
3. **Project workspaces**: Target project paths stored in `projects` from macOS (`/Users/...`) will need to be updated or re-added with Windows paths (`C:\Users\...`) in the **Projects** tab.

---

## 6. Windows Troubleshooting

- **`Port 3000 already in use`**:
  ```powershell
  netstat -ano | findstr :3000
  taskkill /PID <PID> /F
  ```
- **PowerShell `npm.ps1 cannot be loaded because running scripts is disabled`**:
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
  ```
- **`NODE_ENV` is not recognized as an internal or external command**:
  Use `$env:NODE_ENV="test"; ...` in PowerShell, or run inside Git Bash.
- **Path too long during parallel `git worktree` tasks**:
  Run `git config --global core.longpaths true` and keep your repository in a short path such as `C:\dev\PAMC`.
