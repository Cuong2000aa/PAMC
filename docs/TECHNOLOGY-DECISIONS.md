# PAMC Technology Decisions & Framework Comparison

## 1. Runtime & Backend Framework
- **Selected**: **Node.js 22 LTS with TypeScript 5.7+**.
- **Evaluated Alternatives**:
  - *Go*: High concurrency and single-binary distribution, but Go compiler was not installed in the target environment, and building complex web frontends requires split-stack orchestration.
  - *Python / FastAPI*: Strong AI library ecosystem, but higher memory footprint and weaker real-time UI/concurrency primitives compared to Node.js event loop.
- **Rationale**: Node.js 22 is pre-installed on this macOS workstation (`v22.17.0`), provides native fetch, high-performance async I/O, excellent SQLite support, and seamless integration with TypeScript.

## 2. Database & Persistence Layer
- **Selected**: **SQLite (Local-first WAL mode) via SQLite abstraction, designed for PostgreSQL expansion (Q13)**.
- **Evaluated Alternatives**:
  - *PostgreSQL*: Superior for multi-user team deployments, but introduces external container/service dependency for local personal macOS usage.
  - *Pure in-memory*: Unacceptable because tasks and workflow state must survive application restarts.
- **Rationale**: SQLite provides zero-dependency, local-first embedded storage with microsecond query latency. The Repository pattern ensures clean migration to PostgreSQL when expanding to team networks.

## 3. Real-Time Communication
- **Selected**: **Native WebSockets (`ws`) + Server-Sent Events (SSE)**.
- **Rationale**: WebSockets allow bi-directional streaming of terminal logs, agent events, and task status changes to the web client with minimal overhead.

## 4. Multi-IDE Integration Protocol
- **Cursor**: Custom Adapter combining local application detection (`/Applications/Cursor.app`), local configuration discovery (`~/.cursor`), and MCP tool servers.
- **Antigravity**: Official ACP (Agent Client Protocol) JSON-RPC integration and CLI process wrapper.
- **Claude Code**: Terminal PTY / Anthropic Agent protocol runner with streaming delta capture.
