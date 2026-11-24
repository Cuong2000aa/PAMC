# ADR 004: Hybrid Task Dispatch with Atomic Leases

## Status
Accepted

## Context
PAMC Decision Q5 requires hybrid push + pull task dispatching. In multi-agent environments, race conditions can lead to two agents claiming the same task simultaneously, causing duplicate execution and wasted tokens.

## Decision
We implement an **Atomic Execution Lease Engine**. 
- Push: Control plane designates an agent and reserves the task.
- Pull: Agents query eligible tasks matching their role and technical specialization.
- Claiming is atomic: sets `lease_token`, `lease_expires_at`, and status to `ASSIGNED`.
- Active agents must renew leases via periodic heartbeats. Expired leases automatically trigger task reclamation.

## Consequences
- Guaranteed mutual exclusion: never more than one agent working on a single task.
- Resilient to agent or IDE crashes via automatic lease timeout.
