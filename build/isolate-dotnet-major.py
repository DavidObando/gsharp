#!/usr/bin/env python3
"""Create an isolated .NET installation root containing only one major version.

GitHub-hosted runners often pre-install multiple .NET runtimes beside the SDK
added by actions/setup-dotnet. When testing major roll-forward (pure .NET 11
with no .NET 10 runtime) or backward compatibility (pure .NET 10 with no .NET
11 runtime), pre-installed runtimes in the shared DOTNET_ROOT can mask defects.

This script copies the native dotnet host binary (not a symlink, because the
host resolves realpath(argv[0]) to locate its root) and links only the
requested major version's sdk/, shared/, packs/, sdk-manifests/, and templates/
entries into --dest, then verifies with --list-sdks and --list-runtimes that
no other major version is visible.
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys


def _dotnet_exe_name() -> str:
    return "dotnet.exe" if os.name == "nt" else "dotnet"


def _link_dir(src: Path, dst: Path) -> None:
    if os.name == "nt":
        # Junctions work on Windows without administrator or Developer Mode privileges.
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
            capture_output=True,
            text=True,
        )
        if result.returncode == 0:
            return
        shutil.copytree(src, dst)
        return
    os.symlink(src, dst, target_is_directory=True)


def _matches_major(name: str, major: int) -> bool:
    return name.startswith(f"{major}.")


def detect_source_root() -> Path:
    exe = _dotnet_exe_name()
    env_root = os.environ.get("DOTNET_ROOT")
    if env_root:
        candidate = Path(env_root)
        if (candidate / exe).is_file() and (candidate / "sdk").is_dir():
            return candidate.resolve()
    which = shutil.which("dotnet")
    if which:
        candidate = Path(which).resolve().parent
        if (candidate / exe).is_file() and (candidate / "sdk").is_dir():
            return candidate
    raise RuntimeError("Could not locate source DOTNET_ROOT from DOTNET_ROOT or PATH.")


def isolate_major(source: Path, dest: Path, major: int) -> Path:
    source = source.resolve()
    dest = dest.resolve()
    if dest == source or source in dest.parents or dest in source.parents:
        raise ValueError(f"--dest ({dest}) must not overlap --source ({source})")

    exe = _dotnet_exe_name()
    host_binary = source / exe
    if not host_binary.is_file():
        raise RuntimeError(f"Missing host binary: {host_binary}")

    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)

    # Copy (never symlink) the host executable so realpath(argv[0]) stays inside dest.
    shutil.copy2(host_binary, dest / exe)

    host_dir = source / "host"
    if not host_dir.is_dir():
        raise RuntimeError(f"Missing host directory: {host_dir}")
    _link_dir(host_dir, dest / "host")

    for top in ("sdk", "sdk-manifests", "templates"):
        src_top = source / top
        if not src_top.is_dir():
            continue
        dst_top = dest / top
        dst_top.mkdir(exist_ok=True)
        for entry in sorted(src_top.iterdir(), key=lambda p: p.name):
            if entry.is_dir() and _matches_major(entry.name, major):
                _link_dir(entry, dst_top / entry.name)

    src_shared = source / "shared"
    if not src_shared.is_dir():
        raise RuntimeError(f"Missing shared directory: {src_shared}")
    dst_shared = dest / "shared"
    dst_shared.mkdir(exist_ok=True)
    for framework in sorted(src_shared.iterdir(), key=lambda p: p.name):
        if not framework.is_dir():
            continue
        matched = [v for v in sorted(framework.iterdir(), key=lambda p: p.name)
                   if v.is_dir() and _matches_major(v.name, major)]
        if matched:
            dst_fw = dst_shared / framework.name
            dst_fw.mkdir(exist_ok=True)
            for version_dir in matched:
                _link_dir(version_dir, dst_fw / version_dir.name)

    src_packs = source / "packs"
    if src_packs.is_dir():
        dst_packs = dest / "packs"
        dst_packs.mkdir(exist_ok=True)
        for pack in sorted(src_packs.iterdir(), key=lambda p: p.name):
            if not pack.is_dir():
                continue
            if pack.name == "NETStandard.Library.Ref":
                _link_dir(pack, dst_packs / pack.name)
                continue
            matched = [v for v in sorted(pack.iterdir(), key=lambda p: p.name)
                       if v.is_dir() and _matches_major(v.name, major)]
            if matched:
                dst_pack = dst_packs / pack.name
                dst_pack.mkdir(exist_ok=True)
                for version_dir in matched:
                    _link_dir(version_dir, dst_pack / version_dir.name)

    for extra in ("library-packs", "metadata"):
        src_extra = source / extra
        if src_extra.is_dir():
            _link_dir(src_extra, dest / extra)

    return dest


def verify_isolated(dest: Path, major: int, run=subprocess.run) -> tuple[list[str], list[str]]:
    exe = dest / _dotnet_exe_name()
    env = dict(os.environ)
    env.pop("DOTNET_ROLL_FORWARD", None)
    for arch_var in ("DOTNET_ROOT_X64", "DOTNET_ROOT_ARM64", "DOTNET_ROOT_X86"):
        env.pop(arch_var, None)
    env["DOTNET_ROOT"] = str(dest)
    env["DOTNET_MULTILEVEL_LOOKUP"] = "0"
    env["DOTNET_HOST_PATH"] = str(exe)
    env["PATH"] = f"{dest}{os.pathsep}{env.get('PATH', '')}"

    sdks_proc = run([str(exe), "--list-sdks"], cwd=dest, env=env, capture_output=True, text=True, check=True)
    runtimes_proc = run([str(exe), "--list-runtimes"], cwd=dest, env=env, capture_output=True, text=True, check=True)

    sdks = [line.strip() for line in sdks_proc.stdout.splitlines() if line.strip()]
    runtimes = [line.strip() for line in runtimes_proc.stdout.splitlines() if line.strip()]

    if not sdks:
        raise RuntimeError(f"No .NET {major}.x SDK visible in isolated root {dest}")
    for line in sdks:
        version = line.split(" ", 1)[0]
        if not _matches_major(version, major):
            raise RuntimeError(f"Unexpected non-{major}.x SDK visible in isolated root {dest}: {line}")

    has_netcore = False
    for line in runtimes:
        parts = line.split(" ", 2)
        if len(parts) < 2:
            raise RuntimeError(f"Unexpected --list-runtimes line: {line}")
        name, version = parts[0], parts[1]
        if not _matches_major(version, major):
            raise RuntimeError(f"Unexpected non-{major}.x runtime visible in isolated root {dest}: {line}")
        if name == "Microsoft.NETCore.App":
            has_netcore = True
    if not has_netcore:
        raise RuntimeError(f"Microsoft.NETCore.App {major}.x runtime not visible in isolated root {dest}")

    return sdks, runtimes


def write_github_env(dest: Path) -> None:
    exe = dest / _dotnet_exe_name()
    github_env = os.environ.get("GITHUB_ENV")
    if github_env:
        with open(github_env, "a", encoding="utf-8") as handle:
            handle.write(f"DOTNET_ROOT={dest}\n")
            for arch_var in ("DOTNET_ROOT_X64", "DOTNET_ROOT_ARM64", "DOTNET_ROOT_X86"):
                if os.environ.get(arch_var):
                    handle.write(f"{arch_var}={dest}\n")
            handle.write("DOTNET_MULTILEVEL_LOOKUP=0\n")
            handle.write(f"DOTNET_HOST_PATH={exe}\n")
    github_path = os.environ.get("GITHUB_PATH")
    if github_path:
        with open(github_path, "a", encoding="utf-8") as handle:
            handle.write(f"{dest}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--major", type=int, required=True, help="Major .NET version to expose (e.g. 10 or 11)")
    parser.add_argument("--dest", type=Path, required=True, help="Destination directory for isolated DOTNET_ROOT")
    parser.add_argument("--source", type=Path, default=None, help="Source DOTNET_ROOT (auto-detected if omitted)")
    parser.add_argument("--github-env", action="store_true", help="Export DOTNET_ROOT/PATH into GITHUB_ENV and GITHUB_PATH")
    args = parser.parse_args(argv)

    source = args.source if args.source is not None else detect_source_root()
    dest = isolate_major(source, args.dest, args.major)
    sdks, runtimes = verify_isolated(dest, args.major)
    print(f"Isolated .NET {args.major} root at {dest} (from {source})")
    print("SDKs:")
    for line in sdks:
        print(f"  {line}")
    print("Runtimes:")
    for line in runtimes:
        print(f"  {line}")
    if args.github_env:
        write_github_env(dest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
