#!/usr/bin/env python3
"""Unit tests for build/isolate-dotnet-major.py (#5765)."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("isolate_dotnet_major", ROOT / "build/isolate-dotnet-major.py")
assert SPEC is not None and SPEC.loader is not None
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def _create_fake_dotnet_root(base: Path) -> Path:
    exe = mod._dotnet_exe_name()
    base.mkdir(parents=True, exist_ok=True)
    (base / exe).write_bytes(b"fake-host")
    (base / "host/fxr/11.0.0").mkdir(parents=True)
    for ver in ("10.0.404", "11.0.100"):
        (base / "sdk" / ver).mkdir(parents=True)
        (base / "sdk-manifests" / ver).mkdir(parents=True)
        (base / "templates" / ver).mkdir(parents=True)
    for fw in ("Microsoft.NETCore.App", "Microsoft.AspNetCore.App"):
        for ver in ("8.0.20", "10.0.15", "11.0.0"):
            (base / "shared" / fw / ver).mkdir(parents=True)
    for pack in ("Microsoft.NETCore.App.Ref", "Microsoft.AspNetCore.App.Ref"):
        for ver in ("10.0.15", "11.0.0"):
            (base / "packs" / pack / ver).mkdir(parents=True)
    (base / "packs/NETStandard.Library.Ref/2.1.0").mkdir(parents=True)
    return base


class IsolateDotnetMajorTests(unittest.TestCase):
    def test_isolates_only_requested_major_and_copies_host_binary(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = _create_fake_dotnet_root(root / "src-dotnet")
            dest = root / "isolated-11"
            mod.isolate_major(source, dest, 11)

            host = dest / mod._dotnet_exe_name()
            self.assertTrue(host.is_file())
            self.assertFalse(host.is_symlink(), "host binary must be copied so realpath stays in dest")
            self.assertEqual(sorted(p.name for p in (dest / "sdk").iterdir()), ["11.0.100"])
            self.assertEqual(
                sorted(p.name for p in (dest / "shared/Microsoft.NETCore.App").iterdir()),
                ["11.0.0"],
            )
            self.assertEqual(
                sorted(p.name for p in (dest / "packs/Microsoft.NETCore.App.Ref").iterdir()),
                ["11.0.0"],
            )
            self.assertTrue((dest / "packs/NETStandard.Library.Ref/2.1.0").is_dir())

    def test_rejects_overlapping_source_and_dest(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = _create_fake_dotnet_root(Path(tmp) / "src-dotnet")
            with self.assertRaises(ValueError):
                mod.isolate_major(source, source / "nested", 11)
            with self.assertRaises(ValueError):
                mod.isolate_major(source, source, 11)

    def test_verify_isolated_fails_closed_on_foreign_major(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "isolated"
            dest.mkdir()
            calls = []

            def fake_run(cmd, **kwargs):
                calls.append((cmd, kwargs["env"]))
                if "--list-sdks" in cmd:
                    return subprocess.CompletedProcess(cmd, 0, f"11.0.100 [{dest}/sdk]\n", "")
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    f"Microsoft.NETCore.App 10.0.15 [{dest}/shared/Microsoft.NETCore.App]\n"
                    f"Microsoft.NETCore.App 11.0.0 [{dest}/shared/Microsoft.NETCore.App]\n",
                    "",
                )

            with self.assertRaisesRegex(RuntimeError, "Unexpected non-11.x runtime"):
                mod.verify_isolated(dest, 11, run=fake_run)
            self.assertNotIn("DOTNET_ROLL_FORWARD", calls[0][1])
            self.assertEqual(calls[0][1]["DOTNET_MULTILEVEL_LOOKUP"], "0")

    def test_verify_isolated_passes_when_only_target_major_is_visible(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "isolated"
            dest.mkdir()

            def fake_run(cmd, **kwargs):
                if "--list-sdks" in cmd:
                    return subprocess.CompletedProcess(cmd, 0, f"11.0.100 [{dest}/sdk]\n", "")
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    f"Microsoft.AspNetCore.App 11.0.0 [{dest}/shared/Microsoft.AspNetCore.App]\n"
                    f"Microsoft.NETCore.App 11.0.0 [{dest}/shared/Microsoft.NETCore.App]\n",
                    "",
                )

            sdks, runtimes = mod.verify_isolated(dest, 11, run=fake_run)
            self.assertEqual(len(sdks), 1)
            self.assertEqual(len(runtimes), 2)


if __name__ == "__main__":
    unittest.main()
