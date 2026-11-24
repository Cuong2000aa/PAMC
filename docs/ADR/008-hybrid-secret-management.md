# ADR 008: Hybrid Secret Management Architecture

## Status
Accepted

## Context
PAMC Decision Q15 requires hybrid secret management. Storing API keys or credentials in plaintext configuration files, task logs, or agent prompts creates severe security vulnerabilities.

## Decision
We implement a **Hybrid Secret Manager**:
- On macOS, local API keys and credentials reside in the macOS Keychain using system credential helpers.
- Fallback to encrypted environment variables for containerized runs.
- Automatic secret redaction middleware strips known secrets from all outbound agent prompts and log streams.

## Consequences
- Zero plaintext credentials committed to Git or written to persistent task logs.
