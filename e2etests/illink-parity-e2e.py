#!/usr/bin/env python3
"""ADR-0241 evidence gate 1: build-time versus ILLink parity over a corpus.

Each `.gs` file in `e2etests/illink-parity/` marks the trim analysis warnings it
expects with trailing comments on the reported line:

    // illink: IL2067                ILLink reports IL2067 on this line at publish.
    // build: IL2067                 gsc reports IL2067 on this line at build time.
    // build-only: IL2067 #1234      gsc reports IL2067 here and ILLink does not;
                                     a known subset violation tracked by the issue.

Several IDs in one marker are comma-separated, and one comment can hold several
markers (`// illink: IL2070 build-only: IL2067 #1234`). The harness compiles the corpus
with `gsc` (dotnet build) for each target, runs ILLink (dotnet publish --no-build), and
compares {file, ID, line} sets, never columns or timings:

1. ILLink's set equals the `illink:` markers, so the expected set is recorded.
2. The build-time set equals the `build:` markers.
3. The build-time set is a subset of ILLink's set (ADR-0241: build may
   under-report, never over-report), except for `build-only:` entries. Each of
   those must name its tracking issue, and the harness fails once the
   divergence is gone so that the marker is removed with the fix.

A later slice that enables a direct case adds its `build:` marker next to the
`illink:` marker, so rules 1 to 3 then assert equality for that case.
Add `-net10.0` or `-net11.0` to the marker when it applies only to that target.
To keep a long marker out of the expression, use `// next: ...` on the preceding line.
"""

import os
import pathlib
import platform
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CORPUS = ROOT / "e2etests" / "illink-parity"
TARGETS = ("net10.0", "net11.0")
MARKER = re.compile(r"\b(illink|build-only|build)(?:-(net\d+\.\d+))?:\s*(IL\d{4}(?:\s*,\s*IL\d{4})*)(?:\s+#(\d+))?")
# gsc: `path.gs(line,col,endLine,endCol): warning IL2026: ...`
# ILLink: `path.gs(line,col): Trim analysis warning IL2067: ...`
DIAGNOSTIC = re.compile(
    r"(?P<path>[^\s(][^(]*?\.gs)\((?P<line>\d+),\d+(?:,\d+,\d+)?\):\s+(?:Trim analysis\s+)?(?:warning|error)\s+(?P<id>IL\d{4})\b"
)


def runtime_identifier():
    system = platform.system()
    machine = platform.machine().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(machine)
    prefix = {"Darwin": "osx", "Linux": "linux", "Windows": "win"}.get(system)
    return f"{prefix}-{arch}" if prefix and arch else None


def expected_sets(target):
    expected = {"illink": set(), "build": set(), "build-only": set()}
    for source in sorted(CORPUS.glob("*.gs")):
        for number, text in enumerate(source.read_text(encoding="utf-8").splitlines(), start=1):
            if "//" not in text:
                continue
            comment = text[text.index("//"):]
            line = number + 1 if comment.startswith("// next: ") else number
            for match in MARKER.finditer(comment):
                kind, framework, ids, issue = match.groups()
                if framework is not None and framework not in TARGETS:
                    sys.exit(f"FAIL: {source.name}:{number}: unknown target {framework}")
                if (kind == "build-only") != (issue is not None):
                    sys.exit(f"FAIL: {source.name}:{number}: only `build-only:` markers name an issue, and they must")
                if framework is None or framework == target:
                    for diagnostic_id in ids.split(","):
                        expected[kind].add((source.name, line, diagnostic_id.strip()))
    return expected


def reported_set(output, corpus_names):
    reported = set()
    for match in DIAGNOSTIC.finditer(output):
        name = pathlib.PurePath(match.group("path").replace("\\", "/")).name
        if name in corpus_names:
            reported.add((name, int(match.group("line")), match.group("id")))
    return reported


def run(arguments, cwd):
    completed = subprocess.run(arguments, cwd=cwd, capture_output=True, text=True)
    output = completed.stdout + completed.stderr
    if completed.returncode != 0:
        print(output)
        sys.exit(f"FAIL: {' '.join(arguments)} exited {completed.returncode}")
    return output


def describe(entries):
    return "\n".join(f"  {name}:{line} {diagnostic_id}" for name, line, diagnostic_id in sorted(entries)) or "  (none)"


def compare(label, actual, expected):
    if actual == expected:
        return True
    print(f"FAIL: {label}")
    print(f" unexpected:\n{describe(actual - expected)}")
    print(f" missing:\n{describe(expected - actual)}")
    return False


def check_target(target, rid, package, scratch):
    print(f"=== {target}", flush=True)
    version = package.name[len("Gsharp.NET.Sdk."):-len(".nupkg")]
    scratch.mkdir()
    corpus_names = {source.name for source in CORPUS.glob("*.gs")}
    for source in CORPUS.glob("*.gs"):
        shutil.copy2(source, scratch / source.name)
    (scratch / "Directory.Build.props").write_text("<Project />\n")
    (scratch / "Directory.Build.targets").write_text("<Project />\n")
    (scratch / "NuGet.config").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<configuration><packageSources><clear />'
        f'<add key="local" value="{package.parent}" />'
        '<add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>\n'
    )
    # The corpus assembly is a trimmer root so ILLink analyzes every method, as the
    # build-time analysis does. ILLinkWarningLevel is explicit so the comparison does
    # not depend on the SDK default (#6818).
    (scratch / "Parity.gsproj").write_text(
        f'<Project Sdk="Gsharp.NET.Sdk/{version}"><PropertyGroup>'
        f"<TargetFramework>{target}</TargetFramework><OutputType>Exe</OutputType>"
        "<PublishTrimmed>true</PublishTrimmed><ILLinkWarningLevel>5</ILLinkWarningLevel>"
        "</PropertyGroup><ItemGroup><TrimmerRootAssembly Include=\"Parity\" /></ItemGroup></Project>\n"
    )
    common = ["-c", "Release", "-r", rid, "--self-contained", "-nologo", "-clp:NoSummary"]
    build = reported_set(run(["dotnet", "build", "Parity.gsproj", *common], scratch), corpus_names)
    illink = reported_set(
        run(["dotnet", "publish", "Parity.gsproj", "--no-build", *common, "-o", str(scratch / "publish")], scratch),
        corpus_names,
    )
    expected = expected_sets(target)
    ok = compare("ILLink set differs from the `illink:` markers", illink, expected["illink"])
    ok = compare(
        "build-time set differs from the `build:` and `build-only:` markers",
        build,
        expected["build"] | expected["build-only"],
    ) and ok
    if not build - expected["build-only"] <= illink:
        print(f"FAIL: build-time warnings that ILLink does not report:\n{describe(build - expected['build-only'] - illink)}")
        ok = False
    if expected["build-only"] & illink:
        print(f"FAIL: `build-only:` entries that ILLink now reports:\n{describe(expected['build-only'] & illink)}")
        ok = False
    print(f"ILLink ({len(illink)}):\n{describe(illink)}")
    print(f"build ({len(build)}):\n{describe(build)}")
    if ok:
        print(f"PASS: {len(corpus_names)} corpus files; the build-time set is a subset of ILLink's set "
              f"apart from {len(expected['build-only'])} tracked divergence(s).")
    return ok


def main():
    rid = runtime_identifier()
    if rid is None:
        print(f"SKIP: no trimming RID for {platform.system()}-{platform.machine()}")
        return
    package = pathlib.Path(os.environ["GSHARP_ILLINK_PARITY_SDK_PACKAGE"])
    scratch = pathlib.Path(os.environ["GSHARP_ILLINK_PARITY_SCRATCH"])
    results = [check_target(target, rid, package, scratch / target) for target in TARGETS]
    if not all(results):
        sys.exit(1)


if __name__ == "__main__":
    main()
