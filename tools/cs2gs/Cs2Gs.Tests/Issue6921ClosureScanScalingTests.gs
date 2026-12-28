// <copyright file="Issue6921ClosureScanScalingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System.Linq
import System.Text
import Xunit
import Xunit.Abstractions

open class Issue6921ClosureScanScalingTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    @Theory
    @InlineData(false, "instance")
    @InlineData(false, "static")
    @InlineData(true, "instance")
    @InlineData(true, "static")
    @InlineData(false, "extension")
    @InlineData(false, "indexer")
    @InlineData(false, "closure-assigned")
    func NestedCallsAndIndexers_ScopeAndWriteVisitsScaleLinearly(nullableEnabled bool, shape string) {
        let n = 32
        let small = Measure(n, nullableEnabled, shape)
        let large = Measure(n * 2, nullableEnabled, shape)
        this.output.WriteLine(
            "N=$n to ${n * 2}: boundary ${small.Boundary} to ${large.Boundary}; write ${small.Write} to ${large.Write}"
        )
        Assert.True(small.Write > 0, "Write visits were not counted.")
        Assert.True(small.Boundary > 0, "Boundary visits were not counted.")
        Assert.True(large.Boundary <= 2 * small.Boundary + 64, "Scope boundary visits must scale linearly.")
        Assert.True(large.Write <= 2 * small.Write + 64, "Write visits must scale linearly.")
    }

    private func Measure(n int32, nullableEnabled bool, shape string)(Boundary int64, Write int64) {
        let head = switch shape {
            case "static": "F("
            case "extension": "o.Ext("
            case "indexer": "o["
            default: "o.G("
        }
        let expression = StringBuilder()
        for var i = 0; i < n; i++ {
            expression.Append(head)
        }
        expression.Append("x").Append(if shape == "indexer" { ']' } else { ')' }, n)
        let body = if shape == "closure-assigned" {
            "{ void Assign() { o = new Chain(); } Assign(); return $expression; }"
        } else {
            "=> $expression;"
        }
        let tree = CSharpSyntaxTree.ParseText(
            "class Chain {\n" +
                "    int G(int x) => x;\n" +
                "    static int F(int x) => x;\n" +
                "    int this[int x] => x;\n" +
                "    static int Run(Chain o, int x) $body\n" +
                "}\n" +
                "static class Extensions { public static int Ext(this Chain o, int x) => x; }",
            path: "Chain.cs"
        )
        let nullable = if nullableEnabled { NullableContextOptions.Enable } else { NullableContextOptions.Disable }
        let compilation = CSharpCompilation.Create(
            "Issue6921",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(nullable)
        )
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
        let model = compilation.GetSemanticModel(tree)
        let context = TranslationContext(compilation, model, tree.FilePath)
        using let measurements = CompilationMeasurements.Start("issue6921")
        GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, model), context)
        )
        return (
            measurements.GetCounter("translation.scope_boundary_visits"),
            measurements.GetCounter("translation.reassignment_node_visits")
        )
    }
}
