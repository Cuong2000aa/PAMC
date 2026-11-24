# PAMC — Troubleshooting & Diagnostics Guide (V2)

**Version**: 1.0.0-prod  
**Architecture**: Autonomous AI Software Engineering Mission Control Plane  

---

## 1. Common Diagnostics & Solutions

### 1.1 HTTP `401 Unauthorized` or WebSocket `4001` Closure
- **Symptom**: REST API returns `401 Unauthorized: Valid Bearer token required`, or WebSocket disconnects immediately with code `4001`.
- **Cause**: Request missing `Authorization: Bearer <token>` header, or WebSocket query string `?token=<token>` omitted.
- **Solution**: Pass valid session token. Default administrator token:
  ```bash
  curl -H "Authorization: Bearer pamc_admin_token_local" http://127.0.0.1:3000/api/projects
  ```
  In browser, check `localStorage.getItem('pamc_token')`.

---

### 1.2 Account Lockout (`ACCOUNT_LOCKED`)
- **Symptom**: Login endpoint returns `401 Unauthorized: Account is temporarily locked due to consecutive failed login attempts`.
- **Cause**: Brute-force protection was triggered after 5 consecutive failed attempts.
- **Solution**: Wait 15 minutes for automatic lockout expiration, or restart the PAMC server to clear in-memory lockout timers for development accounts.

---

### 1.3 HTTP `403 Forbidden`
- **Symptom**: API returns `403 Forbidden: Role "VIEWER" lacks required permission "task:create"`.
- **Cause**: Authenticated user role is `VIEWER`. Viewers have read-only access to boards, metrics, and logs.
- **Solution**: Authenticate using an `ENGINEER`, `LEAD_ARCHITECT`, or `ADMIN` token.

---

### 1.4 Scope Allowlist Violation (`REJECTED`)
- **Symptom**: Review evaluation returns verdict `REJECTED` with reason `Modified files exceed task scope allowlist: ...`.
- **Cause**: The agent modified files on disk outside the task's assigned `filesAffected` allowlist while `scopePolicy: 'STRICT_ALLOWLIST'` was active.
- **Solution**: 
  1. Revert out-of-scope file modifications: `git checkout -- <file>`.
  2. If the files are legitimately required for the task, expand `filesAffected` on the task definition and rerun review.

---

### 1.5 Task Diverted to `WAITING_FOR_HUMAN`
- **Symptom**: Task does not transition to `VERIFIED` or `DONE`, but instead moves to `WAITING_FOR_HUMAN`.
- **Cause**: 
  1. Task was configured as `HIGH` or `CRITICAL` risk and `requireHumanSignoffOnHighRisk: true` is set on the project.
  2. Or, the agent modified sensitive infrastructure paths (e.g. `security/`, `db/schema`, `auth`), causing `ReviewEngine` to automatically escalate the risk level.
- **Solution**: A user with `LEAD_ARCHITECT` or `ADMIN` role must inspect the diff and approve the task with `humanApproved: true`.

---

### 1.6 Security Violation: Executable Not Whitelisted
- **Symptom**: Quality check execution throws `Security violation: Executable "sh" is not in the PAMC allowed tools whitelist`.
- **Cause**: Shell interpreters (`sh`, `bash`, `zsh`) are strictly prohibited in PAMC to eliminate shell injection surfaces. Commands must invoke concrete binaries.
- **Solution**: Configure direct tools in project scripts:
  - Allowed: `npm`, `npx`, `node`, `tsc`, `git`, `python3`, `pytest`, `cargo`, `go`, `pnpm`, `yarn`.
  - Disallowed: `sh`, `bash`, `zsh`, `cmd`, `powershell`.

---

### 1.7 `ConcurrentModificationError`
- **Symptom**: Agent dispatch fails with `Concurrent modification collision on file "path": currently locked by agent-X`.
- **Cause**: Two agents attempted to modify the same file concurrently, violating PAMC shared workspace mutual exclusion (Decision Q8).
- **Solution**: Inspect active locks in the **Workspace Monitor** UI or via `GET /api/workspace/locks`. Wait for TTL expiration (default 120s) or call `POST /api/workspace/locks/release`.

---

### 1.8 Repository Has No Remote Origin Configured
- **Symptom**: Pull Request creation fails with `Failed to create Pull Request: Repository has no remote "origin" configured`.
- **Cause**: The local repository was initialized locally without a remote GitHub or GitLab origin.
- **Solution**: Add your remote repository and push your branch:
  ```bash
  git remote add origin https://github.com/your-org/your-repo.git
  git push -u origin <branch-name>
  ```
  Ensure GitHub CLI is authenticated via `gh auth status` or set `GITHUB_TOKEN`.
