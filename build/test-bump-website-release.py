#!/usr/bin/env python3
"""Unit tests for build/bump-website-release.py (ADR-0154)."""

from __future__ import annotations

import importlib.util
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location(
    "bump_website_release",
    REPO / "build" / "bump-website-release.py",
)
assert SPEC is not None and SPEC.loader is not None
bumper = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = bumper
SPEC.loader.exec_module(bumper)


class BumpWebsiteReleaseTests(unittest.TestCase):
    def _make_mini_repo(self, tmp: Path) -> Path:
        for rel in (
            "website/src/data",
            "website/static/downloads",
            "website/docs/getting-started",
            "website/docs/tutorials",
            "website/docs/tooling",
            "website/versioned_docs/version-0.5/getting-started",
            "website/versioned_docs/version-0.5/tutorials",
            "website/versioned_docs/version-0.5/tooling",
            "website/versioned_sidebars",
            "samples/Trail",
            "samples/ConcurrencyPatterns/gsharp",
            "docs",
            ".devcontainer",
            "build",
        ):
            (tmp / rel).mkdir(parents=True, exist_ok=True)

        (tmp / "website/src/data/release.json").write_text(json.dumps({
            "version": "0.5.767",
            "docsVersion": "0.5",
            "tag": "v0.5.767",
            "sourceCommit": "30dcc01a948ce5f876e73f715461a6896bc950d3",
            "publishedAt": "2026-11-21T20:36:46Z",
            "sdk": ".NET 10 SDK",
        }, indent=2) + "\n")
        (tmp / "website/versions.json").write_text('["0.5", "0.4"]\n')
        (tmp / "website/static/llms.txt").write_text(
            "- Published SDK & templates: `Gsharp.NET.Sdk/0.5.767` / `Gsharp.Templates::0.5.767` (.NET 10 SDK)\n"
            "dotnet new install Gsharp.Templates::0.5.767\n"
        )
        (tmp / "website/static/downloads/trail-0.5.767.zip").write_bytes(b"PK-trail")
        (tmp / "website/static/downloads/concurrency-patterns-0.5.767.zip").write_bytes(b"PK-conc")
        (tmp / "website/src/data/historical-download-hashes.json").write_text("{}\n")
        for root in ("website/docs", "website/versioned_docs/version-0.5"):
            (tmp / root / "getting-started/install.md").write_text(
                "published **0.5.767**\nGsharp.Templates::0.5.767\nGsharp.NET.Sdk/0.5.767\n"
            )
            (tmp / root / "tutorials/trail.md").write_text(
                "G# SDK 0.5.767\nTrail for SDK 0.5.767\n/downloads/trail-0.5.767.zip\n"
            )
            (tmp / root / "tooling/sdk-projects.md").write_text('"Gsharp.NET.Sdk": "0.5.767"\n')
            (tmp / root / "design-decisions.md").write_text(
                "# Design decisions (ADRs)\n\n"
                "Records live in [`docs/adr/`](https://github.com/DavidObando/gsharp/tree/main/docs/adr).\n\n"
                "| ADR | Status | Title | Summary |\n"
                "| --- | --- | --- | --- |\n"
                "| [0001](https://github.com/DavidObando/gsharp/blob/main/docs/adr/0001-null-model.md) | Accepted | Null model | Explicit nullable types. |\n"
            )
            (tmp / root / "release-notes.md").write_text(
                "# Release notes\n\n"
                "The published **0.5** documentation snapshot and all current installation/download examples target **0.5.767**.\n\n"
                "## Unreleased\n\nTracked on GitHub.\n\n"
                "## 0.5.767 (November 21, 2026)\n\n"
                "This snapshot is grounded in [`v0.5.767`](https://github.com/DavidObando/gsharp/releases/tag/v0.5.767), commit `30dcc01a948ce5f876e73f715461a6896bc950d3`.\n"
            )
        (tmp / "samples/Trail/Trail.gsproj").write_text('<Project Sdk="Gsharp.NET.Sdk/0.5.767" />\n')
        (tmp / "samples/ConcurrencyPatterns/gsharp/Patterns.gsproj").write_text('<Project Sdk="Gsharp.NET.Sdk/0.5.767" />\n')
        (tmp / "samples/ConcurrencyPatterns/README.md").write_text("`Gsharp.NET.Sdk/0.5.767`\n")
        (tmp / "docs/sdk-usage.md").write_text('"Gsharp.NET.Sdk": "0.5.767"\n')
        (tmp / "docs/docs-authoring.md").write_text("The 0.5 snapshot is based on `v0.5.767` (`30dcc01`).\n")
        (tmp / "website/README.md").write_text("refreshed from `v0.5.767`\n")
        (tmp / ".devcontainer/devcontainer.json").write_text('{"postCreateCommand": "dotnet new install Gsharp.Templates::0.5.767"}\n')
        return tmp

    def test_patch_bump_updates_refs_archives_downloads_and_upserts_notes(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            orig_export = bumper.export_sidebars_json
            bumper.export_sidebars_json = lambda _r, _src, out: out.write_text('{"learnSidebar": []}\n')
            try:
                result = bumper.bump_website_release(
                    root,
                    tag="v0.5.812",
                    commit="1111111111111111111111111111111111111111",
                    published_at="2026-11-27T00:11:17Z",
                    highlights_md="### Highlights\n\n- Faster builds.",
                    skip_exec=True,
                    from_working_tree=True,
                )
            finally:
                bumper.export_sidebars_json = orig_export
            self.assertTrue(result["changed"])
            self.assertTrue(result["refreshedSnapshot"])
            self.assertEqual(result["version"], "0.5.812")
            self.assertEqual(sorted(result["archivedDownloads"]), ["concurrency-patterns-0.5.767.zip", "trail-0.5.767.zip"])
            hashes = json.loads((root / "website/src/data/historical-download-hashes.json").read_text())
            self.assertEqual(hashes["trail-0.5.767.zip"], bumper.sha256_file(root / "website/static/downloads/trail-0.5.767.zip"))
            self.assertIn("Gsharp.NET.Sdk/0.5.812", (root / "samples/Trail/Trail.gsproj").read_text())
            self.assertIn("Gsharp.Templates::0.5.812", (root / ".devcontainer/devcontainer.json").read_text())
            self.assertEqual(
                (root / "website/static/llms.txt").read_text(),
                "- Published SDK & templates: `Gsharp.NET.Sdk/0.5.812` / `Gsharp.Templates::0.5.812` (.NET 10 SDK)\n"
                "dotnet new install Gsharp.Templates::0.5.812\n",
            )
            self.assertIn("snapshot is based on `v0.5.812`", (root / "docs/docs-authoring.md").read_text())
            self.assertIn("refreshed from `v0.5.812`", (root / "website/README.md").read_text())

            docs_notes = (root / "website/docs/release-notes.md").read_text()
            self.assertIn("## 0.5.812 (November 27, 2026)", docs_notes)
            self.assertIn("- Faster builds.", docs_notes)
            self.assertIn("## 0.5.767 (November 21, 2026)", docs_notes)
            self.assertIn("## Unreleased", docs_notes)

            snap_notes = (root / "website/versioned_docs/version-0.5/release-notes.md").read_text()
            self.assertIn("## 0.5.812 (November 27, 2026)", snap_notes)
            self.assertIn("## 0.5.767 (November 21, 2026)", snap_notes)
            self.assertNotIn("## Unreleased", snap_notes)

            snap_adrs = (root / "website/versioned_docs/version-0.5/design-decisions.md").read_text()
            self.assertIn("https://github.com/DavidObando/gsharp/tree/v0.5.812/docs/adr", snap_adrs)
            self.assertIn("https://github.com/DavidObando/gsharp/blob/v0.5.812/docs/adr/0001-null-model.md", snap_adrs)
            self.assertNotIn("/main/docs/adr", snap_adrs)
            docs_adrs = (root / "website/docs/design-decisions.md").read_text()
            self.assertIn("https://github.com/DavidObando/gsharp/blob/main/docs/adr/0001-null-model.md", docs_adrs)

    def test_minor_bump_cuts_new_snapshot_from_git_tag_and_prepends_versions_json(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            # Create a real git repo with a tagged docs tree distinct from later main edits.
            (root / "website/sidebars.ts").write_text("export default { learnSidebar: ['intro'] };\n")
            (root / "website/docs/tag-only.md").write_text("# From tag v0.6.85\n")
            import subprocess
            for cmd in (
                ["git", "init", "-q"],
                ["git", "config", "user.email", "test@example.com"],
                ["git", "config", "user.name", "Test"],
                ["git", "add", "."],
                ["git", "commit", "-qm", "tag commit"],
                ["git", "tag", "v0.6.85"],
            ):
                subprocess.run(cmd, cwd=root, check=True)
            # Add an unreleased file on main after tagging; the 0.6 snapshot must NOT include it.
            (root / "website/docs/unreleased-only.md").write_text("# Next only\n")

            orig_export = bumper.export_sidebars_json
            bumper.export_sidebars_json = lambda _r, _src, out: out.write_text('{"learnSidebar": ["intro"]}\n')
            try:
                result = bumper.bump_website_release(
                    root,
                    tag="v0.6.85",
                    commit="2222222222222222222222222222222222222222",
                    published_at="2026-12-10T00:48:23Z",
                    highlights_md="### Highlights\n\n- .NET 11 support.",
                    skip_exec=True,
                )
            finally:
                bumper.export_sidebars_json = orig_export

            self.assertTrue(result["refreshedSnapshot"])
            self.assertEqual(json.loads((root / "website/versions.json").read_text())[0], "0.6")
            self.assertTrue((root / "website/versioned_docs/version-0.6/tag-only.md").is_file())
            self.assertFalse((root / "website/versioned_docs/version-0.6/unreleased-only.md").exists())
            self.assertTrue((root / "website/versioned_sidebars/version-0.6-sidebars.json").is_file())
            self.assertIn("published **0.6.85**", (root / "website/versioned_docs/version-0.6/getting-started/install.md").read_text())
            snap_adrs = (root / "website/versioned_docs/version-0.6/design-decisions.md").read_text()
            self.assertIn("https://github.com/DavidObando/gsharp/tree/v0.6.85/docs/adr", snap_adrs)
            self.assertIn("https://github.com/DavidObando/gsharp/blob/v0.6.85/docs/adr/0001-null-model.md", snap_adrs)
            self.assertNotIn("/main/docs/adr", snap_adrs)
            # Prior 0.5 snapshot remains untouched at 0.5.767.
            self.assertIn("published **0.5.767**", (root / "website/versioned_docs/version-0.5/getting-started/install.md").read_text())

    def test_downgrade_is_rejected_without_explicit_opt_in(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            with self.assertRaises(ValueError):
                bumper.bump_website_release(
                    root,
                    tag="v0.5.212",
                    commit="3333333333333333333333333333333333333333",
                    published_at="2026-10-01T00:00:00Z",
                    skip_exec=True,
                    from_working_tree=True,
                )
            self.assertEqual(bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.5.212"]), 1)
            self.assertEqual(bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.5.767"]), 1)
            self.assertEqual(bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.6.85"]), 0)

    def test_check_upgrade_against_pending_rolling_pr_ref_blocks_older_release(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            import subprocess
            for cmd in (
                ["git", "init", "-q"],
                ["git", "config", "user.email", "test@example.com"],
                ["git", "config", "user.name", "Test"],
                ["git", "add", "."],
                ["git", "commit", "-qm", "main at 0.5.767"],
                ["git", "checkout", "-qb", "chore/website-release"],
            ):
                subprocess.run(cmd, cwd=root, check=True)
            (root / "website/src/data/release.json").write_text(json.dumps({
                "version": "0.6.86",
                "docsVersion": "0.6",
                "tag": "v0.6.86",
                "sourceCommit": "5555555555555555555555555555555555555555",
                "publishedAt": "2026-12-11T00:00:00Z",
                "sdk": ".NET 10 SDK",
            }, indent=2) + "\n")
            for cmd in (
                ["git", "add", "website/src/data/release.json"],
                ["git", "commit", "-qm", "pending PR for 0.6.86"],
                ["git", "checkout", "-q", "-"],
            ):
                subprocess.run(cmd, cwd=root, check=True)
            # main is at 0.5.767, rolling PR is at 0.6.86: 0.6.85 and 0.6.86 must skip, 0.6.87 must pass.
            self.assertEqual(
                bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.6.85", "--against-ref", "chore/website-release"]),
                1,
            )
            self.assertEqual(
                bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.6.86", "--against-ref", "chore/website-release"]),
                1,
            )
            self.assertEqual(
                bumper.main(["--check-upgrade", "--root", str(root), "--tag", "v0.6.87", "--against-ref", "chore/website-release"]),
                0,
            )
            self.assertEqual(
                bumper.main([
                    "--check-upgrade", "--refresh-highlights", "--root", str(root),
                    "--tag", "v0.5.767", "--against-ref", "chore/website-release",
                ]),
                1,
            )

    def test_refresh_highlights_changes_only_notes_for_exact_current_tag(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            notes = root / "highlights.md"
            notes.write_text("### Highlights\n\n- Revised highlights.\n")
            args = ["--refresh-highlights", "--root", str(root)]
            tag_args = ["--tag", "v0.5.767"]
            self.assertEqual(bumper.main(["--check-upgrade", *args, *tag_args]), 0)
            for other_tag in ("v0.5.766", "v0.5.768", "0.5.767"):
                with self.subTest(tag=other_tag):
                    self.assertEqual(bumper.main(["--check-upgrade", *args, "--tag", other_tag]), 1)

            before = {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}
            self.assertEqual(
                bumper.main([*args, "--tag", "v0.5.766", "--highlights-file", str(notes)]), 1,
            )
            self.assertEqual({p: (root / p).read_bytes() for p in before}, before)
            self.assertEqual(bumper.main([*args, *tag_args, "--highlights-file", str(notes)]), 0)
            changed = {p for p, data in before.items() if (root / p).read_bytes() != data}
            self.assertEqual(changed, {
                Path("website/docs/release-notes.md"),
                Path("website/versioned_docs/version-0.5/release-notes.md"),
            })
            for path in changed:
                self.assertIn("- Revised highlights.", (root / path).read_text())
                self.assertIn("Tracked on GitHub.", (root / path).read_text())

    def test_sanitize_mdx_markdown_escapes_bare_braces_and_angles_but_preserves_code(self) -> None:
        raw = (
            "- Support List<T> and Type{ expr } in `List<T>` and `Type{ a }` (<https://example.com>)\n"
            "```gsharp\nlet x = List<int>{ 1 }\n```\n"
        )
        out = bumper.sanitize_mdx_markdown(raw)
        self.assertIn(
            "Support List&lt;T> and Type&#123; expr &#125; in `List<T>` and `Type{ a }` (&lt;https://example.com>)",
            out,
        )
        self.assertNotIn("<https://example.com>", out)
        self.assertIn("let x = List<int>{ 1 }", out)

    def test_sanitize_respects_code_span_run_lengths(self) -> None:
        payload = "{sentinel}<img onError={sentinel}>"
        escaped = "&#123;sentinel&#125;&lt;img onError=&#123;sentinel&#125;>"
        for start in range(1, 7):
            for end in range(1, 7):
                with self.subTest(start=start, end=end):
                    raw = "prefix " + "`" * start + payload + "`" * end
                    clean = bumper.sanitize_mdx_markdown(raw)
                    self.assertIn(payload if start == end else escaped, clean)
                    self.assertEqual(bumper.sanitize_mdx_markdown(clean), clean)

    def test_sanitize_tracks_the_fence_character_and_minimum_closing_length(self) -> None:
        for char, mixed in (("`", "~"), ("~", "`")):
            for size in range(3, 7):
                with self.subTest(char=char, size=size):
                    opener = char * size
                    raw = "\n".join((
                        opener, mixed * (size + 1), char * (size - 1), "{inside}<inside>",
                        "  " + char * (size + 1), "{outside}<outside>",
                    ))
                    clean = bumper.sanitize_mdx_markdown(raw)
                    self.assertIn("\n{inside}<inside>\n", clean)
                    self.assertIn("&#123;outside&#125;&lt;outside>", clean)
                    self.assertEqual(bumper.sanitize_mdx_markdown(clean), clean)

    def test_sanitize_escapes_esm_and_cannot_extend_unterminated_code(self) -> None:
        raw = "import Help from './untrusted.js'\n> export const example = {value: 1}\n```\n{code}"
        clean = bumper.sanitize_mdx_markdown(raw)
        self.assertIn("&#105;mport Help", clean)
        self.assertIn("> &#101;xport const example = &#123;value: 1&#125;", clean)
        self.assertTrue(clean.endswith("\n```\n{code}\n```"), clean)
        self.assertEqual(bumper.sanitize_mdx_markdown(clean), clean)

    def test_sanitize_preserves_code_after_links_in_the_known_issue_bullet(self) -> None:
        bullet = (
            "- Builds can take longer than with 0.6.174, because the source generator step analyzes the code a second "
            "time ([#7180](https://github.com/DavidObando/gsharp/issues/7180)). If your project does not use source "
            "generators, set `GsharpRunSourceGenerators` to `false`."
        )
        self.assertEqual(bumper.sanitize_mdx_markdown(bullet), bullet)
        line = '[example](https://example.test/a_(b) "A title (") then `Type{T}`'
        self.assertEqual(bumper.sanitize_mdx_markdown(line), line)

    def test_sanitize_table_spans_and_indented_fence_closers(self) -> None:
        row = "| Key | `List<T>{ value }` |"
        self.assertEqual(bumper.sanitize_mdx_markdown(row), "| Key | `List&lt;T>&#123; value &#125;` |")
        for indent in ("    ", "\t", " \t "):
            with self.subTest(indent=indent):
                raw = f"```gsharp\n{{code}}\n{indent}````\n{{prose}}<markup>"
                self.assertEqual(bumper.sanitize_mdx_markdown(raw), "```gsharp\n{code}\n````\n&#123;prose&#125;&lt;markup>")

    def test_sanitize_makes_unsafe_links_plain_text(self) -> None:
        for dest in ("javascript:example", "<JaVaScRiPt:example>", "java&#x73;cript&#58;example", "data:text/plain,x"):
            with self.subTest(dest=dest):
                raw = f"[bad]({dest}) and `code`"
                clean = bumper.sanitize_mdx_markdown(raw)
                self.assertIn("[bad]&#40;", clean)
                self.assertTrue(clean.endswith(" and `code`"), clean)
                self.assertEqual(bumper.sanitize_mdx_markdown(clean), clean)
        self.assertIn("[bad]&#58;", bumper.sanitize_mdx_markdown("[bad]:\n  javascript:example"))
        raw = "[good](https://example.test/data:sample) and `code`"
        self.assertEqual(bumper.sanitize_mdx_markdown(raw), raw)

    def test_stage_new_release_artifacts_tracks_untracked_zips(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            import subprocess
            for cmd in (
                ["git", "init", "-q"],
                ["git", "config", "user.email", "test@example.com"],
                ["git", "config", "user.name", "Test"],
                ["git", "add", "."],
                ["git", "commit", "-qm", "init"],
            ):
                subprocess.run(cmd, cwd=root, check=True)
            (root / "website/static/downloads/trail-0.5.812.zip").write_bytes(b"PK-new")
            (root / "website/static/downloads/concurrency-patterns-0.5.812.zip").write_bytes(b"PK-new2")
            bumper.stage_new_release_artifacts(root, "0.5.812", "0.5")
            listed = subprocess.run(
                ["git", "ls-files"], cwd=root, check=True, capture_output=True, text=True
            ).stdout.splitlines()
            self.assertIn("website/static/downloads/trail-0.5.812.zip", listed)
            self.assertIn("website/static/downloads/concurrency-patterns-0.5.812.zip", listed)

    def test_back_to_back_tag_with_older_baseline_updates_stale_snapshot_pins(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            import subprocess
            # Commit tag v0.5.812 while website/docs still has pre-A pins (0.5.212).
            (root / "website/sidebars.ts").write_text("export default { learnSidebar: ['intro'] };\n")
            (root / "website/src/data/release.json").write_text(json.dumps({
                "version": "0.5.212",
                "docsVersion": "0.5",
                "tag": "v0.5.212",
                "sourceCommit": "0000000000000000000000000000000000000000",
                "publishedAt": "2026-10-01T00:00:00Z",
                "sdk": ".NET 10 SDK",
            }, indent=2) + "\n")
            (root / "website/docs/getting-started/install.md").write_text(
                "published **0.5.212**\nGsharp.Templates::0.5.212\nGsharp.NET.Sdk/0.5.212\n"
            )
            (root / "website/docs/tutorials/trail.md").write_text(
                "G# SDK 0.5.212\nTrail for SDK 0.5.212\n/downloads/trail-0.5.212.zip\n"
            )
            for cmd in (
                ["git", "init", "-q"],
                ["git", "config", "user.email", "test@example.com"],
                ["git", "config", "user.name", "Test"],
                ["git", "add", "."],
                ["git", "commit", "-qm", "tag B while website at 0.5.212"],
                ["git", "tag", "v0.5.812"],
            ):
                subprocess.run(cmd, cwd=root, check=True)

            # Now advance main's website to release A (0.5.767) before B's sync runs.
            (root / "website/src/data/release.json").write_text(json.dumps({
                "version": "0.5.767",
                "docsVersion": "0.5",
                "tag": "v0.5.767",
                "sourceCommit": "30dcc01a948ce5f876e73f715461a6896bc950d3",
                "publishedAt": "2026-11-21T20:36:46Z",
                "sdk": ".NET 10 SDK",
            }, indent=2) + "\n")
            (root / "website/docs/getting-started/install.md").write_text(
                "published **0.5.767**\nGsharp.Templates::0.5.767\nGsharp.NET.Sdk/0.5.767\n"
            )
            (root / "website/docs/tutorials/trail.md").write_text(
                "G# SDK 0.5.767\nTrail for SDK 0.5.767\n/downloads/trail-0.5.767.zip\n"
            )

            orig_export = bumper.export_sidebars_json
            bumper.export_sidebars_json = lambda _r, _src, out: out.write_text('{"learnSidebar": ["intro"]}\n')
            try:
                bumper.bump_website_release(
                    root,
                    tag="v0.5.812",
                    commit="4444444444444444444444444444444444444444",
                    published_at="2026-11-27T00:11:17Z",
                    highlights_md="### Highlights\n\n- Back-to-back release.",
                    skip_exec=True,
                )
            finally:
                bumper.export_sidebars_json = orig_export

            snap_install = (root / "website/versioned_docs/version-0.5/getting-started/install.md").read_text()
            self.assertIn("published **0.5.812**", snap_install)
            self.assertIn("Gsharp.NET.Sdk/0.5.812", snap_install)
            self.assertNotIn("0.5.212", snap_install)
            snap_trail = (root / "website/versioned_docs/version-0.5/tutorials/trail.md").read_text()
            self.assertIn("/downloads/trail-0.5.812.zip", snap_trail)
            self.assertNotIn("0.5.212", snap_trail)
            # Preserved snapshot release-notes keeps main's 0.5.767 entry and updates its banner to 0.5.812.
            snap_notes = (root / "website/versioned_docs/version-0.5/release-notes.md").read_text()
            self.assertIn("installation/download examples target **0.5.812**", snap_notes)
            self.assertIn("## 0.5.812 (November 27, 2026)", snap_notes)
            self.assertIn("## 0.5.767 (November 21, 2026)", snap_notes)

    def test_replace_package_pins_does_not_match_prefix_of_longer_version(self) -> None:
        src = "Gsharp.NET.Sdk/0.5.767 and Gsharp.NET.Sdk/0.5.7671"
        out = bumper.replace_package_pins(src, "0.5.767", "0.6.85")
        self.assertEqual(out, "Gsharp.NET.Sdk/0.6.85 and Gsharp.NET.Sdk/0.5.7671")

    def test_pin_adr_links_rewrites_only_docs_adr_urls(self) -> None:
        src = (
            "[dir](https://github.com/DavidObando/gsharp/tree/main/docs/adr)\n"
            "[adr](https://github.com/DavidObando/gsharp/blob/main/docs/adr/0001-null-model.md)\n"
            "[old](https://github.com/DavidObando/gsharp/blob/v0.5.767/docs/adr/0208-narrowing-probe-corpus.md)\n"
            "[other](https://github.com/DavidObando/gsharp/blob/main/CONTRIBUTING.md)\n"
            "[rel](https://github.com/DavidObando/gsharp/releases/tag/v0.6.85)\n"
        )
        out = bumper.pin_adr_links(src, "v0.6.85")
        self.assertIn("https://github.com/DavidObando/gsharp/tree/v0.6.85/docs/adr)", out)
        self.assertIn("https://github.com/DavidObando/gsharp/blob/v0.6.85/docs/adr/0001-null-model.md)", out)
        self.assertIn("https://github.com/DavidObando/gsharp/blob/v0.6.85/docs/adr/0208-narrowing-probe-corpus.md)", out)
        self.assertIn("https://github.com/DavidObando/gsharp/blob/main/CONTRIBUTING.md)", out)
        self.assertIn("https://github.com/DavidObando/gsharp/releases/tag/v0.6.85)", out)


if __name__ == "__main__":
    unittest.main()
