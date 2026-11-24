# ADR 003: Dual Database Strategy (SQLite Local, PostgreSQL Team)

## Status
Accepted

## Context
PAMC Decision Q13 specifies: "Expand database capabilities gradually (local-first SQLite initially, PostgreSQL for team deployment)". Direct SQL tightly coupled to SQLite would impede future team deployment, while requiring PostgreSQL immediately would impose container dependencies for local macOS users.

## Decision
We implement a **Repository Pattern and Database Dialect Abstraction** (`IDatabase`, `ITaskRepository`, `IProjectRepository`, etc.). SQLite in WAL mode is the default local driver. The query abstraction separates schema migrations and SQL queries, allowing PostgreSQL to be plugged in seamlessly.

## Consequences
- Zero-configuration local startup on macOS with embedded SQLite.
- Seamless upgrade path to PostgreSQL for enterprise team deployment.
