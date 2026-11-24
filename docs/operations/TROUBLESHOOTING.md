# PAMC — Troubleshooting & Diagnostics Guide

**Version**: 1.0.0-verified  

---

## 1. Common Diagnostics & Solutions

### 1.1 HTTP `401 Unauthorized` or WebSocket `4001` Closure
- **Symptom**: REST API returns `401 Unauthorized: Valid Bearer token required`, or WebSocket disconnects immediately with code `4001`.
- **Cause**: Request missing `Authorization: Bearer <token>` header, or WebSocket query string `?token=<token>` omitted.
- **Solution**: Pass valid local session token. Default administrator token:
  ```bash
  curl -H "Authorization: Bearer pamc_admin_token_local" http://127.0.0.1:3000/api/projects
  ```
  In browser, check `localStorage.getItem('pamc_token')`.

---

### 1.2 HTTP `403 Forbidden`
- **Symptom**: API returns `403 Forbidden: Insufficient permissions for action task:create`.
- **Cause**: Authenticated user role is `VIEWER`. Viewers have read-only access to boards, metrics, and logs.
- **Solution**: Authenticate using an `OPERATOR` or `ADMIN` token.

---

### 1.3 `DirtyWorkspaceError`
- **Symptom**: Operations fail with `Workspace is dirty: X modified, Y untracked files`.
- **Cause**: PAMC strictly guards against overwriting dirty developer trees before checking out branches or applying changes.
- **Solution**: Review git status and stage/commit or stash your changes:
  ```bash
  git status
  git stash
  ```

---

### 1.4 `Security violation: Executable "XYZ" is not in the PAMC allowed tools whitelist`
- **Symptom**: Quality check execution throws a security violation error.
- **Cause**: `QualityVerificationEngine` enforces an explicit whitelist to prevent command injection:
  `npm`, `npx`, `node`, `tsc`, `git`, `python3`, `python`, `pytest`, `cargo`, `go`, `dotnet`, `flutter`, `echo`, `sh`.
- **Solution**: Use one of the whitelisted standard engineering tools in your test/lint commands.

---

### 1.5 `ConcurrentModificationError`
- **Symptom**: Agent dispatch fails with `Concurrent modification collision on file "path": currently locked by agent-X`.
- **Cause**: Two agents attempted to modify the same file concurrently, violating PAMC shared workspace mutual exclusion.
- **Solution**: Inspect active locks in the **Workspace Monitor** UI or via `/api/workspace/locks`. Wait for TTL expiration (default 120s) or call `/api/workspace/locks/release`.

---

### 1.6 `Repository has no remote "origin" configured`
- **Symptom**: Pull Request creation fails with `Failed to create Pull Request: Repository has no remote "origin" configured`.
- **Cause**: The local repository was initialized locally without a remote GitHub or GitLab origin.
- **Solution**: Add your remote repository and push your branch:
  ```bash
  git remote add origin https://github.com/your-org/your-repo.git
  git push -u origin <branch-name>
  ```
  Ensure GitHub CLI is authenticated via `gh auth status` or set `GITHUB_TOKEN`.
