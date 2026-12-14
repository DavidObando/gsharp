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
        (tmp / "website/static/downloads/trail-0.5.767.zip").write_bytes(b"PK-trail")
        (tmp / "website/static/downloads/concurrency-patterns-0.5.767.zip").write_bytes(b"PK-conc")
        (tmp / "build/check-release-version-refs.py").write_text(
            'HISTORICAL_FILES = {\n    DOWNLOADS + "trail-0.4.591.zip":\n        "abc",\n}\n'
        )
        for root in ("website/docs", "website/versioned_docs/version-0.5"):
            (tmp / root / "getting-started/install.md").write_text(
                "published **0.5.767**\nGsharp.Templates::0.5.767\nGsharp.NET.Sdk/0.5.767\n"
            )
            (tmp / root / "tutorials/trail.md").write_text(
                "G# SDK 0.5.767\nTrail for SDK 0.5.767\n/downloads/trail-0.5.767.zip\n"
            )
            (tmp / root / "tooling/sdk-projects.md").write_text('"Gsharp.NET.Sdk": "0.5.767"\n')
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
            result = bumper.bump_website_release(
                root,
                tag="v0.5.812",
                commit="1111111111111111111111111111111111111111",
                published_at="2026-11-27T00:11:17Z",
                highlights_md="### Highlights\n\n- Faster builds.",
                skip_exec=True,
            )
            self.assertTrue(result["changed"])
            self.assertEqual(result["version"], "0.5.812")
            self.assertEqual(sorted(result["archivedDownloads"]), ["concurrency-patterns-0.5.767.zip", "trail-0.5.767.zip"])
            self.assertIn("trail-0.5.767.zip", (root / "build/check-release-version-refs.py").read_text())
            self.assertIn("Gsharp.NET.Sdk/0.5.812", (root / "samples/Trail/Trail.gsproj").read_text())
            self.assertIn("Gsharp.Templates::0.5.812", (root / ".devcontainer/devcontainer.json").read_text())
            self.assertIn("snapshot is based on `v0.5.812`", (root / "docs/docs-authoring.md").read_text())
            self.assertIn("refreshed from `v0.5.812`", (root / "website/README.md").read_text())

            docs_notes = (root / "website/docs/release-notes.md").read_text()
            self.assertIn("## 0.5.812 (November 27, 2026)", docs_notes)
            self.assertIn("- Faster builds.", docs_notes)
            self.assertIn("## 0.5.767 (November 21, 2026)", docs_notes)
            self.assertIn("## Unreleased", docs_notes)

            snap_notes = (root / "website/versioned_docs/version-0.5/release-notes.md").read_text()
            self.assertIn("## 0.5.812 (November 27, 2026)", snap_notes)
            self.assertNotIn("## Unreleased", snap_notes)

    def test_minor_bump_cuts_new_snapshot_and_prepends_versions_json(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = self._make_mini_repo(Path(folder))
            # Provide a minimal sidebars.ts and stub export_sidebars_json to avoid needing node_modules in tmp.
            orig_export = bumper.export_sidebars_json
            bumper.export_sidebars_json = lambda _r, out: out.write_text('{"learnSidebar": []}\n')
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

            self.assertTrue(result["createdSnapshot"])
            self.assertEqual(json.loads((root / "website/versions.json").read_text())[0], "0.6")
            self.assertTrue((root / "website/versioned_docs/version-0.6/getting-started/install.md").is_file())
            self.assertTrue((root / "website/versioned_sidebars/version-0.6-sidebars.json").is_file())
            self.assertIn("published **0.6.85**", (root / "website/versioned_docs/version-0.6/getting-started/install.md").read_text())
            # Prior 0.5 snapshot remains untouched at 0.5.767.
            self.assertIn("published **0.5.767**", (root / "website/versioned_docs/version-0.5/getting-started/install.md").read_text())

    def test_replace_package_pins_does_not_match_prefix_of_longer_version(self) -> None:
        src = "Gsharp.NET.Sdk/0.5.767 and Gsharp.NET.Sdk/0.5.7671"
        out = bumper.replace_package_pins(src, "0.5.767", "0.6.85")
        self.assertEqual(out, "Gsharp.NET.Sdk/0.6.85 and Gsharp.NET.Sdk/0.5.7671")


if __name__ == "__main__":
    unittest.main()
