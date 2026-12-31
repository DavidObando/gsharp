#!/usr/bin/env python3
"""Bump the website, downloads, docs snapshot, and release notes to a published tag.

Automates docs/release/version-bump-checklist.md for both patch releases (same
docsVersion) and minor releases (cutting a new versioned_docs/version-X.Y
snapshot). Keeps build/check-release-version-refs.py green by archiving outgoing
download ZIP hashes into HISTORICAL_FILES and updating all tracked references.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

VER = r"\d+(?:\.\d+){2,3}(?:-[0-9A-Za-z](?:[0-9A-Za-z.-]*[0-9A-Za-z])?)?"

PIN_TEMPLATE = (
    r"(?i)(\bgsharp\.(?:net\.sdk|templates|repl|gsfmt|cs2gs|codeanalysis\.analyzers\.testing)"
    r"(?:\s*/\s*|::|\"\s*:\s*\"|\"\s+version=\"|\s+--version\s+))"
)

ADR_GITHUB_URL_RE = re.compile(
    r"(https://github\.com/DavidObando/gsharp/(?:blob|tree)/)[^/\s)]+(/docs/adr(?:/|\b))"
)


def pin_adr_links(text: str, ref: str) -> str:
    """Pin GitHub docs/adr blob and tree URLs to a specific Git ref."""
    return ADR_GITHUB_URL_RE.sub(lambda m: f"{m.group(1)}{ref}{m.group(2)}", text)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def parse_version(tag: str) -> tuple[str, str]:
    version = tag[1:] if tag.startswith("v") else tag
    if not re.fullmatch(VER, version):
        raise ValueError(f"Tag {tag!r} does not contain a valid NuGet version")
    parts = version.split(".")
    docs_version = f"{parts[0]}.{parts[1]}"
    return version, docs_version


def version_key(version: str) -> tuple[tuple[int, ...], int, str]:
    """Comparable key for NuGet semver strings (stable > prerelease for same numeric core)."""
    core, sep, pre = version.partition("-")
    nums = tuple(int(part) for part in core.split("."))
    # Pad 3-part versions to 4 parts for consistent comparison.
    if len(nums) == 3:
        nums = (*nums, 0)
    return (nums, 0 if sep else 1, pre)


def sanitize_mdx_markdown(markdown: str) -> str:
    """Escape bare MDX expression/JSX delimiters outside fenced and inline code spans."""
    out_lines: list[str] = []
    in_fence = False
    for line in markdown.replace("\r\n", "\n").splitlines():
        stripped = line.lstrip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            out_lines.append(line)
            continue
        if in_fence:
            out_lines.append(line)
            continue
        # Split line on inline backtick code spans (preserving them verbatim).
        parts = re.split(r"(`+[^`]*`+)", line)
        for idx in range(0, len(parts), 2):
            seg = parts[idx]
            seg = seg.replace("{", r"\{").replace("}", r"\}")
            # Convert Markdown angle-bracket autolinks to standard links (MDX rejects <https://...>).
            seg = re.sub(r"<(https?://[^>\s]+)>", r"[\1](\1)", seg)
            seg = seg.replace("<", "&lt;")
            parts[idx] = seg
        out_lines.append("".join(parts))
    return "\n".join(out_lines)


def format_utc_date(iso_timestamp: str) -> tuple[str, str, str]:
    """Return (iso_utc, 'Month D, YYYY', 'HH:MM:SS')."""
    normalized = iso_timestamp.strip().replace("Z", "+00:00")
    parsed = dt.datetime.fromisoformat(normalized).astimezone(dt.timezone.utc)
    iso_utc = parsed.strftime("%Y-%m-%dT%H:%M:%SZ")
    human_date = f"{parsed.strftime('%B')} {parsed.day}, {parsed.year}"
    hms = parsed.strftime("%H:%M:%S")
    return iso_utc, human_date, hms


def resolve_tag_metadata(root: Path, tag: str) -> tuple[str, str]:
    commit = subprocess.run(
        ["git", "rev-parse", f"{tag}^{{commit}}"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    iso = subprocess.run(
        ["git", "show", "-s", "--format=%cI", commit],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    return commit, format_utc_date(iso)[0]


def archive_outgoing_downloads(root: Path, old_version: str) -> list[str]:
    """Register outgoing trail/concurrency ZIP hashes in check-release-version-refs.py."""
    checker_path = root / "build/check-release-version-refs.py"
    text = checker_path.read_text(encoding="utf-8")
    added: list[str] = []
    insert_lines: list[str] = []
    for prefix in ("trail", "concurrency-patterns"):
        filename = f"{prefix}-{old_version}.zip"
        rel_zip = root / "website/static/downloads" / filename
        key = f'DOWNLOADS + "{filename}"'
        if rel_zip.is_file() and key not in text:
            digest = sha256_file(rel_zip)
            insert_lines.append(f'    {key}:\n        "{digest}",\n')
            added.append(filename)
    if insert_lines:
        marker = "HISTORICAL_FILES = {\n"
        idx = text.find(marker)
        if idx < 0:
            raise RuntimeError("Could not locate HISTORICAL_FILES in build/check-release-version-refs.py")
        pos = idx + len(marker)
        text = text[:pos] + "".join(insert_lines) + text[pos:]
        checker_path.write_text(text, encoding="utf-8", newline="\n")
    return added


def replace_package_pins(text: str, old_version: str, new_version: str) -> str:
    pattern = re.compile(PIN_TEMPLATE + re.escape(old_version) + r"(?![0-9A-Za-z.-])")
    return pattern.sub(lambda m: m.group(1) + new_version, text)


def update_doc_tree_refs(
    doc_root: Path,
    old_version: str,
    new_version: str,
) -> list[Path]:
    """Update package-qualified pins and tracked prose inside a docs or versioned_docs root."""
    changed: list[Path] = []
    for md in sorted(doc_root.rglob("*.md")):
        orig = md.read_text(encoding="utf-8").replace("\r\n", "\n")
        updated = replace_package_pins(orig, old_version, new_version)
        rel = md.relative_to(doc_root).as_posix()
        if rel == "getting-started/install.md":
            updated = updated.replace(f"published **{old_version}**", f"published **{new_version}**")
        elif rel == "tutorials/trail.md":
            updated = updated.replace(f"G# SDK {old_version}", f"G# SDK {new_version}")
            updated = updated.replace(f"Trail for SDK {old_version}", f"Trail for SDK {new_version}")
            updated = updated.replace(f"/downloads/trail-{old_version}.zip", f"/downloads/trail-{new_version}.zip")
        if updated != orig:
            md.write_text(updated, encoding="utf-8", newline="\n")
            changed.append(md)
    return changed


def build_release_section(
    version: str,
    tag: str,
    commit: str,
    published_at: str,
    highlights_md: str,
) -> str:
    _, human_date, hms = format_utc_date(published_at)
    body = sanitize_mdx_markdown(highlights_md).strip()
    if not body:
        body = "### Highlights\n\n- Published release. See GitHub Releases for full details."
    return (
        f"## {version} ({human_date})\n\n"
        f"This snapshot is grounded in [`{tag}`](https://github.com/DavidObando/gsharp/releases/tag/{tag}), "
        f"commit `{commit}`, published {human_date} at {hms} UTC.\n\n"
        f"{body}\n\n"
        f"Full categorized changelog: [GitHub Release `{tag}`](https://github.com/DavidObando/gsharp/releases/tag/{tag}).\n"
    )


def release_section_pattern(version: str) -> re.Pattern[str]:
    return re.compile(rf"^## {re.escape(version)} \([^\n]+\)\n[\s\S]*?(?=^## |\Z)", re.MULTILINE)


def refresh_website_highlights(root: Path, release: dict, highlights_md: str) -> None:
    section = build_release_section(
        release["version"], release["tag"], release["sourceCommit"], release["publishedAt"], highlights_md,
    )
    pattern = release_section_pattern(release["version"])
    snapshot = root / "website/versioned_docs" / f"version-{release['docsVersion']}"
    updates = {}
    for path in (root / "website/docs/release-notes.md", snapshot / "release-notes.md"):
        text, count = pattern.subn(lambda _: section + "\n", path.read_text(encoding="utf-8"))
        if count != 1:
            raise ValueError(f"{path}: expected one release section for {release['tag']}, found {count}")
        updates[path] = text
    for path, text in updates.items():
        path.write_text(text, encoding="utf-8", newline="\n")


def upsert_release_notes(
    path: Path,
    *,
    old_version: str,
    new_version: str,
    old_docs_version: str,
    new_docs_version: str,
    section_md: str,
    is_snapshot: bool,
) -> None:
    text = path.read_text(encoding="utf-8").replace("\r\n", "\n")
    text = text.replace(
        f"installation/download examples target **{old_version}**",
        f"installation/download examples target **{new_version}**",
    )
    text = text.replace(
        f"The published **{old_docs_version}** documentation snapshot",
        f"The published **{new_docs_version}** documentation snapshot",
    )

    # Remove an existing section for new_version if re-running idempotently.
    text = release_section_pattern(new_version).sub("", text)

    # Insert the new release section right before the first versioned "## X.Y.Z (...)" heading,
    # or append at EOF if none exists.
    first_release = re.search(r"^## \d+\.\d+\.\d+[^\n]*$", text, re.MULTILINE)
    if is_snapshot:
        # In the snapshot release notes, drop any "## Unreleased" block so the newest
        # published release sits directly under "## Reading these notes" (or "# Release notes").
        text = re.sub(r"^## Unreleased[^\n]*\n[\s\S]*?(?=^## |\Z)", "", text, flags=re.MULTILINE)
        first_release = re.search(r"^## \d+\.\d+\.\d+[^\n]*$", text, re.MULTILINE)

    if first_release:
        pos = first_release.start()
        prefix = text[:pos].rstrip() + "\n\n"
        suffix = text[pos:].lstrip("\n")
        text = f"{prefix}{section_md}\n{suffix}"
    else:
        text = text.rstrip() + "\n\n" + section_md

    path.write_text(text, encoding="utf-8", newline="\n")


def export_sidebars_json(root: Path, sidebars_ts: Path, output_path: Path) -> None:
    """Transpile a sidebars.ts file to Docusaurus versioned sidebar JSON."""
    script = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const src = fs.readFileSync(process.argv[1], 'utf8');
const js = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(js, { module: mod, exports: mod.exports });
fs.writeFileSync(process.argv[2], JSON.stringify(mod.exports.default, null, 2) + '\n', 'utf8');
"""
    subprocess.run(
        ["node", "-e", script, str(sidebars_ts), str(output_path)],
        cwd=root / "website",
        check=True,
    )


def read_tag_release_metadata(root: Path, canonical_tag: str) -> tuple[str | None, str | None]:
    """Read (version, docsVersion) from <canonical_tag>:website/src/data/release.json if present."""
    proc = subprocess.run(
        ["git", "show", f"{canonical_tag}:website/src/data/release.json"],
        cwd=root,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return None, None
    try:
        data = json.loads(proc.stdout)
        version = str(data["version"]) if "version" in data else None
        docs_version = str(data["docsVersion"]) if "docsVersion" in data else None
        return version, docs_version
    except (ValueError, KeyError, TypeError):
        return None, None


def extract_tag_docs(root: Path, canonical_tag: str, dest: Path) -> bool:
    """Extract website/docs and website/sidebars.ts from canonical_tag via git archive."""
    proc = subprocess.run(
        ["git", "archive", "--format=tar", canonical_tag, "website/docs", "website/sidebars.ts"],
        cwd=root,
        capture_output=True,
    )
    if proc.returncode != 0 or not proc.stdout:
        return False
    with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:") as archive:
        archive.extractall(dest, filter="data")
    return (dest / "website/docs").is_dir() and (dest / "website/sidebars.ts").is_file()


def cut_or_refresh_snapshot(
    root: Path,
    new_docs_version: str,
    canonical_tag: str,
    *,
    from_working_tree: bool = False,
) -> tuple[bool, bool, str | None, str | None]:
    """Refresh website/versioned_docs/version-<D> and its sidebar from canonical_tag.

    Returns (refreshed, preserved_prior_notes, tag_base_version, tag_base_docs_version).
    """
    snapshot_dir = root / f"website/versioned_docs/version-{new_docs_version}"
    sidebar_file = root / f"website/versioned_sidebars/version-{new_docs_version}-sidebars.json"
    prior_notes = (
        (snapshot_dir / "release-notes.md").read_text(encoding="utf-8")
        if (snapshot_dir / "release-notes.md").is_file()
        else None
    )

    tag_base_version: str | None = None
    tag_base_docs_version: str | None = None
    with tempfile.TemporaryDirectory(prefix="gsharp-tag-docs-") as tmp:
        tmp_path = Path(tmp)
        if not from_working_tree and extract_tag_docs(root, canonical_tag, tmp_path):
            docs_src = tmp_path / "website/docs"
            sidebars_src = tmp_path / "website/sidebars.ts"
            tag_base_version, tag_base_docs_version = read_tag_release_metadata(root, canonical_tag)
        elif from_working_tree:
            docs_src = root / "website/docs"
            sidebars_src = root / "website/sidebars.ts"
        else:
            raise RuntimeError(
                f"Could not extract website/docs and website/sidebars.ts from tag {canonical_tag!r}; "
                "fetch tags or pass --from-working-tree explicitly."
            )

        if snapshot_dir.exists():
            shutil.rmtree(snapshot_dir)
        shutil.copytree(docs_src, snapshot_dir)
        snapshot_adrs = snapshot_dir / "design-decisions.md"
        if snapshot_adrs.is_file():
            orig_adrs = snapshot_adrs.read_text(encoding="utf-8").replace("\r\n", "\n")
            pinned_adrs = pin_adr_links(orig_adrs, canonical_tag)
            if pinned_adrs != orig_adrs:
                snapshot_adrs.write_text(pinned_adrs, encoding="utf-8", newline="\n")
        preserved = False
        # Preserve prior snapshot release-notes history when refreshing within the same docsVersion.
        if prior_notes is not None and (snapshot_dir / "release-notes.md").is_file():
            (snapshot_dir / "release-notes.md").write_text(prior_notes, encoding="utf-8", newline="\n")
            preserved = True
        sidebar_file.parent.mkdir(parents=True, exist_ok=True)
        export_sidebars_json(root, sidebars_src, sidebar_file)
    return True, preserved, tag_base_version, tag_base_docs_version


def stage_new_release_artifacts(root: Path, new_version: str, new_docs_version: str) -> None:
    """Stage newly generated downloads and snapshot files so git ls-files checks see them."""
    if not (root / ".git").exists():
        return
    candidates = [
        f"website/static/downloads/trail-{new_version}.zip",
        f"website/static/downloads/concurrency-patterns-{new_version}.zip",
        f"website/versioned_docs/version-{new_docs_version}",
        f"website/versioned_sidebars/version-{new_docs_version}-sidebars.json",
    ]
    existing = [rel for rel in candidates if (root / rel).exists()]
    if existing:
        subprocess.run(["git", "add", "--", *existing], cwd=root, check=True)


def bump_website_release(
    root: Path,
    *,
    tag: str,
    commit: str | None = None,
    published_at: str | None = None,
    highlights_md: str = "",
    force: bool = False,
    allow_downgrade: bool = False,
    skip_exec: bool = False,
    from_working_tree: bool = False,
) -> dict[str, object]:
    new_version, new_docs_version = parse_version(tag)
    canonical_tag = f"v{new_version}"

    release_path = root / "website/src/data/release.json"
    release = json.loads(release_path.read_text(encoding="utf-8"))
    old_version = str(release["version"])
    old_docs_version = str(release["docsVersion"])

    if old_version == new_version and not force:
        return {"changed": False, "reason": "same-version", "version": new_version, "docsVersion": new_docs_version}

    if version_key(new_version) < version_key(old_version) and not allow_downgrade:
        raise ValueError(
            f"Refusing to downgrade website release from {old_version} to {new_version}; "
            "pass --allow-downgrade to override intentionally."
        )

    if commit is None or published_at is None:
        tag_commit, tag_iso = resolve_tag_metadata(root, canonical_tag)
        commit = commit or tag_commit
        published_at = published_at or tag_iso
    else:
        published_at = format_utc_date(published_at)[0]

    # 1. Archive outgoing downloads before generating new ones.
    archived = archive_outgoing_downloads(root, old_version)

    # 2. Update release.json, versions.json, and refresh the default docs snapshot from canonical_tag.
    release["version"] = new_version
    release["docsVersion"] = new_docs_version
    release["tag"] = canonical_tag
    release["sourceCommit"] = commit
    release["publishedAt"] = published_at
    release_path.write_text(json.dumps(release, indent=2) + "\n", encoding="utf-8", newline="\n")

    versions_path = root / "website/versions.json"
    versions = json.loads(versions_path.read_text(encoding="utf-8"))
    if new_docs_version != old_docs_version:
        versions = [new_docs_version, *[v for v in versions if v != new_docs_version]]
        versions_path.write_text(json.dumps(versions, indent=2) + "\n", encoding="utf-8", newline="\n")

    refreshed_snapshot, preserved_prior_notes, tag_base_version, tag_base_docs_version = (
        cut_or_refresh_snapshot(
            root,
            new_docs_version,
            canonical_tag,
            from_working_tree=from_working_tree,
        )
    )

    # 3. Update tracked docs and default snapshot references.
    # Tag-extracted docs can carry an older release.json pin if another release's website PR
    # merged after this tag was cut, so replace both tag_base_version and old_version.
    update_doc_tree_refs(root / "website/docs", old_version, new_version)
    snapshot_dir = root / f"website/versioned_docs/version-{new_docs_version}"
    if snapshot_dir.is_dir():
        if tag_base_version and tag_base_version != old_version and tag_base_version != new_version:
            update_doc_tree_refs(snapshot_dir, tag_base_version, new_version)
        update_doc_tree_refs(snapshot_dir, old_version, new_version)

    # 4. Update non-docs tracked files.
    for rel_path in (
        "samples/Trail/Trail.gsproj",
        "samples/ConcurrencyPatterns/gsharp/Patterns.gsproj",
        "samples/ConcurrencyPatterns/README.md",
        "docs/sdk-usage.md",
        "website/static/llms.txt",
        ".devcontainer/devcontainer.json",
    ):
        file_path = root / rel_path
        if file_path.is_file():
            orig = file_path.read_text(encoding="utf-8").replace("\r\n", "\n")
            updated = replace_package_pins(orig, old_version, new_version)
            if updated != orig:
                file_path.write_text(updated, encoding="utf-8", newline="\n")

    docs_authoring = root / "docs/docs-authoring.md"
    if docs_authoring.is_file():
        orig = docs_authoring.read_text(encoding="utf-8").replace("\r\n", "\n")
        updated = re.sub(
            rf"The {re.escape(old_docs_version)} snapshot is based on `v{re.escape(old_version)}`"
            r"(?: \([^)]+\))?",
            f"The {new_docs_version} snapshot is based on `{canonical_tag}` (`{commit}`)",
            orig,
        )
        updated = updated.replace(f"snapshot is based on `v{old_version}`", f"snapshot is based on `{canonical_tag}`")
        if updated != orig:
            docs_authoring.write_text(updated, encoding="utf-8", newline="\n")

    website_readme = root / "website/README.md"
    if website_readme.is_file():
        orig = website_readme.read_text(encoding="utf-8").replace("\r\n", "\n")
        updated = orig.replace(f"refreshed from `v{old_version}`", f"refreshed from `{canonical_tag}`")
        if updated != orig:
            website_readme.write_text(updated, encoding="utf-8", newline="\n")

    # 5. Upsert editorial release notes in docs/ and default snapshot.
    section_md = build_release_section(new_version, canonical_tag, commit, published_at, highlights_md)
    upsert_release_notes(
        root / "website/docs/release-notes.md",
        old_version=old_version,
        new_version=new_version,
        old_docs_version=old_docs_version,
        new_docs_version=new_docs_version,
        section_md=section_md,
        is_snapshot=False,
    )
    snapshot_notes = snapshot_dir / "release-notes.md"
    if snapshot_notes.is_file():
        snap_old_ver = old_version if preserved_prior_notes else (tag_base_version or old_version)
        snap_old_docs = old_docs_version if preserved_prior_notes else (tag_base_docs_version or old_docs_version)
        upsert_release_notes(
            snapshot_notes,
            old_version=snap_old_ver,
            new_version=new_version,
            old_docs_version=snap_old_docs,
            new_docs_version=new_docs_version,
            section_md=section_md,
            is_snapshot=True,
        )

    # 6. Regenerate downloads, stage new tracked artifacts, and verify concurrency + refs.
    if not skip_exec:
        subprocess.run([sys.executable, str(root / "website/scripts/prepare-showcase.py")], cwd=root, check=True)
        subprocess.run(
            [sys.executable, str(root / "website/tests/verify-concurrency-patterns.py"), "--race"],
            cwd=root,
            check=True,
        )
        stage_new_release_artifacts(root, new_version, new_docs_version)
        subprocess.run([sys.executable, str(root / "build/check-release-version-refs.py")], cwd=root, check=True)

    return {
        "changed": True,
        "oldVersion": old_version,
        "version": new_version,
        "docsVersion": new_docs_version,
        "archivedDownloads": archived,
        "refreshedSnapshot": refreshed_snapshot,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tag", required=True, help="Published release tag (e.g. v0.6.85)")
    parser.add_argument("--commit", default=None, help="Tag commit SHA (defaults to git rev-parse <tag>^{commit})")
    parser.add_argument("--published-at", default=None, help="ISO-8601 UTC timestamp (defaults to tag commit time)")
    parser.add_argument("--highlights-file", default=None, help="Path to Markdown highlights from generate-release-highlights.py")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent, help="Repository root")
    parser.add_argument("--force", action="store_true", help="Re-apply even if release.json already matches --tag")
    parser.add_argument("--refresh-highlights", action="store_true", help="Update only release notes for the exact tag in release.json")
    parser.add_argument("--allow-downgrade", action="store_true", help="Permit downgrading to a version older than release.json")
    parser.add_argument("--check-upgrade", action="store_true", help="Exit 0 iff --tag is strictly newer than release.json (and any --against-ref), else exit 1")
    parser.add_argument("--against-ref", action="append", default=[], help="Additional git ref whose website/src/data/release.json must also be older than --tag")
    parser.add_argument("--from-working-tree", action="store_true", help="Copy snapshot docs/sidebars from working tree instead of git archive <tag>")
    parser.add_argument("--skip-exec", action="store_true", help="Skip prepare-showcase, concurrency verifier, and check script")
    args = parser.parse_args(argv)

    root = args.root.resolve()
    if args.check_upgrade or args.refresh_highlights:
        new_version, _ = parse_version(args.tag)
        release = json.loads((root / "website/src/data/release.json").read_text(encoding="utf-8"))
        current = release["version"]
        if args.refresh_highlights:
            if args.tag != release["tag"] or new_version != current:
                print(f"skip: highlights refresh requires the current tag {release['tag']}, not {args.tag}")
                return 1
        elif version_key(new_version) <= version_key(current):
            print(f"skip: target {new_version} is not newer than current {current}")
            return 1
        for ref in args.against_ref:
            ref_version, _ = read_tag_release_metadata(root, ref)
            if args.refresh_highlights and not ref_version:
                print(f"skip: cannot verify the pending release version at {ref}")
                return 1
            if ref_version and version_key(new_version) <= version_key(ref_version):
                print(f"skip: target {new_version} is not newer than {ref} ({ref_version})")
                return 1
        if args.check_upgrade:
            print(f"refresh: {args.tag}" if args.refresh_highlights else f"upgrade: {current} -> {new_version}")
            return 0
        if not args.highlights_file:
            parser.error("--refresh-highlights requires --highlights-file")
        highlights = Path(args.highlights_file).read_text(encoding="utf-8")
        refresh_website_highlights(root, release, highlights)
        return 0

    highlights = Path(args.highlights_file).read_text(encoding="utf-8") if args.highlights_file else ""
    result = bump_website_release(
        root,
        tag=args.tag,
        commit=args.commit,
        published_at=args.published_at,
        highlights_md=highlights,
        force=args.force,
        allow_downgrade=args.allow_downgrade,
        skip_exec=args.skip_exec,
        from_working_tree=args.from_working_tree,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
