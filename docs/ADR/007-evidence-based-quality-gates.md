# ADR 007: Evidence-Based Quality Verification Engine

## Status
Accepted

## Context
PAMC Decision Q3 (Accuracy first) and Q10 (Strict quality verification) dictate that an AI agent cannot mark its own work as VERIFIED. Simulated success or prompt-only checks (like Mission Control's Aegis) violate this requirement.

## Decision
We implement an **Executable Quality Verification Engine**:
- Executes real shell commands (tests, builds, linters, type checks).
- Computes SHA-256 hashes of normalized Git working diffs.
- Scans modified lines for secret leakage.
- Associates all execution output, exit codes, and timestamps with the exact Git revision.
- Explicit status output: `PASS`, `FAIL`, `UNKNOWN`, `NOT_APPLICABLE`. UNKNOWN is strictly non-passing.

## Consequences
- Guaranteed engineering rigor and auditability before code is committed or pushed.
