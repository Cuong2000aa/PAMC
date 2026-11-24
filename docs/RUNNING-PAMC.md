# PAMC (Personal AI Mission Control) — Operational Manual

This manual provides complete step-by-step instructions for running, operating, configuring, and managing PAMC on macOS.

---

## 1. System Requirements

- **Operating System**: macOS 12+ (Apple Silicon or Intel)
- **Node.js**: v22.0.0 or higher (`v22.17.0+` recommended for native `node:sqlite` engine)
- **Git**: 2.30+ installed and available in PATH
- **Package Manager**: npm 10+
- **Supported IDEs**:
  - Cursor (`/Applications/Cursor.app`)
  - Google Antigravity (`~/.gemini/antigravity`)
  - Claude Code CLI (`claude` in PATH)

---

## 2. Installation & Setup

Navigate to the PAMC repository directory:

```bash
cd /Users/it/.gemini/antigravity/scratch/pamc
```

Install runtime and build dependencies:

```bash
npm install
```

Build the TypeScript source code and assets:

```bash
npm run build
```

This compiles TypeScript files into `dist/` and copies `schema.sql` and `web/index.html` to their distribution locations.

---

## 3. Starting PAMC

### Method A: npm start (Standard)

```bash
npm start
```

### Method B: Executable CLI (Direct)

```bash
./bin/pamc.js start --port 3000 --host 127.0.0.1
```

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PAMC_PORT` | HTTP & WebSocket listen port | `3000` |
| `PAMC_HOST` | Network interface binding | `127.0.0.1` |
| `PAMC_DB_PATH` | Path to persistent SQLite database | `./data/pamc.db` |
| `PAMC_ENV` | Environment identifier (`development` or `production`) | `development` |

Upon startup, the console displays:

```
╔══════════════════════════════════════════════════════════════════════╗
║               PAMC — PERSONAL AI MISSION CONTROL                     ║
║                 Central AI Engineering Control Plane                 ║
╠══════════════════════════════════════════════════════════════════════╣
║  Web Control Plane:   http://127.0.0.1:3000                          ║
║  Realtime WebSocket:  ws://127.0.0.1:3000/ws                         ║
║  Local SQLite DB:     /path/to/pamc/data/pamc.db                     ║
║  Static Web Assets:   /path/to/pamc/dist/web                         ║
╠══════════════════════════════════════════════════════════════════════╣
║  Connected IDE Integrations:                                         ║
║    • Cursor:        Native MCP Server + Workspace Sync               ║
║    • Antigravity:   Native ACP Protocol Stream (Active)              ║
║    • Claude Code:   CLI Process Subsystem                            ║
╚══════════════════════════════════════════════════════════════════════╝
PAMC is ready and listening for agent operations.
```

---

## 4. Accessing the Web Dashboard

Open your browser and navigate to:

```
http://127.0.0.1:3000
```

The Web UI provides immediate access to all 19 system control panels:
1. **Executive Dashboard**: System health, active agents, task throughput, quality pass rates.
2. **Project Control**: Project management, branch tracking, repository links.
3. **Task Board**: 11-stage Kanban board with drag/drop and status indicators.
4. **Task Detail & Lifecycle**: Complete task inspector, log feed, state transitions.
5. **Quality Verification Engine**: Concrete test executor, linting, typecheck, secret scanning.
6. **Agent Fleet**: Active agent registry, heartbeats, functional roles, specializations.
7. **Multi-IDE Status**: Real-time integration status for Cursor, Antigravity, and Claude Code.
8. **Workspace Locks**: Active file ownership locks and lease timers.
9. **Git Operations**: Status, diff viewer, SHA-256 diff hash, pre-push safety verification.
10. **Workflow Engine**: Multi-stage DAG visualizer with human approval checkpoints.
11. **Secret Redaction & Keychain**: Secure credential status and redaction test console.
12. **Database Policy**: Table inspector, read-only policy enforcement, write auditing.
13. **Real-time Event Stream**: Live WebSocket event log with filtering.
14. **Audit Trail**: Immutable system action log.
15. **System Settings**: Theme switcher (Dark/Light), host binding, log retention.

---

## 5. IDE Agent Integrations

### Cursor Integration

PAMC integrates with Cursor via the Model Context Protocol (MCP):
1. Launch Cursor.
2. In Cursor Settings -> MCP Servers, add:
   ```json
   {
     "mcpServers": {
       "pamc": {
         "url": "http://127.0.0.1:3000/api/mcp"
       }
     }
   }
   ```
3. PAMC exposes tools for task querying, file lock acquisition, status reporting, and quality check triggers.

### Antigravity Integration

PAMC communicates directly with Antigravity through native ACP protocol streaming and sub-agent hooks.
- Active agent: `agent-antigravity`
- Capabilities: ACP_PROTOCOL, SESSION_CONTROL, WORKSPACE_ACCESS, TOOL_CALLS.

### Claude Code CLI Integration

PAMC manages Claude Code child processes via standard I/O streaming.
- Active agent: `agent-claude`
- Capabilities: CLI_PROCESS, TERMINAL_STREAM, EXECUTE_COMMAND.

---

## 6. Database Operations (Backup & Restore)

PAMC uses SQLite with Write-Ahead Logging (WAL) and foreign key constraints.

### Creating an Atomic Backup

Run the automated backup script:

```bash
npm run backup
```

Or specify a custom backup destination:

```bash
./bin/pamc.js backup ./backups/pamc-manual-snapshot.sqlite
```

The backup process:
1. Executes an atomic `VACUUM INTO` statement safe for concurrent read/write transactions.
2. Performs a `PRAGMA integrity_check` on the resulting backup file.
3. Calculates the SHA-256 cryptographic digest.
4. Generates a `.meta.json` companion file recording timestamp, size, and checksum.

### Verifying Backup Integrity

```bash
./bin/pamc.js verify ./backups/pamc-manual-snapshot.sqlite
```

Output:
```
✓ Integrity verification PASSED (PRAGMA integrity_check = ok)
```

### Restoring from Backup

```bash
npm run restore -- ./backups/pamc-manual-snapshot.sqlite
```

The restore process:
1. Strictly verifies the integrity of the backup file before touching live data.
2. Automatically creates a safety rollback snapshot of the existing database (`*.pre-restore.<timestamp>.bak`).
3. Replaces the active database file.
4. Cleans up associated `-wal` and `-shm` temporary files.
5. Verifies the restored active database.

---

## 7. Running Quality Gates Manually

To execute the automated verification test suite:

```bash
npm test
```

This executes all 18 automated test suites verifying:
- Database migrations, repository CRUD, and atomic task leasing.
- State machine lifecycle transitions and quality gate enforcement.
- Multi-IDE adapter discovery and session control contracts.
- Workspace file collision locking and Git pre-push safety checks.
- Concrete check execution, secret redaction, and database policy guards.
- End-to-end REST API and real-time WebSocket event streaming.
