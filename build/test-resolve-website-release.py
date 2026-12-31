#!/usr/bin/env python3
"""Tests for the website release guard."""

import importlib.util
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "resolve_website_release", Path(__file__).with_name("resolve-website-release.py")
)
assert spec is not None and spec.loader is not None
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def reply(exit_status, http_status, body):
    return subprocess.CompletedProcess(
        ["gh"], exit_status,
        f"HTTP/2.0 {http_status}\nContent-Type: application/json\n\n{json.dumps(body)}",
        "gh: request failed" if exit_status else "",
    )


class ReleaseGuardTests(unittest.TestCase):
    def test_error_json_for_missing_release_skips(self):
        response = reply(1, 404, {"message": "Not Found"})
        with patch.object(mod.subprocess, "run", return_value=response):
            self.assertIsNone(mod.resolve_release("owner/repo", "v1"))
            self.assertIsNone(mod.resolve_release("owner/repo", None))

    def test_api_errors_fail_with_status(self):
        for response, message in [
            (reply(1, 403, {"message": "Forbidden"}), r"HTTP 403.*exit 1"),
            (reply(1, 500, {"message": "Internal Server Error"}), r"HTTP 500.*exit 1"),
            (subprocess.CompletedProcess(["gh"], 1, "", "connection refused"),
             r"no HTTP status.*exit 1.*connection refused"),
        ]:
            with self.subTest(message=message):
                with patch.object(mod.subprocess, "run", return_value=response):
                    with self.assertRaisesRegex(ValueError, message):
                        mod.resolve_release("owner/repo", "v1")

    def test_only_stable_published_release_proceeds(self):
        stable = {"draft": False, "prerelease": False, "tag_name": "v1", "published_at": "2026-01-01T00:00:00Z"}
        for changes in ({"draft": True}, {"draft": None}, {"draft": 0}, {"prerelease": True}):
            with self.subTest(changes=changes):
                with patch.object(mod.subprocess, "run", return_value=reply(0, 200, stable | changes)):
                    self.assertIsNone(mod.resolve_release("owner/repo", "v1"))
        with patch.object(mod.subprocess, "run", return_value=reply(0, 200, stable)) as run:
            self.assertEqual(
                mod.resolve_release("owner/repo", None),
                {"tag_name": "v1", "published_at": "2026-01-01T00:00:00Z"},
            )
            self.assertIn("repos/owner/repo/releases/latest", run.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
