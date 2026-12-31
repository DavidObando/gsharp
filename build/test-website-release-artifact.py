#!/usr/bin/env python3
"""Exercise the publish boundary with real Git patches, without a remote."""

import hashlib
import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "website_release_artifact", Path(__file__).with_name("website-release-artifact.py"),
)
assert spec is not None and spec.loader is not None
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class WebsiteArtifactTests(unittest.TestCase):
    tag = "v0.6.385"
    prev = "v0.6.174"
    notes = "website/docs/release-notes.md"
    snapshot_notes = "website/versioned_docs/version-0.6/release-notes.md"
    sidebar = "website/versioned_sidebars/version-0.6-sidebars.json"
    pin = "docs/sdk-usage.md"
    bundle = "website/static/downloads/concurrency-patterns-0.6.385.zip"

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name) / "repo"
        self.root.mkdir()
        self.artifact = Path(scratch.name) / "artifact"
        self.artifact.mkdir()
        self.git("init", "-q")
        for path, data in {
            self.notes: b"old notes\n", self.snapshot_notes: b"old snapshot notes\n",
            self.pin: f"Use Gsharp.NET.Sdk/{self.prev[1:]}.\n".encode(),
            mod.RELEASE: json.dumps({"tag": self.prev}).encode(),
            "samples/ConcurrencyPatterns/patterns.json": b'[{"id":"worker-pool"}]',
            self.sidebar: b'{"learnSidebar":[],"referenceSidebar":[],"toolingSidebar":[]}',
        }.items():
            self.write(path, data)
        self.git("add", ".")
        self.commit("main")
        self.base = self.git("rev-parse", "HEAD").decode().strip()
        self.metadata()
        (self.artifact / "highlights.md").write_text("### Highlights\n\n- Updated\n")

    def metadata(self, **overrides):
        (self.artifact / "metadata.json").write_text(json.dumps({
            "base": self.base, "tag": self.tag, "prev_tag": self.prev,
        } | overrides))

    def write(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=self.root)

    def commit(self, message):
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message)

    def make_patch(self, *, renames=False):
        args = tuple("-M" if renames and arg == "--no-renames" else arg for arg in mod.DIFF_ARGS)
        change = self.git(*args)
        self.git("reset", "--hard", "-q", "HEAD")
        return change

    def generated(self):
        return {
            self.notes: b"new notes\n", self.snapshot_notes: b"new snapshot notes\n",
            self.pin: f"Use Gsharp.NET.Sdk/{self.tag[1:]}.\n".encode(), mod.RELEASE: json.dumps({"tag": self.tag}).encode(),
            **{name: bytes(range(256)) for name in mod.download_paths(self.tag[1:])},
        }

    def normal_patch(self, **edits):
        generated = self.generated()
        generated[mod.EVIDENCE] = json.dumps({
            "sdkVersion": self.tag[1:], "schemaVersion": 1, "goRaceDetector": True,
            "patterns": [{"id": "worker-pool", "passed": True}],
            "bundleSha256": hashlib.sha256(generated[self.bundle]).hexdigest(),
        }).encode()
        for path, data in (generated | edits).items():
            self.write(path, data)
        self.git("add", ".")
        return self.make_patch()

    def apply(self, change, *, notes_only=False):
        (self.artifact / "website.patch").write_bytes(change)

        def rebuilt(root, dest, tag, published_at, highlights, notes_only):
            shutil.copytree(root, dest, ignore=shutil.ignore_patterns(".git"))
            for name, data in self.generated().items():
                if not notes_only or name in (self.notes, self.snapshot_notes):
                    target = dest / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)

        # Isolate the artifact boundary from generating a release; the rebuild
        # path itself uses the existing bumper and package-script tests.
        with patch.object(mod, "rebuild_expected", side_effect=rebuilt):
            mod.validate_and_apply(self.root, self.artifact, self.tag, self.prev, "2026-01-01T00:00:00Z", "New", notes_only)

    def reject(self, change, reason):
        with self.assertRaisesRegex(ValueError, reason):
            self.apply(change)
        self.assertEqual(self.git("status", "--porcelain"), b"")

    def test_allowed_changes_are_staged_and_artifact_base_cannot_select_code(self):
        self.metadata(base="untrusted-not-a-git-ref")
        self.apply(self.normal_patch())
        self.assertEqual(self.git("show", f":{self.notes}"), b"new notes\n")
        self.assertEqual(self.git("show", f":{self.bundle}"), bytes(range(256)))

    def test_rejects_workflow_build_and_website_code_or_config(self):
        for path in (
            ".github/workflows/ci.yml", "build/compile.py", "docs/unexpected.md", ".devcontainer/extra.json",
            "website/package.json", "website/package-lock.json", "website/.npmrc", "website/docusaurus.config.ts",
            "website/scripts/run.py", "website/tests/check.py", "website/src/data/examples.ts",
            "website/versioned_docs/version-0.5/new.md", "website/static/downloads/trail-0.6.174.zip",
        ):
            with self.subTest(path=path):
                self.write(path, b"unapproved\n")
                self.git("add", "--", path)
                self.reject(self.make_patch(), "unexpected website patch path")

    def test_rejects_absolute_parent_symlink_and_outgoing_rename(self):
        patch_data = self.normal_patch()
        for prefix in (b"/website/docs/release-notes.md", b"a/website/docs/../docs/release-notes.md"):
            self.reject(
                patch_data.replace(b"a/website/docs/release-notes.md", prefix),
                "does not apply|not canonical",
            )
        (self.root / "website/docs/link.md").symlink_to("../src/data/release.json")
        self.git("add", "website/docs")
        self.reject(self.make_patch(), "symlink or non-regular file")
        (self.root / ".github").mkdir()
        self.git("mv", self.notes, ".github/page.md")
        self.reject(self.make_patch(renames=True), "unexpected website patch path")

    def test_rejects_forged_target_pin_download_and_snapshot(self):
        for name, data, message in (
            (mod.RELEASE, b'{"tag":"v9.9.9"}', "independently resolved tag"),
            (self.pin, f"Use Gsharp.NET.Sdk/{self.tag[1:]}. Extra command.\n".encode(), "trusted website bump"),
            (self.bundle, b"foreign payload", "trusted website bump"),
            (self.snapshot_notes, b"unreviewed JSX", "trusted website bump"),
            ("website/README.md", b"unrelated edit", "expected patch to remove"),
            (self.sidebar, b'{"learnSidebar":[{"type":"link","href":"javascript:alert(1)"}],'
                           b'"referenceSidebar":[],"toolingSidebar":[]}', "invalid versioned sidebar"),
        ):
            with self.subTest(name=name):
                self.reject(self.normal_patch(**{name: data}), message)

    def test_rejects_conflict_on_current_main_and_forged_tag_metadata(self):
        change = self.normal_patch()
        self.metadata(tag="v9.9.9")
        self.reject(change, "artifact tags do not match")
        self.metadata()
        self.write(self.notes, b"changed on main\n")
        self.git("add", ".")
        self.commit("main moved")
        self.reject(change, "does not apply to current main")

    def test_reads_reviewed_text_instead_of_artifact_and_limits_generated_markdown(self):
        file = self.artifact / "highlights.md"
        for hostile in (
            "Closes #12", "FIXED: owner/repo#12", "resolves <https://github.com/o/r/issues/12>",
            "Fixes [ticket](https://github.com/o/r/issues/12)", "export const test = true", "a" * 12001,
        ):
            with self.subTest(text=hostile[:40]):
                file.write_text(hostile)
                self.assertEqual(
                    mod.trusted_highlights(file, "Reviewed", regenerate=False, reviewed_only=True), "Reviewed",
                )
                with self.assertRaises(ValueError):
                    mod.trusted_highlights(file, None, regenerate=True, reviewed_only=False)
        file.write_text("- Improves release tooling.")
        self.assertEqual(
            mod.trusted_highlights(file, None, regenerate=True, reviewed_only=False), "- Improves release tooling.",
        )
        with self.assertRaisesRegex(ValueError, "reviewed highlights exceed"):
            mod.trusted_highlights(file, "a" * 12001, regenerate=False, reviewed_only=True)


if __name__ == "__main__":
    unittest.main()
