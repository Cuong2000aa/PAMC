# Agent and IDE Integration Audit: Repository A – Kandev

## 1. Multi-IDE Support Architecture

### 1.1 Cursor Integration
- **Implementation**: Native discovery and control.
- **Source Paths**:
  - `apps/backend/internal/editors/discovery/editors.json`: Identifies Cursor executable (`cursor`) and URL scheme (`cursor://`).
  - `apps/backend/internal/agent/settings/controller/cursor_native_mcp.go`: Native Cursor MCP profile resolution.
  - `apps/backend/internal/agent/settings/controller/cursor_inventory_credentials_darwin.go`: macOS keychain credential discovery for Cursor.
  - `apps/backend/internal/agent/settings/controller/cursor_plugins_mcp_profile_test.go`: Verified test suite for Cursor plugin resolution.
- **Capabilities**: Launches Cursor, resolves MCP configurations, monitors sessions, and bridges tools.

### 1.2 Antigravity Integration
- **Implementation**: Native ACP and CLI integration.
- **Source Paths**:
  - `apps/backend/pkg/acp/protocol`: Implementation of Agent Client Protocol JSON-RPC specification.
  - `apps/backend/internal/agent/hostutility/antigravity_login.go`: Preserves Antigravity sign-in command arguments and streams.
  - `apps/backend/internal/agent/hostutility/antigravity_cli_capability_test.go`: CLI probe and capability verification.
  - `apps/backend/internal/agent/settings/controller/antigravity_command_preview_test.go`: Antigravity invocation preview.
- **Capabilities**: Direct protocol support via ACP SDK, CLI lifecycle control, and login session stream handling.

### 1.3 Claude Code Integration
- **Implementation**: Subprocess runner and adapter.
- **Source Paths**:
  - `apps/backend/internal/agent/settings/controller/claude_exact_model_policy.go`: Exact model alias reconciliation.
  - `apps/backend/internal/agent/hostutility/runner.go`: PTY-backed terminal execution with background job settling.
- **Capabilities**: Interactive shell execution, tool interception, prompt injection guards, and turn lifecycle management.

## 2. Protocol & Communication Standards
- **Model Context Protocol (MCP)**: Implemented natively via `github.com/mark3labs/mcp-go`. Supports MCP server exposure and dynamic client discovery.
- **Agent Client Protocol (ACP)**: Implemented via `github.com/coder/acp-go-sdk` with full framing, session state negotiation, and streaming tool events.

## 3. Evaluation Against PAMC Decisions Q4, Q5, Q6
- **Q4 (Hybrid IDE Integration)**: **PASS**. Supports native MCP, hooks, and direct executable wrappers for Cursor, Antigravity, and Claude.
- **Q5 (Hybrid Task Dispatch)**: **PASS**. Push dispatch from coordinator combined with worker pull via `agentctl`.
- **Q6 (Combined Agent Organization)**: **PASS**. Profiles catalog (`apps/backend/internal/agent/settings/catalog`) allows defining agents by role (architect, planner, implementer, reviewer, QA) and technical specialization.

## 4. Agent & IDE Findings

| Finding ID | IDE / Agent | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| A-IDE-001 | Cursor | PASS | Low | `internal/agent/settings/controller/cursor_native_mcp.go` | L20-L85 | `ResolveCursorNativeMCP` | Out-of-the-box Cursor MCP integration. |
| A-IDE-002 | Antigravity | PASS | Low | `internal/agent/hostutility/antigravity_login.go` | L1-L120 | `AntigravityLoginStream` | Native Antigravity authentication and execution control. |
| A-IDE-003 | ACP | PASS | Informational | `pkg/acp/protocol/` | Full package | Coder ACP Go SDK | Standardized agent client protocol implementation. |
