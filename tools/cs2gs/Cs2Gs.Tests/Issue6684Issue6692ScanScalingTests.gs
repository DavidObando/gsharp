// <copyright file="Issue6684Issue6692ScanScalingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Linq
import System.Text
import Xunit
import Xunit.Abstractions

/// Issues #6684 and #6692: the await-presence probe and the null-argument read scan must
/// visit syntax a bounded number of times, so their counters grow linearly with the input.
/// @remarks Discrimination witness (ADR-0154): with the counters on the pre-fix scans,
/// `NestedInstanceCalls_AwaitProbeVisitsScaleLinearly` fails with 3168 -> 12480 visits
/// (each call rescans its nested arguments), and
/// `ExplicitlyTypedAliasChain_ReadScanVisitsScaleLinearly` fails with 7514 -> 27258 visits
/// (each discovery round rescans the project for one more local). The fix gives 193 -> 385
/// and 645 -> 1221.
open class Issue6684Issue6692ScanScalingTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    @Fact
    func NestedInstanceCalls_AwaitProbeVisitsScaleLinearly() {
        AssertLinear(
            "translation.await_probe_node_visits",
            (depth int32) -> {
                let call = StringBuilder("x")
                for var i = 0; i < depth; i++ {
                    call.Insert(0, "o.F(").Append(")")
                }
                return `
public class Node
{
    public Node F(Node x) => x;
}

public static class Chain
{
    public static Node Run(Node o, Node x) => ` + call.ToString() + `;
}`
            }
        )
    }

    @Fact
    func ExplicitlyTypedAliasChain_ReadScanVisitsScaleLinearly() {
        AssertLinear(
            "translation.null_argument_read_scan_nodes",
            (length int32) -> {
                let chain = StringBuilder()
                for var i = 0; i < length; i++ {
                    let previous = if i == 0 { "input" } else { "x${i - 1}" }
                    chain.Append("        Node x$i = $previous;\n")
                }
                return `
public class Node
{
}

public static class Chain
{
    public static void Sink(Node node)
    {
    }

    public static void Run(Node input)
    {
` + chain.ToString() + "        Sink(x${length - 1});" + `
    }

    public static void Start() => Run(null);
}`
            }
        )
    }

    private func AssertLinear(counter string, source Func[int32, string]) {
        let n = 32
        let small = Measure(counter, source(n))
        let large = Measure(counter, source(n * 2))
        this.output.WriteLine("$counter: N=$n -> $small, 2N=${n * 2} -> $large")
        Assert.True(small > 0, "$counter was not counted.")
        Assert.True(large <= small * 2 + 64, "$counter must scale linearly: N=$n -> $small, 2N -> $large.")
    }

    private func Measure(counter string, source string) int64 {
        let tree = CSharpSyntaxTree.ParseText(source, path: "Chain.cs")
        let compilation = CSharpCompilation.Create(
            "Issue6684Issue6692",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
        let model = compilation.GetSemanticModel(tree)
        using let measurements = CompilationMeasurements.Start("issue6684-issue6692")
        let context = TranslationContext(compilation, model, tree.FilePath)
        GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, model), context)
        )
        return measurements.GetCounter(counter)
    }
}
