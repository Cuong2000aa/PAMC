# PAMC — V3 PROVIDER & INTEGRATION VERIFICATION REPORT
## Objective Host Inspection, Authentication Audit & Adapter Status

**Date:** 2026-11-24  
**Audit Standard:** MASTER ENGINEERING MANDATE V3 — SECTION 6 & SECTION 18  
**Host Architecture:** macOS Darwin 24.3.0 (arm64, Apple Silicon)  
**Verification Method:** Direct execution of host binaries and automated live provider test assertions (`tests/e2e-live/live-provider.test.ts`)

---

## 1. Provider Status Matrix

| Provider | Host Binary Path | Version / Build | Authentication Status | Adapter Classification | Task Dispatch Behavior |
|---|---|---|---|:---:|---|
| **Google Antigravity** | `/Users/it/.gemini/antigravity/bin/agentapi` | `2.0.0 (agentapi stdio)` | **OPERATIONAL** | `CONNECTED` | Real process execution via `new-conversation` and metadata polling. |
| **Cursor IDE** | `/Applications/Cursor.app/Contents/Resources/app/bin/cursor` | `Cursor 3.27.22 (arm64)` | **NOT LOGGED IN** (`cursor agent status`) | `BLOCKED` | Blocks dispatch with actionable message: `"Run 'cursor agent login' or supply CURSOR_API_KEY"`. |
| **Claude Code** | *Not found in PATH* | N/A | **ABSENT** | `UNSUPPORTED` | Disconnects truthfully; throws `BLOCKED: Claude Code CLI binary not installed`. |
| **GitHub CLI (`gh`)** | `/Users/it/.local/bin/gh` | `2.62.0` | **AUTHENTICATED** (`Cuong2000aa`) | `CONNECTED` | Real Pull Request creation via `gh pr create` or GitHub REST API. |
| **GitLab CLI (`glab`)** | *Not found in PATH* | N/A | **TOKEN MISSING** | `BLOCKED` | Reports structured error: `"Neither glab CLI nor GITLAB_TOKEN is configured"`. |

---

## 2. Detailed Host Verification Findings

### 2.1 Google Antigravity Integration
- **Binary Inspection:**
  - Path: `/Users/it/.gemini/antigravity/bin/agentapi`
  - Permissions: Executable (`-rwxr-xr-x`)
- **CLI Commands Verified:**
  - `agentapi --help` exited with code 0.
  - Subcommands: `get-conversation-metadata`, `new-conversation`, `send-message`.
  - Tested live against active conversation `48cf243b-0923-4d64-a980-7f5c17712c84`, returning real JSON conversation metadata.
- **V3 Adapter Architecture:**
  - Adapter class: `AntigravityAdapter` ([src/adapters/antigravity.adapter.ts](file:///Users/it/Documents/PAMC/src/adapters/antigravity.adapter.ts)).
  - Eliminates fake immediate success.
  - Generates conversation via `agentapi new-conversation`, tracks `conversationId`, returns execution handle with `RUNNING` status.
  - Checks git porcelain delta and metadata completion status before marking task successful.

### 2.2 Cursor IDE Integration
- **Binary Inspection:**
  - App Bundle: `/Applications/Cursor.app`
  - Binary Path: `/Applications/Cursor.app/Contents/Resources/app/bin/cursor`
  - Version: `Cursor 3.27.22` (VSCode base 1.96.2, commit `2de0eb864070eb351989025e197c3ad9e7ec7846`)
- **CLI Interface Verified:**
  - Subcommand `cursor agent --help` returns official Cursor Agent CLI interface.
  - Arguments: `--workspace <dir>`, `--print`, `--output-format json|text`, `--model <model>`, `--api-key <key>`, `status`.
- **Host Authentication Status Check:**
  - Executed `/Applications/Cursor.app/Contents/Resources/app/bin/cursor agent status`.
  - Output returned: `Not logged in`.
- **V3 Truthfulness & Hardening:**
  - In V2, `CursorAdapter` wrapped `cursor --status` in `AcpTransport` with fake JSON-RPC mock responses.
  - In V3, fake responses have been completely eradicated.
  - Adapter method `checkAuthStatus()` runs `cursor agent status`. When output is `Not logged in` and no `CURSOR_API_KEY` is in the environment, the adapter truthfully classifies connection status as `BLOCKED`.
  - When `sendTask()` is called in live mode on an unauthenticated host, it refuses to fake execution and throws:
    ```
    BLOCKED: Cursor agent is not authenticated. Run "cursor agent login" or supply CURSOR_API_KEY in environment/secrets.
    ```
  - When authenticated (or when `CURSOR_API_KEY` is provided), invokes real `cursor agent --print --output-format json --workspace <path> "<prompt>"`.

### 2.3 Claude Code Integration
- **Binary Inspection:**
  - Checked `which claude`, `/usr/local/bin/claude`, `/opt/homebrew/bin/claude`, `~/.local/bin/claude`.
  - Result: No Claude CLI executable exists on this host.
- **V3 Truthfulness & Hardening:**
  - In V2, `ClaudeCodeAdapter` returned simulated `success: true` and fake `filesChanged` from memory.
  - In V3, all fake simulation has been deleted.
  - `discover()` returns `false`.
  - `connect()` returns `{ connected: false, error: 'Claude Code CLI binary is not installed in PATH (UNSUPPORTED on this host)' }`.
  - `healthCheck()` returns `{ healthy: false, details: 'Claude Code CLI not installed (UNSUPPORTED)' }`.
  - `sendTask()` throws `BLOCKED: Claude Code CLI binary is not installed in PATH`.

### 2.4 Git Delivery Providers (GitHub & GitLab)
- **GitHub (`gh`):**
  - Path: `/Users/it/.local/bin/gh` (v2.62.0)
  - Auth Status: Executed `gh auth status` -> verified active login as `Cuong2000aa` with scopes `repo`, `workflow`.
  - Operation: PR creation via `gh pr create` is fully operational.
- **GitLab (`glab`):**
  - CLI binary: Not installed on host.
  - Token: `GITLAB_TOKEN` environment variable not set.
  - Fallback Client: REST API client implemented in [src/git/git-manager.ts](file:///Users/it/Documents/PAMC/src/git/git-manager.ts).
  - Status: Truthfully reports `{ success: false, error: 'GitLab delivery blocked: Neither glab CLI nor GITLAB_TOKEN is configured. Run "glab auth login" or set GITLAB_TOKEN environment variable.' }`.

---

## 3. Verification Test Evidence

Verified via automated live test suite in [tests/e2e-live/live-provider.test.ts](file:///Users/it/Documents/PAMC/tests/e2e-live/live-provider.test.ts):
```
▶ Live Host Provider Verification Suite
  ✔ Cursor: Real binary detection and truthful BLOCKED classification on unauthenticated host (1914.952208ms)
  ✔ Claude Code: Truthfully reports UNSUPPORTED when CLI binary is absent from PATH (7.3635ms)
  ✔ Antigravity: Discovers native agentapi binary on host and queries metadata (57.003125ms)
  ✔ Git Delivery: Host CLI inspection verifies gh presence and glab absence (481.761292ms)
✔ Live Host Provider Verification Suite (2461.795542ms)
```

**Conclusion:** All provider claims in documentation and UI reflect ground truth on the host. Zero simulated or fabricated integration responses remain.
