---
name: pamc-ide-dispatch
description: >-
  When the user asks in Grok Build/Codex IDE to implement, fix, or "làm đi" a multi-step
  product change, dispatch work to PAMC (create Mission + optional async run) instead
  of only coding alone. Use PAMC as orchestrator + progress board; keep IDE as the
  chat surface. Use whenever user wants agents split (Grok Build brain / Codex hands) or
  to track what AI changed.
---

# PAMC IDE dispatch (Grok Build + Codex Plus)

## Role split

- **IDE chat (here)** = where you talk to the user and decide intent.
- **PAMC** = control plane: Mission DAG, which agent runs Plan/Code/QA/Review, file scope, evidence, human Duyệt.
- **Grok Build** = Plan / Review / Memory / Push+MR (brain). Technical provider id: `cursor`.
- **Codex Plus** = Code / QA hands when PAMC soft-bias says so.

## When to call PAMC (required)

Call MCP `pamc_mission_create` when the user asks to **implement / fix / làm / sửa** something that is:

- multi-file or multi-step, or
- needs Plan → Code → Verify, or
- they explicitly want PAMC / “chia việc cho agent”.

Do **not** create a Mission for pure Q&A, one-line explanation, or tiny single-file edits the user clearly wants done inline in IDE.

## How

1. Handle a human's new engineering request in their current IDE chat. If PAMC already assigned this turn a mission/task or supplied a mission packet, execute that assignment directly. A follow-up about the same mission uses its existing ID.
2. Resolve the intended source from the user's named app or referenced files. Otherwise use the active repository if unambiguous. In a multi-root workspace, ask which repo only if the request and current context leave more than one plausible target. Use the repo root, including the actual target app when the IDE opened a sibling.
3. Resolve that absolute root to its registered project. For a standalone repo use `pamc_db_query` with `SELECT id, name, repo_path FROM projects WHERE repo_path = ?` and the root as its bound parameter. For an explicitly registered subproject, use `pamc_project_memory_get(repoPath)` to resolve its owner. A missing or ambiguous registration needs resolution before dispatch.
4. Send the verified `projectId` and `repoPath` together to `pamc_mission_create`. Include title, technical brief and acceptance criteria. Use `autoRun: true` for implementation and `false` for a plan-only request. Observe any approval the user requires. PAMC owns execution once dispatched.
5. Report the repo, mission ID and actual `runStarted` result in chat. If the response is lost, check recent missions for that project before retrying. Use `pamc_mission_status` for progress; show who coded and who reviewed using the recorded assignments. Claim independent review only when the evidence confirms it.
6. For a pending human decision, surface the task and reason in chat. Call `pamc_task_approve` only after the user approves that task. The dashboard is optional. If the service is unavailable, report the connection problem and ask before switching to IDE-only implementation.

## Anti-patterns

- Do not invent Mission progress — use `pamc_mission_status`.
- Do not dump huge HTML/design into Mission description; attach paths / packet refs.
- Do not set autoRun if user only asked for a plan.
