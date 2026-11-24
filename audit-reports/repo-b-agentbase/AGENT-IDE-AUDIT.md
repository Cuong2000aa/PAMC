# Agent and IDE Integration Audit: Repository B – AgentBase

## 1. Multi-IDE Support Architecture

### 1.1 Cursor Integration
- **Status**: **FAIL (Read-Only Chat Parser Only)**.
- **Evidence**:
  - `packages/shared/src/readers/cursor-reader.ts`: Reads SQLite database located at `~/.cursor/.../state.vscdb` to parse past conversation messages.
  - `README.md` Line 124 states: `Cursor | Contributions Welcome | AI-first code editor`.
  - **Verdict**: AgentBase **cannot** launch, dispatch tasks to, monitor, or control Cursor coding sessions. It only reads past chat transcripts from disk.

### 1.2 Antigravity Integration
- **Status**: **FAIL (Completely Non-Existent)**.
- **Evidence**:
  - Exact term match across the entire codebase returned **0 occurrences**.
  - No ACP SDK, no CLI wrapper, no discovery logic.

### 1.3 Claude Code Integration
- **Status**: **PASS (Deep Execution Support)**.
- **Evidence**:
  - `apps/desktop/src/renderer/services/coding-agent-adapters/AdapterFactory.ts` (Lines 60-75):
    ```typescript
    switch (agentType) {
      case 'claude_code':
        return new ClaudeCodeAdapter();
      default:
        throw new AdapterFactoryError(
          `Unsupported agent type: "${agentType}". Currently only "claude_code" is supported.`,
          agentType
        );
    }
    ```
  - Uses `@anthropic-ai/claude-agent-sdk` to execute prompt runs with streaming deltas and tool events.

## 2. Evaluation Against PAMC Decisions Q4, Q5, Q6
- **Q4 (Hybrid IDE Integration)**: **FAIL**. Fails Cursor and Antigravity requirements. Hardcoded exclusively to Claude Code.
- **Q5 (Hybrid Task Dispatch)**: **PARTIAL**. Push dispatch only; lacks push/pull worker queues.
- **Q6 (Combined Agent Organization)**: **FAIL**. No agent role specialization catalog.

## 3. Agent & IDE Findings

| Finding ID | IDE / Agent | Status | Severity | File Path | Line Range | Symbol / Detail | Impact on PAMC |
|---|---|---|---|---|---|---|---|
| B-IDE-001 | Multi-Agent | FAIL | Critical | `apps/desktop/.../AdapterFactory.ts` | L60-L75 | Hardcoded `claude_code` check | Incompatible with multi-IDE requirement (Q4). |
| B-IDE-002 | Cursor | FAIL | High | `packages/shared/src/readers/cursor-reader.ts` | L1-L150 | `CursorReader` | Only reads chat history; no execution or control. |
| B-IDE-003 | Antigravity | FAIL | Critical | Codebase-wide | N/A | 0 occurrences | Zero Antigravity integration. |
