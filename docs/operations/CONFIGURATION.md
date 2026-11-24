# PAMC — System Configuration Reference

**Version**: 1.0.0-verified  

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
- `requireHumanSignoffOnHighRisk`: When enabled, tasks marked `HIGH` risk automatically divert to `WAITING_FOR_HUMAN` upon reaching `VERIFIED`.

---

## 3. Database Engine & WAL Configuration

PAMC utilizes Node.js 22 native SQLite engine with optimal concurrency settings configured at database open:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

---

## 4. Git Pre-Push Safety Check Rules (Decision Q9)

The Git safety policy strictly enforces 3 rules before pushing changes to any remote repository:

1. **Protected Branch Guard**: Direct pushes to branches matching `main`, `master`, `production`, or `release` (case-insensitive) are rejected immediately.
2. **Conflict Marker Guard**: Scans diffs with `/^\+(<{7}|={7}|>{7})(?: |$)/m` to reject uncommitted merge conflict markers.
3. **Secret Pattern Guard**: Rejects diffs containing:
   - Private Keys: `BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY`
   - OpenAI Keys: `\bsk-[a-zA-Z0-9]{32,}\b`
   - GitHub PATs: `\bghp_[a-zA-Z0-9]{36,}\b`
   - Google AI Keys: `\bAIza[0-9A-Za-z-_]{35}\b`
