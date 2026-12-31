"""Sanitize editorial Markdown before it enters the website's MDX source."""

import re

FENCE = re.compile(r"(`{3,}|~{3,})(.*)")
ESM = re.compile(r"^[ \t]*(?:(?:>|[-+*](?=[ \t])|\d+[.)](?=[ \t]))[ \t]*)*(import|export)\b")
TICKS = re.compile(r"`+")
PROSE = str.maketrans({"{": "&#123;", "}": "&#125;", "<": "&lt;"})


def escape_prose(text: str) -> str:
    return re.sub(r"~{3,}", lambda marker: "&#126;" * len(marker[0]), text.translate(PROSE))


def escape_inline(line: str) -> str:
    if statement := ESM.match(line):
        i = statement.start(1)
        line = f"{line[:i]}&#{ord(line[i])};{line[i + 1:]}"
    runs = list(TICKS.finditer(line))
    next_run = {}
    closes = {}
    for i in range(len(runs) - 1, -1, -1):
        length = len(runs[i][0])
        closes[i] = next_run.get(length)
        next_run[length] = i

    pieces = []
    start = i = 0
    while i < len(runs):
        opener = runs[i]
        pieces.append(escape_prose(line[start:opener.start()]))
        prefix = line[:opener.start()]
        escaped = (len(prefix) - len(prefix.rstrip("\\"))) % 2
        closing = closes[i]
        if not escaped and closing is not None and not re.search(r"\]\s*\(", prefix):
            end = runs[closing].end()
            pieces.append(line[opener.start():end])
            start, i = end, closing + 1
        else:
            # Do not let a stray delimiter capture a span on a later line.
            pieces.append("&#96;" * len(opener[0]))
            start, i = opener.end(), i + 1
    pieces.append(escape_prose(line[start:]))
    return "".join(pieces)


def sanitize_mdx_markdown(markdown: str) -> str:
    """Keep actual code inert and escape MDX syntax in Markdown prose."""
    out = []
    fence = None
    for line in markdown.replace("\r\n", "\n").split("\n"):
        if fence:
            out.append(line)
            if re.fullmatch(rf" {{0,3}}{fence[0]}{{{len(fence)},}}[ \t]*", line):
                fence = None
            continue
        marker = FENCE.fullmatch(line)
        # Preserve top-level fences. Escape uncertain nested markers instead
        # of treating the surrounding container's prose as code.
        if marker and (marker[1][0] == "~" or "`" not in marker[2]):
            fence = marker[1]
            out.append(fence + marker[2].translate(PROSE))
        else:
            out.append(escape_inline(line))
    if fence:
        out.append(fence)
    return "\n".join(out)
