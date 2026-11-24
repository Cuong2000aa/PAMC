# ADR 006: Standardized Multi-IDE Adapter Contract

## Status
Accepted

## Context
PAMC Decision Q4 mandates hybrid IDE integration supporting Cursor, Antigravity, and Claude Code. Each environment exposes different capabilities (MCP, ACP, CLI, hooks). Tightly coupling the control plane to specific IDE internals would prevent extensibility.

## Decision
We define a unified `IIDEAdapter` contract with capability discovery (`discover()`, `connect()`, `getCapabilities()`, `createSession()`, `sendTask()`, `streamEvents()`, `cancelSession()`). If an IDE does not support a feature (e.g. Cursor session control vs MCP tools), it explicitly reports `UNSUPPORTED`.

## Consequences
- Decouples the Control Plane from IDE-specific protocols.
- Prevents false claims of execution control where only read-only or tool capabilities exist.
