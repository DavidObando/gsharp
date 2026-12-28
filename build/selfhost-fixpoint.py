#!/usr/bin/env python3
"""Stage-2/stage-3 compiler PE fixpoint check (issue #4925, ADR-0198).

Builds the in-tree stage-1 gsc with the pinned SDK, builds Core and Compiler
with that stage-1 gsc (producing stage 2),
rebuilds them with that stage-2 gsc (producing stage 3), and compares the
stage-2 and stage-3 ``GSharp.Core.dll`` and ``gsc.dll`` PE images using the
fail-closed ``build/selfhost_pe.py`` comparator (byte-identical modulo the
validated ``Module.Mvid`` slot).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shlex
import shutil
import subprocess
import sys
import traceback
from collections.abc import Iterator
from pathlib import Path
from uuid import uuid4

import selfhost_pe as pe

REPO = Path(__file__).resolve().parent.parent
ASSEMBLIES = (
    ("Core", "GSharp.Core.dll"),
    ("Compiler", "gsc.dll"),
)
ENVIRONMENT_KEYS = (
    "CI", "COMPlus_GCStress", "COMPlus_ReadyToRun", "COMPlus_TieredCompilation",
    "DOTNET_GCConserveMemory", "DOTNET_GCStress", "DOTNET_HOST_PATH", "DOTNET_PROCESSOR_COUNT",
    "DOTNET_ReadyToRun", "DOTNET_ROOT", "DOTNET_TieredCompilation", "DOTNET_gcConcurrent",
    "DOTNET_gcServer", "GSharpMaxWorkers", "GSharpUseSharedCompilation",
    "GSharpWorkerMemoryBudgetMiB", "GSHARP_WORKER_GRANT", "GS_DEBUG_STACK",
    "LANG", "LC_ALL", "MSBUILDDISABLENODEREUSE", "TMPDIR",
)


class FixpointError(RuntimeError):
    pass


def _run(cmd: list[str], cwd: Path, log: Path, env: dict[str, str]) -> None:
    with log.open("w", encoding="utf-8") as output:
        print(f"$ {shlex.join(cmd)}", file=output, flush=True)
        result = subprocess.run(cmd, cwd=cwd, env=env, stdout=output, stderr=subprocess.STDOUT)
    if result.returncode != 0:
        print("\n".join(log.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]),
              file=sys.stderr)
        raise FixpointError(f"command exited {result.returncode}; see {log}")


def _compiler_output_dirs(repo: Path, config: str) -> Iterator[Path]:
    for project, _ in ASSEMBLIES:
        yield repo / "out" / "bin" / config / project
        yield repo / "out" / "obj" / project / config


def _build_compiler(repo: Path, config: str, stage: Path, env: dict[str, str],
                    compiler_dll: Path | None = None) -> None:
    build = ["dotnet", "build"]
    # The SDK logs compiler stdout stack frames at low importance.
    options = ["--configuration", config, "--no-restore", "-nodeReuse:false", "-verbosity:detailed"]
    if compiler_dll is None:
        proj = repo / "src" / "Compiler" / "Compiler.gsproj"
        _run([*build, str(proj), *options, "-graph"], repo, stage / "Compiler.log", env)
        return
    for subdir, _ in ASSEMBLIES:
        proj = repo / "src" / subdir / f"{subdir}.gsproj"
        cmd = [
            *build, str(proj), *options, "--no-dependencies",
            f"-p:GsharpCompilerFullPath={compiler_dll}",
            # GS0536: stage-1/2 may detect redundant !! that the pinned N-1 SDK did not.
            # GS9303: InternalAnalyzers was built in stage 1 against the pinned N-1 SDK's
            # GSharp.Core AssemblyVersion, which differs after a minor version bump in version.json.
            "-p:NoWarn=GS0536%3BGS9303",
        ]
        _run(cmd, repo, stage / f"{subdir}.log", env)


def _save_intermediates(repo: Path, config: str, dest: Path, patterns: tuple[str, ...]) -> None:
    for project, _ in ASSEMBLIES:
        intermediate = repo / "out" / "obj" / project / config
        for pattern in patterns:
            for path in intermediate.rglob(pattern):
                target = dest / project / path.relative_to(intermediate)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)


def _save_partial_outputs(repo: Path, config: str, dest: Path) -> None:
    for project, _ in ASSEMBLIES:
        output = repo / "out" / "bin" / config / project
        if output.exists():
            shutil.copytree(output, dest / "bin" / project, dirs_exist_ok=True)
    _save_intermediates(repo, config, dest / "obj", ("*.rsp", "*.dll", "*.pdb"))


def _snapshot_stage(repo: Path, config: str, dest: Path) -> Path:
    _save_intermediates(repo, config, dest / "obj", ("*.rsp",))
    compiler_dir = repo / "out" / "bin" / config / "Compiler"
    if not (compiler_dir / "gsc.dll").is_file():
        raise FixpointError(f"expected gsc.dll at {compiler_dir / 'gsc.dll'}")
    shutil.copytree(compiler_dir, dest / "Compiler", dirs_exist_ok=True)
    for subdir, dll in ASSEMBLIES:
        src = repo / "out" / "bin" / config / subdir / dll
        if not src.is_file():
            raise FixpointError(f"expected {dll} at {src}")
        shutil.copy2(src, dest / dll)
        for extension in (".pdb", ".xml"):
            companion = src.with_suffix(extension)
            if companion.is_file():
                shutil.copy2(companion, dest / companion.name)
    return dest / "Compiler" / "gsc.dll"


def compare_stage_directories(stage2_dir: Path, stage3_dir: Path) -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    mismatches: list[str] = []
    for _, dll in ASSEMBLIES:
        left_path = stage2_dir / dll
        right_path = stage3_dir / dll
        if not left_path.is_file():
            raise FixpointError(f"missing stage-2 assembly: {left_path}")
        if not right_path.is_file():
            raise FixpointError(f"missing stage-3 assembly: {right_path}")
        left, right, equal = pe.compare(left_path, right_path)
        results.append({
            "assembly": dll,
            "equal": equal,
            "stage2_normalized_sha256": left.normalized_sha256,
            "stage3_normalized_sha256": right.normalized_sha256,
            "stage2_raw_sha256": left.raw_sha256,
            "stage3_raw_sha256": right.raw_sha256,
        })
        if not equal:
            difference = pe.describe_difference(left_path, right_path)
            mismatches.append(
                f"{dll}: stage-2 normalized={left.normalized_sha256} (size={left.size}) "
                f"!= stage-3 normalized={right.normalized_sha256} (size={right.size}); {difference}"
            )
    if mismatches:
        raise FixpointError("stage-2/stage-3 fixpoint mismatch:\n  " + "\n  ".join(mismatches))
    return results


def _checkout_state(repo: Path) -> tuple[str, bytes, bytes]:
    try:
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip()
        # Build outputs and caller-selected evidence directories may be untracked.
        status = subprocess.check_output(
            ["git", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=no"], cwd=repo
        )
        changes = subprocess.check_output(
            ["git", "--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"], cwd=repo
        )
    except subprocess.CalledProcessError as error:
        raise FixpointError("could not read the Git checkout state") from error
    return head, status, hashlib.sha256(changes).digest()


def run_fixpoint(repo: Path = REPO, config: str = "Release", work_dir: Path | None = None) -> list[dict[str, object]]:
    start_head, start_status, start_diff = _checkout_state(repo)
    work_parent = work_dir or (Path.home() / ".cache" / "gsharp-fixpoint")
    scratch = work_parent.resolve() / f"run-{uuid4().hex}"
    outputs = tuple(_compiler_output_dirs(repo, config))
    if any(scratch.is_relative_to(path.resolve()) for path in outputs):
        raise FixpointError("--work-dir must be outside the Core and Compiler output directories")
    scratch.mkdir(mode=0o700, parents=True)
    stage = None
    try:
        env = {**os.environ, "GS_DEBUG_STACK": "1"}
        (scratch / "environment.json").write_text(json.dumps({
            "repo": str(repo),
            "configuration": config,
            "platform": platform.platform(),
            "cpu_count": os.cpu_count(),
            "dotnet": shutil.which("dotnet"),
            "variables": {key: env[key] for key in ENVIRONMENT_KEYS if key in env},
        }, indent=2) + "\n", encoding="utf-8")
        if (repo / "global.json").is_file():
            shutil.copy2(repo / "global.json", scratch)
        _run(["dotnet", "--info"], repo, scratch / "dotnet-info.log", env)

        compiler = None
        for number in (1, 2, 3):
            stage = scratch / f"stage{number}"
            stage.mkdir()
            # Existing outputs can come from different source.
            for path in outputs:
                if path.exists():
                    shutil.rmtree(path)
            _build_compiler(repo, config, stage, env, compiler)
            compiler = _snapshot_stage(repo, config, stage)
        stage = None
        end_head, end_status, end_diff = _checkout_state(repo)
        if (end_head, end_status, end_diff) != (start_head, start_status, start_diff):
            raise FixpointError(
                f"Git checkout changed during the build (HEAD {start_head} -> {end_head}; "
                f"tracked status changed: {start_status != end_status}; "
                f"tracked contents changed: {start_diff != end_diff}). "
                "Stage versions may differ. Rerun without changing the checkout."
            )
        results = compare_stage_directories(scratch / "stage2", scratch / "stage3")
        shutil.rmtree(scratch)
        return results
    except BaseException:
        print(f"Fixpoint evidence retained at {scratch}", file=sys.stderr)
        try:
            (scratch / "failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
            if stage is not None:
                _save_partial_outputs(repo, config, stage / "partial")
        except OSError as error:
            print(f"Could not save all fixpoint evidence: {error}", file=sys.stderr)
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="Release")
    parser.add_argument("--work-dir", type=Path, help="parent directory for failure evidence")
    parser.add_argument("--compare-only", nargs=2, metavar=("STAGE2_DIR", "STAGE3_DIR"))
    args = parser.parse_args(argv)
    try:
        if args.compare_only:
            results = compare_stage_directories(Path(args.compare_only[0]), Path(args.compare_only[1]))
        else:
            results = run_fixpoint(REPO, args.config, args.work_dir)
    except (FixpointError, pe.PeError, OSError) as exc:
        print(f"selfhost-fixpoint: {exc}", file=sys.stderr)
        return 1
    for row in results:
        print(f"{row['assembly']}: OK (normalized_sha256={row['stage2_normalized_sha256']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
