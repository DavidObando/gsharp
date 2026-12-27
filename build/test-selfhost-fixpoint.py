#!/usr/bin/env python3
"""Unit tests for build/selfhost-fixpoint.py (issue #4925, ADR-0154)."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

BUILD = Path(__file__).resolve().parent
sys.path.insert(0, str(BUILD))

import selfhost_pe as pe  # noqa: E402


def _load_fixpoint():
    spec = importlib.util.spec_from_file_location("selfhost_fixpoint", BUILD / "selfhost-fixpoint.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fixpoint = _load_fixpoint()


def _build_sample_pe(work_dir: Path) -> Path:
    proj = work_dir / "sample"
    proj.mkdir(parents=True, exist_ok=True)
    (proj / "Sample.csproj").write_text(
        """<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Library</OutputType>
    <Deterministic>true</Deterministic>
  </PropertyGroup>
</Project>
""",
        encoding="utf-8",
    )
    (proj / "Sample.cs").write_text(
        "namespace Sample { public static class P { public static int V() => 42; } }\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            "dotnet", "build", "Sample.csproj", "-c", "Release", "--nologo", "-v", "quiet",
            "-p:ImportDirectoryBuildProps=false", "-p:ImportDirectoryBuildTargets=false",
        ],
        cwd=proj,
        check=True,
    )
    return proj / "bin" / "Release" / "net10.0" / "Sample.dll"


class SelfhostFixpointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        base_dir = Path.home() / ".cache" / "gsharp-fixpoint-tests"
        base_dir.mkdir(parents=True, exist_ok=True)
        cls.class_dir = Path(tempfile.mkdtemp(prefix="fixture-", dir=base_dir))
        cls.sample_pe = _build_sample_pe(cls.class_dir)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.class_dir, ignore_errors=True)

    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="case-", dir=self.class_dir))
        self.addCleanup(lambda: shutil.rmtree(self.temp_dir, ignore_errors=True))

    def test_compare_stage_directories_accepts_mvid_only_difference(self) -> None:
        stage2 = self.temp_dir / "stage2"
        stage3 = self.temp_dir / "stage3"
        stage2.mkdir()
        stage3.mkdir()
        raw = bytearray(self.sample_pe.read_bytes())
        layout = pe.inspect_layout(bytes(raw))
        mutated = bytearray(raw)
        mutated[layout.mvid_offset] ^= 0xFF

        for _, dll in fixpoint.ASSEMBLIES:
            (stage2 / dll).write_bytes(raw)
            (stage3 / dll).write_bytes(mutated)

        results = fixpoint.compare_stage_directories(stage2, stage3)
        self.assertEqual(len(results), 2)
        self.assertTrue(all(r["equal"] for r in results))
        self.assertNotEqual(results[0]["stage2_raw_sha256"], results[0]["stage3_raw_sha256"])
        self.assertEqual(results[0]["stage2_normalized_sha256"], results[0]["stage3_normalized_sha256"])

    def test_compare_stage_directories_reports_method_body_after_header_difference(self) -> None:
        stage2 = self.temp_dir / "stage2"
        stage3 = self.temp_dir / "stage3"
        stage2.mkdir()
        stage3.mkdir()
        raw = bytearray(self.sample_pe.read_bytes())
        layout = pe.inspect_layout(bytes(raw))
        # The fixture has one method. Replace its return opcode without changing the body size.
        rva = int.from_bytes(raw[layout.method_def_rows_offset:layout.method_def_rows_offset + 4], "little")
        pe_header = int.from_bytes(raw[0x3C:0x40], "little")
        section = pe_header + 24 + int.from_bytes(raw[pe_header + 20:pe_header + 22], "little")
        text_rva = int.from_bytes(raw[section + 12:section + 16], "little")
        text_start = int.from_bytes(raw[section + 20:section + 24], "little")
        ret = text_start + rva - text_rva + 3
        self.assertEqual(raw[ret], 0x2A)
        mutated = bytearray(raw)
        mutated[0x40] ^= 0x01
        mutated[ret] = 0x00
        mutated[layout.method_def_rows_offset + 4] ^= 0x08

        for _, dll in fixpoint.ASSEMBLIES:
            (stage2 / dll).write_bytes(raw)
            (stage3 / dll).write_bytes(mutated if dll == "gsc.dll" else raw)

        with self.assertRaises(fixpoint.FixpointError) as ctx:
            fixpoint.compare_stage_directories(stage2, stage3)
        message = str(ctx.exception)
        self.assertIn("gsc.dll", message)
        self.assertIn("first differing file offset 0x40", message)
        self.assertIn("metadata table 0x06 row 1", message)
        self.assertIn("method body 0x06000001 (V)", message)

    def test_build_retains_evidence_only_on_failure(self) -> None:
        repo = self.temp_dir
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
             "commit", "-qm", "fixture", "--allow-empty"], cwd=repo, check=True,
        )
        fake_dotnet = repo / "dotnet"
        fake_dotnet.write_text(
            f"#!{sys.executable}\n"
            """import os, shutil, sys
from pathlib import Path

if sys.argv[1:] == ["--info"]:
    print("fake .NET host")
    sys.exit(0)
project = Path(sys.argv[2]).stem
pinned = "-graph" in sys.argv
for name, assembly in [("Core", "GSharp.Core.dll"), ("Compiler", "gsc.dll")]:
    if pinned or project == name:
        dest = Path("out/bin/Release") / name / assembly
        if pinned and dest.exists():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(os.environ["FIXTURE_PE"], dest)
        if (os.environ["FAIL_CORE"] == "mismatch" and name == "Core"
                and any("/stage1/" in arg for arg in sys.argv)):
            data = bytearray(dest.read_bytes())
            data[0x40] ^= 1
            dest.write_bytes(data)
        if not pinned and name == "Core" and os.environ["FAIL_CORE"] == "1":
            rsp = Path("out/obj/Core/Release/GSharp.Core.rsp")
            rsp.parent.mkdir(parents=True, exist_ok=True)
            rsp.write_text("compiler arguments")
            print("error GS9998: InvalidCastException", file=sys.stderr)
            if ("-nodeReuse:false" in sys.argv and "-verbosity:detailed" in sys.argv
                    and os.environ["GS_DEBUG_STACK"] == "1"):
                print("  at Fixture.Bind()", file=sys.stderr)
            sys.exit(1)
""",
            encoding="utf-8",
        )
        fake_dotnet.chmod(0o755)
        env = {
            **os.environ,
            "PATH": f"{repo}{os.pathsep}{os.environ['PATH']}",
            "FIXTURE_PE": str(self.sample_pe),
            "GS_DEBUG_STACK": "",
            "GSharpMaxWorkers": "4",
            "FAIL_CORE": "1",
        }
        work = repo / "evidence"
        cmd = [
            sys.executable, "-c",
            f"import sys; sys.path.insert(0, {str(BUILD)!r}); "
            f"import runpy; m = runpy.run_path({str(BUILD / 'selfhost-fixpoint.py')!r}); "
            f"m['run_fixpoint'](m['Path']({str(repo)!r}), work_dir=m['Path']({str(work)!r}))",
        ]
        failed = subprocess.run(cmd, cwd=repo, env=env, capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        runs = list(work.glob("run-*"))
        self.assertEqual(len(runs), 1)
        evidence, = runs
        self.assertIn(str(evidence), failed.stderr)
        self.assertEqual((evidence / "stage1/gsc.dll").read_bytes(), self.sample_pe.read_bytes())
        self.assertEqual(
            (evidence / "stage2/partial/bin/Core/GSharp.Core.dll").read_bytes(),
            self.sample_pe.read_bytes(),
        )
        self.assertEqual(
            (evidence / "stage2/partial/obj/Core/GSharp.Core.rsp").read_text(),
            "compiler arguments",
        )
        self.assertIn("error GS9998: InvalidCastException\n  at Fixture.Bind()",
                      (evidence / "stage2/Core.log").read_text())
        variables = json.loads((evidence / "environment.json").read_text())["variables"]
        self.assertEqual(variables["GSharpMaxWorkers"], "4")
        self.assertEqual(variables["GS_DEBUG_STACK"], "1")
        self.assertNotIn("FIXTURE_PE", variables)

        passed = subprocess.run(cmd, cwd=repo, env={**env, "FAIL_CORE": "0"},
                                capture_output=True, text=True)
        self.assertEqual(passed.returncode, 0, passed.stderr)
        self.assertEqual(list(work.glob("run-*")), [evidence])

        different = bytearray(self.sample_pe.read_bytes())
        different[0x40] ^= 1
        (repo / "out/bin/Release/Compiler/gsc.dll").write_bytes(different)
        mismatch = subprocess.run(cmd, cwd=repo, env={**env, "FAIL_CORE": "mismatch"},
                                  capture_output=True, text=True)
        self.assertNotEqual(mismatch.returncode, 0)
        mismatched_run, = set(work.glob("run-*")) - {evidence}
        self.assertIn(str(mismatched_run), mismatch.stderr)
        self.assertEqual(
            (mismatched_run / "stage1/gsc.dll").read_bytes(),
            self.sample_pe.read_bytes(),
        )
        self.assertEqual((mismatched_run / "stage2/GSharp.Core.dll").read_bytes(), different)
        self.assertEqual(
            (mismatched_run / "stage3/GSharp.Core.dll").read_bytes(),
            self.sample_pe.read_bytes(),
        )


class CheckoutStateTests(unittest.TestCase):
    def test_checkout_changes_stop_before_assembly_comparison(self) -> None:
        for end, message in [
            (("new", b"", b"diff"), "HEAD original -> new; tracked status changed: False"),
            (("original", b" M version.json\0", b"diff"), "HEAD original -> original; tracked status changed: True"),
            (("original", b"", b"new diff"), "tracked status changed: False; tracked contents changed: True"),
        ]:
            with self.subTest(end=end), patch.object(fixpoint, "_checkout_state", side_effect=[("original", b"", b"diff"), end]), \
                patch.object(fixpoint, "_compiler_output_dirs", return_value=()), \
                patch.object(fixpoint, "_run"), patch.object(fixpoint, "_build_compiler"), \
                patch.object(fixpoint, "_snapshot_stage"), patch.object(fixpoint, "compare_stage_directories") as compare:
                work = BUILD.parent / "out" / "obj" / "fixpoint-checkout-state-test"
                try:
                    with self.assertRaisesRegex(fixpoint.FixpointError, message):
                        fixpoint.run_fixpoint(work_dir=work)
                    compare.assert_not_called()
                finally:
                    shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
