#!/usr/bin/env python3
"""Regression tests for build/roslyn-rule-inventory.py (issue #6712).

The tests run the scanner on small C# fixtures: callbacks inherited from base
types and added by derived types, callbacks in comments and strings ignored,
xUnit descriptor and version mapping, classification, and data validation. The
last test runs `--check` on the repository, so a stale page fails here as well
as in CI.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "build" / "roslyn-rule-inventory.py"
SPEC = importlib.util.spec_from_file_location("roslyn_rule_inventory", SCRIPT)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("cannot load build/roslyn-rule-inventory.py")
inv = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = inv
SPEC.loader.exec_module(inv)


def write(root: Path, files: dict[str, str]) -> list[Path]:
    paths = []
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        paths.append(path)
    return paths


class ScannerTests(unittest.TestCase):
    def test_callbacks_follow_base_and_derived_types_and_skip_comments(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = write(root, {
                "Shared/Base.cs": """
abstract class AbstractRule : DiagnosticAnalyzer {
    public override void Initialize(AnalysisContext context) {
        // context.RegisterSyntaxTreeAction(x => {});
        var text = "context.RegisterSymbolAction(";
        var a = $@"{text}
            context.RegisterSyntaxNodeAction(x => {{}}); class Fake {{ ""
        ";
        var b = @$"{text}
            context.RegisterCodeBlockAction(x => {{}}); }} ""
        ";
        context.RegisterCompilationStartAction(c => c.RegisterOperationAction(Analyze, OperationKind.Invocation));
    }
    sealed class Nested { void M(CompilationStartAnalysisContext c) { c.RegisterSymbolEndAction(x => {}); } }
}
class Unrelated : DiagnosticAnalyzer { void M(AnalysisContext c) { c.RegisterSyntaxNodeAction(x => {}); } }
""",
                "CSharp/CSharpRule.cs": """
using Microsoft.CodeAnalysis.CSharp;
sealed class CSharpRule : AbstractRule { }
""",
            })
            index = inv.TypeIndex(root, paths)
            related = index.related("AbstractRule")
            self.assertEqual(inv.actions_of(related), ["CompilationStart", "Operation", "SymbolEnd"])
            self.assertEqual(index.ancestors("CSharpRule"), ["CSharpRule", "AbstractRule"])
            self.assertTrue(any(d["usesCSharp"] for d in related))

    def test_xunit_rules_map_descriptors_versions_and_suppressors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, {
                "src/xa/Utility/Descriptors.xUnit1xxx.cs": """
public static partial class Descriptors {
    public static DiagnosticDescriptor X1001_Fact { get; } =
        Diagnostic(
            "xUnit1001",
            "Fact methods cannot have \\"parameters\\"",
            Usage,
            Error,
            "message");
    public static DiagnosticDescriptor X1058_Aot { get; } = Diagnostic("xUnit1058", "Aot", Usage, Error, "m");
    public static DiagnosticDescriptor X1099_Unused { get; } = Diagnostic("xUnit1099", "Unused", Usage, Warning, "m");
}
""",
                "src/xa/Utility/Descriptors.Suppressors.cs": """
public static partial class Descriptors {
    public static SuppressionDescriptor CA2007_Suppression { get; } =
        Suppression("CA2007", "Test methods should not call ConfigureAwait");
}
""",
                "src/xa/Utility/XunitV2DiagnosticAnalyzer.cs": "public abstract class XunitV2DiagnosticAnalyzer(params DiagnosticDescriptor[] d) : XunitDiagnosticAnalyzer(d) { }",
                "src/xa/X1000/Fact.cs": """
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public class Fact : XunitV2DiagnosticAnalyzer {
    public Fact() : base(Descriptors.X1001_Fact) { }
    void M(CompilationStartAnalysisContext context) { context.RegisterSymbolAction(x => {}, SymbolKind.Method); }
}
""",
                "src/xa/Utility/XunitV3DiagnosticAnalyzer.cs": "public abstract class XunitV3DiagnosticAnalyzer(params DiagnosticDescriptor[] d) : XunitDiagnosticAnalyzer(d) { }",
                "src/xa/Utility/XunitV3AotDiagnosticAnalyzer.cs": "public abstract class XunitV3AotDiagnosticAnalyzer(params DiagnosticDescriptor[] d) : XunitDiagnosticAnalyzer(d) { }",
                "src/xa/X1000/GenericCollectionDefinitionsInAot.cs": """
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class GenericCollectionDefinitionsInAot : XunitV3AotDiagnosticAnalyzer {
    public GenericCollectionDefinitionsInAot() : base(Descriptors.X1058_Aot) { }
    void M(CompilationStartAnalysisContext context) { context.RegisterSymbolAction(x => {}, SymbolKind.NamedType); }
}
""",
                "src/xa/Suppressors/Await.cs": """
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class Await : XunitDiagnosticSuppressor { public Await() : base(Descriptors.CA2007_Suppression) { } }
""",
            })
            rules = {r["id"]: r for r in inv.extract_xunit(root, {"root": "src/xa"})}
            fact = rules["xUnit1001"]
            self.assertEqual(fact["title"], 'Fact methods cannot have "parameters"')
            self.assertEqual((fact["category"], fact["defaultSeverity"]), ("Usage", "error"))
            self.assertEqual((fact["actions"], fact["xunitVersions"], fact["languages"]), (["Symbol"], ["v2"], ["C#"]))
            self.assertEqual(fact["files"], ["src/xa/X1000/Fact.cs"])
            self.assertEqual(rules["xUnit1058"]["xunitVersions"], ["v3"])
            self.assertEqual(inv.xunit_versions(["A", "XunitV3NonAotDiagnosticAnalyzer", "XunitDiagnosticAnalyzer"]), ["v3"])
            self.assertEqual(inv.xunit_versions(["A", "XunitDiagnosticAnalyzer"]), ["v2", "v3"])
            self.assertEqual(inv.shape_of(fact), "semantic")
            self.assertEqual(inv.shape_of(rules["xUnit1099"]), "unknown")
            self.assertEqual(inv.shape_of(rules["xUnitSuppress-CA2007"]), "suppressor")
            self.assertEqual(list(rules)[-1], "xUnitSuppress-CA2007")


class ClassificationTests(unittest.TestCase):
    def rule(self, actions, csharp=False, languages=("C#",)):
        return {"actions": actions, "csharpSpecific": csharp, "languages": list(languages)}

    def test_shapes(self):
        self.assertEqual(inv.shape_of(self.rule(["CompilationStart", "Symbol"])), "semantic")
        self.assertEqual(inv.shape_of(self.rule(["Compilation"])), "semantic")
        self.assertEqual(inv.shape_of(self.rule(["Operation"], csharp=True)), "mixed")
        self.assertEqual(inv.shape_of(self.rule(["Operation", "SyntaxNode"])), "mixed")
        self.assertEqual(inv.shape_of(self.rule(["CompilationStart", "SyntaxNode"])), "syntax")
        self.assertEqual(inv.shape_of(self.rule(["Symbol"], languages=("Visual Basic",))), "language")
        self.assertEqual(inv.shape_of(self.rule([])), "unknown")

    def test_validation_rejects_bad_data(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        self.assertEqual(inv.validate(data), [])
        broken = copy.deepcopy(data)
        broken["rules"].append(copy.deepcopy(broken["rules"][0]))
        broken["rules"][1]["category"] = "Unassessed"
        broken["rules"][2]["actions"] = ["Mystery"]
        broken["sources"]["xunit"]["commit"] = "main"
        errors = inv.validate(broken)
        self.assertIn("duplicate rule IDs", errors)
        self.assertIn("xunit: commit must be a full SHA", errors)
        self.assertTrue(any("has no recommendation" in e for e in errors))
        self.assertTrue(any("unknown action Mystery" in e for e in errors))

    def test_supported_rules_are_listed_and_validated(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        data["supported"] = {}
        self.assertIn("**No upstream rule is supported.**", inv.render(data, website=False))
        data["supported"] = {"xUnit1001": "Built in."}
        page = inv.render(data, website=False)
        self.assertNotIn("**No upstream rule is supported.**", page)
        self.assertIn("| xUnit1001 | Fact methods cannot have parameters | Built in. |", page)
        data["supported"]["XX9999"] = "Missing."
        self.assertIn("supported rule XX9999 is not in the inventory", inv.validate(data))

    def test_validation_reports_an_unknown_package(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        data["rules"][0]["package"] = "mystery"
        errors = inv.validate(data)
        self.assertIn(f"{data['rules'][0]['id']}: unknown package mystery", errors)

    def test_extract_refuses_a_dirty_checkout(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        saved = (inv.load, sys.argv)
        with tempfile.TemporaryDirectory() as directory:
            checkout = Path(directory)
            git = lambda *a: subprocess.run(["git", "-C", directory, *a], check=True, capture_output=True)
            git("init", "-q")
            (checkout / "a.cs").write_text("class A {}", encoding="utf-8")
            git("add", "a.cs")
            git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a")
            for source in data["sources"].values():
                source["commit"] = inv.git_head(checkout)
            self.assertTrue(inv.git_clean(checkout))
            inv.load = lambda: data
            sys.argv = ["inventory", "--extract", "--netanalyzers", directory, "--xunit", directory]
            try:
                (checkout / "untracked.cs").write_text("class U {}", encoding="utf-8")
                self.assertFalse(inv.git_clean(checkout))
                self.assertEqual(inv.main(), 1)
                (checkout / "untracked.cs").unlink()
                (checkout / "a.cs").write_text("class B {}", encoding="utf-8")
                self.assertFalse(inv.git_clean(checkout))
                self.assertEqual(inv.main(), 1)
            finally:
                inv.load, sys.argv = saved

    def test_website_page_is_mdx_safe_and_has_no_design_record_citations(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        page = inv.render(data, website=True)
        self.assertNotRegex(page, r"\bADR-\d{4}\b")
        self.assertNotIn("<!--", page)
        self.assertEqual(inv.cell("IEquatable<T> {x} a|b"), "IEquatable&lt;T&gt; \\{x} a\\|b")

    def test_repository_pages_are_current(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "--check"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_regeneration_repairs_noncanonical_json(self):
        data = json.loads(inv.DATA.read_text(encoding="utf-8"))
        saved = (inv.ROOT, inv.DATA, inv.DOCS_PAGE, inv.WEBSITE_PAGE, sys.argv)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inv.ROOT, inv.DATA = root, root / "inventory.json"
            inv.DOCS_PAGE, inv.WEBSITE_PAGE = root / "docs.md", root / "website.md"
            inv.DATA.write_text(json.dumps(data, indent=4), encoding="utf-8")
            try:
                sys.argv = ["inventory"]
                self.assertEqual(inv.main(), 0)
                sys.argv = ["inventory", "--check"]
                self.assertEqual(inv.main(), 0)
            finally:
                inv.ROOT, inv.DATA, inv.DOCS_PAGE, inv.WEBSITE_PAGE, sys.argv = saved


if __name__ == "__main__":
    unittest.main()
