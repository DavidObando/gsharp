#!/usr/bin/env python3
"""Verify and stage a website release patch on a clean, trusted checkout."""

import argparse
import json
import os
import re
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


def validate_index(raw: bytes) -> None:
    records = raw.split(b"\0")
    if records.pop() != b"" or len(records) % 2:
        raise ValueError("invalid Git index change list")
    for header, name in zip(records[::2], records[1::2]):
        path = name.decode("utf-8")
        parts = path.split("/")
        if (
            not (path.startswith("website/") or path in OTHER_PATHS)
            or any(part.lower() in {"", ".", "..", ".git", ".gitattributes", ".gitmodules"} for part in parts)
            or "\\" in path
            or not path.isprintable()
        ):
            raise ValueError(f"unexpected website patch path: {path!r}")
        old_mode, new_mode, *_ = header[1:].split()
        if any(mode not in (b"000000", b"100644", b"100755") for mode in (old_mode, new_mode)):
            raise ValueError(f"website patch changes a symlink or non-regular file: {path!r}")


def validate_and_apply(
    root: Path, artifact: Path, base: str, tag: str, prev_tag: str, main_tip: str | None = None,
) -> None:
    expected = {"website.patch", "highlights.md", "metadata.json"}
    if {p.name for p in artifact.iterdir()} != expected or any(
        p.is_symlink() or not p.is_file() for p in artifact.iterdir()
    ):
        raise ValueError("expected only regular website.patch, highlights.md, and metadata.json files")
    if not re.fullmatch(r"[a-f0-9]{40}", base) or git(root, "rev-parse", "HEAD").decode().strip() != base:
        raise ValueError("the checkout does not match the prepared main commit; rerun website sync")
    if main_tip and main_tip != base:
        release_json = "website/src/data/release.json"
        if not re.fullmatch(r"[a-f0-9]{40}", main_tip) or (
            git(root, "show", f"{main_tip}:{release_json}") != git(root, "show", f"{base}:{release_json}")
        ):
            raise ValueError("main changed the website release after preparation; rerun website sync")
    if json.loads((artifact / "metadata.json").read_text(encoding="utf-8")) != {
        "base": base, "tag": tag, "prev_tag": prev_tag,
    }:
        raise ValueError("artifact metadata does not match the prepared main commit and release tags")
    if git(root, "status", "--porcelain", "--untracked-files=no"):
        raise ValueError("the publish checkout must be clean")
    (artifact / "highlights.md").read_text(encoding="utf-8")
    patch_path = str((artifact / "website.patch").resolve())
    patch = Path(patch_path).read_bytes()
    if not patch:
        return

    # Let Git parse its binary patch format without applying changes to the worktree.
    # Require the canonical diff back: no aliases, absolute paths or rename headers.
    git_dir = Path(git(root, "rev-parse", "--absolute-git-dir").decode().strip())
    with tempfile.TemporaryDirectory(dir=git_dir) as scratch:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(scratch) / "index"))
        git(root, "read-tree", "HEAD", env=env)
        git(root, "apply", "--cached", "--", patch_path, env=env)
        validate_index(git(root, "diff", "--cached", "--raw", "--no-renames", "-z", "HEAD", "--", env=env))
        if git(root, *DIFF_ARGS, env=env) != patch:
            raise ValueError("website patch is not a canonical Git diff; renames and path aliases are not allowed")
        if main_tip and main_tip != base:
            git(root, "read-tree", main_tip, env=env)
            try:
                git(root, "apply", "--cached", "--", patch_path, env=env)
            except ValueError as exc:
                raise ValueError("main moved and the website patch no longer applies; rerun website sync") from exc
    git(root, "apply", "--index", "--", patch_path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--main-tip", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--prev-tag", required=True)
    args = parser.parse_args()
    try:
        validate_and_apply(Path.cwd(), args.artifact, args.base, args.tag, args.prev_tag, args.main_tip)
    except (OSError, ValueError) as exc:
        print(f"error: rejected website release artifact: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
