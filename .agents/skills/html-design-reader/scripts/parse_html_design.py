#!/usr/bin/env python3
"""
html-design-reader — parse large HTML design dumps without loading full base64 into AI context.

Reads HTML that embeds design DATA as JSON / JS object (often one huge line).
Writes INDEX.md, CHANGELOG.md, REVIEW-ISSUES.md, manifest.json, and per-screen artifacts.
Does NOT execute JavaScript.
"""

from __future__ import annotations

import argparse
import hashlib
import html as html_lib
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

DATA_URL_RE = re.compile(r"data:[^\"'\s>]{32,}", re.I)
BASE64_ATTR_RE = re.compile(
    r"(src|href)\s*=\s*([\"'])data:[^\"']+\2", re.I
)
VAR_ASSIGN_RE = re.compile(
    r"""(?P<kw>const|let|var)\s+(?P<name>[A-Za-z_$][\w$]*)\s*=\s*(?P<body>[\{\[])""",
    re.M,
)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
SCRIPT_RE = re.compile(r"<script\b[^>]*>(.*?)</script>", re.I | re.S)
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")

# Preferred design payload names (generic — not project-specific)
PREFERRED_NAMES = (
    "DATA",
    "DESIGN_DATA",
    "DESIGN",
    "FIGMA_DATA",
    "SCREEN_DATA",
    "APP_DATA",
    "payload",
    "PAYLOAD",
)

PAIR_LABELS = (
    ("previous", "final"),
    ("old", "new"),
    ("before", "after"),
    ("a", "b"),
)


class UnsupportedHtmlDesignError(Exception):
    pass


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_text(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8", errors="replace")).hexdigest()


def strip_data_urls(text: str, placeholder: str = "[BASE64_OMITTED]") -> Tuple[str, int]:
    count = 0

    def _sub(m: re.Match) -> str:
        nonlocal count
        count += 1
        prefix = m.group(0).split(",", 1)[0]
        return f"{prefix},{placeholder}"

    out = DATA_URL_RE.sub(_sub, text)
    return out, count


def extract_balanced_jsonish(source: str, start_idx: int) -> str:
    """Extract {...} or [...] from start_idx (must point at { or [). No JS eval."""
    if start_idx >= len(source) or source[start_idx] not in "{[":
        raise UnsupportedHtmlDesignError("Expected '{' or '[' at data payload start")
    opener = source[start_idx]
    closer = "}" if opener == "{" else "]"
    i = start_idx
    depth = 0
    in_str = False
    esc = False
    quote = ""
    while i < len(source):
        ch = source[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
                in_str = False
        else:
            if ch in ("'", '"'):
                in_str = True
                quote = ch
            elif ch == opener:
                depth += 1
            elif ch == closer:
                depth -= 1
                if depth == 0:
                    return source[start_idx : i + 1]
        i += 1
    raise UnsupportedHtmlDesignError("Unterminated JSON/JS object in HTML design payload")


def find_design_payloads(html_text: str) -> List[Dict[str, Any]]:
    """Find candidate const/let/var NAME = {…} / […] assignments in script text."""
    scripts = SCRIPT_RE.findall(html_text)
    search_blob = "\n".join(scripts) if scripts else html_text
    found: List[Dict[str, Any]] = []
    for m in VAR_ASSIGN_RE.finditer(search_blob):
        name = m.group("name")
        body_start = m.start("body")
        try:
            raw = extract_balanced_jsonish(search_blob, body_start)
        except UnsupportedHtmlDesignError:
            continue
        found.append(
            {
                "name": name,
                "raw": raw,
                "offset": m.start(),
                "byte_len": len(raw.encode("utf-8", errors="replace")),
            }
        )
    return found


def score_payload(candidate: Dict[str, Any], parsed: Any) -> int:
    score = candidate["byte_len"] // 1000
    name = candidate["name"]
    if name in PREFERRED_NAMES:
        score += 10_000
    if name.upper() == "DATA":
        score += 5_000
    if isinstance(parsed, dict):
        keys = {str(k).lower() for k in parsed.keys()}
        for hint in ("screens", "flows", "pages", "frames", "views", "steps"):
            if hint in keys:
                score += 2_000
        if "assets" in keys:
            score += 200
    return score


def try_parse_jsonish(raw: str) -> Any:
    cleaned, _ = strip_data_urls(raw, placeholder="omitted")
    # JS often allows trailing commas — light cleanup for trailing commas before } ]
    cleaned = re.sub(r",\s*([}\]])", r"\1", cleaned)
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError as e:
        raise UnsupportedHtmlDesignError(
            f"Design payload is not valid JSON (after Base64 strip): {e}"
        ) from e


def detect_side_labels(html_text: str, data: Dict[str, Any]) -> Tuple[str, str]:
    title = ""
    tm = TITLE_RE.search(html_text)
    if tm:
        title = WS_RE.sub(" ", tm.group(1)).strip()
    lower = (title + " " + html_text[:80_000]).lower()
    for left, right in PAIR_LABELS:
        if left in lower and right in lower:
            return left.capitalize() if left != "a" else "Previous", (
                right.capitalize() if right != "b" else "Final"
            )
    # Compact a/b schema common in comparison dumps
    screens = data.get("screens")
    if isinstance(screens, list) and screens and isinstance(screens[0], dict):
        s0 = screens[0]
        if isinstance(s0.get("a"), dict) and isinstance(s0.get("b"), dict):
            if "previous" in lower or "final" in lower:
                return "Previous", "Final"
            return "A", "B"
    return "Previous", "Final"


def html_to_text(snippet: str, max_chars: int = 4000) -> str:
    if not snippet:
        return ""
    redacted, _ = strip_data_urls(snippet)
    # drop script/style
    redacted = re.sub(r"<script\b[^>]*>.*?</script>", " ", redacted, flags=re.I | re.S)
    redacted = re.sub(r"<style\b[^>]*>.*?</style>", " ", redacted, flags=re.I | re.S)
    text = TAG_RE.sub(" ", redacted)
    text = html_lib.unescape(text)
    text = WS_RE.sub(" ", text).strip()
    if len(text) > max_chars:
        return text[: max_chars - 1] + "…"
    return text


def side_block(side: Any) -> Dict[str, Any]:
    if isinstance(side, dict):
        html = side.get("html") or side.get("markup") or side.get("dom") or ""
        return {
            "height": side.get("h") or side.get("height"),
            "html_sha256": sha256_text(str(html)) if html else None,
            "html_chars": len(str(html)),
            "text": html_to_text(str(html)),
            "raw_keys": sorted(side.keys()),
        }
    if isinstance(side, str):
        return {
            "height": None,
            "html_sha256": sha256_text(side),
            "html_chars": len(side),
            "text": html_to_text(side),
            "raw_keys": ["string"],
        }
    return {"height": None, "html_sha256": None, "html_chars": 0, "text": "", "raw_keys": []}


def normalize_item(it: Any) -> Dict[str, Any]:
    if not isinstance(it, dict):
        return {"raw": str(it)[:500]}
    return {
        "key": it.get("k") or it.get("key") or it.get("label"),
        "previous": it.get("a") or it.get("previous") or it.get("old") or it.get("before"),
        "final": it.get("b") or it.get("final") or it.get("new") or it.get("after"),
        "boxes_previous": it.get("ba") or it.get("boxes_a"),
        "boxes_final": it.get("bb") or it.get("boxes_b"),
    }


def screen_slug(screen: Dict[str, Any], idx: int) -> str:
    sid = str(screen.get("id") or f"S{idx+1}")
    title = str(screen.get("title") or "")
    safe = re.sub(r"[^\w\-]+", "-", f"{sid}-{title}", flags=re.U).strip("-")
    return (safe or f"screen-{idx+1}")[:80]


def classify_changes(screen: Dict[str, Any]) -> List[str]:
    tags = []
    st = str(screen.get("st") or "").lower()
    if st:
        tags.append(st)
    if screen.get("hl"):
        tags.append("highlighted")
    items = screen.get("items") or []
    if isinstance(items, list) and items:
        tags.append(f"diff_items:{len(items)}")
    return tags


def build_outputs(
    html_path: Path,
    html_text: str,
    data: Dict[str, Any],
    payload_name: str,
    file_hash: str,
    out_dir: Path,
    side_left: str,
    side_right: str,
    base64_count: int,
) -> Dict[str, Any]:
    screens = data.get("screens") if isinstance(data.get("screens"), list) else []
    flows = data.get("flows") if isinstance(data.get("flows"), list) else []
    keys = data.get("key") if isinstance(data.get("key"), list) else []
    checks = data.get("check") if isinstance(data.get("check"), list) else []
    counts = data.get("c") if isinstance(data.get("c"), dict) else {}
    assets = data.get("assets") if isinstance(data.get("assets"), dict) else {}

    screens_dir = out_dir / "screens"
    flows_dir = out_dir / "flows"
    screens_dir.mkdir(parents=True, exist_ok=True)
    flows_dir.mkdir(parents=True, exist_ok=True)

    screen_summaries: List[Dict[str, Any]] = []
    for idx, screen in enumerate(screens):
        if not isinstance(screen, dict):
            continue
        slug = screen_slug(screen, idx)
        a = side_block(screen.get("a") or screen.get("previous") or screen.get("old"))
        b = side_block(screen.get("b") or screen.get("final") or screen.get("new"))
        items = [normalize_item(it) for it in (screen.get("items") or []) if True]
        meta = screen.get("meta") or []
        flow_idx = screen.get("f")
        summary = {
            "index": idx,
            "id": screen.get("id"),
            "slug": slug,
            "title": screen.get("title"),
            "tag": screen.get("tag"),
            "status": screen.get("st"),
            "highlight": screen.get("hl"),
            "flow_index": flow_idx,
            "change_tags": classify_changes(screen),
            "items_count": len(items),
            "meta_count": len(meta) if isinstance(meta, list) else 0,
            "sides": {side_left: a, side_right: b},
        }
        screen_summaries.append(summary)

        md_path = screens_dir / f"{slug}.md"
        json_path = screens_dir / f"{slug}.json"
        # Lightweight HTML preview without base64 payloads
        prev_html, _ = strip_data_urls(str((screen.get("a") or {}).get("html") or ""))
        final_html, _ = strip_data_urls(str((screen.get("b") or {}).get("html") or ""))
        preview_path = screens_dir / f"{slug}.preview.html"
        preview_path.write_text(
            "<!doctype html><meta charset=utf-8>"
            f"<h1>{html_lib.escape(str(screen.get('title') or slug))}</h1>"
            f"<h2>{html_lib.escape(side_left)}</h2>{prev_html}"
            f"<h2>{html_lib.escape(side_right)}</h2>{final_html}",
            encoding="utf-8",
        )

        md_lines = [
            f"# {screen.get('title') or slug}",
            "",
            f"- id: `{screen.get('id')}`",
            f"- flow_index: `{flow_idx}`",
            f"- status: `{screen.get('st')}`",
            f"- tag: `{screen.get('tag')}`",
            f"- highlight: {screen.get('hl') or '—'}",
            "",
            f"## {side_left} (text extract)",
            a["text"] or "_(empty)_",
            "",
            f"## {side_right} (text extract)",
            b["text"] or "_(empty)_",
            "",
            "## Diff items (source)",
        ]
        for it in items:
            md_lines.append(
                f"- **{it.get('key')}**: {side_left}=`{it.get('previous')}` → {side_right}=`{it.get('final')}`"
            )
        if not items:
            md_lines.append("- _(none)_")
        md_lines.extend(["", "## Meta / navigation (source)"])
        if isinstance(meta, list) and meta:
            for mrow in meta:
                if isinstance(mrow, dict):
                    md_lines.append(
                        f"- **{mrow.get('k') or mrow.get('key')}**: "
                        f"{side_left}=`{mrow.get('a')}` → {side_right}=`{mrow.get('b')}`"
                    )
                else:
                    md_lines.append(f"- `{mrow}`")
        else:
            md_lines.append("- _(none)_")
        md_lines.extend(
            [
                "",
                "## Integrity",
                f"- {side_left} html sha256: `{a.get('html_sha256')}` ({a.get('html_chars')} chars)",
                f"- {side_right} html sha256: `{b.get('html_sha256')}` ({b.get('html_chars')} chars)",
                f"- preview: `{preview_path.name}` (Base64 omitted)",
                "",
                "> Source fidelity: fields above are extracted from design DATA; no invented requirements.",
            ]
        )
        md_path.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
        json_path.write_text(
            json.dumps(
                {
                    "screen": {
                        "id": screen.get("id"),
                        "title": screen.get("title"),
                        "tag": screen.get("tag"),
                        "st": screen.get("st"),
                        "hl": screen.get("hl"),
                        "f": flow_idx,
                        "items": items,
                        "meta": meta,
                        "mock": screen.get("mock"),
                    },
                    "sides": {side_left: a, side_right: b},
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    # Flows
    flow_summaries = []
    for fi, flow in enumerate(flows):
        if not isinstance(flow, dict):
            continue
        fs = {
            "index": fi,
            "title": flow.get("t") or flow.get("title") or f"Flow {fi}",
            "same": flow.get("same"),
            "previous": flow.get("a") or flow.get("previous"),
            "final": flow.get("b") or flow.get("final"),
            "extras": flow.get("ex") or flow.get("extra") or [],
        }
        flow_summaries.append(fs)
        fp = flows_dir / f"flow-{fi:02d}.md"
        fp.write_text(
            "\n".join(
                [
                    f"# {fs['title']}",
                    "",
                    f"- same: `{fs['same']}`",
                    f"- {side_left}: {fs['previous']}",
                    f"- {side_right}: {fs['final']}",
                    "",
                    "## Extras (source)",
                    "```json",
                    json.dumps(fs["extras"], ensure_ascii=False, indent=2),
                    "```",
                ]
            )
            + "\n",
            encoding="utf-8",
        )

    st_counts = Counter(str(s.get("status")) for s in screen_summaries)
    title = ""
    tm = TITLE_RE.search(html_text)
    if tm:
        title = WS_RE.sub(" ", tm.group(1)).strip()

    manifest = {
        "generator": "html-design-reader",
        "version": "1.0.0",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": {
            "path": str(html_path.resolve()),
            "sha256": file_hash,
            "bytes": html_path.stat().st_size,
            "title": title,
        },
        "payload": {
            "variable": payload_name,
            "side_labels": {"left": side_left, "right": side_right},
            "top_keys": sorted(data.keys()),
            "base64_payloads_omitted": base64_count,
        },
        "counts": {
            "screens": len(screen_summaries),
            "flows": len(flow_summaries),
            "key_changes": len(keys),
            "review_checks": len(checks),
            "assets": len(assets),
            "status": dict(st_counts),
            "design_c": counts,
        },
        "screens": [
            {
                "id": s["id"],
                "slug": s["slug"],
                "title": s["title"],
                "status": s["status"],
                "flow_index": s["flow_index"],
                "md": f"screens/{s['slug']}.md",
                "json": f"screens/{s['slug']}.json",
            }
            for s in screen_summaries
        ],
        "flows": [
            {"index": f["index"], "title": f["title"], "same": f["same"], "md": f"flows/flow-{f['index']:02d}.md"}
            for f in flow_summaries
        ],
    }

    # INDEX
    index_lines = [
        f"# Design Index — {title or html_path.name}",
        "",
        f"- Source: `{html_path}`",
        f"- SHA256: `{file_hash}`",
        f"- Payload variable: `{payload_name}`",
        f"- Sides: **{side_left}** vs **{side_right}**",
        f"- Screens: **{len(screen_summaries)}**",
        f"- Flows: **{len(flow_summaries)}**",
        f"- Base64 omitted from AI-facing text: **{base64_count}**",
        "",
        "## Status counts",
        "```json",
        json.dumps(dict(st_counts), ensure_ascii=False, indent=2),
        "```",
        "",
        "## Flows",
    ]
    for f in flow_summaries:
        index_lines.append(
            f"- [{f['title']}](flows/flow-{f['index']:02d}.md) — same=`{f['same']}`"
        )
    index_lines.extend(["", "## Screens"])
    for s in screen_summaries:
        index_lines.append(
            f"- [`{s['id']}` {s['title']}](screens/{s['slug']}.md) — st=`{s['status']}` flow=`{s['flow_index']}`"
        )
    (out_dir / "INDEX.md").write_text("\n".join(index_lines) + "\n", encoding="utf-8")

    # CHANGELOG from key[] + per-screen highlights/items
    clog = [
        f"# Changelog — {side_left} → {side_right}",
        "",
        "## Key design deltas (from DATA.key)",
    ]
    if keys:
        for row in keys:
            if isinstance(row, list) and len(row) >= 4:
                clog.append(
                    f"- **[{row[0]}]** {row[1]}: {side_left}=`{row[2]}` → {side_right}=`{row[3]}`"
                    + (f" screens={row[4]}" if len(row) > 4 else "")
                )
            else:
                clog.append(f"- `{json.dumps(row, ensure_ascii=False)[:300]}`")
    else:
        clog.append("- _(no DATA.key array)_")
    clog.extend(["", "## Per-screen highlights"])
    for s in screen_summaries:
        if s.get("highlight") or s.get("items_count"):
            clog.append(
                f"- `{s['id']}` {s['title']}: {s.get('highlight') or '—'} "
                f"(items={s.get('items_count')}, st={s.get('status')})"
            )
    (out_dir / "CHANGELOG.md").write_text("\n".join(clog) + "\n", encoding="utf-8")

    # REVIEW-ISSUES from check[]
    rev = ["# Review issues (from DATA.check)", ""]
    if checks:
        for row in checks:
            if isinstance(row, list) and len(row) >= 2:
                rev.append(f"- **{row[0]}**: {row[1]}")
            else:
                rev.append(f"- `{json.dumps(row, ensure_ascii=False)[:400]}`")
    else:
        rev.append("- _(no DATA.check array)_")
    (out_dir / "REVIEW-ISSUES.md").write_text("\n".join(rev) + "\n", encoding="utf-8")

    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "flows.json").write_text(
        json.dumps(flow_summaries, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "metadata.json").write_text(
        json.dumps(
            {
                "title": title,
                "side_left": side_left,
                "side_right": side_right,
                "payload_variable": payload_name,
                "top_keys": sorted(data.keys()),
                "counts": manifest["counts"],
                "assets_keys": sorted(assets.keys()),
                "design_c": counts,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    return manifest


def parse_html_design(html_path: Path, out_dir: Path, force: bool = False) -> Dict[str, Any]:
    if not html_path.is_file():
        raise FileNotFoundError(html_path)
    file_hash = sha256_file(html_path)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_path = out_dir / ".cache.json"
    if cache_path.exists() and not force:
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if cached.get("sha256") == file_hash and (out_dir / "manifest.json").exists():
                manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
                manifest["cache_hit"] = True
                return manifest
        except Exception:
            pass

    # Stream-friendly read: file may be multi-MB but still fits memory; we strip base64 early.
    html_text = html_path.read_text(encoding="utf-8", errors="replace")
    html_stripped, css_b64 = strip_data_urls(html_text)

    candidates = find_design_payloads(html_text)
    if not candidates:
        raise UnsupportedHtmlDesignError(
            "No supported design payload found (expected const/let/var NAME = {…} JSON in <script>). "
            "Unsupported HTML design format for html-design-reader."
        )

    scored: List[Tuple[int, Dict[str, Any], Any]] = []
    errors: List[str] = []
    for cand in candidates:
        try:
            parsed = try_parse_jsonish(cand["raw"])
            scored.append((score_payload(cand, parsed), cand, parsed))
        except UnsupportedHtmlDesignError as e:
            errors.append(f"{cand['name']}: {e}")

    if not scored:
        raise UnsupportedHtmlDesignError(
            "Found variable assignment(s) but none parsed as JSON design data. "
            + "; ".join(errors[:5])
        )

    scored.sort(key=lambda x: x[0], reverse=True)
    best_score, best_cand, best_data = scored[0]
    if not isinstance(best_data, dict):
        raise UnsupportedHtmlDesignError(
            f"Top payload `{best_cand['name']}` is {type(best_data).__name__}, expected object"
        )
    if not any(k in best_data for k in ("screens", "flows", "pages", "frames", "views")):
        # still allow if large object with nested screens
        blob = json.dumps(best_data, ensure_ascii=False)
        if '"screens"' not in blob and '"flows"' not in blob:
            raise UnsupportedHtmlDesignError(
                f"Payload `{best_cand['name']}` lacks screens/flows/pages — unsupported design schema"
            )

    # Count base64 inside chosen payload
    _, payload_b64 = strip_data_urls(best_cand["raw"])
    side_left, side_right = detect_side_labels(html_text, best_data)
    manifest = build_outputs(
        html_path=html_path,
        html_text=html_text,
        data=best_data,
        payload_name=best_cand["name"],
        file_hash=file_hash,
        out_dir=out_dir,
        side_left=side_left,
        side_right=side_right,
        base64_count=css_b64 + payload_b64,
    )
    cache_path.write_text(
        json.dumps({"sha256": file_hash, "generated_at": manifest["generated_at"]}, indent=2)
        + "\n",
        encoding="utf-8",
    )
    manifest["cache_hit"] = False
    manifest["score"] = best_score
    return manifest


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Parse large HTML design dumps for agent skills")
    ap.add_argument("html", type=Path, help="Path to HTML design file")
    ap.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Output directory (default: <html>.html-design-reader/)",
    )
    ap.add_argument("--force", action="store_true", help="Ignore SHA256 cache")
    args = ap.parse_args(argv)
    out = args.out or Path(str(args.html) + ".html-design-reader")
    try:
        manifest = parse_html_design(args.html, out, force=args.force)
    except UnsupportedHtmlDesignError as e:
        print(f"ERROR unsupported_format: {e}", file=sys.stderr)
        return 2
    except Exception as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "out": str(out),
                "cache_hit": manifest.get("cache_hit"),
                "screens": manifest["counts"]["screens"],
                "flows": manifest["counts"]["flows"],
                "side_labels": manifest["payload"]["side_labels"],
                "payload_variable": manifest["payload"]["variable"],
                "sha256": manifest["source"]["sha256"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
