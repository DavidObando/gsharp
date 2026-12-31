#!/usr/bin/env python3
"""Print a stable GitHub Release as JSON, or null if website sync should skip it."""

import argparse
import json
import re
import subprocess
import sys
from urllib.parse import quote


def resolve_release(repo: str, tag: str | None) -> dict[str, str] | None:
    target = f"tags/{quote(tag, safe='')}" if tag else "latest"
    response = subprocess.run(
        ["gh", "api", "--include", f"repos/{repo}/releases/{target}"],
        capture_output=True, text=True,
    )
    headers, separator, body = response.stdout.partition("\n\n")
    match = re.match(r"HTTP/[\d.]+ (\d{3})\b", headers)
    status = int(match[1]) if match else None
    status_text = f"HTTP {status}" if status is not None else "no HTTP status"
    if status == 404:
        return None
    if response.returncode != 0 or status != 200 or not separator:
        detail = response.stderr.strip()
        raise ValueError(f"{status_text}; gh api exit {response.returncode}" + (f": {detail}" if detail else ""))

    release = json.loads(body)
    if not isinstance(release, dict):
        raise ValueError("HTTP 200 response is not a JSON release object")
    if release.get("draft") is not False or release.get("prerelease") is not False:
        return None
    fields = ("tag_name", "published_at")
    if not all(isinstance(release.get(key), str) and release[key] for key in fields):
        raise ValueError("HTTP 200 release is missing tag_name or published_at")
    return {key: release[key] for key in fields}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--tag")
    args = parser.parse_args()
    try:
        print(json.dumps(resolve_release(args.repo, args.tag)))
    except (OSError, ValueError) as exc:
        print(f"error: cannot resolve GitHub Release {args.tag or 'latest'} in {args.repo}: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
