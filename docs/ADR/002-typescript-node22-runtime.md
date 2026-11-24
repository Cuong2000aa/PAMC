# ADR 002: TypeScript on Node.js 22 LTS as Core Runtime

## Status
Accepted

## Context
We evaluated Go, Python, and TypeScript for the PAMC backend and core engine. Node.js 22 is pre-installed on the host workstation (`v22.17.0`). Node.js 22 offers native fetch, robust asynchronous I/O, event loop concurrency, and unified language sharing between backend logic and the React 19 web frontend.

## Decision
We choose **TypeScript on Node.js 22 LTS** for the entire PAMC platform.

## Consequences
- End-to-end type safety from database models to API contracts and frontend views.
- Fast execution and rich async concurrency primitives.
- Eliminates multi-language compilation toolchain hurdles.
