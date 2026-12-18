# Agent notes (Grok Build · Codex · PAMC)

**Clone / máy mới:** follow [`docs/SETUP.md`](docs/SETUP.md) (`.env`, build, MCP, Codex login).

## PAMC role (IDE-first)

- **IDE chat** = primary conversation (Grok Build + Codex extension).
- **PAMC** = orchestrator + progress board (Mission DAG, agents, file diffs, Duyệt, evidence).
- Multi-step “làm/sửa/implement”: MCP `pamc_mission_create` + track with `pamc_mission_status`.
- Skill: `.agents/skills/pamc-ide-dispatch/SKILL.md` (also `~/.cursor/skills/pamc-ide-dispatch/`).
- **Grok Build** = Brain (Plan / Review / Memory / Push+MR). Provider id remains `cursor` / `agent-cursor`.
- **Codex** = Hands (Code / QA).
- Mobile app repos are **siblings** (not nested under Mobile_ACFC); paths are machine-local — re-register Projects after clone:
  - ACFC, Domino, Popeyes → absolute paths on *this* machine (examples only if you use those apps).

## html-design-reader

When reading or comparing **large HTML design** files (Previous/Final, embedded `DATA`):

- Skill path: `.agents/skills/html-design-reader/SKILL.md`
- Install to user agents (Codex): `bash .agents/skills/html-design-reader/scripts/install_skill.sh`
- PAMC role-pack: `data/role-packs/html-design-reader/`

Always run the Python parser; never dump the full HTML into chat context.
