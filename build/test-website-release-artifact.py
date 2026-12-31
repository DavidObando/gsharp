#!/usr/bin/env python3
"""Exercise the publish boundary with real Git patches, without a remote."""

import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "website_release_artifact", Path(__file__).with_name("website-release-artifact.py"),
)
assert spec is not None and spec.loader is not None
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class WebsiteArtifactTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name) / "repo"
        self.root.mkdir()
        self.artifact = Path(scratch.name) / "artifact"
        self.artifact.mkdir()
        self.git("init", "-q")
        for path in ("website/page.md", "docs/sdk-usage.md", "website/src/data/release.json"):
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("before\n")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD").decode().strip()
        self.tag = "v0.6.385"
        self.prev_tag = "v0.6.174"
        (self.artifact / "metadata.json").write_text(json.dumps({
            "base": self.base, "tag": self.tag, "prev_tag": self.prev_tag,
        }))
        (self.artifact / "highlights.md").write_text("### Highlights\n\n- Updated\n")

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=self.root)

    def patch(self, *, renames=False):
        args = tuple("-M" if renames and arg == "--no-renames" else arg for arg in mod.DIFF_ARGS)
        change = self.git(*args)
        self.git("reset", "--hard", "-q", "HEAD")
        return change

    def apply(self, change, main_tip=None):
        (self.artifact / "website.patch").write_bytes(change)
        mod.validate_and_apply(self.root, self.artifact, self.base, self.tag, self.prev_tag, main_tip)

    def reject(self, change, reason):
        with self.assertRaisesRegex(ValueError, reason):
            self.apply(change)
        self.assertEqual(self.git("status", "--porcelain"), b"")

    def test_allowed_text_and_binary_changes_are_staged(self):
        (self.root / "website/page.md").write_text("after\n")
        (self.root / "website/download.zip").write_bytes(bytes(range(256)))
        (self.root / "docs/sdk-usage.md").write_text("after\n")
        self.git("add", ".")
        self.apply(self.patch())
        self.assertEqual(self.git("show", ":website/page.md"), b"after\n")
        self.assertEqual(self.git("show", ":website/download.zip"), bytes(range(256)))
        self.assertEqual(self.git("show", ":docs/sdk-usage.md"), b"after\n")

    def test_rejects_changes_to_workflows_build_or_other_paths(self):
        for path in (".github/workflows/ci.yml", "build/compile.py", "docs/unexpected.md"):
            with self.subTest(path=path):
                file = self.root / path
                file.parent.mkdir(exist_ok=True, parents=True)
                file.write_text("unapproved\n")
                self.git("add", "--", path)
                self.reject(self.patch(), "unexpected website patch path")

    def test_rejects_absolute_and_parent_aliases(self):
        (self.root / "website/page.md").write_text("after\n")
        self.git("add", "website")
        patch = self.patch()
        for prefix in (b"/website/page.md", b"a/website/../website/page.md", b"a/../page.md"):
            with self.subTest(prefix=prefix):
                self.reject(patch.replace(b"a/website/page.md", prefix), "git apply failed|canonical Git diff")

    def test_rejects_symlink_and_rename_outside_website(self):
        (self.root / "website/link").symlink_to("../docs/sdk-usage.md")
        self.git("add", "website")
        self.reject(self.patch(), "symlink or non-regular file")
        (self.root / ".github").mkdir()
        self.git("mv", "website/page.md", ".github/page.md")
        self.reject(self.patch(renames=True), "unexpected website patch path")

    def test_rejects_patch_with_wrong_base_metadata(self):
        (self.artifact / "metadata.json").write_text("{}")
        self.reject(b"", "metadata does not match")

    def test_moved_main_must_still_accept_the_patch(self):
        (self.root / "website/page.md").write_text("prepared\n")
        self.git("add", "website")
        patch = self.patch()
        for path, should_apply in (("docs/sdk-usage.md", True), ("website/page.md", False)):
            with self.subTest(path=path):
                (self.root / path).write_text("changed on main\n")
                self.git("add", "--", path)
                self.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "main moved")
                main_tip = self.git("rev-parse", "HEAD").decode().strip()
                self.git("reset", "--hard", "-q", self.base)
                if should_apply:
                    self.apply(patch, main_tip)
                    self.git("reset", "--hard", "-q", self.base)
                else:
                    with self.assertRaisesRegex(ValueError, "main moved.*no longer applies"):
                        self.apply(patch, main_tip)
                    self.assertEqual(self.git("status", "--porcelain"), b"")


if __name__ == "__main__":
    unittest.main()
