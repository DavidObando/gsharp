#!/usr/bin/env python3
"""Generate human-readable editorial release highlights and prepend them to a GitHub Release.

Uses GitHub's categorized release-notes API (configured by .github/release.yml) as
ground truth. Reuses reviewed highlights, or uses categorized bullets with an
optional chat-completions model for public pull requests.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urlsplit

HIGHLIGHTS_START = "<!-- editorial-highlights -->"
HIGHLIGHTS_END = "<!-- /editorial-highlights -->"
DEFAULT_MODEL = "openai/gpt-4.1-mini"

SYSTEM_PROMPT = """You write concise, user-facing editorial release notes for the G# programming language (a modern language for .NET).
Given a list of merged pull requests for a release:
1. Write a `### Highlights` section with 3 to 7 bullet points summarizing the most meaningful user-facing improvements (language features, compiler fixes, IDE/tooling improvements, cs2gs migration gains, and documentation updates).
2. If there are breaking changes or migration notes, add a `### Breaking changes` section with concise action-oriented bullets. Omit this section if there are none.
3. Write for G# developers—plain, clear, energetic prose (1-2 sentences per bullet, bold short topic prefix).
4. Do NOT dump internal compiler class/method names, SHA-256 hashes, test suite names, or internal ADR/refactoring details unless directly relevant to users.
5. Do NOT invent features not present in the input PR list. Output clean Markdown only (no top-level `#` or `##` version header, no code fences wrapping the whole response)."""


def run_gh(args: list[str], *, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["gh", *args],
        check=True,
        capture_output=True,
        text=True,
        input=input_text,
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
    breaking: list[str] = []
    category = bullets
    for raw_line in categorized_notes.splitlines():
        line = raw_line.strip()
        if heading := re.match(r"^#{1,6}\s+(.+?)\s*#*$", line):
            category = breaking if heading[1].casefold() == "breaking changes" else bullets
            continue
        if not line.startswith(("* ", "- ")):
            continue
        item = line[2:].strip()
        # Strip trailing "by @user in https://..." attribution for cleaner docs bullets.
        item = re.sub(r"\s+by\s+@\S+\s+in\s+https://\S+$", "", item).strip()
        if item and item not in category and (category is breaking or len(bullets) < max_bullets):
            category.append(item)
    sections = [
        title + "\n\n" + "\n".join(f"- {item}" for item in items)
        for title, items in (("### Breaking changes", breaking), ("### Highlights", bullets))
        if items
    ]
    return "\n\n".join(sections) or (
        "### Highlights\n\n- Maintenance and quality improvements. See the GitHub Release for full details."
    )


def public_pr_list(categorized_notes: str, repo: str) -> str:
    pull_request = re.compile(
        rf"^[*-] (.+?)(?: by @\S+)? in (https://github\.com/{re.escape(repo)}/pull/\d+)$",
        re.IGNORECASE,
    )
    lines = []
    length = 0
    for line in categorized_notes.splitlines():
        if match := pull_request.fullmatch(line.strip()):
            item = f"- {match[1]} ({match[2]})"
            length += len(item) + 1
            if length > 16000:
                break
            lines.append(item)
    return "\n".join(lines)


def synthesize_highlights(
    categorized_notes: str,
    *,
    repo: str,
    token: str | None = None,
    model: str = DEFAULT_MODEL,
    api_url: str | None = None,
    timeout: int = 45,
) -> str:
    if not token or not api_url:
        return fallback_highlights(categorized_notes)

    received = "no HTTP response"
    try:
        if urlsplit(api_url).scheme != "https":
            raise ValueError("the configured model endpoint must use HTTPS")
        changes = public_pr_list(categorized_notes, repo)
        if not changes:
            return fallback_highlights(categorized_notes)
        payload = json.dumps({
            "model": model,
            "temperature": 0.2,
            "max_tokens": 900,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": changes},
            ],
        }).encode("utf-8")
        request = urllib.request.Request(
            api_url,
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        request.add_unredirected_header("Authorization", f"Bearer {token}")
        with urllib.request.urlopen(request, timeout=timeout) as response:
            received = f"HTTP {response.status}, {response.headers.get('Content-Type', 'no Content-Type')}"
            body = response.read()
            received += f", {len(body)} bytes"
            media_type = response.headers.get_content_type()
            if media_type != "application/json" and not media_type.endswith("+json"):
                raise ValueError("expected JSON")
            try:
                data = json.loads(body)
            except (UnicodeError, json.JSONDecodeError) as exc:
                raise ValueError(f"invalid JSON: {exc}") from exc
        try:
            content = data["choices"][0]["message"]["content"]
        except (IndexError, KeyError, TypeError):
            content = None
        if not isinstance(content, str) or not content.strip():
            raise ValueError("expected nonempty text in choices[0].message.content")
        # Strip accidental surrounding markdown fences if a model adds them.
        content = content.strip()
        content = re.sub(r"^```(?:markdown|md)?\s*\n|\n```\s*$", "", content).strip()
        if "### Highlights" in content or content.startswith("- "):
            if not content.startswith("### "):
                content = f"### Highlights\n\n{content}"
            return content
        raise ValueError("completion did not contain Markdown highlights")
    except urllib.error.HTTPError as exc:
        received = f"HTTP {exc.code}, {exc.headers.get('Content-Type', 'no Content-Type')}"
        print(f"warning: model highlight generation received {received}; using fallback", file=sys.stderr)
    except (HTTPException, OSError, ValueError) as exc:
        print(f"warning: model highlight generation received {received} ({exc}); using fallback", file=sys.stderr)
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


def fetch_release_body(repo: str, tag: str) -> str:
    view = run_gh(["release", "view", tag, "--repo", repo, "--json", "body"])
    return json.loads(view.stdout).get("body") or ""


def reviewed_highlights(body: str) -> str | None:
    _, start, rest = body.partition(HIGHLIGHTS_START)
    text, end, _ = rest.partition(HIGHLIGHTS_END)
    return text.strip("\r\n") if start and end else None


def update_github_release(repo: str, tag: str, body: str) -> None:
    run_gh(["release", "edit", tag, "--repo", repo, "--notes-file", "-"], input_text=body)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tag", required=True, help="Published release tag (e.g. v0.6.85)")
    parser.add_argument("--prev-tag", default=None, help="Previous release tag (optional)")
    parser.add_argument("--repo", default="DavidObando/gsharp", help="owner/name")
    parser.add_argument("--model", default=os.environ.get("RELEASE_MODELS_MODEL") or DEFAULT_MODEL, help="Model ID")
    parser.add_argument("--no-ai", action="store_true", help="Skip the optional model and use deterministic fallback")
    parser.add_argument("--notes-file", default=None, help="Read categorized notes from file (never sent to the model)")
    parser.add_argument("--output", default=None, help="Write generated highlights Markdown to this path")
    parser.add_argument("--update-release", action="store_true", help="Prepend editorial highlights to the GitHub Release")
    parser.add_argument("--regenerate", action="store_true", help="Generate new text even when the release has highlights")
    args = parser.parse_args(argv)

    existing = fetch_release_body(args.repo, args.tag) if not args.notes_file or args.update_release else ""
    reviewed = None if args.regenerate else reviewed_highlights(existing)
    if reviewed is not None:
        highlights = reviewed
    else:
        categorized = (
            Path(args.notes_file).read_text(encoding="utf-8") if args.notes_file
            else fetch_github_generated_notes(args.repo, args.tag, args.prev_tag)
        )
        api_url = os.environ.get("RELEASE_MODELS_URL")
        token = os.environ.get("RELEASE_MODELS_TOKEN")
        allow_model = not args.no_ai and not args.notes_file and api_url and token
        if allow_model:
            try:
                visibility = run_gh(["api", f"repos/{args.repo}", "--jq", ".visibility"]).stdout.strip()
            except (OSError, subprocess.SubprocessError):
                visibility = ""
            if visibility != "public":
                print("warning: repository is not confirmed public; using fallback", file=sys.stderr)
                allow_model = False
        highlights = synthesize_highlights(
            categorized, repo=args.repo, api_url=api_url, token=token if allow_model else None, model=args.model,
        )

    if args.output:
        Path(args.output).write_text(highlights + "\n", encoding="utf-8", newline="\n")
    else:
        print(highlights)

    if args.update_release and reviewed is None:
        update_github_release(args.repo, args.tag, merge_release_body(existing, highlights))
        print(f"Updated GitHub Release {args.tag} with editorial highlights.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
