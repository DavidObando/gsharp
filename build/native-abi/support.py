"""Build probe artifacts in an isolated directory under the checkout."""

from pathlib import Path
import os
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
WINDOWS = sys.platform == "win32"


def gsharp(directory, name, source, *options, mode="handles"):
    directory.mkdir(parents=True, exist_ok=True)
    input_file = directory / (name + ".gs")
    output = directory / (name + ".dll")
    input_file.write_text(source, encoding="utf-8")
    sdks = subprocess.check_output(["dotnet", "--list-sdks"], text=True).splitlines()
    sdk = Path(next(line for line in reversed(sdks) if line.startswith("11.")).split("[", 1)[1][:-1]).parent
    packs = sorted((sdk / "packs/Microsoft.NETCore.App.Ref").glob("11.*/ref/net11.0"))
    refs = ["/r:" + str(path) for path in sorted(packs[-1].glob("*.dll"))]
    assert refs, "required .NET 11 reference pack"
    result = subprocess.run(
        ["dotnet", os.environ["GSHARP_ABI_GSC"], "/target:exe", "/targetframework:net11.0",
         f"/out:{output}", *refs, *options, str(input_file)],
        cwd=directory, capture_output=True, text=True, timeout=120,
        env=dict(os.environ, GSHARP_METADATA_MODEL=mode),
    )
    return result, output


def native_library(directory: Path, source: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "fixture.c").write_text(source, encoding="utf-8")
    if WINDOWS:
        name = "fixture.dll"
        command = ["cl", "/nologo", "/std:c11", "/W4", "/WX", "/LD", "fixture.c", "/link", f"/OUT:{name}"]
    else:
        mac = sys.platform == "darwin"
        name = "libfixture.dylib" if mac else "libfixture.so"
        command = [
            "cc", "-Wall", "-Wextra", "-Werror", "-fPIC",
            "-dynamiclib" if mac else "-shared", "fixture.c", "-o", name,
        ]
    subprocess.run(command, cwd=directory, check=True, timeout=60)
    return directory / name


def project(directory: Path, source: str, *, unsafe: bool = False, library: bool = False) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for file in ("Directory.Build.props", "Directory.Build.targets"):
        (directory / file).write_text("<Project />\n", encoding="utf-8")
    path = directory / "Probe.csproj"
    path.write_text(
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>'
        f'<TargetFramework>net11.0</TargetFramework><OutputType>{"Library" if library else "Exe"}</OutputType>'
        f'<AllowUnsafeBlocks>{str(unsafe).lower()}</AllowUnsafeBlocks>'
        '<TreatWarningsAsErrors>true</TreatWarningsAsErrors>'
        '</PropertyGroup></Project>\n',
        encoding="utf-8",
    )
    (directory / "Program.cs").write_text(source, encoding="utf-8")
    return path


def execute(path: Path, *arguments: str) -> None:
    subprocess.run(
        ["dotnet", "run", "--project", str(path), "-c", "Release", "--", *arguments],
        cwd=path.parent, check=True, timeout=120,
    )


def build(path: Path, *, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["dotnet", "build", str(path), "-c", "Release", "--nologo"],
        cwd=path.parent, check=check, timeout=120,
        capture_output=not check, text=True,
    )


def invoke(path: Path, *arguments: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["dotnet", str(path.parent / "bin/Release/net11.0/Probe.dll"), *arguments],
        cwd=path.parent, check=False, timeout=45, capture_output=True, text=True,
    )
