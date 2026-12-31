#!/usr/bin/env python3
"""Generate human-readable editorial release highlights and prepend them to a GitHub Release.

Uses the published release's categories and the Git range since the previous
stable published release. Reuses reviewed highlights, or uses categorized
bullets with an optional chat-completions model for public pull requests.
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

from website_markdown import sanitize_mdx_markdown

HIGHLIGHTS_START = "<!-- editorial-highlights -->"
HIGHLIGHTS_END = "<!-- /editorial-highlights -->"
HIGHLIGHTS_LIMIT = 12000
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


def previous_stable_release(repo: str, tag: str) -> str | None:
    def version(name: str) -> tuple[int, ...] | None:
        if not re.fullmatch(r"v[0-9]+(?:\.[0-9]+){2,3}", name):
            return None
        parts = tuple(map(int, name[1:].split(".")))
        return parts if len(parts) == 4 else (*parts, 0)

    target = version(tag)
    if target is None:
        raise ValueError(f"expected a stable release version tag, got {tag!r}")
    releases = run_gh([
        "api", "--paginate", f"repos/{repo}/releases?per_page=100", "--jq",
        '.[] | select(.draft == false and .prerelease == false and .published_at != null) | .tag_name',
    ])
    older = [(key, name) for name in releases.stdout.splitlines() if (key := version(name)) and key < target]
    return max(older)[1] if older else None


def read_categorized_notes(repo: str, tag: str, prev_tag: str | None, body: str) -> str:
    target = f"refs/tags/{tag}"
    revision = f"refs/tags/{prev_tag}..{target}" if prev_tag else target
    log = subprocess.check_output(["git", "log", "--first-parent", "--format=%s%x00%b", "-z", revision, "--"], text=True)
    commits = log.split("\0")
    pull_requests = {}
    for subject, message in zip(commits[::2], commits[1::2]):
        if match := re.search(r"^(.+) \(#([0-9]+)\)$", subject):
            title, number = match.groups()
        elif match := re.match(r"^Merge pull request #([0-9]+) ", subject):
            number = match[1]
            title = next((line.strip() for line in message.splitlines() if line.strip()), subject)
        else:
            continue
        pull_requests.setdefault(number, title)

    # GitHub's generate-notes endpoint requires Contents write. On this read-only
    # path, retain published categories and add PRs from the full stable tag range.
    prefix = f"https://github.com/{repo}/pull/"
    published_pr = re.compile(rf"^[*-] .+ in {re.escape(prefix)}([0-9]+)$", re.IGNORECASE)
    categories = {}
    heading = "### Other Changes"
    before, _, rest = body.partition(HIGHLIGHTS_START)
    _, end, after = rest.partition(HIGHLIGHTS_END)
    if end:
        body = before + after
    for line in body.splitlines():
        line = line.strip()
        if line.startswith("### "):
            heading = line
        if (match := published_pr.fullmatch(line)) and match[1] in pull_requests:
            categories.setdefault(heading, []).append(line)
            del pull_requests[match[1]]
    for number, title in pull_requests.items():
        categories.setdefault("### Other Changes", []).append(f"* {title} in {prefix}{number}")
    return "\n\n".join(title + "\n" + "\n".join(items) for title, items in categories.items())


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
        item = re.sub(r"\s+(?:by\s+@\S+\s+)?in\s+https://\S+$", "", item).strip()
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
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--regenerate", action="store_true", help="Generate new text even when the release has highlights")
    mode.add_argument("--reviewed-only", action="store_true", help="Require a reviewed block; do not generate or edit")
    mode.add_argument("--publish-highlights-file", type=Path, help="Publish prepared highlights without generating text")
    parser.add_argument("--replace-reviewed", action="store_true", help="Allow publishing over an existing reviewed block")
    args = parser.parse_args(argv)

    if args.publish_highlights_file:
        existing = fetch_release_body(args.repo, args.tag)
        if args.replace_reviewed or reviewed_highlights(existing) is None:
            highlights = args.publish_highlights_file.read_text(encoding="utf-8")
            if HIGHLIGHTS_START in highlights or HIGHLIGHTS_END in highlights:
                parser.error("prepared highlights must not contain editorial block markers")
            update_github_release(args.repo, args.tag, merge_release_body(existing, highlights))
        return 0

    existing = fetch_release_body(args.repo, args.tag) if not args.notes_file or args.update_release else ""
    reviewed = None if args.regenerate else reviewed_highlights(existing)
    if args.reviewed_only and (reviewed is None or args.update_release):
        parser.error("--reviewed-only requires an existing editorial highlights block and cannot edit the release")
    if reviewed is not None:
        highlights = reviewed
    else:
        categorized = (
            Path(args.notes_file).read_text(encoding="utf-8") if args.notes_file
            else read_categorized_notes(
                args.repo, args.tag, args.prev_tag or previous_stable_release(args.repo, args.tag), existing,
            )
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
        if not highlights.strip() or any(ord(char) < 32 and char not in "\r\n\t" for char in highlights):
            parser.error("generated highlights must be nonempty Markdown text")
        if re.search(r"(?m)^[ \t]*#{1,2}\s", highlights):
            parser.error("generated highlights must use headings at level 3 or below")
        highlights = sanitize_mdx_markdown(highlights)

    if len(highlights.encode("utf-8")) > HIGHLIGHTS_LIMIT:
        parser.error("editorial highlights exceed 12,000 bytes")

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
