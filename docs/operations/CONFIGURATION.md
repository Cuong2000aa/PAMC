# PAMC — System Configuration Reference (V2)

**Version**: 1.0.0-prod  
**Architecture**: Autonomous AI Software Engineering Mission Control Plane  

---

## 1. Environment Variables

PAMC is configured via environment variables or a `.env` file located in the project root:

| Variable | Type | Default | Description |
|---|---|---|---|
| `PAMC_PORT` | Number | `3000` | Port for HTTP REST API and WebSocket gateway |
| `PAMC_HOST` | String | `127.0.0.1` | Network interface to bind (defaults to localhost for security) |
| `PAMC_DB_PATH` | Path | `./data/pamc.db` | Path to persistent SQLite database file |
| `PAMC_EVIDENCE_DIR`| Path | `./evidence` | Directory where sanitized quality logs are stored |
| `GITHUB_TOKEN` | String | `undefined` | GitHub PAT fallback if GitHub CLI (`gh`) is unauthenticated |
| `NODE_ENV` | String | `production` | Environment mode (`production`, `development`, `test`) |

---

## 2. Project Quality Policies (Decision Q10, Q11)

Each managed project in PAMC defines a JSON quality policy stored in SQLite:

```json
{
  "requireLintPass": true,
  "requireTypecheckPass": true,
  "requireUnitTestPass": true,
  "requireSecretScanPass": true,
  "requireDiffInspectionPass": true,
  "requireHumanSignoffOnHighRisk": true
}
```

### Policy Flags:
- `requireLintPass`: When enabled, runs project lint command (e.g. `npm run lint`). Non-zero exit code aborts verification.
- `requireUnitTestPass`: When enabled, runs unit tests (e.g. `npm test`). Failures reject task completion.
- `requireSecretScanPass`: Mandatory scan of staged and unstaged diffs for OpenAI keys, GitHub PATs, private keys.
- `requireHumanSignoffOnHighRisk`: When enabled, tasks marked `HIGH` or `CRITICAL` risk automatically divert to `WAITING_FOR_HUMAN` upon reaching `VERIFIED`.

---

## 3. Scope Policy Configuration (Section 8)

Tasks in PAMC specify a `scopePolicy` governing which files the agent may modify:

| Policy | Behavior |
|---|---|
| `STRICT_ALLOWLIST` (Default) | The agent may only modify files or subdirectories explicitly matching `filesAffected`. Any out-of-scope modification fails quality review with `REJECTED`. |
| `OPEN_WORKSPACE` | Allows exploratory changes across the repository; diff size and sensitive path escalation still apply. |

---

## 4. Sensitive Path Escalation Patterns (Section 12)

The `ReviewEngine` monitors code modifications and automatically escalates task risk when any changed file matches sensitive infrastructure:

```typescript
const SENSITIVE_PATTERNS = [
  /security\//i,
  /auth\./i,
  /auth\//i,
  /db\/schema/i,
  /database\./i,
  /credentials/i,
  /secret/i,
  /password/i,
  /token/i
];
```

### Escalation Hierarchy:
- `LOW` ➔ `MEDIUM` (Triggers diff inspection and review gate)
- `MEDIUM` ➔ `HIGH` (Triggers human signoff checkpoint)
- `HIGH` ➔ `CRITICAL` (Requires Lead Architect explicit approval)

---

## 5. Database Engine & Concurrency Settings

PAMC utilizes Node.js 22 native SQLite engine with optimal WAL concurrency settings:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

---

## 6. Git Pre-Push Safety Check Rules (Decision Q9)

The Git safety policy strictly enforces 3 rules before pushing changes to any remote repository:

1. **Protected Branch Guard**: Direct pushes to branches matching `main`, `master`, `production`, or `release` (case-insensitive) are rejected immediately.
2. **Conflict Marker Guard**: Scans diffs with `/^\+(<{7}|={7}|>{7})(?: |$)/m` to reject uncommitted merge conflict markers.
3. **Secret Pattern Guard**: Rejects diffs containing:
   - Private Keys: `BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY`
   - OpenAI Keys: `\bsk-[a-zA-Z0-9]{32,}\b`
   - GitHub PATs: `\bghp_[a-zA-Z0-9]{36,}\b`
   - Google AI Keys: `\bAIza[0-9A-Za-z-_]{35}\b`
