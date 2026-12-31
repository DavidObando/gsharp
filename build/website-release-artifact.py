#!/usr/bin/env python3
"""Verify and stage a website release patch on a clean, trusted checkout."""

import argparse
import hashlib
import html
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

OTHER_PATHS = {
    ".devcontainer/devcontainer.json",
    "docs/docs-authoring.md",
    "docs/sdk-usage.md",
    "samples/ConcurrencyPatterns/README.md",
    "samples/ConcurrencyPatterns/gsharp/Patterns.gsproj",
    "samples/Trail/Trail.gsproj",
}
RELEASE = "website/src/data/release.json"
EVIDENCE = "website/static/data/concurrency-checks.json"
HIGHLIGHTS_LIMIT = 12000
DIRECT_PATHS = OTHER_PATHS | {
    RELEASE, "website/README.md", "website/static/llms.txt", "website/versions.json",
    "website/src/data/historical-download-hashes.json",
}
DIFF_ARGS = (
    "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--cached", "HEAD", "--",
)


def git(root: Path, *args: str, env: dict | None = None) -> bytes:
    result = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", *args], cwd=root, env=env, capture_output=True,
    )
    if result.returncode:
        raise ValueError(f"git {args[0]} failed on the website release patch or checkout")
    return result.stdout


def validate_index(raw: bytes, version: str, docs_version: str, notes_only: bool) -> set[str]:
    snapshot = f"website/versioned_docs/version-{docs_version}"
    notes = {"website/docs/release-notes.md", f"{snapshot}/release-notes.md"}
    extra = DIRECT_PATHS | {
        EVIDENCE, f"website/versioned_sidebars/version-{docs_version}-sidebars.json",
        *download_paths(version),
    }
    records = raw.split(b"\0")
    if records.pop() != b"" or len(records) % 2:
        raise ValueError("invalid Git index change list")
    paths = set()
    for header, name in zip(records[::2], records[1::2]):
        path = name.decode("utf-8")
        parts = path.split("/")
        allowed = path in notes if notes_only else (
            path in extra
            or path.startswith(snapshot + "/")
            or (path.startswith("website/docs/") and path.endswith(".md"))
        )
        if (
            not allowed
            or (path != ".devcontainer/devcontainer.json" and any(not part or part.startswith(".") for part in parts))
            or "\\" in path
            or not path.isprintable()
        ):
            raise ValueError(f"unexpected website patch path: {path!r}")
        old_mode, new_mode, *_ = header[1:].split()
        if any(mode not in (b"000000", b"100644") for mode in (old_mode, new_mode)):
            raise ValueError(f"website patch changes a symlink or non-regular file: {path!r}")
        paths.add(path)
    return paths


def download_paths(version: str) -> set[str]:
    return {f"website/static/downloads/{name}-{version}.zip" for name in ("trail", "concurrency-patterns")}


def valid_sidebar(sidebars: object) -> bool:
    def doc_id(value: object) -> bool:
        return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*", value) is not None

    def items(value: object, depth: int) -> bool:
        return depth <= 12 and isinstance(value, list) and all(
            doc_id(item) or (
                isinstance(item, dict)
                and set(item) <= {"type", "label", "items", "link", "collapsed"}
                and item.get("type") == "category"
                and isinstance(item.get("label"), str)
                and ("collapsed" not in item or isinstance(item["collapsed"], bool))
                and (
                    "link" not in item or (
                        isinstance(item["link"], dict) and set(item["link"]) == {"type", "id"}
                        and item["link"]["type"] == "doc" and doc_id(item["link"]["id"])
                    )
                )
                and items(item.get("items"), depth + 1)
            ) for item in value
        )

    return (
        isinstance(sidebars, dict)
        and set(sidebars) == {"learnSidebar", "referenceSidebar", "toolingSidebar"}
        and all(items(value, 0) for value in sidebars.values())
    )


def trusted_highlights(file: Path, reviewed: str | None, *, regenerate: bool, reviewed_only: bool) -> str:
    if reviewed is not None and not regenerate:
        if len(reviewed.encode("utf-8")) > HIGHLIGHTS_LIMIT:
            raise ValueError("reviewed highlights exceed 12,000 bytes")
        return reviewed
    if reviewed_only:
        raise ValueError("the current release has no reviewed highlights block")
    with file.open("rb") as stream:
        data = stream.read(HIGHLIGHTS_LIMIT + 1)
    if len(data) > HIGHLIGHTS_LIMIT:
        raise ValueError("generated highlights exceed 12,000 bytes")
    text = data.decode("utf-8").strip()
    normalized = html.unescape(text)
    links = re.sub(r"\[[^\]\n]*]\((https?://[^)\s]+)\)", r"\1", normalized)
    closing = r"\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*[:\s]\s*"
    reference = r"(?:[a-z0-9_.-]+/[a-z0-9_.-]+)?#[0-9]+|https?://\S+"
    if re.search(closing + r"[\[<(*_`]*\s*(?:" + reference + ")", links, re.IGNORECASE):
        raise ValueError("generated highlights contain an issue-closing keyword")
    if (
        not text or re.search(r"(?m)^\s*(?:import|export)\b", normalized)
        or "<!--" in normalized or re.search(r"(?m)^#{1,2}\s", normalized)
        or any(ord(char) < 32 and char not in "\r\n\t" for char in text)
    ):
        raise ValueError("generated highlights are not plain release-note Markdown")
    return text


def rebuild_expected(root: Path, dest: Path, tag: str, published_at: str, highlights: str, notes_only: bool) -> None:
    bump = runpy.run_path(str(Path(__file__).with_name("bump-website-release.py")))
    version, docs_version = bump["parse_version"](tag)
    inputs = DIRECT_PATHS | {
        "website/docs", f"website/versioned_docs/version-{docs_version}",
        "website/static/downloads", "website/scripts/prepare-showcase.py",
        "samples/Trail", "samples/ConcurrencyPatterns",
    }
    for path in sorted(inputs):
        source, target = root / path, dest / path
        if not source.exists() or target.exists():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, target, symlinks=True, dirs_exist_ok=True)
        else:
            shutil.copy2(source, target)
    if notes_only:
        bump["refresh_website_highlights"](dest, json.loads((root / RELEASE).read_text()), highlights)
    else:
        commit, _ = bump["resolve_tag_metadata"](root, tag)
        bump["bump_website_release"](
            dest, tag=tag, commit=commit, published_at=published_at, highlights_md=highlights,
            skip_exec=True, generate_sidebar=False, git_root=root,
        )
        result = subprocess.run(
            [sys.executable, "-I", str(dest / "website/scripts/prepare-showcase.py")],
            cwd=dest, capture_output=True,
            env={key: value for key, value in os.environ.items() if key not in {"GH_TOKEN", "GITHUB_TOKEN"}},
        )
        if result.returncode:
            raise ValueError(f"could not rebuild the two downloads from trusted files for {version}")


def verify_outputs(root: Path, expected: Path, paths: set[str], index: dict, tag: str, notes_only: bool) -> None:
    version = tag[1:]
    docs_version = ".".join(version.split(".")[:2])
    snapshot = f"website/versioned_docs/version-{docs_version}"
    sidebar = f"website/versioned_sidebars/version-{docs_version}-sidebars.json"
    notes = {"website/docs/release-notes.md", f"{snapshot}/release-notes.md"}
    opaque = set() if notes_only else {sidebar, EVIDENCE}
    compare = notes if notes_only else DIRECT_PATHS | download_paths(version) | {
        p.relative_to(tree).as_posix()
        for tree in (root, expected)
        for prefix in ("website/docs", snapshot)
        for p in (tree / prefix).rglob("*")
        if p.is_file()
    }
    release = json.loads(git(root, "show", f":{RELEASE}", env=index))
    if not isinstance(release, dict) or release.get("tag") != tag:
        raise ValueError("the staged release.json does not match the independently resolved tag")
    if paths - (compare | opaque):
        raise ValueError("patch contains a file not produced by the trusted website bump")
    for name in sorted(compare):
        before = (root / name).read_bytes() if (root / name).is_file() else None
        wanted = (expected / name).read_bytes() if (expected / name).is_file() else None
        if name in paths:
            actual = git(root, "show", f":{name}", env=index) if wanted is not None else None
            if wanted is None and git(root, "ls-files", "-z", "--", name, env=index):
                raise ValueError(f"expected patch to remove {name}")
        else:
            actual = before
        if actual != wanted:
            raise ValueError(f"patch differs from the trusted website bump for {name}")
    if not notes_only:
        sidebars = json.loads(git(root, "show", f":{sidebar}", env=index))
        if not valid_sidebar(sidebars):
            raise ValueError("invalid versioned sidebar JSON")
        evidence = json.loads(git(root, "show", f":{EVIDENCE}", env=index))
        bundle = expected / f"website/static/downloads/concurrency-patterns-{version}.zip"
        ids = {p["id"] for p in json.loads((root / "samples/ConcurrencyPatterns/patterns.json").read_text())}
        if (
            not isinstance(evidence, dict)
            or evidence.get("sdkVersion") != version or evidence.get("schemaVersion") != 1
            or evidence.get("goRaceDetector") is not True
            or evidence.get("bundleSha256") != hashlib.sha256(bundle.read_bytes()).hexdigest()
            or {p["id"] for p in evidence.get("patterns", []) if p.get("passed") is True} != ids
        ):
            raise ValueError("concurrency evidence does not match the rebuilt bundle and release")


def validate_and_apply(
    root: Path, artifact: Path, tag: str, prev_tag: str, published_at: str, highlights: str, notes_only: bool,
) -> None:
    expected = {"website.patch", "highlights.md", "metadata.json"}
    if {p.name for p in artifact.iterdir()} != expected or any(
        p.is_symlink() or not p.is_file() for p in artifact.iterdir()
    ):
        raise ValueError("expected only regular website.patch, highlights.md, and metadata.json files")
    metadata = json.loads((artifact / "metadata.json").read_text(encoding="utf-8"))
    if not isinstance(metadata, dict) or metadata.get("tag") != tag or metadata.get("prev_tag") != prev_tag:
        raise ValueError("artifact tags do not match current main and the independently resolved release; rerun website sync")
    if git(root, "status", "--porcelain"):
        raise ValueError("the publish checkout must be clean")
    patch_path = str((artifact / "website.patch").resolve())
    patch = Path(patch_path).read_bytes()
    # Let Git parse its binary patch format without applying changes to the worktree.
    # Require the canonical diff back: no aliases, absolute paths or rename headers.
    git_dir = Path(git(root, "rev-parse", "--absolute-git-dir").decode().strip())
    with tempfile.TemporaryDirectory(dir=git_dir) as scratch:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(scratch) / "index"))
        git(root, "read-tree", "HEAD", env=env)
        if patch:
            try:
                git(root, "apply", "--cached", "--", patch_path, env=env)
            except ValueError as exc:
                raise ValueError("website patch does not apply to current main; rerun website sync") from exc
        version = tag[1:]
        paths = validate_index(
            git(root, "diff", "--cached", "--raw", "--no-renames", "-z", "HEAD", "--", env=env),
            version, ".".join(version.split(".")[:2]), notes_only,
        )
        if git(root, *DIFF_ARGS, env=env) != patch:
            raise ValueError("website patch is not canonical on current main; rerun website sync")
        expected = Path(scratch) / "expected"
        rebuild_expected(root, expected, tag, published_at, highlights, notes_only)
        verify_outputs(root, expected, paths, env, tag, notes_only)
    if patch:
        git(root, "apply", "--index", "--", patch_path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--prev-tag", required=True)
    parser.add_argument("--published-at", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--highlights-output", type=Path, required=True)
    parser.add_argument("--notes-only", action="store_true")
    parser.add_argument("--regenerate", action="store_true")
    parser.add_argument("--reviewed-only", action="store_true")
    args = parser.parse_args()
    try:
        editorial = runpy.run_path(str(Path(__file__).with_name("generate-release-highlights.py")))
        reviewed = editorial["reviewed_highlights"](editorial["fetch_release_body"](args.repo, args.tag))
        if (args.artifact / "highlights.md").is_symlink():
            raise ValueError("highlights artifact must be a regular file")
        highlights = trusted_highlights(
            args.artifact / "highlights.md", reviewed, regenerate=args.regenerate, reviewed_only=args.reviewed_only,
        )
        validate_and_apply(Path.cwd(), args.artifact, args.tag, args.prev_tag, args.published_at, highlights, args.notes_only)
        args.highlights_output.write_text(highlights.rstrip("\n") + "\n", encoding="utf-8")
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"error: rejected website release artifact: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
