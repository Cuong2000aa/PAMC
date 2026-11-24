# ADR 005: Shared Workspace by Default with File Ownership Locking

## Status
Accepted

## Context
PAMC Decision Q7 requires shared workspace by default. However, multiple parallel agents operating in a shared directory can overwrite each other's changes without protection.

## Decision
We implement **Granular File Ownership & Lock Engine**:
- Agents acquire cooperative file locks (`IWorkspaceLockManager`) before writing files.
- PAMC maintains an active lock matrix with expiration timers.
- If an agent mutates a locked file without the lock, PAMC halts the task, raises `CONCURRENT_MODIFICATION_DETECTED`, and notifies the human operator (Decision Q12).
- Isolated Git worktrees remain available as an optional strategy for high-risk speculative tasks (Decision Q8).

## Consequences
- Safe parallel execution in shared repositories without destructive file collisions.
- Full audit trail of which agent modified which file.
