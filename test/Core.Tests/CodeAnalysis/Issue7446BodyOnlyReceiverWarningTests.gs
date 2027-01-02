// <copyright file="Issue7446BodyOnlyReceiverWarningTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// #7446: a body-only delta bind walks only the rebound bodies for receiver warnings.
/// It must give the same warnings as a full bind.
class Issue7446BodyOnlyReceiverWarningTests {
    private const Callers string = "package App\n" +
        "func UseFirst() int32 {\n    let c = Counter{}\n    return c.Poke()\n}\n" +
        "func UseSecond() int32 {\n    let c = Writer{}\n    return c.Poke()\n}\n"
    private const Writer string = "package App\nstruct Writer {\n    var Value int32\n" +
        "    func Poke() int32 {\n        Value = 1\n        return Value\n    }\n}\n"
    private const Reader string = "package App\nstruct Counter {\n    var Value int32\n" +
        "    func Poke() int32 {\n        return Value\n    }\n}\n"
    private const Other string = "package App\nfunc Other() int32 {\n    return 1\n}\n"

    @Fact
    func CalleeEdit_ChangesTheWarningsOfAnUnchangedCaller() {
        let callers = Parse(Callers, "callers.gs")
        let writer = Parse(Writer, "writer.gs")
        let reader = Parse(Reader, "reader.gs")
        var current = Compilation(callers, writer, reader){IsLibrary = true, IncrementalBodyReuse = true}
        Assert.Equal(1, Warnings(current).Length)

        let writes = Parse(Reader.Replace("return Value", "Value = 2\n        return Value"), "reader.gs")
        current = current.Fork(reader, writes)
        using let first = CompilationMeasurements.Start("issue7446-write")
        Assert.Equal(2, Warnings(current).Length)
        Assert.Equal(1L, first.GetCounter("bodies.delta-fast-path"))
        Assert.Equal(Warnings(Compilation(callers, writer, writes){IsLibrary = true}), Warnings(current))

        current = current.Fork(writes, reader)
        Assert.Equal(1, Warnings(current).Length)
    }

    @Fact
    func UnrelatedEdit_KeepsWarningsAndWalksOnlyTheReboundBody() {
        let callers = Parse(Callers, "callers.gs")
        let writer = Parse(Writer, "writer.gs")
        let reader = Parse(Reader, "reader.gs")
        let other = Parse(Other, "other.gs")
        let original = Compilation(callers, writer, reader, other){IsLibrary = true, IncrementalBodyReuse = true}
        let expected = Warnings(original)
        Assert.Single(expected)

        let fork = original.Fork(other, Parse(Other.Replace("return 1", "return 2"), "other.gs"))
        using let measurements = CompilationMeasurements.Start("issue7446-unrelated")
        Assert.Equal(expected, Warnings(fork))
        Assert.Equal(1L, measurements.GetCounter("bodies.delta-fast-path"))
        // One rebound body and the top-level statements.
        Assert.Equal(2L, measurements.GetCounter("bodies.receiver-analyses"))
        Assert.Equal(0L, measurements.GetCounter("binding.use-site-context-entries"))
    }

    // The delta pass builds the use-site table late, under the overlay of the fork.
    @Fact
    func ShiftedUseSites_ReadTheLateBuiltContextTable() {
        let source = "package App\nimport System\n" +
            "class Legacy {\n    func Run() int32 {\n        return Old()\n    }\n}\n" +
            "class Current {\n    func Run() int32 {\n        return Old()\n    }\n}\n"
        let target = Parse("package App\nimport System\n@Obsolete(\"old\")\nfunc Old() int32 -> 1\n", "old.gs")
        let before = Parse(source, "users.gs")
        let after = Parse(source.Replace("        return Old()", "        var a = 1\n        return Old()"), "users.gs")
        let original = Compilation(target, before){IsLibrary = true, IncrementalBodyReuse = true}
        Assert.NotEmpty(original.GetDiagnostics())

        let fork = original.Fork(before, after)
        using let measurements = CompilationMeasurements.Start("issue7446-use-site")
        let reused = All(fork)
        Assert.Equal(1L, measurements.GetCounter("bodies.delta-fast-path"))
        Assert.True(measurements.GetCounter("binding.use-site-context-entries") > 0L)
        Assert.Equal(All(Compilation(target, after){IsLibrary = true}), reused)
        Assert.Equal(2, reused.Length)
    }

    private func All(compilation Compilation) []string -> compilation
        .GetDiagnostics()
        .Select((d Diagnostic) -> "${d.Id} ${d.Location.Text!!.FileName}${d.Location.Span}: ${d.Message}")
        .ToArray()

    private func Parse(source string, file string) SyntaxTree -> SyntaxTree.Parse(SourceText.From(source, file))

    private func Warnings(compilation Compilation) []string -> compilation
        .GetDiagnostics()
        .Where((d Diagnostic) -> d.Id == "GS0707")
        .Select((d Diagnostic) -> "${d.Location.Text!!.FileName}${d.Location.Span}: ${d.Message}")
        .ToArray()
}
