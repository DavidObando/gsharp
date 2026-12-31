"""Sanitize editorial Markdown before it enters the website's MDX source."""

import html
import re

FENCE = re.compile(r"(`{3,}|~{3,})(.*)")
ESM = re.compile(r"^[ \t]*(?:(?:>|[-+*](?=[ \t])|\d+[.)](?=[ \t]))[ \t]*)*(import|export)\b")
TICKS = re.compile(r"`+")
LINK = re.compile(r"\]\s*\(")
REFERENCE = re.compile(r"^[ \t]*(?:(?:>|[-+*](?=[ \t])|\d+[.)](?=[ \t]))[ \t]*)*\[[^]\n]+][ \t]*:")
PROSE = str.maketrans({"{": "&#123;", "}": "&#125;", "<": "&lt;"})


def escape_prose(text: str) -> str:
    return re.sub(r"~{3,}", lambda marker: "&#126;" * len(marker[0]), text.translate(PROSE))


def unsafe_destination(text: str) -> bool:
    decoded = html.unescape(text.lstrip().removeprefix("<"))
    scheme = decoded.partition(":")[0].removesuffix("\\")
    scheme = re.sub(r"[\x00-\x20]", "", scheme).casefold()
    return ":" in decoded and scheme in {"javascript", "data"}


def destination_end(line: str, start: int) -> int:
    depth = 1
    i = start
    while i < len(line) and line[i] in " \t":
        i += 1
    if line[i:i + 1] == "<" and (end := line.find(">", i + 1)) >= 0:
        i = end + 1
    while i < len(line):
        if line[i] == "\\":
            i += 2
            continue
        if depth == 1 and line[i] in "\"'" and i > start and line[i - 1].isspace():
            quote = line[i]
            i += 1
            while i < len(line) and line[i] != quote:
                i += 2 if line[i] == "\\" else 1
            i += 1
            continue
        if line[i] == "(":
            depth += 1
        elif line[i] == ")":
            depth -= 1
            if not depth:
                return i + 1
        i += 1
    return len(line)


def escape_inline(line: str, next_line: str = "") -> str:
    if statement := ESM.match(line):
        i = statement.start(1)
        line = f"{line[:i]}&#{ord(line[i])};{line[i + 1:]}"
    if (reference := REFERENCE.match(line)) and unsafe_destination(line[reference.end():].strip() or next_line):
        line = line[:reference.end() - 1] + "&#58;" + line[reference.end():]
    runs = list(TICKS.finditer(line))
    next_run = {}
    closes = {}
    for i in range(len(runs) - 1, -1, -1):
        length = len(runs[i][0])
        closes[i] = next_run.get(length)
        next_run[length] = i

    link_end = 0
    table_line = "|" in line

    def prose(start: int, end: int) -> str:
        nonlocal link_end
        pieces = []
        for marker in LINK.finditer(line, start, end):
            if marker.start() < link_end:
                continue
            link_end = destination_end(line, marker.end())
            if unsafe_destination(line[marker.end():link_end].strip() or next_line):
                paren = marker.end() - 1
                pieces.extend((escape_prose(line[start:paren]), "&#40;"))
                start = paren + 1
        pieces.append(escape_prose(line[start:end]))
        return "".join(pieces)

    pieces = []
    start = i = 0
    while i < len(runs):
        opener = runs[i]
        pieces.append(prose(start, opener.start()))
        prefix = line[:opener.start()]
        escaped = (len(prefix) - len(prefix.rstrip("\\"))) % 2
        closing = closes[i]
        if not escaped and closing is not None and opener.start() >= link_end:
            end = runs[closing].end()
            span = line[opener.start():end]
            pieces.append(span.translate(PROSE) if table_line else span)
            start, i = end, closing + 1
        else:
            # Do not let a stray delimiter capture a span on a later line.
            pieces.append("&#96;" * len(opener[0]))
            start, i = opener.end(), i + 1
    pieces.append(prose(start, len(line)))
    return "".join(pieces)


def sanitize_mdx_markdown(markdown: str) -> str:
    """Keep actual code inert and escape MDX syntax in Markdown prose."""
    out = []
    fence = None
    lines = markdown.replace("\r\n", "\n").split("\n")
    for i, line in enumerate(lines):
        if fence:
            if re.fullmatch(rf"[ \t]*{fence[0]}{{{len(fence)},}}[ \t]*", line):
                out.append(line.lstrip(" \t"))
                fence = None
            else:
                out.append(line)
            continue
        marker = FENCE.fullmatch(line)
        # Preserve top-level fences. Escape uncertain nested markers instead
        # of treating the surrounding container's prose as code.
        if marker and (marker[1][0] == "~" or "`" not in marker[2]):
            fence = marker[1]
            out.append(fence + marker[2].translate(PROSE))
        else:
            out.append(escape_inline(line, lines[i + 1] if i + 1 < len(lines) else ""))
    if fence:
        out.append(fence)
    return "\n".join(out)
