#!/usr/bin/env python3
"""Reject any ADR-0198 report that is not a genuine certification.

The controller already fails closed; this check is the second, independent
reader of its report, used by the integrated certification script so a wrong
exit code, a stale file, or a partially written report cannot pass as success.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import selfhost_pe  # noqa: E402  (the controller's own PE fingerprinting)


class ReportError(Exception):
    pass


HEX64 = re.compile(r"[0-9a-f]{64}")
HEX128 = re.compile(r"[0-9a-f]{128}")
DEFAULT_DOTNET_SDK_MANIFEST = (
    Path(__file__).resolve().parent / "selfhost" / "dotnet-sdk-manifest.json"
)


def digest(value: Any) -> bool:
    return isinstance(value, str) and HEX64.fullmatch(value) is not None


def digest512(value: Any) -> bool:
    return isinstance(value, str) and HEX128.fullmatch(value) is not None


def file_sha256(path: Any) -> str:
    try:
        hasher = hashlib.sha256()
        with Path(path).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                hasher.update(chunk)
        return hasher.hexdigest()
    except (OSError, TypeError, ValueError) as error:
        raise ReportError(f"evidence file cannot be read: {path!r}") from error


def file_sha512(path: Any) -> str:
    try:
        hasher = hashlib.sha512()
        with Path(path).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                hasher.update(chunk)
        return hasher.hexdigest()
    except (OSError, TypeError, ValueError) as error:
        raise ReportError(f"evidence file cannot be read: {path!r}") from error


def verify_contained_regular_file(
    raw_path: Any, work_root: str | None, label: str,
) -> Path:
    if not isinstance(raw_path, str) or not raw_path:
        raise ReportError(f"{label} lacks a snapshot path")
    file_path = Path(raw_path)
    if not file_path.is_absolute() or ".." in file_path.parts:
        raise ReportError(
            f"{label} snapshot path must be an absolute path without traversal segments: {raw_path!r}")
    if work_root is not None:
        work_path = Path(work_root)
        if work_path.is_symlink() or not work_path.is_dir():
            raise ReportError(
                f"controller work root is a symbolic link or missing: {work_root!r}")
        toolchains_path = work_path / "toolchains"
        if toolchains_path.is_symlink() or not toolchains_path.is_dir():
            raise ReportError(
                f"controller toolchains root is a symbolic link or missing: {toolchains_path}")
        try:
            rel_inside = file_path.relative_to(toolchains_path)
        except ValueError as error:
            raise ReportError(
                f"{label} snapshot is not inside the controller work root: {raw_path!r}"
            ) from error
        if not rel_inside.parts:
            raise ReportError(f"{label} snapshot cannot be the toolchains directory itself: {raw_path!r}")
        current = toolchains_path
        for part in rel_inside.parts:
            current = current / part
            if current.is_symlink():
                raise ReportError(f"{label} snapshot traverses a symbolic link: {current}")
        if not current.is_file():
            raise ReportError(f"{label} snapshot is not a regular file: {raw_path!r}")
        try:
            file_path.resolve().relative_to(toolchains_path.resolve())
        except ValueError as error:
            raise ReportError(
                f"{label} snapshot escapes the controller toolchains root: {raw_path!r}"
            ) from error
        return current
    if file_path.is_symlink() or not file_path.is_file():
        raise ReportError(f"{label} snapshot is not a regular file: {raw_path!r}")
    return file_path


def _load_manifest_for_verification(manifest_path: Path | None) -> tuple[Path, dict[str, Any]]:
    resolved_manifest_path = manifest_path or DEFAULT_DOTNET_SDK_MANIFEST
    try:
        manifest = json.loads(resolved_manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReportError(
            f"cannot read dotnet SDK manifest {resolved_manifest_path}: {error}") from error
    if not isinstance(manifest, dict) or manifest.get("schema") != 1:
        raise ReportError(f"unsupported dotnet SDK manifest: {resolved_manifest_path}")
    return resolved_manifest_path, manifest


def _verify_pinned_supplementary_item(
    item: dict[str, Any],
    manifest: dict[str, Any],
    expected_rid: str | None,
    work_root: str | None,
) -> tuple[str, str, str]:
    declared_supplementary = manifest.get("supplementary") or {}
    if not isinstance(declared_supplementary, dict):
        raise ReportError("malformed supplementary section in pinned manifest")
    label = item.get("label")
    if not isinstance(label, str) or label not in declared_supplementary:
        raise ReportError(
            f"supplementaryArchives entry {label!r} is not declared in pinned manifest")
    spec = declared_supplementary[label]
    rid = item.get("rid")
    if not isinstance(rid, str) or (expected_rid is not None and rid != expected_rid):
        raise ReportError(
            f"supplementaryArchives entry {label!r} RID {rid!r} does not match {expected_rid!r}")
    sub_archives = spec.get("archives") if isinstance(spec, dict) else None
    if not isinstance(sub_archives, dict) or rid not in sub_archives:
        raise ReportError(
            f"pinned manifest supplementary {label!r} lacks RID {rid!r}")
    sub_entry = sub_archives[rid]
    if not isinstance(sub_entry, dict) or not digest512(sub_entry.get("sha512")):
        raise ReportError(
            f"malformed pinned manifest supplementary entry {label!r}/{rid!r}")
    if item.get("trustAnchor") != "pinned-manifest":
        raise ReportError(
            f"supplementaryArchives entry {label!r} must use trustAnchor='pinned-manifest'")
    if item.get("sdkVersion") != spec.get("sdkVersion"):
        raise ReportError(
            f"supplementaryArchives entry {label!r} sdkVersion differs from manifest")
    if item.get("runtimeVersion") != spec.get("runtimeVersion"):
        raise ReportError(
            f"supplementaryArchives entry {label!r} runtimeVersion differs from manifest")
    sub_path = verify_contained_regular_file(
        item.get("path"), work_root, f"supplementaryArchives[{label}]")
    if not digest(item.get("sha256")) or not digest512(item.get("sha512")):
        raise ReportError(
            f"supplementaryArchives entry {label!r} lacks valid digests")
    sub_actual_sha256 = file_sha256(sub_path)
    sub_actual_sha512 = file_sha512(sub_path)
    if sub_actual_sha256 != item["sha256"] or sub_actual_sha512 != item["sha512"]:
        raise ReportError(
            f"supplementaryArchives entry {label!r} snapshot digest does not match report")
    if sub_actual_sha512 != sub_entry["sha512"]:
        raise ReportError(
            f"supplementaryArchives entry {label!r} SHA-512 does not match pinned manifest")
    if "sha256" in sub_entry and sub_actual_sha256 != sub_entry["sha256"]:
        raise ReportError(
            f"supplementaryArchives entry {label!r} SHA-256 does not match pinned manifest")
    return label, sub_actual_sha256, sub_actual_sha512


def verify_dotnet_archive(
    report: dict[str, Any],
    work_root: str | None,
    *,
    require_dotnet_archive: bool = False,
    expected_sha256: str | None = None,
    expected_sha512: str | None = None,
    expected_extra_sha256: list[str] | None = None,
    expected_extra_sha512: list[str] | None = None,
    manifest_path: Path | None = None,
) -> None:
    extra_sha256_expected = list(expected_extra_sha256 or [])
    extra_sha512_expected = list(expected_extra_sha512 or [])
    if (len(extra_sha256_expected) != len(set(extra_sha256_expected))
            or any(not digest(value) for value in extra_sha256_expected)):
        raise ReportError("--dotnet-extra-archive-sha256 values must be unique lowercase SHA-256 hashes")
    if (len(extra_sha512_expected) != len(set(extra_sha512_expected))
            or any(not digest512(value) for value in extra_sha512_expected)):
        raise ReportError("--dotnet-extra-archive-sha512 values must be unique lowercase SHA-512 hashes")
    archive = report.get("dotnetArchive")
    if archive is None:
        if (require_dotnet_archive or expected_sha256 is not None or expected_sha512 is not None
                or extra_sha256_expected or extra_sha512_expected):
            raise ReportError("report lacks dotnetArchive trust-anchor evidence")
        return
    if not isinstance(archive, dict):
        raise ReportError("report dotnetArchive field is not an object")
    archive_path = verify_contained_regular_file(
        archive.get("path"), work_root, "dotnetArchive")
    if not digest(archive.get("sha256")) or not digest(archive.get("manifestSha256")):
        raise ReportError("dotnetArchive lacks valid SHA-256 provenance digests")
    actual_sha256 = file_sha256(archive_path)
    if actual_sha256 != archive["sha256"]:
        raise ReportError("dotnetArchive snapshot SHA-256 does not match the report")
    trust_anchor = archive.get("trustAnchor")
    if trust_anchor is not None and trust_anchor not in {"pinned-manifest", "explicit-hash"}:
        raise ReportError(f"unsupported dotnetArchive trustAnchor: {trust_anchor!r}")
    if (require_dotnet_archive and expected_sha256 is None and expected_sha512 is None
            and trust_anchor != "pinned-manifest"):
        raise ReportError(
            "--require-dotnet-archive requires trustAnchor='pinned-manifest' unless "
            "--dotnet-archive-sha256 or --dotnet-archive-sha512 is supplied")
    recorded_sha512 = archive.get("sha512")
    need_sha512 = (
        recorded_sha512 is not None
        or trust_anchor == "pinned-manifest"
        or expected_sha512 is not None
    )
    actual_sha512: str | None = None
    if need_sha512:
        if not digest512(recorded_sha512):
            raise ReportError("dotnetArchive lacks a valid SHA-512 digest")
        actual_sha512 = file_sha512(archive_path)
        if actual_sha512 != recorded_sha512:
            raise ReportError("dotnetArchive snapshot SHA-512 does not match the report")
    verified_extra_sha256: list[str] = []
    verified_extra_sha512: list[str] = []
    if trust_anchor == "pinned-manifest":
        resolved_manifest_path, manifest = _load_manifest_for_verification(manifest_path)
        rid = archive.get("rid")
        archives = manifest.get("archives")
        if not isinstance(rid, str) or not isinstance(archives, dict) or rid not in archives:
            raise ReportError(f"dotnetArchive RID is not in the pinned manifest: {rid!r}")
        entry = archives[rid]
        if not isinstance(entry, dict) or not digest512(entry.get("sha512")):
            raise ReportError(f"malformed pinned manifest entry for {rid!r}")
        if archive.get("sdkVersion") != manifest.get("sdkVersion"):
            raise ReportError(
                f"dotnetArchive sdkVersion {archive.get('sdkVersion')!r} differs from "
                f"pinned manifest {manifest.get('sdkVersion')!r}")
        if recorded_sha512 != entry["sha512"] or actual_sha512 != entry["sha512"]:
            raise ReportError(
                f"dotnetArchive SHA-512 does not match the pinned manifest for {rid!r}")
        if "sha256" in entry and (archive["sha256"] != entry["sha256"] or actual_sha256 != entry["sha256"]):
            raise ReportError(
                f"dotnetArchive SHA-256 does not match the pinned manifest for {rid!r}")
        if "pinnedManifestSha256" in archive:
            if (not digest(archive["pinnedManifestSha256"])
                    or archive["pinnedManifestSha256"] != file_sha256(resolved_manifest_path)):
                raise ReportError(
                    "dotnetArchive pinnedManifestSha256 does not match the checked-in manifest")
        declared_supplementary = manifest.get("supplementary") or {}
        if not isinstance(declared_supplementary, dict):
            raise ReportError(f"malformed supplementary section in {resolved_manifest_path}")
        recorded_supplementary = archive.get("supplementaryArchives")
        if declared_supplementary:
            if not isinstance(recorded_supplementary, list):
                raise ReportError(
                    "dotnetArchive lacks required supplementaryArchives provenance for pinned manifest")
            seen_labels: set[str] = set()
            for item in recorded_supplementary:
                if not isinstance(item, dict):
                    raise ReportError("malformed supplementaryArchives entry")
                label, sub_sha256, sub_sha512 = _verify_pinned_supplementary_item(
                    item, manifest, rid, work_root)
                if label in seen_labels:
                    raise ReportError(f"duplicate supplementaryArchives entry: {label!r}")
                seen_labels.add(label)
                verified_extra_sha256.append(sub_sha256)
                verified_extra_sha512.append(sub_sha512)
            missing = set(declared_supplementary) - seen_labels
            if missing:
                raise ReportError(
                    f"dotnetArchive missing required supplementaryArchives entries: {sorted(missing)}")
        elif recorded_supplementary:
            raise ReportError(
                "dotnetArchive records supplementaryArchives not declared in pinned manifest")
    elif "supplementaryArchives" in archive or extra_sha256_expected or extra_sha512_expected:
        recorded_supplementary = archive.get("supplementaryArchives")
        if not isinstance(recorded_supplementary, list):
            raise ReportError("dotnetArchive supplementaryArchives field is not a list")
        must_authenticate_extras = (
            require_dotnet_archive
            or expected_sha256 is not None
            or expected_sha512 is not None
            or bool(extra_sha256_expected)
            or bool(extra_sha512_expected)
        )
        manifest_cache: dict[str, Any] | None = None
        seen_pinned_labels: set[str] = set()
        for index, item in enumerate(recorded_supplementary):
            if not isinstance(item, dict):
                raise ReportError(f"malformed supplementaryArchives entry at index {index}")
            item_anchor = item.get("trustAnchor")
            if item_anchor is not None and item_anchor not in {"pinned-manifest", "explicit-hash"}:
                raise ReportError(
                    f"unsupported supplementaryArchives[{index}] trustAnchor: {item_anchor!r}")
            if item_anchor == "pinned-manifest":
                if manifest_cache is None:
                    _, manifest_cache = _load_manifest_for_verification(manifest_path)
                label, sub_actual_sha256, sub_actual_sha512 = _verify_pinned_supplementary_item(
                    item, manifest_cache, None, work_root)
                if label in seen_pinned_labels:
                    raise ReportError(f"duplicate supplementaryArchives entry: {label!r}")
                seen_pinned_labels.add(label)
                verified_extra_sha256.append(sub_actual_sha256)
                verified_extra_sha512.append(sub_actual_sha512)
            else:
                sub_path = verify_contained_regular_file(
                    item.get("path"), work_root, f"supplementaryArchives[{index}]")
                if not digest(item.get("sha256")):
                    raise ReportError(f"supplementaryArchives[{index}] lacks valid SHA-256 digest")
                sub_actual_sha256 = file_sha256(sub_path)
                if sub_actual_sha256 != item["sha256"]:
                    raise ReportError(
                        f"supplementaryArchives[{index}] snapshot SHA-256 differs from report")
                sub_actual_sha512 = file_sha512(sub_path)
                if "sha512" in item:
                    if not digest512(item["sha512"]) or sub_actual_sha512 != item["sha512"]:
                        raise ReportError(
                            f"supplementaryArchives[{index}] snapshot SHA-512 differs from report")
                if must_authenticate_extras and not (extra_sha256_expected or extra_sha512_expected):
                    raise ReportError(
                        f"supplementaryArchives[{index}] is not authenticated: verify via "
                        "trustAnchor='pinned-manifest' or supply --dotnet-extra-archive-sha256 / "
                        "--dotnet-extra-archive-sha512")
                if extra_sha256_expected and sub_actual_sha256 not in extra_sha256_expected:
                    raise ReportError(
                        f"supplementaryArchives[{index}] SHA-256 is not in --dotnet-extra-archive-sha256")
                if extra_sha512_expected and sub_actual_sha512 not in extra_sha512_expected:
                    raise ReportError(
                        f"supplementaryArchives[{index}] SHA-512 is not in --dotnet-extra-archive-sha512")
                verified_extra_sha256.append(sub_actual_sha256)
                verified_extra_sha512.append(sub_actual_sha512)
    if expected_sha256 is not None:
        if not digest(expected_sha256) or actual_sha256 != expected_sha256:
            raise ReportError("dotnetArchive SHA-256 does not match --dotnet-archive-sha256")
    if expected_sha512 is not None:
        if not digest512(expected_sha512) or actual_sha512 != expected_sha512:
            raise ReportError("dotnetArchive SHA-512 does not match --dotnet-archive-sha512")
    if extra_sha256_expected and (
            len(verified_extra_sha256) != len(extra_sha256_expected)
            or set(verified_extra_sha256) != set(extra_sha256_expected)):
        raise ReportError(
            "dotnetArchive supplementaryArchives SHA-256 set does not match --dotnet-extra-archive-sha256")
    if extra_sha512_expected and (
            len(verified_extra_sha512) != len(extra_sha512_expected)
            or set(verified_extra_sha512) != set(extra_sha512_expected)):
        raise ReportError(
            "dotnetArchive supplementaryArchives SHA-512 set does not match --dotnet-extra-archive-sha512")


def verify_evidence(report: dict[str, Any], row: dict[str, Any], key: str) -> None:
    """Re-read the controller-owned evidence a test row names and rehash it."""
    try:
        receipt = json.loads(Path(row["receipt"]).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReportError(f"test receipt cannot be read: {key[:120]}") from error
    if (not isinstance(receipt, dict) or not isinstance(report.get("runId"), str)
            or receipt.get("runId") != report["runId"] or receipt.get("exitCode") != 0
            or receipt.get("purpose") != "test"):
        raise ReportError(f"test receipt does not belong to this passing run: {key[:120]}")
    events = receipt.get("events")
    if (not isinstance(events, dict)
            or file_sha256(events.get("path")) != row["eventSha256"]):
        raise ReportError(f"test event log does not match its recorded hash: {key[:120]}")
    if events.get("sha256") != row["eventSha256"]:
        raise ReportError(f"receipt event hash differs from the report: {key[:120]}")
    # The reported counts must come from the event log itself, with the same
    # complete-positive-run invariants the controller enforces. (The envelope
    # MAC is keyed by a controller-private secret, so only the controller can
    # check it; sequence continuity and the shape are checked here.)
    payloads: list[dict[str, Any]] = []
    try:
        for expected, line in enumerate(
                Path(events["path"]).read_text(encoding="utf-8").splitlines()):
            envelope = json.loads(line)
            if envelope["sequence"] != expected or not isinstance(envelope["mac"], str):
                raise ValueError("sequence")
            payloads.append(json.loads(envelope["payload"]))
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise ReportError(f"test event log is not parseable: {key[:120]}") from error
    starts = [p for p in payloads if p.get("type") == "started"]
    completed = [p for p in payloads if p.get("type") == "completed"]
    results = [p for p in payloads if p.get("type") == "result"]
    if len(starts) != 1 or len(completed) != 1 or completed[0].get("failed", 0) != 0 \
            or completed[0].get("canceled") or completed[0].get("aborted") \
            or any(r.get("outcome") != "Passed" for r in results):
        raise ReportError(f"test event log is not one complete passing run: {key[:120]}")
    # Every result must come from the assembly the receipt's command executed.
    arguments = receipt.get("arguments")
    executed_path = (str(Path(str(arguments[2]).strip()).resolve())
                     if isinstance(arguments, list) and len(arguments) > 2 else None)
    if executed_path is None or any(
            not isinstance(r.get("source"), str)
            or str(Path(r["source"]).resolve()) != executed_path for r in results):
        raise ReportError(
            f"test results do not all come from the executed test assembly: {key[:120]}")
    if not (len(results) == completed[0].get("total") == row["executed"]):
        raise ReportError(
            f"reported test count does not match the event log: {key[:120]} "
            f"(report {row['executed']}, results {len(results)}, "
            f"completed {completed[0].get('total')})")
    # The receipt's own command must be the selected test target and filter.
    arguments = receipt.get("arguments")
    if (not isinstance(arguments, list) or len(arguments) < 3
            or Path(str(arguments[2])).name != Path(row["testAssembly"]["path"]).name):
        raise ReportError(f"receipt command does not run the reported test assembly: {key[:120]}")
    filters = [a.split(":", 1)[1] for a in arguments
               if isinstance(a, str) and a.startswith("--TestCaseFilter:")]
    if filters != ([row["filter"]] if row.get("filter") else []):
        raise ReportError(f"receipt command does not carry the reported filter: {key[:120]}")
    executed_copy = file_sha256(arguments[2])
    if executed_copy != row["testAssembly"]["sha256"]:
        raise ReportError(f"the executed test assembly is not the reported one: {key[:120]}")
    if file_sha256(row["testAssembly"].get("path")) != row["testAssembly"]["sha256"]:
        raise ReportError(f"test assembly does not match its recorded hash: {key[:120]}")
    adapter = next((argument.split(":", 1)[1] for argument in receipt.get("arguments", [])
                    if isinstance(argument, str) and argument.startswith("--TestAdapterPath:")), None)
    if adapter is None or file_sha256(Path(adapter) / "Adr0198.TestLogger.dll") != row["loggerSha256"]:
        raise ReportError(f"test logger does not match its recorded hash: {key[:120]}")


def verify(
    report: Any,
    assemblies: list[str],
    tests: list[str],
    floors: dict[str, int] | None = None,
    *,
    require_dotnet_archive: bool = False,
    expected_archive_sha256: str | None = None,
    expected_archive_sha512: str | None = None,
    expected_extra_sha256: list[str] | None = None,
    expected_extra_sha512: list[str] | None = None,
    manifest_path: Path | None = None,
) -> None:
    if not assemblies or not tests:
        raise ReportError("expected assemblies and test selections must not be empty")
    if not isinstance(report, dict):
        raise ReportError("report is not a JSON object")
    if report.get("schema") != 1:
        raise ReportError(f"unsupported report schema: {report.get('schema')!r}")
    if report.get("certified") is not True:
        raise ReportError(f"report is not certified: {report.get('error')!r}")
    if report.get("error"):
        raise ReportError(f"certified report carries an error: {report['error']!r}")
    rows = report.get("comparison")
    if not isinstance(rows, list):
        raise ReportError("report has no comparison rows")
    compared: dict[Any, dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("assembly"), str):
            raise ReportError(f"malformed comparison row: {row!r}")
        if row["assembly"] in compared:
            raise ReportError(f"duplicate comparison row: {row['assembly']}")
        compared[row["assembly"]] = row
    if set(compared) != set(assemblies):
        raise ReportError(
            f"compared assemblies differ from the expected set: "
            f"{sorted(set(compared) ^ set(assemblies))!r:.200}")
    work_root: str | None = None
    for assembly in assemblies:
        row = compared.get(assembly)
        if row is None:
            raise ReportError(f"assembly was not compared: {assembly}")
        if row.get("normalizedEqual") is not True:
            raise ReportError(f"stage 1 and stage 2 differ: {assembly}")
        stage1, stage2 = row.get("stage1"), row.get("stage2")
        if (not isinstance(stage1, dict) or not isinstance(stage2, dict)
                or not all(digest(stage.get(field))
                           for stage in (stage1, stage2)
                           for field in ("normalized_sha256", "raw_sha256"))
                or stage1["normalized_sha256"] != stage2["normalized_sha256"]
                or not isinstance(row.get("rawEqual"), bool)
                or row["rawEqual"] != (stage1["raw_sha256"] == stage2["raw_sha256"])):
            raise ReportError(f"comparison lacks consistent stage fingerprints: {assembly}")
        # The compared files must be the controller-owned stage outputs of one run.
        suffixes = (f"/mutable/stage-1/out/{assembly}", f"/mutable/stage-2/out/{assembly}")
        paths = [Path(str(stage.get("path"))).as_posix() for stage in (stage1, stage2)]
        if (not all(path.endswith(suffix) for path, suffix in zip(paths, suffixes))
                or paths[0][:-len(suffixes[0])] != paths[1][:-len(suffixes[1])]):
            raise ReportError(
                f"compared PEs are not the stage outputs of one controller run: {assembly}")
        candidate_work_root = paths[0][:-len(suffixes[0])]
        if work_root is None:
            work_root = candidate_work_root
        elif candidate_work_root != work_root:
            raise ReportError(
                f"compared PEs come from different controller work roots: {assembly}")
        # Never trust the reported hashes: re-read both PEs the report names.
        try:
            left, right, equal = selfhost_pe.compare(
                Path(stage1["path"]), Path(stage2["path"]))
        except (OSError, KeyError, TypeError, selfhost_pe.PeError) as error:
            raise ReportError(f"compared PE cannot be re-read: {assembly}: {error}") from error
        if (not equal or left.normalized_sha256 != stage1["normalized_sha256"]
                or right.normalized_sha256 != stage2["normalized_sha256"]
                or left.raw_sha256 != stage1["raw_sha256"]
                or right.raw_sha256 != stage2["raw_sha256"]):
            raise ReportError(f"re-read PE fingerprints differ from the report: {assembly}")
    verify_dotnet_archive(
        report, work_root,
        require_dotnet_archive=require_dotnet_archive,
        expected_sha256=expected_archive_sha256,
        expected_sha512=expected_archive_sha512,
        expected_extra_sha256=expected_extra_sha256,
        expected_extra_sha512=expected_extra_sha512,
        manifest_path=manifest_path,
    )
    ran = report.get("tests")
    if not isinstance(ran, list):
        raise ReportError("report has no test rows")
    seen: set[str] = set()
    for row in ran:
        if not isinstance(row, dict):
            raise ReportError(f"malformed test row: {row!r}")
        key = f"{row.get('project')}::{row.get('filter')}"
        if key in seen:
            raise ReportError(f"duplicate test selection: {key[:120]}")
        seen.add(key)
        executed = row.get("executed")
        if (not isinstance(executed, int) or isinstance(executed, bool)
                or executed <= 0 or row.get("failed") != 0
                or row.get("outcome") != "Completed"):
            raise ReportError(f"test selection has no positive passing evidence: {row!r}")
        assembly = row.get("testAssembly")
        hashes = row.get("assemblySha256")
        if (not isinstance(row.get("receipt"), str) or not row["receipt"]
                or not digest(row.get("eventSha256")) or not digest(row.get("loggerSha256"))
                or not isinstance(assembly, dict) or not digest(assembly.get("sha256"))
                or not isinstance(hashes, dict) or not hashes
                or not all(digest(value) for value in hashes.values())):
            raise ReportError(f"test selection lacks authenticated evidence fields: {key[:120]}")
        floor = (floors or {}).get(str(row.get("project")))
        if floor is not None and executed < floor:
            raise ReportError(
                f"{row.get('project')} executed {executed} tests, below the expected floor {floor}")
        verify_evidence(report, row, key)
        # The tests must have run against exactly the binaries that were compared.
        if hashes != {name: compared[name]["stage2"].get("raw_sha256") for name in assemblies}:
            raise ReportError(
                f"test evidence is not bound to the certified stage-2 binaries: {key[:120]}")
    unmatched = set(floors or {}) - {str(row.get("project")) for row in ran}
    if unmatched:
        raise ReportError(f"minimum-executed floors name unreported projects: {sorted(unmatched)}")
    if seen != set(tests):
        raise ReportError(
            f"test selections differ from the expected set: "
            f"missing={sorted(set(tests) - seen)!r:.200}, unexpected={sorted(seen - set(tests))!r:.200}")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--assembly", action="append", default=[])
    parser.add_argument("--test", action="append", default=[], metavar="PROJECT::FILTER")
    parser.add_argument(
        "--min-executed", action="append", default=[], metavar="PROJECT=N",
        help="minimum executed tests for a project (guards against a vacuous selection)")
    parser.add_argument(
        "--require-dotnet-archive", action="store_true",
        help="require verified controller-owned dotnetArchive trust-anchor provenance")
    parser.add_argument(
        "--dotnet-archive-sha256", metavar="SHA256",
        help="require dotnetArchive snapshot to match this exact SHA-256 digest")
    parser.add_argument(
        "--dotnet-archive-sha512", metavar="SHA512",
        help="require dotnetArchive snapshot to match this exact SHA-512 digest")
    parser.add_argument(
        "--dotnet-extra-archive-sha256", action="append", default=[], metavar="SHA256",
        help="require supplementaryArchives snapshots to match this exact SHA-256 digest set")
    parser.add_argument(
        "--dotnet-extra-archive-sha512", action="append", default=[], metavar="SHA512",
        help="require supplementaryArchives snapshots to match this exact SHA-512 digest set")
    parser.add_argument(
        "--dotnet-sdk-manifest", type=Path,
        help="path to dotnet-sdk-manifest.json for pinned-manifest verification")
    args = parser.parse_args(argv)
    floors: dict[str, int] = {}
    for item in args.min_executed:
        project, _, count = item.rpartition("=")
        if not project or not count.isdigit() or int(count) <= 0 or project in floors:
            parser.error(f"--min-executed must be a unique PROJECT=N with N > 0: {item!r}")
        floors[project] = int(count)
    try:
        verify(
            json.loads(args.report.read_text(encoding="utf-8")),
            args.assembly, args.test, floors,
            require_dotnet_archive=args.require_dotnet_archive,
            expected_archive_sha256=args.dotnet_archive_sha256,
            expected_archive_sha512=args.dotnet_archive_sha512,
            expected_extra_sha256=args.dotnet_extra_archive_sha256,
            expected_extra_sha512=args.dotnet_extra_archive_sha512,
            manifest_path=args.dotnet_sdk_manifest,
        )
    except (OSError, ValueError, ReportError) as error:
        print(f"verify-stage2-report: {error}", file=sys.stderr)
        return 1
    print(f"verify-stage2-report: {args.report} is a genuine certification")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
