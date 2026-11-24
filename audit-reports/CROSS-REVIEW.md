# Cross-Review & Adversarial Due Diligence Audit

## 1. Objectives of the Cross-Review
As Technical Due Diligence Lead, this independent review challenges initial audit assumptions, verifies evidence validity, uncovers hidden technical debts, and resolves contradictory conclusions across the three candidate repositories.

## 2. Challenging Initial Findings & Assumptions

### 2.1 Challenge 1: "Is Kandev really unviable due to AGPLv3, or is the copyleft risk overstated?"
- **Adversarial Counter-Argument**: AGPLv3 Section 13 applies when software is modified and run over a computer network. If PAMC is only deployed internally within a single corporate entity for employees, some legal interpretations hold that internal corporate employees are part of the same legal entity, not "the public" or third-party recipients.
- **Verification & Resolution**: While an internal corporate boundary defense exists, PAMC's context explicitly notes:
  1. Decision Q18: "Private source" is an absolute requirement.
  2. "Future stage: Team usage, multi-user access, project-level permissions, audit logging, potential network access."
  3. The prompt explicitly cautions: **"Do not assume private Git hosting eliminates open-source license obligations."**
  4. In real-world enterprise environments, teams frequently include external contractors, consultants, and subsidiary organizations. Giving remote network access to a contractor legally triggers AGPL Section 13, requiring source code disclosure.
  5. If PAMC ever pivots to a hosted SaaS, commercial licensing, or multi-tenant customer deployment, AGPLv3 becomes an insurmountable legal barrier.
  - **Verdict Confirmed**: The AGPL-3.0-only finding stands as a **Conditional Rejection / Legal Hold**. Forking Kandev without corporate legal approval or relicensing is an unacceptable legal risk.

### 2.2 Challenge 2: "Could Mission Control Dashboard's 'Aegis' quality gate satisfy PAMC's quality requirements?"
- **Adversarial Counter-Argument**: Mission Control has an active gate (`hasAegisApproval` in `src/app/api/tasks/route.ts:372`) that physically blocks tasks from moving to `done`. Does this not satisfy PAMC Decision Q10 (Strict quality gates)?
- **Verification & Resolution**: Direct inspection of `src/lib/task-dispatch.ts:188-290` proves that Aegis:
  - Takes `task.resolution.substring(0, 6000)` and sends it as an LLM prompt.
  - Matches the substring `VERDICT: APPROVED` in the AI response.
  - Performs **zero** unit test runs, **zero** build compilation checks, **zero** linter scans, and **zero** git diff validations.
  - This directly violates PAMC's core mandate:
    > "Evaluate whether PAMC can enforce: PASS, FAIL, UNKNOWN. UNKNOWN must never be treated as PASS. An AI-generated statement is not sufficient evidence of successful execution."
  - **Verdict Confirmed**: Aegis is a cosmetic, prompt-only gate. Treating it as a true quality gate would violate PAMC Decision Q3 (Accuracy first).

### 2.3 Challenge 3: "Is AgentBase's visual canvas worth saving by rewriting its backend?"
- **Adversarial Counter-Argument**: AgentBase is MIT-licensed, has a clean TypeScript monorepo, and features an attractive `@xyflow/react` canvas. Could we simply convert it into a web app?
- **Verification & Resolution**:
  - AgentBase is hardcoded to Claude Code (`AdapterFactory.ts`).
  - Its entire execution model is coupled to Electron IPC (`window.codingAgentAPI`).
  - It contains zero Cursor orchestration, zero Antigravity orchestration, zero ACP protocol support, zero shared workspace locks, zero Git push, zero PR creation, and zero quality gates.
  - Converting AgentBase into PAMC would require discarding ~80% of its codebase and writing the entire backend, execution plane, and IDE integrations from scratch.
  - **Verdict Confirmed**: Forking AgentBase as a monolithic base is unjustified.

## 3. Discrepancy & Evidence Validation
- **Path Verification**: All referenced file paths, line ranges, and symbols have been verified against the cloned git trees at exact commit SHAs.
- **Dependency Audit**: Verified that no rogue AGPL dependencies exist inside AgentBase or Mission Control, and confirmed that Kandev's internal packages do not have alternative permissive license grants.
