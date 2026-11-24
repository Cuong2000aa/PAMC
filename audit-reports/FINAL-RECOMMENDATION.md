# Final Recommendation and Technical Due Diligence Report: PAMC

## 1. Executive Determination: The Fork Dilemma

Following an exhaustive technical, architectural, and licensing audit of all three candidate repositories, the definitive finding of this investigation is:

### **OFFICIAL RECOMMENDATION: DO NOT FORK ANY OF THE THREE REPOSITORIES WHOLESALE.**

### **STRATEGIC PATH FORWARD: ADOPT A COMPONENT-HARVESTING HYBRID ARCHITECTURE.**

None of the three repositories satisfies PAMC's non-negotiable requirements without triggering either a **Hard Legal Rejection** or an **Extreme Engineering Rewrite Penalty**:

1. **Repository A (Kandev)** is technically brilliant and satisfies 90% of PAMC's architectural requirements (native Cursor, native Antigravity, Claude, dual SQLite/Postgres, git worktrees, ownership locks, and PR automation). **However, it is governed by the GNU Affero General Public License v3 (AGPL-3.0-only)**. Section 13 imposes network copyleft obligations that directly conflict with **PAMC Decision Q18 (Private Source)** upon team deployment. Furthermore, maintaining a private fork of a monolithic 33,000-file codebase imposes an unacceptably heavy maintenance tax.
2. **Repository B (AgentBase)** has a permissive MIT license, but is an Electron desktop app hardcoded exclusively to Claude Code. It has zero Antigravity support, read-only Cursor chat parsing, zero Git push/MR automation, and zero quality gates. Forking it requires discarding ~80% of the codebase.
3. **Repository C (Mission Control Dashboard)** has a permissive MIT license and an excellent Next.js 16 web interface, but is an administrative dashboard for OpenClaw. It has zero Git integration, zero worktree management, zero Cursor or Antigravity IDE control, and its "Aegis" quality gate is an LLM prompt that violates PAMC Decision Q3 (Accuracy first).

---

## 2. Definitive Answers to the 14 Mandatory Questions

### Q1: Which repository should PAMC fork?
**Recommendation**: **Do NOT fork any candidate wholesale.**
If leadership mandates choosing an upstream repository for structural scaffolding, **Repository C (Mission Control Dashboard)** is the only legally safe starting point under MIT, but its entire backend, VCS, and IDE execution planes must be replaced.

### Q2: Why is it better than the alternatives?
- **Against Kandev**: Mission Control carries zero legal copyleft risk (pure MIT vs AGPLv3) and has a clean, modern Next.js 16 / React 19 web interface rather than a massive 33,000-file Go/Tauri monorepo.
- **Against AgentBase**: Mission Control runs as a native local web server (`localhost:3000`) with built-in multi-user RBAC, whereas AgentBase is locked inside an Electron desktop window.

### Q3: Is its license compatible with personal local usage?
**Yes**. The MIT License in Repository C (and B) is 100% compatible with personal local usage on macOS.

### Q4: Is its license compatible with future team usage?
**Yes**. The MIT License permits unrestricted team deployment, multi-user network access, and private source maintenance without any source-code disclosure obligations.

### Q5: What legal review is still necessary?
1. Formal confirmation that using MIT-licensed components from Repositories B and C preserves proprietary rights for PAMC's private source (Decision Q18).
2. If leadership explores using any algorithm or design pattern from Repository A (Kandev), legal counsel must conduct a clean-room implementation review to prevent AGPLv3 copyright contamination.

### Q6: Which modules should be retained?
From Repository C:
- `src/lib/auth.ts`: Session cookie authentication and RBAC roles (`admin`, `operator`, `viewer`).
- `src/components/panels/`: Next.js 16 task board, agent status widgets, and UI layout.
- `src/lib/secret-scanner.ts`: API key leakage detection engine.
- `src/lib/event-bus.ts`: Real-time WebSocket/SSE broadcasting.

### Q7: Which modules should be modified?
- Task board UI: Adapt from OpenClaw task schemas to PAMC multi-IDE task definitions.
- Claude Code session reader (`src/lib/claude-sessions.ts`): Upgrade from passive file watching to active session control.

### Q8: Which modules should be replaced?
- `src/lib/task-dispatch.ts`: Strip out `runOpenClaw` and replace with a native IDE execution plane.
- `src/lib/task-dispatch.ts` (Aegis): Replace prompt-only review with real build/test/diff verification.
- `src/lib/db.ts`: Replace raw `better-sqlite3` queries with an ORM or dialect layer supporting SQLite (local) and PostgreSQL (team).

### Q9: Which PAMC modules must be added?
1. **Cursor Native Connector**: Custom MCP profile manager and CLI launcher.
2. **Antigravity Native Connector**: ACP (Agent Client Protocol) SDK integration.
3. **Git & Worktree Subsystem**: Worktree provisioning, branch management, and automated GitHub/GitLab PR/MR creation.
4. **Ownership Lock Engine**: Granular file-level mutexes for shared workspace concurrency (Decision Q7).
5. **Quality Verification Engine**: Test runner and commit diff hashing harness enforcing PASS, FAIL, UNKNOWN states (Decision Q10).

### Q10: What is the estimated fork maintenance burden?
- If forking **Kandev**: **Extremely High (>40 hours/month)** due to high upstream commit velocity (4,570 commits) across 33,000 files.
- If forking **Mission Control**: **Low to Moderate (10-15 hours/month)** because it is a lightweight, clean Next.js app (~580 files).

### Q11: What are the top technical risks?
1. **Building Git & Worktree Subsystem from scratch**: High complexity in managing worktrees, merge conflicts, and file locking safely.
2. **Implementing ACP & MCP IDE Connectors**: Bridging Antigravity and Cursor without upstream scaffold.
3. **Rigorous Quality Verification**: Ensuring tests, linters, and diffs run reliably across different project types without false positives.

### Q12: What remains UNKNOWN?
1. Exact binary protocol stability of future Antigravity ACP releases.
2. Cursor team's roadmap regarding undocumented local MCP discovery schemas.
3. Upstream Builderz Labs release cadence for Mission Control v3.

### Q13: What should be tested before approving the fork?
1. Prototype an isolated Git worktree and file-lock manager in Node.js.
2. Test end-to-end ACP session connection to Antigravity CLI from a Next.js API route.
3. Test Cursor MCP tool resolution from local settings.

### Q14: Is the repository suitable for architecture freeze?
**No candidate repository is suitable for an immediate architecture freeze as a monolithic base.**
An immediate freeze on Kandev violates Decision Q18 (AGPL copyleft), while a freeze on AgentBase or Mission Control locks PAMC into an incomplete platform lacking Git and IDE execution engines.

---

## 3. The Recommended Action Plan

```mermaid
flowchart TD
    subgraph Legal Barrier
        A[Repository A: Kandev] -->|AGPLv3 Copyleft Conflict| REJ_A[Conditional Reject: Private Source Blocked]
    end
    subgraph Incomplete Architectures
        B[Repository B: AgentBase] -->|Electron Desktop Only, Claude Only| REJ_B[Reject as Monolith]
        C[Repository C: Mission Control] -->|No Git Engine, Prompt-Only Quality| REJ_C[Reject as Monolith]
    end
    subgraph PAMC Recommended Architecture
        MIT_UI[Mission Control Web UI & RBAC - MIT] --> PAMC_CORE[PAMC Core Control Plane]
        MIT_CANVAS[AgentBase React Flow Canvas - MIT] --> PAMC_CORE
        CLEAN_VCS[Clean-Room Git Worktree & Ownership Locks] --> PAMC_CORE
        CLEAN_IDE[Clean-Room Cursor MCP & Antigravity ACP Engine] --> PAMC_CORE
        CLEAN_QA[Rigorous Evidence Quality Runner PASS/FAIL/UNKNOWN] --> PAMC_CORE
    end
```

### Strategic Conclusion:
1. **Do not fork Kandev** unless PAMC changes Decision Q18 to allow open-sourcing modifications under AGPLv3.
2. **Adopt Mission Control's MIT-licensed web framework and RBAC** as the UI shell.
3. **Harvest AgentBase's React Flow visual canvas patterns** under MIT.
4. **Implement a dedicated clean-room Go or Node.js execution engine** for Cursor, Antigravity, Git worktrees, ownership locking, and evidence-based quality verification.
