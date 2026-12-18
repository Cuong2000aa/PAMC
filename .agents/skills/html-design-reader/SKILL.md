---
name: html-design-reader
description: >
  Read, parse, and compare large HTML design dumps (embedded DATA JSON / one-line
  JS objects, Base64 assets, Previous/Final) without loading full HTML into the
  LLM context. Use when the user asks to đọc/so sánh HTML design, Figma HTML
  export, Previous vs Final, Old/New, Before/After screens, or when an HTML
  design file is too large for chat. Compatible with Cursor, OpenAI Codex, and PAMC.
version: 1.0.0
license: MIT
metadata:
  openclaw:
    requires:
      bins: ["python3"]
  pamc:
    task_types: [PLAN_ARCH, CODE_EDIT]
    roles: [ARCHITECT, SOFTWARE_ENGINEER, MOBILE_DEV, PRODUCT_ANALYST]
---

# html-design-reader

Parse **large HTML design files** on disk via Python. Agents must **not** paste the whole HTML into context.

## When to activate

- User asks to đọc / phân tích / so sánh HTML design
- File is multi‑MB or has a huge one-line `DATA = {…}`
- Previous/Final, Old/New, Before/After comparison HTML
- Need screen/flow inventory before implementation planning

## Hard rules

1. **Never** read the full HTML into the LLM. Run the parser; then open only `INDEX.md`, `CHANGELOG.md`, `REVIEW-ISSUES.md`, `manifest.json`, and the specific `screens/*.md` needed for the task.
2. Prefer **standard-library Python** (`scripts/parse_html_design.py`).
3. **Do not execute** untrusted JavaScript from the design file.
4. Strip / omit **Base64** (`data:` URLs) from AI-facing outputs; keep SHA256 for integrity.
5. Preserve **source wording** (diff items, meta, checks). Do **not** invent product requirements.
6. If the HTML schema is unsupported, surface the parser error — do not guess.
7. If the terminal/sandbox **denies** running the parser, **ask for permission** and stop. Do not skip design analysis.
8. After parse: map design deltas → current source → **implementation plan** (then wait for approval before code changes when project rules require it).
9. No hardcoding of a single product name or repo layout inside the parser logic.

## Workflow

```text
1. Locate HTML path(s)
2. Run parser (terminal)
3. Verify manifest counts (screens/flows/sides)
4. Read INDEX / CHANGELOG / REVIEW-ISSUES (+ relevant screens only)
5. Map changes to existing source code
6. Write implementation plan before editing code
```

### Command

```bash
python3 "$SKILL_ROOT/scripts/parse_html_design.py" "/path/to/design.html" \
  --out "/path/to/out-dir" \
  --force
```

`SKILL_ROOT` resolution order:

1. `~/.agents/skills/html-design-reader`
2. `$WORKSPACE/.agents/skills/html-design-reader`
3. This skill directory (wherever the agent loaded it from)

Default `--out`: `<html-path>.html-design-reader/`

SHA256 cache: if source hash unchanged and `manifest.json` exists, parser skips rebuild unless `--force`.

### Expected outputs

| File | Purpose |
|------|---------|
| `INDEX.md` | Screen + flow inventory |
| `CHANGELOG.md` | Previous→Final deltas from source |
| `REVIEW-ISSUES.md` | Design QA notes from source |
| `manifest.json` | Machine-readable counts + paths |
| `metadata.json` | Side labels, payload var, counts |
| `flows/*.md` | Per-flow notes |
| `screens/*.md` + `.json` + `.preview.html` | Per-screen extracts (Base64 omitted in preview) |

## Cursor / Codex / PAMC

- **Cursor**: load this `SKILL.md` when design-HTML tasks appear; run parser via Shell.
- **OpenAI Codex**: install under `~/.agents/skills/html-design-reader` (or workspace `.agents/skills/…`); same command.
- **PAMC**: role-pack `data/role-packs/html-design-reader` registers the skill for ARCHITECT / MOBILE_DEV / PLAN tasks; agents follow this workflow when missions attach HTML design packets.

## Completeness checks (after parse)

Confirm from `manifest.json` / printed JSON:

- `counts.screens` > 0 (or explain empty)
- `payload.side_labels` present (e.g. Previous/Final)
- `payload.variable` detected (e.g. `DATA`)
- `INDEX.md` and `CHANGELOG.md` exist

Only claim success after a **real** parser run on the target file.
