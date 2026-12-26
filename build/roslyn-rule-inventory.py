#!/usr/bin/env python3
"""Inventory upstream Roslyn analyzer rules and render the G# support matrix (#6712).

The data file build/roslyn-rule-inventory.json holds facts extracted from pinned
upstream sources plus the per-family recommendations. The two documentation
pages are generated from it, so they cannot drift from the data.

  roslyn-rule-inventory.py                 normalize the data file and render both pages from it
  roslyn-rule-inventory.py --check         exit 1 when a page or the data file is invalid or stale
  roslyn-rule-inventory.py --extract --netanalyzers SDK_CHECKOUT --xunit XUNIT_CHECKOUT
                                           rebuild the rule list from checkouts of the pinned commits

The extraction is a static scan of the upstream C# source. It does not run any
analyzer.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "build" / "roslyn-rule-inventory.json"
DOCS_PAGE = ROOT / "docs" / "roslyn-analyzer-rules.md"
WEBSITE_PAGE = ROOT / "website" / "docs" / "tooling" / "roslyn-analyzer-rules.md"

ACTION_GROUPS = {
    "Compilation": "compilation", "CompilationStart": "compilation", "CompilationEnd": "compilation",
    "Symbol": "symbol", "SymbolStart": "symbol", "SymbolEnd": "symbol",
    "Operation": "operation", "OperationBlock": "operation", "OperationBlockStart": "operation",
    "OperationBlockEnd": "operation",
    "SyntaxNode": "syntax", "SyntaxTree": "syntax", "CodeBlock": "syntax", "CodeBlockStart": "syntax",
    "CodeBlockEnd": "syntax", "SemanticModel": "syntax", "AdditionalFile": "syntax",
}

SHAPES = {
    "semantic": "Symbol/operation only",
    "mixed": "Symbol/operation with C# parts",
    "syntax": "C# syntax: not portable",
    "language": "Visual Basic only: not applicable",
    "suppressor": "Diagnostic suppressor: not supported",
    "unknown": "Unclassified",
}

STRIP = re.compile(
    r'//[^\n]*|/\*[\s\S]*?\*/|\$*"""[\s\S]*?"""|\$?@"(?:[^"]|"")*"|@\$"(?:[^"]|"")*"'
    r'|\$?"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])+\''
)
CLASS = re.compile(
    r'\b(?:class|record)\s+(\w+)(?:\s*<[^>{;]*>)?(?:\s*\([^)]*\))?\s*(?::\s*([^{;]+?))?\s*(?:where\b[^{;]*)?\{'
)
REGISTER = re.compile(r'\.Register(\w+?)Action\s*[<(]')


def blank(match: re.Match[str]) -> str:
    return re.sub(r"[^\n]", " ", match.group(0))


def strip_code(text: str) -> str:
    """Blank comments and literals so braces and names inside them are ignored; offsets are kept."""
    return STRIP.sub(blank, text)


def close_brace(code: str, start: int) -> int:
    depth = 0
    for i in range(start, len(code)):
        if code[i] == "{":
            depth += 1
        elif code[i] == "}":
            depth -= 1
            if depth == 0:
                return i
    return len(code) - 1


def first_base(bases: str | None) -> str | None:
    if not bases:
        return None
    name = re.split(r"[<(,]", bases.strip(), maxsplit=1)[0].strip()
    return name.split(".")[-1] or None


class TypeIndex:
    """Class declarations of a source tree with the text of each body, keyed by simple name."""

    def __init__(self, root: Path, files: list[Path]):
        self.root = root
        self.types: dict[str, list[dict]] = {}
        for path in sorted(files):
            raw = path.read_text(encoding="utf-8-sig", errors="replace")
            code = strip_code(raw)
            for match in CLASS.finditer(code):
                end = close_brace(code, match.end() - 1)
                self.types.setdefault(match.group(1), []).append({
                    "file": path.relative_to(root).as_posix(),
                    "base": first_base(match.group(2)),
                    "code": code[match.start():end + 1],
                    "raw": raw[match.start():end + 1],
                    "header": raw[max(0, raw.rfind("\n", 0, max(0, match.start() - 200))):match.start()],
                    "usesCSharp": "using Microsoft.CodeAnalysis.CSharp" in raw,
                })

    def ancestors(self, name: str) -> list[str]:
        seen: list[str] = []
        while name in self.types and name not in seen:
            seen.append(name)
            name = next((d["base"] for d in self.types[name] if d["base"]), None)
        return seen

    def descendants(self, name: str) -> list[str]:
        found: list[str] = []
        pending = [name]
        while pending:
            current = pending.pop()
            for candidate, decls in sorted(self.types.items()):
                if candidate not in found and any(d["base"] == current for d in decls):
                    found.append(candidate)
                    pending.append(candidate)
        return found

    def related(self, name: str) -> list[dict]:
        names = self.ancestors(name) + self.descendants(name)
        return [decl for n in dict.fromkeys(names) for decl in self.types.get(n, [])]


def actions_of(decls: list[dict]) -> list[str]:
    return sorted({m.group(1) for d in decls for m in REGISTER.finditer(d["code"]) if m.group(1) in ACTION_GROUPS})


def shape_of(rule: dict) -> str:
    if rule.get("kind") == "suppressor":
        return "suppressor"
    if rule["languages"] and "C#" not in rule["languages"]:
        return "language"
    groups = {ACTION_GROUPS[a] for a in rule["actions"]}
    if not groups:
        return "unknown"
    semantic = bool(groups & {"symbol", "operation"}) or groups == {"compilation"}
    if "syntax" in groups:
        return "mixed" if semantic else "syntax"
    return "mixed" if rule["csharpSpecific"] else "semantic"


def git_head(checkout: Path) -> str:
    return subprocess.run(["git", "-C", str(checkout), "rev-parse", "HEAD"], check=True,
                          capture_output=True, text=True).stdout.strip()


def git_clean(checkout: Path) -> bool:
    # Modified or untracked files would be scanned as if they were the pinned commit.
    return subprocess.run(["git", "-C", str(checkout), "status", "--porcelain", "--untracked-files=all"],
                          check=True, capture_output=True, text=True).stdout == ""


def extract_netanalyzers(checkout: Path, source: dict) -> list[dict]:
    root = checkout / source["root"]
    sarif = json.loads((root / "src" / "Microsoft.CodeAnalysis.NetAnalyzers.sarif.template").read_text(encoding="utf-8-sig"))
    index = TypeIndex(checkout, list((root / "src").rglob("*.cs")))
    options: dict[str, str] = {}
    for path in (root / "src").rglob("EditorConfigOptionNames*.cs"):
        for name, value in re.findall(r'const string (\w+)\s*=\s*"([^"]+)"', path.read_text(encoding="utf-8-sig")):
            options[name] = value
    rules: dict[str, dict] = {}
    for run in sarif["runs"]:
        for rule_id, rule in run["rules"].items():
            props = rule["properties"]
            type_name = props["typeName"]
            related = index.related(type_name)
            entry = rules.setdefault(rule_id, {
                "id": rule_id,
                "package": "netanalyzers",
                "title": rule["shortDescription"],
                "category": props["category"],
                "defaultSeverity": rule["defaultLevel"],
                "enabledByDefault": props["isEnabledByDefault"],
                "analyzers": [],
                "languages": [],
                "actions": [],
                "options": [],
                "csharpSpecific": False,
                "files": [],
            })
            entry["analyzers"] = sorted(set(entry["analyzers"]) | {type_name})
            entry["languages"] = sorted(set(entry["languages"]) | set(props["languages"]))
            entry["actions"] = sorted(set(entry["actions"]) | set(actions_of(related)))
            referenced = {options[n] for d in related for n in re.findall(r"EditorConfigOptionNames\.(\w+)", d["code"]) if n in options}
            entry["options"] = sorted(set(entry["options"]) | referenced)
            entry["csharpSpecific"] = entry["csharpSpecific"] or any(
                ".CSharp." in d["file"] or d["usesCSharp"] for d in related) or props["languages"] == ["C#"]
            entry["files"] = sorted(set(entry["files"]) | {d["file"] for d in index.types.get(type_name, [])})
    return [rules[k] for k in sorted(rules)]


def xunit_versions(chain: list[str]) -> list[str]:
    """xUnit versions an analyzer runs for, from its full base-class chain (XunitV3AotDiagnosticAnalyzer and so on)."""
    versions = [v for v in ("v2", "v3") if any(name.startswith("Xunit" + v.upper()) for name in chain)]
    return versions or ["v2", "v3"]


def extract_xunit(checkout: Path, source: dict) -> list[dict]:
    root = checkout / source["root"]
    descriptors: dict[str, dict] = {}
    pattern = re.compile(r'DiagnosticDescriptor\s+(\w+)\s*\{\s*get;\s*\}\s*=\s*Diagnostic\(\s*"(\w+)",\s*"((?:\\.|[^"\\])*)",\s*(\w+),\s*(\w+),')
    for path in sorted((root / "Utility").glob("Descriptors.xUnit*.cs")):
        for prop, rule_id, title, category, severity in pattern.findall(path.read_text(encoding="utf-8-sig")):
            descriptors[prop] = {"id": rule_id, "title": title.replace('\\"', '"'), "category": category,
                                 "defaultSeverity": severity.lower()}
    suppression = re.compile(r'SuppressionDescriptor\s+(\w+)\s*\{\s*get;\s*\}\s*=\s*Suppression\(\s*"(\w+)",\s*"((?:\\.|[^"\\])*)"')
    suppressors = {prop: (target, text) for prop, target, text in
                   suppression.findall((root / "Utility" / "Descriptors.Suppressors.cs").read_text(encoding="utf-8-sig"))}
    index = TypeIndex(checkout, list(root.rglob("*.cs")))
    rules: dict[str, dict] = {}
    for prop, target_text in suppressors.items():
        target, text = target_text
        rule_id = "xUnitSuppress-" + target
        rules[rule_id] = {"id": rule_id, "package": "xunit", "kind": "suppressor", "title": f"Suppresses {target}: {text}",
                          "category": "Suppressor", "defaultSeverity": "none", "enabledByDefault": True, "analyzers": [],
                          "languages": [], "actions": [], "options": [], "csharpSpecific": True, "files": [],
                          "xunitVersions": []}
    for prop, d in descriptors.items():
        rules[d["id"]] = {"id": d["id"], "package": "xunit", "title": d["title"], "category": d["category"],
                          "defaultSeverity": d["defaultSeverity"], "enabledByDefault": True, "analyzers": [],
                          "languages": [], "actions": [], "options": [], "csharpSpecific": False, "files": [],
                          "xunitVersions": []}
    for type_name, decls in sorted(index.types.items()):
        attribute = next((re.search(r"\[DiagnosticAnalyzer\(([^\]]*)\)\]", d["header"]) for d in decls
                          if "[DiagnosticAnalyzer(" in d["header"]), None)
        if attribute is None:
            continue
        languages = sorted({"C#" if l == "CSharp" else "Visual Basic" for l in re.findall(r"LanguageNames\.(\w+)", attribute.group(1))})
        related = index.related(type_name)
        chain = index.ancestors(type_name)
        versions = xunit_versions(chain)
        own = {m for d in decls for m in re.findall(r"Descriptors\.(\w+)", d["raw"])}
        for prop in sorted(own):
            if prop in descriptors:
                rule = rules[descriptors[prop]["id"]]
            elif prop in suppressors:
                rule = rules["xUnitSuppress-" + suppressors[prop][0]]
            else:
                continue
            rule["analyzers"] = sorted(set(rule["analyzers"]) | {type_name})
            rule["languages"] = sorted(set(rule["languages"]) | set(languages))
            rule["actions"] = sorted(set(rule["actions"]) | set(actions_of(related)))
            rule["csharpSpecific"] = rule["csharpSpecific"] or any(d["usesCSharp"] for d in related)
            rule["files"] = sorted(set(rule["files"]) | {d["file"] for d in decls})
            rule["xunitVersions"] = sorted(set(rule["xunitVersions"]) | set(versions))
    return sorted(rules.values(), key=lambda r: (r.get("kind", "rule") == "suppressor", natural(r["id"])))


def natural(rule_id: str) -> tuple:
    return tuple(int(p) if p.isdigit() else p for p in re.split(r"(\d+)", rule_id))


def validate(data: dict) -> list[str]:
    errors: list[str] = []
    ids = [r["id"] for r in data["rules"]]
    if len(ids) != len(set(ids)):
        errors.append("duplicate rule IDs")
    for package, source in data["sources"].items():
        if not re.fullmatch(r"[0-9a-f]{40}", source.get("commit", "")):
            errors.append(f"{package}: commit must be a full SHA")
        if not any(r["package"] == package for r in data["rules"]):
            errors.append(f"{package}: no rules")
    for rule_id in data.get("supported", {}):
        if rule_id not in ids:
            errors.append(f"supported rule {rule_id} is not in the inventory")
    for rule in data["rules"]:
        if rule["package"] not in data["sources"]:
            errors.append(f"{rule['id']}: unknown package {rule['package']}")
            continue
        categories = data["families"].get(rule["package"], {}).get("categories", {})
        if rule.get("kind") != "suppressor" and rule["category"] not in categories:
            errors.append(f"{rule['id']}: category {rule['category']} has no recommendation")
        for action in rule["actions"]:
            if action not in ACTION_GROUPS:
                errors.append(f"{rule['id']}: unknown action {action}")
    return errors


def cell(text: str) -> str:
    # The website parses Markdown as MDX, where `<T>` and `{` start JSX.
    return text.replace("|", "\\|").replace("\n", " ").replace("<", "&lt;").replace(">", "&gt;").replace("{", "\\{")


def render(data: dict, website: bool) -> str:
    out: list[str] = []
    if website:
        out += ["---", 'title: "Roslyn analyzer rules"', "sidebar_position: 5",
                'description: "Check which upstream .NET and xUnit analyzer rules apply to G# projects and how each rule is classified."',
                "---", ""]
    banner = "Generated by build/roslyn-rule-inventory.py from build/roslyn-rule-inventory.json. Do not edit."
    # MDX rejects HTML comments, so the website page uses a JSX comment.
    out += [f"{{/* {banner} */}}" if website else f"<!-- {banner} -->", "", "# Roslyn analyzer rules", ""]
    if website:
        out.append("Roslyn analyzer packages such as the .NET code-analysis rules (`CA*`) and `xunit.analyzers` do not run on G# source. This page lists their rules at a pinned upstream version and classifies how each rule is built, so you can see which rules are candidates for a G# equivalent and which cannot apply.")
    else:
        out.append("This page is the support matrix required by [ADR-0239](adr/0239-roslyn-analyzer-compatibility.md) slice 1 ([#6712](https://github.com/DavidObando/gsharp/issues/6712)). It lists upstream Roslyn analyzer rules at a pinned version and classifies how each rule is built.")
    supported = data.get("supported", {})
    if not supported:
        out += ["", "**No upstream rule is supported.** G# does not execute Roslyn `DiagnosticAnalyzer` rules, and none of the rules below has a G# equivalent yet. A rule without diagnostics in a G# build has not been checked. The SDK's informational notice about Roslyn analyzer packages stays in place.", ""]
    else:
        out += ["", "**Only the rules in the next table are supported.** G# does not execute Roslyn `DiagnosticAnalyzer` rules. The SDK includes G#-native implementations of these rules; no other rule below has a G# equivalent. A rule without diagnostics in a G# build has not been checked. The SDK's informational notice about Roslyn analyzer packages stays in place.", ""]
        out += ["## Supported rules", "", "| ID | Title | G# implementation |", "| --- | --- | --- |"]
        by_id = {r["id"]: r for r in data["rules"]}
        for rule_id in sorted(supported, key=natural):
            out.append(f"| {rule_id} | {cell(by_id[rule_id]['title'])} | {cell(supported[rule_id])} |")
        out.append("")
    out += ["## Upstream versions", "", "| Package | Upstream | Commit |", "| --- | --- | --- |"]
    for package, source in data["sources"].items():
        out.append(f"| {source['name']} | [{source['repository']}](https://github.com/{source['repository']}) `{source['tag']}` | [`{source['commit'][:12]}`](https://github.com/{source['repository']}/tree/{source['commit']}) |")
    out += ["", "## How to read the classification", ""]
    out.append("The classification comes from a static scan of the upstream source. It records the analysis callbacks (`Register*Action`) that the rule's analyzer type and its base and derived types register. It is evidence for planning, not a compatibility result:")
    out.append("")
    for key in SHAPES:
        out.append(f"- **{SHAPES[key]}**: {data['shapes'][key]}")
    out += ["", "The scan misses callbacks registered through shared helper methods outside the analyzer types, and options read through shared helpers (for example the API-surface option). The options column lists only option names that the analyzer types reference directly. The xUnit version column comes from the analyzer base type; some analyzers also check the referenced xUnit version at run time.", ""]
    out.append("The recommendation for each family is the planning decision for that family. It does not mean that a rule is supported. A rule becomes supported only through a separate change that adds a G# implementation with tests and documents its differences here.")
    out.append("")
    out.append("Rules that depend on C# syntax, trivia or formatting, code fixes and refactorings, and diagnostic suppressors are out of scope.")
    for package, family in data["families"].items():
        source = data["sources"][package]
        rules = [r for r in data["rules"] if r["package"] == package]
        out += ["", f"## {source['name']}", "", family["summary"], ""]
        counts = {k: sum(1 for r in rules if shape_of(r) == k) for k in SHAPES}
        out += ["| Classification | Rules |", "| --- | ---: |"]
        out += [f"| {SHAPES[k]} | {v} |" for k, v in counts.items() if v]
        out.append(f"| Total | {len(rules)} |")
        groups = list(family["categories"]) + (["Suppressor"] if any(r.get("kind") == "suppressor" for r in rules) else [])
        for category in groups:
            members = [r for r in rules if r["category"] == category]
            if not members:
                continue
            recommendation = family["categories"].get(category, "Not supported: diagnostic suppressors are out of scope.")
            heading = family.get("headings", {}).get(category, category)
            out += ["", f"### {heading}", "", f"Recommendation: {recommendation}", ""]
            version_column = package == "xunit"
            header = "| ID | Title | Upstream callbacks | Classification | Options | Upstream default |"
            if version_column:
                header = "| ID | Title | Upstream callbacks | Classification | xUnit | Upstream default |"
            out += [header, "| --- | --- | --- | --- | --- | --- |"]
            for r in sorted(members, key=lambda r: natural(r["id"])):
                link = f"https://github.com/{source['repository']}/blob/{source['commit']}/{r['files'][0]}" if r["files"] else None
                rule_id = f"[{r['id']}]({link})" if link else r["id"]
                callbacks = ", ".join(r["actions"]) or "none found"
                extra = ", ".join(r.get("xunitVersions", [])) if version_column else ", ".join(f"`{o}`" for o in r["options"])
                default = "n/a" if r.get("kind") == "suppressor" else f"{r['defaultSeverity']}{'' if r['enabledByDefault'] else ' (disabled)'}"
                out.append(f"| {rule_id} | {cell(r['title'])} | {callbacks} | {SHAPES[shape_of(r)]} | {extra or '-'} | {default} |")
    out += ["", "## Updating this page", "",
            "Change `build/roslyn-rule-inventory.json` and run `python3 build/roslyn-rule-inventory.py`. To move to a new upstream version, update the pinned commit, check out that commit, and run `python3 build/roslyn-rule-inventory.py --extract --netanalyzers <dotnet/sdk checkout> --xunit <xunit.analyzers checkout>`. CI runs `--check`.", ""]
    return "\n".join(out)


def load() -> dict:
    return json.loads(DATA.read_text(encoding="utf-8"))


def dump(data: dict) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="fail when the data is invalid or a page is out of date")
    parser.add_argument("--extract", action="store_true", help="rebuild the rule list from upstream checkouts")
    parser.add_argument("--netanalyzers", type=Path, help="checkout of dotnet/sdk at the pinned commit")
    parser.add_argument("--xunit", type=Path, help="checkout of xunit/xunit.analyzers at the pinned commit")
    args = parser.parse_args()
    data = load()
    if args.extract:
        if not args.netanalyzers or not args.xunit:
            parser.error("--extract needs --netanalyzers and --xunit")
        for package, checkout in (("netanalyzers", args.netanalyzers), ("xunit", args.xunit)):
            if git_head(checkout) != data["sources"][package]["commit"]:
                print(f"{checkout} is not at the pinned {package} commit", file=sys.stderr)
                return 1
            if not git_clean(checkout):
                print(f"{checkout} has modified or untracked files; use a clean checkout of the pinned commit", file=sys.stderr)
                return 1
        data["rules"] = extract_netanalyzers(args.netanalyzers, data["sources"]["netanalyzers"]) + \
            extract_xunit(args.xunit, data["sources"]["xunit"])
    errors = validate(data)
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    outputs = {DOCS_PAGE: render(data, website=False), WEBSITE_PAGE: render(data, website=True)}
    if "<!--" in outputs[WEBSITE_PAGE]:
        print(f"{WEBSITE_PAGE.relative_to(ROOT)}: MDX does not accept HTML comments", file=sys.stderr)
        return 1
    if args.check:
        stale = [p for p, text in outputs.items() if not p.exists() or p.read_text(encoding="utf-8") != text]
        if DATA.read_text(encoding="utf-8") != dump(data):
            stale.append(DATA)
        for path in stale:
            print(f"{path.relative_to(ROOT)} is out of date; run python3 build/roslyn-rule-inventory.py", file=sys.stderr)
        return 1 if stale else 0
    DATA.write_text(dump(data), encoding="utf-8")
    for path, text in outputs.items():
        path.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
