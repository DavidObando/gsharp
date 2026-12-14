#!/usr/bin/env python3
"""Generate human-readable editorial release highlights and prepend them to a GitHub Release.

Uses GitHub's categorized release-notes API (configured by .github/release.yml) as
ground truth, summarizes it into user-facing highlights via GitHub Models when a
token is available, and falls back deterministically to categorized bullets if AI
generation is disabled or unavailable.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

HIGHLIGHTS_START = "<!-- editorial-highlights -->"
HIGHLIGHTS_END = "<!-- /editorial-highlights -->"
DEFAULT_MODELS_URL = "https://models.github.ai/inference/chat/completions"
DEFAULT_MODEL = "openai/gpt-4.1-mini"

SYSTEM_PROMPT = """You write concise, user-facing editorial release notes for the G# programming language (a modern language for .NET).
Given a categorized list of merged pull requests for a release:
1. Write a `### Highlights` section with 3 to 7 bullet points summarizing the most meaningful user-facing improvements (language features, compiler fixes, IDE/tooling improvements, cs2gs migration gains, and documentation updates).
2. If there are breaking changes or migration notes, add a `### Breaking changes` section with concise action-oriented bullets. Omit this section if there are none.
3. Write for G# developers—plain, clear, energetic prose (1-2 sentences per bullet, bold short topic prefix).
4. Do NOT dump internal compiler class/method names, SHA-256 hashes, test suite names, or internal ADR/refactoring details unless directly relevant to users.
5. Do NOT invent features not present in the input PR list. Output clean Markdown only (no top-level `#` or `##` version header, no code fences wrapping the whole response)."""


def run_gh(args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["gh", *args],
        check=check,
        capture_output=True,
        text=True,
    )


def fetch_github_generated_notes(repo: str, tag: str, prev_tag: str | None = None) -> str:
    cmd = ["api", f"repos/{repo}/releases/generate-notes", "-f", f"tag_name={tag}"]
    if prev_tag:
        cmd.extend(["-f", f"previous_tag_name={prev_tag}"])
    result = run_gh(cmd)
    payload = json.loads(result.stdout)
    return str(payload.get("body", "")).strip()


def fallback_highlights(categorized_notes: str, max_bullets: int = 8) -> str:
    """Build deterministic highlights directly from categorized GitHub release notes."""
    bullets: list[str] = []
    for raw_line in categorized_notes.splitlines():
        line = raw_line.strip()
        if not line.startswith(("* ", "- ")):
            continue
        item = line[2:].strip()
        # Strip trailing "by @user in https://..." attribution for cleaner docs bullets.
        item = re.sub(r"\s+by\s+@\S+\s+in\s+https://\S+$", "", item).strip()
        if item and item not in bullets:
            bullets.append(item)
        if len(bullets) >= max_bullets:
            break
    if not bullets:
        return "### Highlights\n\n- Maintenance and quality improvements. See the GitHub Release for full details."
    body = "\n".join(f"- {b}" for b in bullets)
    return f"### Highlights\n\n{body}"


def synthesize_highlights(
    tag: str,
    categorized_notes: str,
    *,
    token: str | None,
    model: str = DEFAULT_MODEL,
    api_url: str = DEFAULT_MODELS_URL,
    timeout: int = 45,
) -> str:
    if not token or not categorized_notes.strip():
        return fallback_highlights(categorized_notes)

    payload = json.dumps({
        "model": model,
        "temperature": 0.2,
        "max_tokens": 900,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": f"Release tag: {tag}\n\nMerged changes:\n{categorized_notes[:16000]}",
            },
        ],
    }).encode("utf-8")

    request = urllib.request.Request(
        api_url,
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/vnd.github+json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"].strip()
        # Strip accidental surrounding markdown fences if a model adds them.
        content = re.sub(r"^```(?:markdown|md)?\s*\n|\n```\s*$", "", content).strip()
        if "### Highlights" in content or content.startswith("- "):
            if not content.startswith("### "):
                content = f"### Highlights\n\n{content}"
            return content
    except (urllib.error.URLError, TimeoutError, KeyError, IndexError, ValueError) as exc:
        print(f"warning: GitHub Models highlight generation failed ({exc}); using fallback", file=sys.stderr)
    return fallback_highlights(categorized_notes)


def merge_release_body(existing_body: str, highlights_md: str) -> str:
    """Idempotently prepend/replace the marker-bounded editorial highlights block."""
    body = existing_body.replace("\r\n", "\n")
    start = body.find(HIGHLIGHTS_START)
    end = body.find(HIGHLIGHTS_END, start + 1) if start >= 0 else -1
    if start >= 0 and end >= 0:
        before = body[:start].rstrip()
        after = body[end + len(HIGHLIGHTS_END):].lstrip("\n")
        remainder = "\n\n".join(part for part in (before, after) if part)
    else:
        remainder = body.strip()

    block = "\n".join([HIGHLIGHTS_START, highlights_md.strip(), HIGHLIGHTS_END])
    if remainder:
        return f"{block}\n\n---\n\n{remainder}\n" if not remainder.startswith("---") else f"{block}\n\n{remainder}\n"
    return f"{block}\n"


def update_github_release(repo: str, tag: str, highlights_md: str) -> None:
    view = run_gh(["release", "view", tag, "--repo", repo, "--json", "body"])
    existing = json.loads(view.stdout).get("body") or ""
    merged = merge_release_body(existing, highlights_md)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".md", delete=False) as handle:
        handle.write(merged)
        notes_path = Path(handle.name)
    try:
        run_gh(["release", "edit", tag, "--repo", repo, "--notes-file", str(notes_path)])
    finally:
        notes_path.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tag", required=True, help="Published release tag (e.g. v0.6.85)")
    parser.add_argument("--prev-tag", default=None, help="Previous release tag (optional)")
    parser.add_argument("--repo", default="DavidObando/gsharp", help="owner/name")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="GitHub Models model ID")
    parser.add_argument("--no-ai", action="store_true", help="Skip GitHub Models and use deterministic fallback")
    parser.add_argument("--notes-file", default=None, help="Read categorized notes from file instead of calling GitHub API")
    parser.add_argument("--output", default=None, help="Write generated highlights Markdown to this path")
    parser.add_argument("--update-release", action="store_true", help="Prepend editorial highlights to the GitHub Release")
    args = parser.parse_args(argv)

    if args.notes_file:
        categorized = Path(args.notes_file).read_text(encoding="utf-8")
    else:
        categorized = fetch_github_generated_notes(args.repo, args.tag, args.prev_tag)

    token = None if args.no_ai else (os.environ.get("GITHUB_MODELS_TOKEN") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"))
    highlights = synthesize_highlights(args.tag, categorized, token=token, model=args.model)

    if args.output:
        Path(args.output).write_text(highlights + "\n", encoding="utf-8", newline="\n")
    else:
        print(highlights)

    if args.update_release:
        update_github_release(args.repo, args.tag, highlights)
        print(f"Updated GitHub Release {args.tag} with editorial highlights.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
