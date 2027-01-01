#!/usr/bin/env python3
"""Check that every reference to "the latest published release" agrees.

A G# release version lives in many hand-edited places: the website's install
page, the Trail tutorial and its downloadable zip, the showcase samples' SDK
pins, the evidence JSON the website tests read, and copy-paste examples in the
docs. Nothing tied them together outside the website's own content tests (which
only run when `website/**` or `samples/**` changes, and only cover part of the
set), so a release bump that missed one left a stale pin behind.

Source of truth: `website/src/data/release.json` `version`. It is the value
the website renders, the value `website/scripts/prepare-showcase.py` and the
`website/tests/verify-*.py` checks restore from nuget.org, and it only changes
in the post-publish docs PR (docs/release/version-bump-checklist.md). The newest
`v*` Git tag is NOT used: a tag is pushed before that docs PR can land (the
website verifiers need the package on nuget.org first), so comparing against
the tag would turn every PR red during the release window.

The check has four parts:

  1. structure  release.json is self-consistent (tag == "v" + version, the
                version belongs to docsVersion), versions.json's newest
                snapshot is docsVersion, and version.json's base is not older.
  2. tracked    Each entry in TRACKED names a file and a pattern for a
                reference that must equal the release version, with a minimum
                match count so a moved file or reworded sentence fails loudly
                instead of passing vacuously.
  3. sweep      Every tracked text file in the repository is scanned for a
                package-qualified version pin (`Gsharp.NET.Sdk/X`,
                `Gsharp.Templates::X`, `"Gsharp.NET.Sdk": "X"`, ...). A pin to
                any other version must be covered by an ALLOWED entry naming
                the path, the exact version and the reason it is intentionally
                not the latest release. An ALLOWED entry that matches nothing
                is itself an error, so the list cannot rot.
  4. evidence   The release's downloads exist. Explicit historical archives
                and authentic editor evidence retain their original hashes;
                unknown versioned downloads are rejected.

Usage: check-release-version-refs.py [--root DIR]

Exit status 0 when everything agrees, 1 with one line per finding otherwise,
2 when the files cannot be listed (not a Git working tree, or no git).
build/test-check-release-version-refs.py proves each part can fail.
"""

from __future__ import annotations

import argparse
import fnmatch
import functools
import hashlib
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

CHECKLIST = "docs/release/version-bump-checklist.md"
RELEASE_JSON = "website/src/data/release.json"
VERSIONS_JSON = "website/versions.json"
VERSION_JSON = "version.json"
DOWNLOADS = "website/static/downloads/"
DOWNLOAD_HASHES = "website/src/data/historical-download-hashes.json"

# Original assets and independently verified prior-cut bundles retain their provenance.
# JSON is hashed with canonical LF, just as Git stores it.
HISTORICAL_FILES = {
    DOWNLOADS + "trail-0.6.174.zip":
        "7f3dd6954b49b0de28a4e2ba8281a8f27fc88c46673ffdedcbdfaff12129b88a",
    DOWNLOADS + "concurrency-patterns-0.6.174.zip":
        "09b550c1a9d330e396967d24e5b4a3d62e20ad409aa70e0336468ac508a8591b",
    DOWNLOADS + "trail-0.6.85.zip":
        "252281f4326aeb2db8c2716f90f9bd23eee9577e066bf148d41b5b917bf2f2e6",
    DOWNLOADS + "concurrency-patterns-0.6.85.zip":
        "96270823d8abb488196f076c1eff88a0bc0130364c090276d2dabd54cbe16298",
    DOWNLOADS + "trail-0.5.767.zip":
        "1a67c00832ef1075d28e0d33aeacbc8bd6edaafefafba78681acb08012f18b5e",
    DOWNLOADS + "concurrency-patterns-0.5.767.zip":
        "199020dd2e5bc2e67f90564f46381ccd46e6a90705832a664d0e3b9ea12ccaf8",
    DOWNLOADS + "trail-0.5.212.zip":
        "25fa37c2a1e6cd1d943319163406d43f80b40a104f46ff22d479d32cbaa15241",
    DOWNLOADS + "concurrency-patterns-0.5.212.zip":
        "bc226ae9bddc11fcd4d2ed670f8260ee1acbed3ffaee73c94883e20e6ef96903",
    "website/static/img/trail-editor.json":
        "15bf8041a8216375a72126080118c5344087e437682cc01d004a9a7fbdb0c942",
    "website/static/img/trail-completion.png":
        "2fe303f38ff6954ed4197fb7f4e41689f7f3b858da2896f42ee2dd8266669dde",
    "website/static/img/trail-output.png":
        "908a9456f70ffe450834cbce1041bfae46350a3c8490a9c4316eea535172f5b9",
    DOWNLOADS + "trail-0.4.591.zip":
        "f6f18542d7c02e29caefdbab065d89b5c81a3ddb803a3dba96d7f26deebb225b",
    DOWNLOADS + "concurrency-patterns-0.4.591.zip":
        "7f4592ef17c43a8c12ed727ab43ce2bf2b421426bc8474d11c5123cf9a52a89b",
    DOWNLOADS + "trail-0.5.199.zip":
        "5c71f443c6447e884bc50cc79df238863b1d359c8def8db5afd3ab34f7a53a4d",
    DOWNLOADS + "concurrency-patterns-0.5.199.zip":
        "bcc0fd1ab5c708fe7ea6338f82087e703123ea535d1438029ca30b30f7d5d7cf",
}

# A whole NuGet version token: three or four numeric parts and an optional
# prerelease suffix ending in an alphanumeric. Matching the whole token matters:
# `0.4.591.1` must be read as itself, not accepted as its `0.4.591` prefix, and
# a sentence-ending `0.4.591.` must still read as `0.4.591`.
VER = r"\d+(?:\.\d+){2,3}(?:-[0-9A-Za-z](?:[0-9A-Za-z.-]*[0-9A-Za-z])?)?"

# Package-qualified pins. Each alternative separates a published package id
# from a version the way a project file, global.json, a template install, a
# tool install or a PackageReference does.
PIN = re.compile(
    r"(?i)\bgsharp\.(?:net\.sdk|templates|repl|gsfmt|cs2gs|codeanalysis\.analyzers\.testing)"
    r"(?:\s*/\s*|::|\"\s*:\s*\"|\"\s+version=\"|\s+--version\s+)"
    r"(?P<v>" + VER + r")"
)


@dataclass(frozen=True)
class Tracked:
    """A reference that must equal the release version.

    ``pattern`` is a regex with one capture group for the version; ``{V}`` in
    it expands to VER. ``path`` may contain ``{D}``, the docs version.
    ``optional`` entries are checked only when the file exists: a snapshot
    cut after a page left ``website/docs`` no longer has that page.
    ``first_only`` checks the latest release section without relabeling history.
    """

    path: str
    pattern: str
    minimum: int
    why: str
    optional: bool = False
    first_only: bool = False


@dataclass(frozen=True)
class Allowed:
    """A package-qualified pin that intentionally is not the latest release."""

    glob: str
    versions: frozenset[str]  # empty set means "any version"
    why: str


# Pages whose release references must agree in both the development docs
# (website/docs) and the default released snapshot
# (website/versioned_docs/version-<docsVersion>): the snapshot is what /docs
# serves, so a stale reference there is the one most readers see.
DOC_PAGES: tuple[tuple[str, str, str], ...] = (
    ("getting-started/install.md", r"published \*\*({V})\*\*",
     "install page names the release it installs"),
    ("getting-started/install.md", r"Gsharp\.Templates::({V})", "template install command"),
    ("getting-started/install.md", r"Gsharp\.NET\.Sdk/({V})", "project-file example"),
    ("tutorials/trail.md", r"G# SDK ({V})", "Trail verified-example banner"),
    ("tutorials/trail.md", r"Trail for SDK ({V})", "Trail download link text"),
    ("tutorials/trail.md", r"/downloads/trail-({V})\.zip", "Trail download link target"),
    ("tooling/sdk-projects.md", r"\"Gsharp\.NET\.Sdk\":\s*\"({V})\"", "global.json pin example"),
)

TRACKED: tuple[Tracked, ...] = (
    *(Tracked(f"{root}/{page}", pattern, 1, f"{label}: {why}")
      for root, label in (("website/docs", "docs"),
                          ("website/versioned_docs/version-{D}", "default snapshot"))
      for page, pattern, why in DOC_PAGES),
    Tracked("website/docs/release-notes.md", r"installation/download examples target \*\*({V})\*\*", 1,
            "release notes name the release the website installs"),
    Tracked("website/versioned_docs/version-{D}/release-notes.md", r"^## ({V}) \([^)]+\)$", 1,
            "default snapshot release notes are headed by their release", first_only=True),
    Tracked("website/versioned_docs/version-{D}/release-notes.md",
            r"This snapshot is grounded in \[`v({V})`\]", 1,
            "default snapshot names its source tag", first_only=True),
    Tracked("docs/docs-authoring.md", r"snapshot is based on `v({V})`", 1,
            "names the tag the default snapshot was refreshed from"),
    # Snapshots cut before the guide moved to docs/ keep their own copy.
    Tracked("website/versioned_docs/version-{D}/contributing/docs-authoring.md",
            r"refreshed against `v({V})`", 1,
            "default snapshot names the tag it was refreshed from", optional=True),
    Tracked("website/README.md", r"refreshed from `v({V})`", 1,
            "names the tag the default snapshot was refreshed from"),
    Tracked("website/static/data/concurrency-checks.json", r"\"sdkVersion\":\s*\"({V})\"", 1,
            "evidence from website/tests/verify-concurrency-patterns.py"),
    Tracked("samples/Trail/Trail.gsproj", r"Sdk=\"Gsharp\.NET\.Sdk/({V})\"", 1,
            "packaged into the Trail download"),
    Tracked("samples/ConcurrencyPatterns/gsharp/Patterns.gsproj",
            r"Sdk=\"Gsharp\.NET\.Sdk/({V})\"", 1, "packaged into the patterns download"),
    Tracked("samples/ConcurrencyPatterns/README.md", r"`Gsharp\.NET\.Sdk/({V})`", 1,
            "packaged into the patterns download"),
    Tracked("docs/sdk-usage.md", r"\"Gsharp\.NET\.Sdk\":\s*\"({V})\"", 1,
            "global.json pin example"),
)

ALLOWED: tuple[Allowed, ...] = (
    Allowed("docs/adr/0208-narrowing-probe-corpus.md", frozenset({"0.5.212"}),
            "historical narrowing probe results were measured with this compiler"),
    Allowed("docs/compiler-architecture-and-performance-study.md", frozenset({"0.5.212"}),
            "historical profiling inputs and replay commands retain their measured compiler"),
    Allowed("src/vscode-gsharp/src/test/projectLayout.test.ts", frozenset({"0.5.212"}),
            "synthetic project-layout fixtures test XML metadata, not SDK restoration"),
    Allowed("website/versioned_docs/*", frozenset(),
            "released documentation snapshots keep the commands of their own release; "
            "the default snapshot's release-facing refs are TRACKED separately"),
    Allowed("src/vs-gsharp/templates/Project/*", frozenset({"0.3.159"}),
            "placeholder: VsGsharp.csproj's BuildGSharpTemplates target XmlPokes "
            "Sdk=\"Gsharp.NET.Sdk/$(NuGetPackageVersion)\" into every template at VSIX build"),
    Allowed("src/vs-gsharp/test/ProjectDebugFixtures/*", frozenset({"0.3.159"}),
            "Visual Studio debug fixtures pinned to a published SDK on purpose"),
    Allowed("src/vs-gsharp/test/TestExplorerFixtures/*", frozenset({"0.3.159"}),
            "Test Explorer fixtures pinned to a published SDK on purpose; "
            "TestExplorerFixtureContractTests asserts the pin"),
    Allowed("src/vs-gsharp/test/VsGsharp.UnitTests/TestExplorerFixtureContractTests.cs",
            frozenset({"0.3.159"}), "the contract test that asserts the fixture pin"),
    Allowed("src/vscode-gsharp/test/live/suite/index.js", frozenset({"0.3.159"}),
            "live VS Code test project, pinned with the Test Explorer fixtures"),
    Allowed("samples/HotReload/global.json", frozenset({"0.3.356"}),
            "placeholder: e2etests/hot-reload-e2e.sh rewrites it to the locally built "
            "SDK and restores it on exit"),
    Allowed("global.json", frozenset({"0.6.385"}),
            "the bootstrap pin: the repository's G# source is compiled by a published SDK "
            "(CONTRIBUTING.md, N-1 rule), independently of the website's release"),
    Allowed("test/InternalAnalyzers.Tests/InternalAnalyzers.Tests.gsproj", frozenset({"0.5.460-g21e3f30fa3"}),
            "the analyzer-testing package is restored at the bootstrap pin of global.json"),
    Allowed("build/core-crash-diagnostics.py", frozenset({"0.5.460-g21e3f30fa3"}),
            "the #5393 crash-diagnostic provenance check requires the bootstrap pin of global.json"),
    Allowed("build/test-core-crash-diagnostics.py", frozenset({"0.5.460-g21e3f30fa3"}),
            "the provenance check's test fixtures use the bootstrap pin of global.json"),
    Allowed("tools/cs2gs/Cs2Gs.Tests/*", frozenset(),
            "synthetic versions in cs2gs project-transformer test data"),
    Allowed("build/test-selfhost-pack-stage1.py", frozenset(),
            "synthetic versions in the stage-1 SDK pack script's unit-test fixtures"),
    Allowed("build/test-bump-website-release.py", frozenset(),
            "synthetic versions in the website release bumper's unit-test fixtures"),
    Allowed("build/test-selfhost-stage2.py", frozenset({"0.4.591"}),
            "fixed published pin and override-rejection inputs in the stage-2 controller's "
            "isolated test fixtures, not the SDK used to build the repository"),
)

SKIPPED_SUFFIXES = (".lock.json", "package-lock.json", ".zip", ".png", ".jpg", ".jpeg",
                    ".gif", ".ico", ".webp", ".woff", ".woff2", ".ttf", ".nupkg", ".dll",
                    ".snk", ".pdf")


@dataclass
class Tree:
    """The files to check: a checkout, optionally with in-memory edits.

    ``overlay`` maps a repo-relative path to replacement text, or to None to
    delete it; paths not in the checkout are added. The tests use it to
    mutate one reference at a time without touching the working tree.
    """

    root: Path
    overlay: dict[str, str | None] = field(default_factory=dict)

    def paths(self) -> list[str]:
        result = set(_listed(self.root))
        for path, text in self.overlay.items():
            if text is None:
                result.discard(path)
            else:
                result.add(path)
        return sorted(result)

    def read(self, path: str) -> str | None:
        if path in self.overlay:
            return self.overlay[path]
        return _read(self.root, path)

    def read_bytes(self, path: str) -> bytes | None:
        if path in self.overlay:
            text = self.overlay[path]
            return text.encode("utf-8") if text is not None else None
        file = self.root / path
        return file.read_bytes() if file.is_file() else None

    def pins(self, path: str) -> tuple[tuple[str, int], ...]:
        """(version, line) of every package-qualified pin in the file."""
        if path in self.overlay:
            return _scan(self.overlay[path])
        return _pins(self.root, path)


def _scan(text: str | None) -> tuple[tuple[str, int], ...]:
    if text is None:
        return ()
    return tuple((m.group("v"), line_of(text, m.start("v"))) for m in PIN.finditer(text))


@functools.cache
def _pins(root: Path, path: str) -> tuple[tuple[str, int], ...]:
    return _scan(_read(root, path))


@functools.cache
def _listed(root: Path) -> tuple[str, ...]:
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True
    ).stdout.decode("utf-8", errors="surrogateescape").split("\0")
    return tuple(p for p in listed if p and (root / p).is_file())


@functools.cache
def _read(root: Path, path: str) -> str | None:
    """Text of a checkout file, or None when it is missing or binary."""
    file = root / path
    if not file.is_file():
        return None
    data = file.read_bytes()
    if b"\0" in data[:8192]:
        return None
    # Normalise CRLF so `$`-anchored patterns behave the same on a Windows checkout.
    return data.decode("utf-8", errors="surrogateescape").replace("\r\n", "\n")


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def major_minor(version: str) -> tuple[int, int]:
    parts = version.split(".")
    return int(parts[0]), int(parts[1])


def check(tree: Tree) -> list[str]:
    """Return one line per finding.

    Raises OSError or CalledProcessError when the files cannot be listed (not
    a Git working tree, or no git); main() turns that into exit status 2.
    """
    problems: list[str] = []
    paths = tree.paths()

    release_text = tree.read(RELEASE_JSON)
    if release_text is None:
        return [f"{RELEASE_JSON}: missing; it is the source of truth for the release version"]
    try:
        release = json.loads(release_text)
    except json.JSONDecodeError as error:
        return [f"{RELEASE_JSON}: invalid JSON: {error}"]
    if not isinstance(release, dict):
        return [f"{RELEASE_JSON}: expected a JSON object"]
    version = str(release.get("version", ""))
    docs_version = str(release.get("docsVersion", ""))
    if not re.fullmatch(VER, version):
        return [f"{RELEASE_JSON}: version {version!r} is not a NuGet version"]
    if not re.fullmatch(r"\d+\.\d+", docs_version):
        return [f"{RELEASE_JSON}: docsVersion {docs_version!r} is not a major.minor snapshot name"]

    # 1. structure
    if release.get("tag") != f"v{version}":
        problems.append(f"{RELEASE_JSON}: tag {release.get('tag')!r} != 'v{version}'")
    if not version.startswith(docs_version + "."):
        problems.append(
            f"{RELEASE_JSON}: version {version} does not belong to docsVersion {docs_version!r}")
    versions_text = tree.read(VERSIONS_JSON)
    if versions_text is None:
        problems.append(f"{VERSIONS_JSON}: missing")
    else:
        try:
            versions = json.loads(versions_text)
        except json.JSONDecodeError as error:
            problems.append(f"{VERSIONS_JSON}: invalid JSON: {error}")
        else:
            if not isinstance(versions, list) or not versions:
                problems.append(f"{VERSIONS_JSON}: expected a non-empty JSON array, found {versions!r}")
            elif versions[0] != docs_version:
                problems.append(
                    f"{VERSIONS_JSON}: newest snapshot {versions[0]!r} != release docsVersion "
                    f"{docs_version!r}")
    version_json = tree.read(VERSION_JSON)
    if version_json is None:
        problems.append(f"{VERSION_JSON}: missing")
    else:
        # version.json is JSON with comments, so read the one field directly.
        found = re.search(r'"version"\s*:\s*"([^"]*)"', version_json)
        base = found.group(1) if found else ""
        if not re.fullmatch(r"\d+\.\d+", base) or major_minor(base) < major_minor(version):
            problems.append(
                f"{VERSION_JSON}: version base {base!r} is older than the released {version}")

    # 2. tracked references
    for entry in TRACKED:
        path = entry.path.replace("{D}", docs_version)
        text = tree.read(path)
        if text is None:
            if not entry.optional:
                problems.append(f"{path}: missing (tracked: {entry.why})")
            continue
        pattern = re.compile(entry.pattern.replace("{V}", VER), re.MULTILINE)
        matches = list(pattern.finditer(text))
        if entry.first_only:
            matches = matches[:1]
        if len(matches) < entry.minimum:
            problems.append(
                f"{path}: expected at least {entry.minimum} match(es) of /{entry.pattern}/, "
                f"found {len(matches)} (tracked: {entry.why})")
        for match in matches:
            if match.group(1) != version:
                problems.append(
                    f"{path}:{line_of(text, match.start(1))}: {match.group(1)} != release "
                    f"{version} ({entry.why})")

    # 3. sweep for package-qualified pins
    used: set[Allowed] = set()
    for path in paths:
        if path.endswith(SKIPPED_SUFFIXES):
            continue
        for found, line in tree.pins(path):
            allowed = next(
                (a for a in ALLOWED
                 if fnmatch.fnmatchcase(path, a.glob) and (not a.versions or found in a.versions)),
                None)
            if allowed is not None:
                used.add(allowed)
            if found == version:
                continue
            if allowed is None:
                problems.append(
                    f"{path}:{line}: pins {found}, release is "
                    f"{version}; update it or add an ALLOWED entry with the reason")
    for entry in ALLOWED:
        if entry not in used:
            problems.append(
                f"build/check-release-version-refs.py: ALLOWED entry {entry.glob} "
                f"{sorted(entry.versions) or '(any)'} matches nothing; remove it")

    # 4. current downloads and immutable historical evidence
    zip_pattern = re.compile(r"(trail|concurrency-patterns)-(" + VER + r")\.zip")
    historical = HISTORICAL_FILES.copy()
    try:
        hashes = json.loads(tree.read(DOWNLOAD_HASHES) or "null")
        if not isinstance(hashes, dict) or not all(
            zip_pattern.fullmatch(name) and isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest)
            for name, digest in hashes.items()
        ):
            raise ValueError("expected ZIP filenames and SHA-256 digests")
        for name, digest in hashes.items():
            path = DOWNLOADS + name
            if path in historical and historical[path] != digest:
                raise ValueError(f"{name} cannot replace the original digest")
            historical[path] = digest
    except ValueError as exc:
        problems.append(f"{DOWNLOAD_HASHES}: {exc}")
    downloads = {p[len(DOWNLOADS):] for p in paths if p.startswith(DOWNLOADS)}
    expected = {f"trail-{version}.zip", f"concurrency-patterns-{version}.zip"}
    expected.update(p[len(DOWNLOADS):] for p in historical if p.startswith(DOWNLOADS))
    for name in sorted(expected - downloads):
        problems.append(f"{DOWNLOADS}{name}: missing (website/scripts/prepare-showcase.py writes it)")
    for name in sorted(downloads - expected):
        if zip_pattern.fullmatch(name):
            problems.append(f"{DOWNLOADS}{name}: download for a release other than {version}; delete it")
    for path, expected_hash in historical.items():
        data = tree.read_bytes(path)
        if data is None:
            problems.append(f"{path}: missing historical evidence")
            continue
        if path.endswith(".json"):
            data = data.replace(b"\r\n", b"\n")
        if hashlib.sha256(data).hexdigest() != expected_hash:
            problems.append(f"{path}: historical evidence hash changed; do not relabel or regenerate it")

    return problems


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args(argv)
    tree = Tree(args.root.resolve())
    try:
        problems = check(tree)
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Cannot list the files to check under {tree.root}: this check needs a Git "
              f"working tree and the git executable ({error}).")
        return 2
    if problems:
        print(f"Release version references disagree with {RELEASE_JSON}:")
        for problem in problems:
            print(f"  {problem}")
        print(f"See {CHECKLIST} for what to edit in a release.")
        return 1
    # No problems means check() parsed release.json successfully.
    release = json.loads(tree.read(RELEASE_JSON) or "{}")["version"]
    print(f"Release version references agree: {release} "
          f"({len(TRACKED)} tracked references, {len(ALLOWED)} allow-list entries).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
