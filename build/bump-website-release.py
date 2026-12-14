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
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

VER = r"\d+(?:\.\d+){2,3}(?:-[0-9A-Za-z](?:[0-9A-Za-z.-]*[0-9A-Za-z])?)?"

PIN_TEMPLATE = (
    r"(?i)(\bgsharp\.(?:net\.sdk|templates|repl|gsfmt|cs2gs|codeanalysis\.analyzers\.testing)"
    r"(?:\s*/\s*|::|\"\s*:\s*\"|\"\s+version=\"|\s+--version\s+))"
)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def parse_version(tag: str) -> tuple[str, str]:
    version = tag[1:] if tag.startswith("v") else tag
    if not re.fullmatch(VER, version):
        raise ValueError(f"Tag {tag!r} does not contain a valid NuGet version")
    parts = version.split(".")
    docs_version = f"{parts[0]}.{parts[1]}"
    return version, docs_version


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
    body = highlights_md.strip()
    if not body:
        body = "### Highlights\n\n- Published release. See GitHub Releases for full details."
    return (
        f"## {version} ({human_date})\n\n"
        f"This snapshot is grounded in [`{tag}`](https://github.com/DavidObando/gsharp/releases/tag/{tag}), "
        f"commit `{commit}`, published {human_date} at {hms} UTC.\n\n"
        f"{body}\n\n"
        f"Full categorized changelog: [GitHub Release `{tag}`](https://github.com/DavidObando/gsharp/releases/tag/{tag}).\n"
    )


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
    existing_re = re.compile(
        rf"^## {re.escape(new_version)} \([^\n]+\)\n[\s\S]*?(?=^## |\Z)",
        re.MULTILINE,
    )
    text = existing_re.sub("", text)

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


def export_sidebars_json(root: Path, output_path: Path) -> None:
    """Transpile website/sidebars.ts to Docusaurus versioned sidebar JSON."""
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
        ["node", "-e", script, str(root / "website/sidebars.ts"), str(output_path)],
        cwd=root / "website",
        check=True,
    )


def cut_or_refresh_snapshot(root: Path, new_docs_version: str, *, refresh_existing: bool = False) -> bool:
    """Create website/versioned_docs/version-<D> if absent (or when refresh_existing is True)."""
    snapshot_dir = root / f"website/versioned_docs/version-{new_docs_version}"
    sidebar_file = root / f"website/versioned_sidebars/version-{new_docs_version}-sidebars.json"
    if snapshot_dir.exists() and not refresh_existing:
        return False
    if snapshot_dir.exists():
        shutil.rmtree(snapshot_dir)
    shutil.copytree(root / "website/docs", snapshot_dir)
    sidebar_file.parent.mkdir(parents=True, exist_ok=True)
    export_sidebars_json(root, sidebar_file)
    return True


def bump_website_release(
    root: Path,
    *,
    tag: str,
    commit: str | None = None,
    published_at: str | None = None,
    highlights_md: str = "",
    force: bool = False,
    skip_exec: bool = False,
    refresh_snapshot: bool = False,
) -> dict[str, object]:
    new_version, new_docs_version = parse_version(tag)
    canonical_tag = f"v{new_version}"

    release_path = root / "website/src/data/release.json"
    release = json.loads(release_path.read_text(encoding="utf-8"))
    old_version = str(release["version"])
    old_docs_version = str(release["docsVersion"])

    if old_version == new_version and not force:
        return {"changed": False, "version": new_version, "docsVersion": new_docs_version}

    if commit is None or published_at is None:
        tag_commit, tag_iso = resolve_tag_metadata(root, canonical_tag)
        commit = commit or tag_commit
        published_at = published_at or tag_iso
    else:
        published_at = format_utc_date(published_at)[0]

    # 1. Archive outgoing downloads before generating new ones.
    archived = archive_outgoing_downloads(root, old_version)

    # 2. Update release.json and versions.json (and cut a new docs snapshot on minor bump).
    release["version"] = new_version
    release["docsVersion"] = new_docs_version
    release["tag"] = canonical_tag
    release["sourceCommit"] = commit
    release["publishedAt"] = published_at
    release_path.write_text(json.dumps(release, indent=2) + "\n", encoding="utf-8", newline="\n")

    versions_path = root / "website/versions.json"
    versions = json.loads(versions_path.read_text(encoding="utf-8"))
    created_snapshot = False
    if new_docs_version != old_docs_version:
        versions = [new_docs_version, *[v for v in versions if v != new_docs_version]]
        versions_path.write_text(json.dumps(versions, indent=2) + "\n", encoding="utf-8", newline="\n")
        created_snapshot = cut_or_refresh_snapshot(root, new_docs_version, refresh_existing=True)
    elif refresh_snapshot:
        created_snapshot = cut_or_refresh_snapshot(root, new_docs_version, refresh_existing=True)

    # 3. Update tracked docs and default snapshot references.
    update_doc_tree_refs(root / "website/docs", old_version, new_version)
    snapshot_dir = root / f"website/versioned_docs/version-{new_docs_version}"
    if snapshot_dir.is_dir():
        update_doc_tree_refs(snapshot_dir, old_version, new_version)

    # 4. Update non-docs tracked files.
    for rel_path in (
        "samples/Trail/Trail.gsproj",
        "samples/ConcurrencyPatterns/gsharp/Patterns.gsproj",
        "samples/ConcurrencyPatterns/README.md",
        "docs/sdk-usage.md",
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
        upsert_release_notes(
            snapshot_notes,
            old_version=old_version,
            new_version=new_version,
            old_docs_version=old_docs_version,
            new_docs_version=new_docs_version,
            section_md=section_md,
            is_snapshot=True,
        )

    # 6. Regenerate downloads and verify concurrency patterns + release refs.
    if not skip_exec:
        subprocess.run([sys.executable, str(root / "website/scripts/prepare-showcase.py")], cwd=root, check=True)
        subprocess.run(
            [sys.executable, str(root / "website/tests/verify-concurrency-patterns.py"), "--race"],
            cwd=root,
            check=True,
        )
        subprocess.run([sys.executable, str(root / "build/check-release-version-refs.py")], cwd=root, check=True)

    return {
        "changed": True,
        "oldVersion": old_version,
        "version": new_version,
        "docsVersion": new_docs_version,
        "archivedDownloads": archived,
        "createdSnapshot": created_snapshot,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tag", required=True, help="Published release tag (e.g. v0.6.85)")
    parser.add_argument("--commit", default=None, help="Tag commit SHA (defaults to git rev-parse <tag>^{commit})")
    parser.add_argument("--published-at", default=None, help="ISO-8601 UTC timestamp (defaults to tag commit time)")
    parser.add_argument("--highlights-file", default=None, help="Path to Markdown highlights from generate-release-highlights.py")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent, help="Repository root")
    parser.add_argument("--force", action="store_true", help="Re-apply even if release.json already matches --tag")
    parser.add_argument("--refresh-snapshot", action="store_true", help="Rebuild default versioned_docs snapshot from website/docs")
    parser.add_argument("--skip-exec", action="store_true", help="Skip prepare-showcase, concurrency verifier, and check script")
    args = parser.parse_args(argv)

    highlights = Path(args.highlights_file).read_text(encoding="utf-8") if args.highlights_file else ""
    result = bump_website_release(
        args.root.resolve(),
        tag=args.tag,
        commit=args.commit,
        published_at=args.published_at,
        highlights_md=highlights,
        force=args.force,
        skip_exec=args.skip_exec,
        refresh_snapshot=args.refresh_snapshot,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
