---
name: pamc-html-design-reader
version: 1.0.0
description: Parse large HTML design dumps (Previous/Final) via html-design-reader without loading full HTML into context.
supported_roles: [ARCHITECT, SOFTWARE_ENGINEER, MOBILE_DEV, PRODUCT_ANALYST, BUSINESS_ANALYST, PLANNER]
specializations: [FLUTTER, REACT, NEXTJS, TYPESCRIPT, SYSTEMS]
task_types: [PLAN_ARCH, CODE_EDIT]
required_capabilities: [COMMAND_EXEC]
risk_constraints: [LOW, MEDIUM, HIGH]
dependencies: [mobile-ui, ba]
---

# PAMC Skill: html-design-reader

When a mission/chat attaches a **large HTML design** (Figma dump, Previous vs Final, embedded `DATA = {…}`):

1. Activate workflow from `.agents/skills/html-design-reader/SKILL.md` (or `~/.agents/skills/html-design-reader`).
2. Run:
   ```bash
   python3 .agents/skills/html-design-reader/scripts/parse_html_design.py "<html-path>" --out "<out-dir>" --force
   ```
3. Read only `INDEX.md` / `CHANGELOG.md` / `REVIEW-ISSUES.md` / needed `screens/*.md`.
4. Map deltas to source; produce an implementation plan **before** editing code.
5. If Shell is denied, request permissions — do not invent the design from memory.

Do not paste multi‑MB HTML into the prompt. Do not execute design JavaScript.
