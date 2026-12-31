#!/usr/bin/env python3
"""Unit tests for build/generate-release-highlights.py."""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from pathlib import Path
from unittest.mock import patch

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
        out = mod.synthesize_highlights("* Improve website design by @u in https://example.com/1", repo="o/r")
        self.assertIn("### Highlights", out)
        self.assertIn("- Improve website design", out)

    def test_fallback_keeps_breaking_changes_after_regular_bullet_limit(self) -> None:
        notes = "### Features\n* New feature\n* Second feature\n### Breaking Changes\n* Migrate old projects\n"
        self.assertEqual(
            mod.fallback_highlights(notes, max_bullets=1),
            "### Breaking changes\n\n- Migrate old projects\n\n### Highlights\n\n- New feature",
        )

    def test_models_diagnoses_non_json_and_malformed_json(self) -> None:
        notes = "* Public improvement by @u in https://github.com/o/r/pull/42"
        for media_type, response_body, diagnostic in [
            ("text/plain", b"OK", "text/plain"),
            ("application/json", b"OK", "invalid JSON"),
            ("application/json", b'{"choices": [{"message": {"content": null}}]}', "nonempty text"),
        ]:
            with self.subTest(diagnostic=diagnostic):
                response = io.BytesIO(response_body)
                response.status = 200
                response.headers = Message()
                response.headers["Content-Type"] = media_type
                error = io.StringIO()
                with patch.object(mod.urllib.request, "urlopen", return_value=response), redirect_stderr(error):
                    out = mod.synthesize_highlights(notes, token="test", repo="o/r", api_url="https://example.test/chat")
                self.assertEqual(out, "### Highlights\n\n- Public improvement")
                self.assertIn("HTTP 200", error.getvalue())
                self.assertIn(diagnostic, error.getvalue())

    def test_models_request_contains_only_public_pull_request_list(self) -> None:
        notes = (
            "* First by @u in https://github.com/o/r/pull/42\n"
            "* Other repo by @u in https://github.com/o/elsewhere/pull/43\n"
            "* Text from the release body\n**Full Changelog**: https://github.com/o/r/compare/a...b"
        )
        response = io.BytesIO(b'{"choices":[{"message":{"content":"### Highlights\\n\\n- First"}}]}')
        response.status = 200
        response.headers = Message()
        response.headers["Content-Type"] = "application/json; charset=utf-8"
        with patch.object(mod.urllib.request, "urlopen", return_value=response) as urlopen:
            self.assertIn(
                "- First", mod.synthesize_highlights(notes, token="test", repo="o/r", api_url="https://example.test/chat")
            )
        payload = json.loads(urlopen.call_args.args[0].data)
        self.assertEqual(payload["messages"][1]["content"], "- First (https://github.com/o/r/pull/42)")

    def test_reviewed_highlights_precede_generation_and_are_not_edited(self) -> None:
        notes = "### Highlights\n\n- Reviewed by the maintainer."
        body = f"Before\n{mod.HIGHLIGHTS_START}\n{notes}\n{mod.HIGHLIGHTS_END}\nAfter\n"
        with patch.object(mod, "fetch_release_body", return_value=body), \
                patch.object(mod, "read_categorized_notes") as generate, \
                patch.object(mod, "update_github_release") as edit, redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mod.main(["--tag", "v1", "--update-release"]), 0)
        self.assertEqual(out.getvalue(), notes + "\n")
        generate.assert_not_called()
        edit.assert_not_called()

    def test_explicit_regeneration_can_replace_reviewed_highlights(self) -> None:
        body = f"{mod.HIGHLIGHTS_START}\nOld text\n{mod.HIGHLIGHTS_END}\n"
        with patch.object(mod, "fetch_release_body", return_value=body), \
                patch.object(mod, "previous_stable_release", return_value="v0.9"), \
                patch.object(mod, "read_categorized_notes", return_value="* New text"), \
                patch.object(mod, "update_github_release") as edit, \
                redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()):
            self.assertEqual(mod.main(["--tag", "v1", "--no-ai", "--regenerate", "--update-release"]), 0)
        self.assertEqual(out.getvalue(), "### Highlights\n\n- New text\n")
        self.assertIn("- New text", edit.call_args.args[-1])

    def test_configured_model_does_not_receive_private_notes(self) -> None:
        env = {"RELEASE_MODELS_URL": "https://example.test/chat", "RELEASE_MODELS_TOKEN": "test"}
        notes = "* Private work by @u in https://github.com/o/r/pull/42"
        with patch.dict(mod.os.environ, env), patch.object(mod, "fetch_release_body", return_value=""), \
                patch.object(mod, "previous_stable_release", return_value=None), \
                patch.object(mod, "read_categorized_notes", return_value=notes), \
                patch.object(mod, "run_gh") as gh, patch.object(mod.urllib.request, "urlopen") as urlopen, \
                redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
            gh.return_value.stdout = "private\n"
            self.assertEqual(mod.main(["--tag", "v1", "--repo", "o/r"]), 0)
        urlopen.assert_not_called()
        self.assertIn("- Private work", out.getvalue())
        self.assertIn("not confirmed public", err.getvalue())

    def test_previous_base_uses_only_stable_published_releases_below_target(self) -> None:
        with patch.object(mod, "run_gh") as gh:
            gh.return_value.stdout = "v0.6.500\nv0.6.385\nv0.6.100\nv0.6.174\nv0.6.384-preview\n"
            self.assertEqual(mod.previous_stable_release("o/r", "v0.6.385"), "v0.6.174")
        args = gh.call_args.args[0]
        self.assertIn("--paginate", args)
        self.assertIn("repos/o/r/releases?per_page=100", args)
        self.assertIn(".draft == false and .prerelease == false and .published_at != null", args[-1])

    def test_generation_reads_full_stable_git_range_and_retains_published_categories(self) -> None:
        body = "### Breaking changes\n* Migrate by @u in https://github.com/o/r/pull/42\n"
        log = "Fix after unpublished tag (#43)\0\0Migrate (#42)\0\0"
        with patch.object(mod.subprocess, "check_output", return_value=log) as git:
            notes = mod.read_categorized_notes("o/r", "v0.6.385", "v0.6.174", body)
        self.assertIn("refs/tags/v0.6.174..refs/tags/v0.6.385", git.call_args.args[0])
        self.assertEqual(
            mod.fallback_highlights(notes),
            "### Breaking changes\n\n- Migrate\n\n### Highlights\n\n- Fix after unpublished tag",
        )

    def test_reviewed_only_does_not_generate_or_edit_even_if_the_block_is_missing(self) -> None:
        args = ["--tag", "v0.6.385", "--reviewed-only"]
        with patch.object(mod, "fetch_release_body") as release, \
                patch.object(mod, "previous_stable_release") as base, \
                patch.object(mod, "read_categorized_notes") as generate, \
                patch.object(mod, "update_github_release") as edit, \
                redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()):
            release.return_value = f"{mod.HIGHLIGHTS_START}\nReviewed notes\n{mod.HIGHLIGHTS_END}"
            self.assertEqual(mod.main(args), 0)
            self.assertEqual(out.getvalue(), "Reviewed notes\n")
            release.return_value = "Release without a reviewed block"
            with self.assertRaises(SystemExit):
                mod.main(args)
        base.assert_not_called()
        generate.assert_not_called()
        edit.assert_not_called()

    def test_publisher_does_not_replace_a_reviewed_block_without_permission(self) -> None:
        body = f"{mod.HIGHLIGHTS_START}\nNewly reviewed text\n{mod.HIGHLIGHTS_END}"
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(mod, "fetch_release_body", return_value=body), \
                patch.object(mod, "read_categorized_notes") as generate, \
                patch.object(mod, "update_github_release") as edit:
            highlights = Path(folder) / "highlights.md"
            highlights.write_text("- Prepared notes\n")
            args = ["--tag", "v0.6.385", "--publish-highlights-file", str(highlights)]
            self.assertEqual(mod.main(args), 0)
            edit.assert_not_called()
            self.assertEqual(mod.main([*args, "--replace-reviewed"]), 0)
            self.assertIn("- Prepared notes", edit.call_args.args[-1])
        generate.assert_not_called()

    def test_generated_model_text_is_sanitized_without_dropping_issue_titles(self) -> None:
        generated = "### Highlights\n\n- Fix #6851: ``{sentinel}` and <img onError={sentinel}>\nexport const bad = {value: 1}"
        with patch.object(mod, "fetch_release_body", return_value=""), \
                patch.object(mod, "previous_stable_release", return_value=None), \
                patch.object(mod, "read_categorized_notes", return_value="* Fix #6851"), \
                patch.object(mod, "synthesize_highlights", return_value=generated), \
                redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()):
            self.assertEqual(mod.main(["--tag", "v0.6.385", "--regenerate"]), 0)
        sanitized = out.getvalue()
        self.assertIn("Fix #6851", sanitized)
        self.assertIn("&#123;sentinel&#125;", sanitized)
        self.assertIn("&lt;img", sanitized)
        self.assertIn("&#101;xport", sanitized)
        self.assertNotIn("{sentinel}", sanitized)


if __name__ == "__main__":
    unittest.main()
