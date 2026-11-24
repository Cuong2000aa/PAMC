# ADR 001: Adoption of Modular Monolith Architecture

## Status
Accepted

## Context
PAMC is designed to initially operate as a local-first platform on macOS, with future expansion to team usage. We considered microservices versus a modular monolith. Microservices introduce complex network partitions, multiple deployment artifacts, distributed tracing overhead, and operational friction for a local desktop environment.

## Decision
We adopt a **Modular Monolith** architecture in TypeScript. All core domains (`controlplane`, `workflow`, `workspace`, `git`, `adapters`, `quality`, `security`, `db`, `api`) run within a single application process but maintain strict interface boundaries and package-level separation.

## Consequences
- Single process to install, run, and debug on macOS.
- Shared memory IPC and high-speed in-process event bus.
- Clean boundaries ensure future extraction into microservices if team scale warrants it.
