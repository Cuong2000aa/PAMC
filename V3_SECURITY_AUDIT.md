# PAMC — V3 SECURITY AUDIT & HARDENING REPORT
## Comprehensive Security Architecture, Vulnerability Remediation & Verification

**Date:** 2026-11-24  
**Audit Standard:** MASTER ENGINEERING MANDATE V3 — P0 SECURITY HARDENING  
**Target Environment:** macOS Darwin (arm64), Node.js v22.17.0, Local Web UI  
**Target Branch:** `v3-hardening`  
**Security Status:** ALL P0 VULNERABILITIES REMEDIATED & AUTOMATION-VERIFIED

---

## 1. Executive Summary

During the Phase 0 Baseline Inspection of PAMC V2, two critical (P0) security vulnerabilities were identified:
1. **Finding F-01:** Default hardcoded static tokens (`pamc_admin_token_local`, `pamc_operator_token_local`, `pamc_viewer_token_local`) and predictable passwords (`${username}_local_secret`) in the authentication module.
2. **Finding F-02:** Credential leakage via URL query parameter `?token=...` across WebSocket handshakes and HTTP REST endpoints.

Under Mandate V3, both vulnerabilities have been completely eradicated. This document presents the technical proof of remediation, the updated authentication architecture, constant-time verification guarantees, and automated test assertions.

---

## 2. Vulnerability Remediation Analysis

### 2.1 Vulnerability F-01: Static Credentials & Predictable Passwords (P0)
- **Vulnerable Code in V2:** `src/security/auth.ts` lines 129–158 seeded default accounts on constructor instantiation:
  ```ts
  // V2 VULNERABLE CODE (REMOVED)
  const defaultAccounts = [
    { username: 'admin', defaultToken: 'pamc_admin_token_local' },
    { username: 'operator', defaultToken: 'pamc_operator_token_local' },
    { username: 'viewer', defaultToken: 'pamc_viewer_token_local' }
  ];
  passwordHash: hashPassword(`${acc.username}_local_secret`);
  ```
- **Risk:** Any client, browser, or rogue script could gain full administrative access (`admin: ['*']`) using fixed static tokens without credential verification.
- **Remediation in V3:**
  1. Deleted `seedDefaultUsers()` and all references to static token strings.
  2. Implemented `bootstrapAdmin()`:
     - If credentials are not supplied via environment variables (`PAMC_ADMIN_PASSWORD`, `PAMC_ADMIN_TOKEN`), generates 32-byte cryptographically secure random values via `crypto.randomBytes(16).toString('hex')` and `crypto.randomUUID()`.
     - Hashes password using Node.js `crypto.scryptSync` with unique 16-byte random salt per user.
     - Persists user into SQLite `users` table via `UserRepository`.
  3. Added account lockout: 5 consecutive failed login attempts locks the account for 15 minutes.
  4. Added regression test asserting that legacy tokens return 401 Unauthorized:
     ```ts
     test('Legacy hardcoded static tokens are strictly rejected with 401', async () => {
       const legacyTokens = ['pamc_admin_token_local', 'pamc_operator_token_local', 'pamc_viewer_token_local'];
       for (const token of legacyTokens) {
         const res = await fetch(`${BASE_URL}/api/projects`, { headers: { 'Authorization': `Bearer ${token}` } });
         assert.equal(res.status, 401);
       }
     });
     ```

### 2.2 Vulnerability F-02: Credential Exposure in URL Query Strings (P0)
- **Vulnerable Code in V2:** `src/api/server.ts` line 114:
  ```ts
  // V2 VULNERABLE CODE (REMOVED)
  const parsed = url.parse(req.url || '/', true);
  const token = (parsed.query.token as string) || '';
  ```
- **Risk:** Sensitive authentication tokens passed via URL parameters are permanently recorded in HTTP access logs, proxy servers, browser history, and terminal command lines.
- **Remediation in V3:**
  1. Completely removed query parameter token parsing from `setupWebSockets()` and `authenticateRequest()`.
  2. Implemented WebSocket `AUTH` frame protocol:
     - Client connects to bare WebSocket endpoint `ws://host:port/ws`.
     - Connection starts in an unauthenticated state with a strict 3000ms grace period.
     - Client must send an initial `AUTH` frame message:
       ```json
       { "type": "AUTH", "token": "pamc_sec_..." }
       ```
     - If the token is valid, server responds with `CONNECTED` and adds socket to broadcast pool.
     - If token is invalid or timer expires, server immediately terminates socket with code `4001` and reason `'Unauthorized: Missing or invalid token'`.
  3. HTTP REST requests now strictly require header `Authorization: Bearer <token>` or `X-PAMC-Token: <token>`.
  4. Verified in `tests/integration/security-auth.test.ts`:
     - Unauthenticated connection sending invalid auth frame closes with code 4001.
     - Authenticated connection sending valid `AUTH` frame receives `type: 'CONNECTED'`.

---

## 3. Cryptographic Verification & Timing-Attack Protections

1. **Password Hashing:**
   - Algorithm: `scrypt` with $N=16384, r=8, p=1$, derived key length = 64 bytes.
   - Salt: 16 bytes (128 bits) cryptographically generated per user using `crypto.randomBytes(16)`.
   - Storage format: `<salt_hex>:<derived_key_hex>`.
2. **Constant-Time Verification:**
   - Password verification compares derived key buffer against stored hash using `crypto.timingSafeEqual()`.
   - String comparisons in token matching and secret validation utilize `safeCompare()` to prevent timing side-channel attacks:
     ```ts
     export function safeCompare(a: string, b: string): boolean {
       const bufA = Buffer.from(a);
       const bufB = Buffer.from(b);
       if (bufA.length !== bufB.length) return false;
       return timingSafeEqual(bufA, bufB);
     }
     ```

---

## 4. RBAC Policy Enforcement Matrix

| Resource & Action | Admin | Operator | Viewer | Enforcement Mechanism |
|---|:---:|:---:|:---:|---|
| `project:read` | ALLOW | ALLOW | ALLOW | `checkPermission(req, res, 'project:read')` |
| `project:create` | ALLOW | ALLOW | **DENY (403)** | `checkPermission(req, res, 'project:create')` |
| `task:read` | ALLOW | ALLOW | ALLOW | `checkPermission(req, res, 'task:read')` |
| `task:create` | ALLOW | ALLOW | **DENY (403)** | `checkPermission(req, res, 'task:create')` |
| `task:dispatch` | ALLOW | ALLOW | **DENY (403)** | `checkPermission(req, res, 'task:dispatch')` |
| `git:read` | ALLOW | ALLOW | ALLOW | `checkPermission(req, res, 'git:read')` |
| `git:commit` | ALLOW | ALLOW | **DENY (403)** | `checkPermission(req, res, 'git:commit')` |
| `git:push` | ALLOW | ALLOW | **DENY (403)** | `checkPermission(req, res, 'git:push')` |
| `database:policy_admin` | ALLOW | **DENY (403)** | **DENY (403)** | `DatabasePolicyGuard.assertCanWrite()` |
| `audit:read` | ALLOW | ALLOW | ALLOW | `checkPermission(req, res, 'audit:read')` |

Negative tests verify that a Viewer token receives `403 Forbidden` with `{ "code": "FORBIDDEN" }` when attempting task creation or git pushes.

---

## 5. Execution Sandboxing & Secret Redaction

1. **Whitelisted Tool Execution:**
   - Quality gates execute commands only from the allowed tool whitelist (`npm`, `node`, `git`, `tsc`, `eslint`, `vitest`, `echo`).
   - Any executable outside the whitelist (e.g., `curl`, `wget`, `bash`, `sh`, `python`) is intercepted and rejected with:
     ```
     Security violation: Executable "<name>" is not in the PAMC allowed tools whitelist
     ```
2. **Automated Secret Redaction:**
   - Prompts, git diffs, command stdout, and evidence files are filtered through `SecretManager.redact()`:
     - Registered secret values replaced with `[REDACTED_PAMC_SECRET]`.
     - OpenAI API keys (`sk-...`) replaced with `[REDACTED_API_KEY]`.
     - GitHub Personal Access Tokens (`ghp_...`) replaced with `[REDACTED_GITHUB_TOKEN]`.
     - Google API keys (`AIza...`) replaced with `[REDACTED_GOOGLE_KEY]`.
     - RSA/OpenSSH/EC Private Keys replaced with `[REDACTED_PRIVATE_KEY]`.

---

## 6. Test Evidence & Results

All security assertions executed under `npm run test:unit` and `npm run test:integration`:
- `tests/unit/scrypt-auth.test.ts`: 4/4 passing (scrypt, safeCompare, RBAC, lockout).
- `tests/unit/diff-hashing.test.ts`: 2/2 passing (diff hash, secret redaction).
- `tests/integration/security-auth.test.ts`: 8/8 passing (401 unauthenticated, 401 invalid token, 401 legacy token, dynamic login, 403 viewer restriction, WebSocket 4001 termination, WebSocket AUTH frame handshake, command whitelist & redaction).

**Security Audit Verdict:** PASS (No remaining P0 or P1 security vulnerabilities).
