#!/usr/bin/env python3
"""Unit tests for build/generate-release-highlights.py."""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location(
    "generate_release_highlights",
    REPO / "build" / "generate-release-highlights.py",
)
assert SPEC is not None and SPEC.loader is not None
mod = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = mod
SPEC.loader.exec_module(mod)


class GenerateReleaseHighlightsTests(unittest.TestCase):
    def test_fallback_highlights_strips_author_attribution_and_caps_count(self) -> None:
        raw = "\n".join([
            "## What's Changed",
            "### Language & Compiler",
            "* Add C# 15 union type import by @DavidObando in https://github.com/DavidObando/gsharp/pull/6366",
            "* Support caller-info attributes by @DavidObando in https://github.com/DavidObando/gsharp/pull/6478",
            "* Support caller-info attributes by @DavidObando in https://github.com/DavidObando/gsharp/pull/6478",
        ])
        out = mod.fallback_highlights(raw, max_bullets=5)
        self.assertTrue(out.startswith("### Highlights\n\n"))
        self.assertIn("- Add C# 15 union type import", out)
        self.assertIn("- Support caller-info attributes", out)
        self.assertNotIn("https://github.com/", out)
        self.assertEqual(out.count("Support caller-info attributes"), 1)

    def test_merge_release_body_prepends_and_replaces_idempotently(self) -> None:
        original = "## What's Changed\n* Fix bug\n\n<!-- publish-notes -->\nverified\n<!-- /publish-notes -->\n"
        first = mod.merge_release_body(original, "### Highlights\n\n- First summary.")
        self.assertIn("<!-- editorial-highlights -->", first)
        self.assertIn("- First summary.", first)
        self.assertIn("## What's Changed", first)
        self.assertIn("<!-- publish-notes -->", first)

        second = mod.merge_release_body(first, "### Highlights\n\n- Updated summary.")
        self.assertEqual(second.count("<!-- editorial-highlights -->"), 1)
        self.assertNotIn("First summary.", second)
        self.assertIn("- Updated summary.", second)
        self.assertIn("<!-- publish-notes -->", second)

    def test_synthesize_without_token_uses_fallback(self) -> None:
        out = mod.synthesize_highlights("v0.6.85", "* Improve website design by @u in https://example.com/1", token=None)
        self.assertIn("### Highlights", out)
        self.assertIn("- Improve website design", out)


if __name__ == "__main__":
    unittest.main()
