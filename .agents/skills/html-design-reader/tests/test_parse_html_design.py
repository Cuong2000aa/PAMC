#!/usr/bin/env python3
"""Unit + integration tests for html-design-reader parser."""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import parse_html_design as P  # noqa: E402


class HtmlDesignReaderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fixture = ROOT / "tests" / "fixtures" / "mini_previous_final.html"
        self.assertTrue(self.fixture.is_file())

    def test_mini_fixture_parse(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "out"
            manifest = P.parse_html_design(self.fixture, out, force=True)
            self.assertEqual(manifest["counts"]["screens"], 1)
            self.assertEqual(manifest["counts"]["flows"], 1)
            self.assertEqual(manifest["payload"]["variable"], "DATA")
            self.assertEqual(manifest["payload"]["side_labels"]["left"], "Previous")
            self.assertEqual(manifest["payload"]["side_labels"]["right"], "Final")
            self.assertTrue((out / "INDEX.md").is_file())
            self.assertTrue((out / "CHANGELOG.md").is_file())
            self.assertTrue((out / "REVIEW-ISSUES.md").is_file())
            self.assertTrue((out / "manifest.json").is_file())
            # Base64 should not appear in screen markdown text extract path as raw dump
            md = next((out / "screens").glob("*.md")).read_text(encoding="utf-8")
            self.assertNotIn("iVBORw0KGgo", md)

    def test_cache_hit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "out"
            m1 = P.parse_html_design(self.fixture, out, force=True)
            m2 = P.parse_html_design(self.fixture, out, force=False)
            self.assertFalse(m1.get("cache_hit"))
            self.assertTrue(m2.get("cache_hit"))

    def test_unsupported_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "bad.html"
            bad.write_text("<html><body>no data</body></html>", encoding="utf-8")
            out = Path(td) / "out"
            with self.assertRaises(P.UnsupportedHtmlDesignError):
                P.parse_html_design(bad, out, force=True)


def run_acfc_onboarding_integration() -> dict:
    """Optional real-file integration (skipped if file missing)."""
    candidates = [
        Path("/Users/it/Documents/Mobile_ACFC/docs/missions/project-chat/ACFC-Onboarding_so-sanh_Previous-vs-Final.html"),
        Path.cwd() / "ACFC-Onboarding_so-sanh_Previous-vs-Final.html",
    ]
    html = next((p for p in candidates if p.is_file()), None)
    if not html:
        return {"skipped": True, "reason": "ACFC onboarding HTML not found"}
    # Prefer writable out under this skill (sandbox may block sibling project dirs)
    out = ROOT / "tests" / "_out_acfc_onboarding"
    if out.exists():
        shutil.rmtree(out)
    manifest = P.parse_html_design(html, out, force=True)
    return {
        "skipped": False,
        "path": str(html),
        "out": str(out),
        "screens": manifest["counts"]["screens"],
        "flows": manifest["counts"]["flows"],
        "sides": manifest["payload"]["side_labels"],
        "variable": manifest["payload"]["variable"],
        "status": manifest["counts"].get("status"),
        "index_exists": (out / "INDEX.md").is_file(),
    }


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(HtmlDesignReaderTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    print("\n=== integration: ACFC Onboarding Previous-vs-Final ===")
    info = run_acfc_onboarding_integration()
    print(json.dumps(info, ensure_ascii=False, indent=2))
    if not info.get("skipped"):
        ok = (
            info.get("screens", 0) >= 1
            and info.get("flows", 0) >= 1
            and info.get("variable") == "DATA"
            and info.get("sides", {}).get("left") == "Previous"
            and info.get("sides", {}).get("right") == "Final"
            and info.get("index_exists")
        )
        if not ok:
            print("INTEGRATION FAILED completeness checks", file=sys.stderr)
            raise SystemExit(1)
        print("INTEGRATION OK")
    if not result.wasSuccessful():
        raise SystemExit(1)
