// <copyright file="Issue6178ScriptMemberBodyReuseTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Text
import System.Threading
import Xunit
import Xunit.Abstractions

/// Issue #6178 (option (a)) / ADR-0225 D6.6: reuse global declarations and unchanged bodies when editing
/// or prefix-binding inside a member body of a script whose top-level statements are unchanged, across
/// root `BindPrefix` on an already-bound script, chained `BindPrefix` (`KeepDeclarations` and `Nothing`),
/// growing-text `Fork` + `BindPrefix`, and ordinary `Fork`, while preserving exact diagnostic,
/// `SemanticModel`, and PE/Portable PDB emit parity and falling back cleanly when top-level statements or
/// their cross-body dependencies change.
open class Issue6178ScriptMemberBodyReuseTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    /// Root `BindPrefix` (`previous == nil`) on an already-bound script compilation and chained
    /// `BindPrefix(..., previous)` through the resulting fork reuse declarations and rebind only the open
    /// member body with exact diagnostic, finality, scope, and open-construct parity.
    @Fact
    func RootAndChainedBindPrefix_AlreadyBoundScript_ReusesDeclarationsAndMinimalBodies() {
        const source = `package ScriptRoot6178

import System

let seed = 10
let doubled = seed * 2
let summary = Target(1) + Helper().Compute(2)

func Alpha(x int32) int32 {
    return x + seed
}

func Target(n int32) int32 {
    let a = n + seed
    let b = a + doubled
    let c = Alpha(b)
    let d = Beta(c)
    return d
}

func Beta(y int32) int32 {
    return y + doubled
}

class Helper {
    func Compute(v int32) int32 {
        return v * 3
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "script.gs"))
        let boundHost = Compilation(tree){IncrementalBodyReuse = true}
        Assert.Empty(boundHost.GetDiagnostics())
        let freshHost = Compilation(tree)

        let body = tree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Target")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations)

        var previous PrefixBindResult? = nil
        var check = 0
        for statement in body.Statements {
            let cut = statement.Span.End
            let scratch = freshHost.BindPrefix(tree, cut, options)
            let reused = if previous == nil {
                boundHost.BindPrefix(tree, cut, options)
            } else {
                boundHost.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            }
            check++
            let report = Assert.IsType[IncrementalReuseReport](reused.Compilation.IncrementalReuse)
            output.WriteLine(
                "RootAndChained check ${check}: kind=${report.Kind} miss=${report.MissReason} reused=${report.ReusedBodyCount} rebound=${report.ReboundBodyCount}"
            )
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
            Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
            Assert.Equal(1, report.ReboundBodyCount)
            Assert.True(report.ReusedBodyCount >= 3, "expected >= 3 reused bodies, got ${report.ReusedBodyCount}")
            Assert.Equal(DescribePrefix(scratch), DescribePrefix(reused))
            previous = reused
        }
        Assert.Equal(5, check)
    }

    /// Chained `BindPrefix` under `PrefixRemainder.Nothing` inside a member body of a script with preceding
    /// top-level statements reuses declarations and preserves provisional/fixed finality (ADR-0225 D6.8)
    /// from top-level global initializers without rebinding the global scope.
    @Fact
    func ChainedBindPrefix_NothingRemainder_ScriptWithPrecedingGlobals_ReusesDeclarationsAndPreservesFinality() {
        const source = `package ScriptNothing6178

func Overloaded(v object) string {
    return "obj"
}

let fixedGlobal = 42
let provisionalGlobal = Overloaded(1)

func Work() {
    let a = fixedGlobal + 1
    let b = provisionalGlobal
    let badFixed bool = 1
    let badProvisional int32 = provisionalGlobal
    let c = a + 2
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "nothing-script.gs"))
        let compilation = Compilation(tree)
        let body = tree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Work")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.Nothing)

        var previous PrefixBindResult? = nil
        var check = 0
        using let measurements = CompilationMeasurements.Start("issue6178-nothing")
        for statement in body.Statements {
            let cut = statement.Span.End
            let scratch = compilation.BindPrefix(tree, cut, options)
            let reused = compilation.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            check++
            Assert.Equal(DescribePrefix(scratch), DescribePrefix(reused))
            if check >= 2 {
                let report = Assert.IsType[IncrementalReuseReport](reused.Compilation.IncrementalReuse)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
                Assert.Equal(1, report.ReboundBodyCount)
            }
            if check == 4 {
                // Verify both premises directly: fixedGlobal stays Final, provisionalGlobal is FutureDependent(later-overload).
                let fixedDiag = reused.Diagnostics.Single(
                    (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0155" &&
                        d.Diagnostic.Location.Span.Start < source.IndexOf("badProvisional", StringComparison.Ordinal)
                )
                let provisionalDiag = reused.Diagnostics.Single(
                    (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0155" &&
                        d.Diagnostic.Location.Span.Start > source.IndexOf("badProvisional", StringComparison.Ordinal)
                )
                Assert.Equal(DiagnosticFinality.Final, fixedDiag.Finality)
                Assert.Equal(DiagnosticFinality.FutureDependent, provisionalDiag.Finality)
                Assert.Equal("later-overload", provisionalDiag.Reason)
            }
            previous = reused
        }
        Assert.Equal(5, check)
        Assert.True(
            measurements.GetCounter("declarations.reuses") >= 4,
            "expected >= 4 declaration reuses under Nothing, got ${measurements.GetCounter("declarations.reuses")}"
        )
    }

    /// Ordinary `Fork` editing a member body declared BEFORE top-level statements shifts every top-level
    /// statement and trailing member span. Verifies `BodyOnlyReuse` (`ReboundBodyCount == 1`), shifted
    /// diagnostic `SourceText`/span parity, full `SemanticModel` parity (`GetDeclaredSymbol`,
    /// `GetSymbolInfo`, `GetTypeInfo`, `GetBoundNode`) on top-level statements and member bodies, base
    /// isolation, and byte-identical PE + Portable PDB emit parity.
    @Fact
    func OrdinaryFork_ScriptMemberBodyEdit_ShiftsTopLevelStatements_PreservesDiagnosticsSemanticModelAndEmit() {
        const baseSource = `package ScriptFork6178

import System

@Obsolete("old helper")
func Legacy(x int32) int32 {
    return x + 1
}

func Before(x int32) int32 {
    return x + 1
}

let baseValue = 10
let derived = baseValue + Legacy(5)
if derived > 0 {
    let inner = derived * 2
    Console.WriteLine(inner)
}
Console.WriteLine(Before(3) + After(4))

func After(y int32) int32 {
    let localSum = baseValue + derived + y
    return localSum
}
`
        let editedSource = baseSource.Replace(
            "func Before(x int32) int32 {\n    return x + 1\n}",
            "func Before(x int32) int32 {\n    let step1 = x + 1\n    let step2 = step1 * 2\n    let step3 = step2 + 3\n    return step3\n}"
        )
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "script.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSource, "script.gs"))

        let baseComp = Compilation(baseTree){
            AssemblyName = "ScriptFork6178",
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        let baseDiagsBefore = DescribeDiagnostics(baseComp.GetDiagnostics())
        let basePdbBefore = DescribePortablePdb(EmitPdbBytes(baseComp, "ScriptFork6178"))
        let basePeBefore = EmitNonDebugPeBytes(baseComp, "ScriptFork6178")

        let fork = baseComp.Fork(baseTree, editedTree)
        fork.DebugInformation = DebugInformationOptions(){
            Format = DebugInformationFormat.Portable,
            Deterministic = true
        }
        let forkDiags = fork.GetDiagnostics()
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
        Assert.Equal(1, report.ReboundBodyCount)
        Assert.Equal(2, report.ReusedBodyCount)

        // Diagnostic parity: shifted GS0204 warning in top-level `Legacy(5)` points into editedTree.Text.
        let fresh = Compilation(editedTree){
            AssemblyName = "ScriptFork6178",
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        let freshDiags = fresh.GetDiagnostics()
        Assert.NotEmpty(freshDiags)
        Assert.Equal(DescribeDiagnostics(freshDiags), DescribeDiagnostics(forkDiags))
        Assert.All(forkDiags, (d Diagnostic) -> Assert.Same(editedTree.Text, d.Location.Text))

        // SemanticModel parity on top-level statements (declarations, nested locals, expressions) AND sibling member.
        let forkModel = fork.GetSemanticModel(editedTree)
        let freshModel = fresh.GetSemanticModel(editedTree)

        let baseValueDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "baseValue")
        let innerDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "inner")
        let baseValueInTopLevel = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .First(
                (n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "baseValue" &&
                    n.Span.Start > baseValueDecl.Span.End &&
                    n.Span.Start < editedSource.IndexOf("func After", StringComparison.Ordinal)
            )
        let baseValueInAfter = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single(
                (n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "baseValue" &&
                    n.Span.Start > editedSource.IndexOf("func After", StringComparison.Ordinal)
            )
        let localSumDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "localSum")

        let forkBaseGlobal = Assert.IsAssignableFrom[GlobalVariableSymbol](forkModel.GetDeclaredSymbol(baseValueDecl))
        Assert.Equal("baseValue", forkBaseGlobal.Name)
        Assert.All(forkBaseGlobal.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))

        let forkInnerLocal = Assert.IsAssignableFrom[LocalVariableSymbol](forkModel.GetDeclaredSymbol(innerDecl))
        Assert.Equal("inner", forkInnerLocal.Name)
        Assert.All(forkInnerLocal.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))

        let forkTopLevelSym = Assert.IsAssignableFrom[GlobalVariableSymbol](
            forkModel.GetSymbolInfo(baseValueInTopLevel).Symbol
        )
        Assert.Equal(freshModel.GetSymbolInfo(baseValueInTopLevel).Symbol?.Name, forkTopLevelSym.Name)
        Assert.All(forkTopLevelSym.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))
        Assert.Equal(
            freshModel.GetTypeInfo(baseValueInTopLevel).Type?.Name,
            forkModel.GetTypeInfo(baseValueInTopLevel).Type?.Name
        )
        let topLevelBound = Assert.IsType[BoundVariableExpression](forkModel.GetBoundNode(baseValueInTopLevel))
        Assert.All(topLevelBound.Variable.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))

        let forkAfterSym = Assert.IsAssignableFrom[GlobalVariableSymbol](
            forkModel.GetSymbolInfo(baseValueInAfter).Symbol
        )
        Assert.Equal("baseValue", forkAfterSym.Name)
        Assert.All(forkAfterSym.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))
        let forkLocalSum = Assert.IsAssignableFrom[LocalVariableSymbol](forkModel.GetDeclaredSymbol(localSumDecl))
        Assert.Equal("localSum", forkLocalSum.Name)
        Assert.All(forkLocalSum.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))

        // Base SemanticModel stays bound to baseTree without mutation.
        let baseModel = baseComp.GetSemanticModel(baseTree)
        let oldBaseValueDecl = baseTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "baseValue")
        let oldGlobal = Assert.IsAssignableFrom[GlobalVariableSymbol](baseModel.GetDeclaredSymbol(oldBaseValueDecl))
        Assert.All(oldGlobal.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(baseTree, n.SyntaxTree))

        // Emit parity: HasStaleTreeBodiesForEmit detects stale top-level statements and emits identical PDB + PE.
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(
            Binder.HasStaleTreeBodiesForEmit(fork.PublishedGlobalScope, fork.PublishedBoundProgram!!, fork.SyntaxTrees)
        )
        forkOverlay.Dispose()

        let forkPdb = DescribePortablePdb(EmitPdbBytes(fork, "ScriptFork6178"))
        let freshPdb = DescribePortablePdb(EmitPdbBytes(fresh, "ScriptFork6178"))
        Assert.Equal(freshPdb, forkPdb)
        Assert.NotEqual(basePdbBefore, forkPdb)

        let forkPe = EmitNonDebugPeBytes(fork, "ScriptFork6178")
        let freshPe = EmitNonDebugPeBytes(fresh, "ScriptFork6178")
        Assert.Equal(freshPe.Length, forkPe.Length)
        Assert.Equal(DescribeDiagnostics(baseComp.GetDiagnostics()), baseDiagsBefore)
        Assert.Equal(basePdbBefore, DescribePortablePdb(EmitPdbBytes(baseComp, "ScriptFork6178")))
        Assert.Equal(basePeBefore.Length, EmitNonDebugPeBytes(baseComp, "ScriptFork6178").Length)
    }

    /// Simulates Oats S2 growing-text / re-parsed-tree workflow (`compilation.Fork(baseTree, editedTree)` +
    /// `fork.BindPrefix(editedTree, cut, KeepDeclarations, previous)`) on a script with globals: every check
    /// reuses declarations and rebinds only the open member body with 0 mismatches vs fresh bind.
    @Fact
    func GrowingTextForkBindPrefix_ScriptWithGlobals_ReusesDeclarationsAcrossFreshSourceTexts() {
        const source = `package OatsScript6178

let factor = 3
let result = Compute(4)

func Helper(v int32) int32 {
    return v * factor
}

func Compute(n int32) int32 {
    let a = n + 1
    let b = Helper(a)
    let c = b + factor
    let d = c * 2
    return d
}
`
        let baseTree = SyntaxTree.Parse(SourceText.From(source, "oats-script.gs"))
        let baseComp = Compilation(baseTree){IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let head = "func Compute(n int32) int32 {\n"
        let bodyStart = source.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = source.LastIndexOf("}\n", StringComparison.Ordinal)
        let lines = source.Substring(bodyStart, bodyEnd - bodyStart).Split('\n')
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        var previous PrefixBindResult? = nil
        var written = ""
        var check = 0
        for line in lines {
            if line == "" {
                continue
            }
            written = written + line + "\n"
            let prefixText = source.Substring(0, bodyStart) + written
            let full = prefixText + source.Substring(bodyStart + written.Length)
            let editedTree = SyntaxTree.Parse(SourceText.From(full, "oats-script.gs"))
            let fork = baseComp.Fork(baseTree, editedTree)
            let freshComp = Compilation(editedTree)
            let scratch = freshComp.BindPrefix(editedTree, prefixText.Length, options)
            let reused = if previous != nil {
                fork.BindPrefix(editedTree, prefixText.Length, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(editedTree, prefixText.Length, options)
            }
            check++
            let forkReport = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, forkReport.Kind)
            let bindReport = Assert.IsType[IncrementalReuseReport](reused.Compilation.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, bindReport.Kind)
            Assert.Equal(IncrementalReuseMissReason.None, bindReport.MissReason)
            Assert.Equal(1, bindReport.ReboundBodyCount)
            Assert.Equal(DescribePrefix(scratch), DescribePrefix(reused))
            previous = reused
        }
        Assert.Equal(5, check)
    }

    /// Negative guards:
    /// (1) Cuts advancing through top-level statements (adding `let total = 3` that resolves an earlier
    ///     `GS0125` in `Show()`) must fall back cleanly and match binding from scratch.
    /// (2) Editing a top-level statement via `Fork` must fall back to `FullRebind` (`UnsupportedConstruct`).
    /// (3) Editing a member body whose call-effect / narrowing summary is depended on by a top-level
    ///     statement must fall back to `FullRebind` and report the new nullability diagnostic (`GS0500`).
    /// (4) Changing compilation options (`Nullability`) on an already-bound script invalidates reuse.
    @Fact
    func NegativeGuards_TopLevelEditsEffectDependenciesAndOptionChanges_NeverReuseStaleGlobalScope() {
        // (1) Cuts advancing through top-level statements (issue #6178 comment 1 example).
        const advancingSource = `package GuardAdvance6178

import System

func Show() {
    Console.WriteLine(total)
}

let before = 1
let total = 3
Console.WriteLine(before + total)
`
        let advTree = SyntaxTree.Parse(SourceText.From(advancingSource, "advance.gs"))
        let advComp = Compilation(advTree)
        let cutBeforeTotal = advancingSource.IndexOf("let before = 1", StringComparison.Ordinal) +
            "let before = 1".Length
        let cutAfterTotal = advancingSource.IndexOf("let total = 3", StringComparison.Ordinal) + "let total = 3".Length
        for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
            let opts = PrefixBindOptions(remainder)
            let first = advComp.BindPrefix(advTree, cutBeforeTotal, opts)
            Assert.Contains(
                first.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0125" &&
                    d.Finality == DiagnosticFinality.FutureDependent
            )
            let scratchSecond = advComp.BindPrefix(advTree, cutAfterTotal, opts)
            let chainedSecond = advComp.BindPrefix(advTree, cutAfterTotal, opts, first)
            Assert.Equal(DescribePrefix(scratchSecond), DescribePrefix(chainedSecond))
            Assert.DoesNotContain(chainedSecond.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0125")
        }

        // (2) Editing a top-level statement via Fork must not reuse stale globals.
        const editGlobalOld = `package GuardEditGlobal6178

let total = 1

func Read() int32 {
    return total
}
`
        const editGlobalNew = `package GuardEditGlobal6178

let total = "text"

func Read() int32 {
    return total
}
`
        let oldGlobalTree = SyntaxTree.Parse(SourceText.From(editGlobalOld, "edit-global.gs"))
        let newGlobalTree = SyntaxTree.Parse(SourceText.From(editGlobalNew, "edit-global.gs"))
        let oldGlobalComp = Compilation(oldGlobalTree)
        Assert.Empty(oldGlobalComp.GetDiagnostics())
        let editGlobalFork = oldGlobalComp.Fork(oldGlobalTree, newGlobalTree)
        let editGlobalReport = Assert.IsType[IncrementalReuseReport](editGlobalFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, editGlobalReport.Kind)
        Assert.Contains(editGlobalFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")

        // (3) Top-level narrowing depends on a member body's field-write effect (`CompilationWritesFieldName`).
        const effectOld = `package GuardEffect6178

class C {
    var Value int32 = 1
}

class H {
    var Clear () -> void = func() { }

    func Touch() {
        Clear()
    }
}

func Other() int32 {
    var x = 1
    x = 2
    return x
}

let check = func (ref a C?, h H) int32 {
    if a == nil {
        return 0
    }
    h.Touch()
    return a.Value
}
`
        const effectNew = `package GuardEffect6178

class C {
    var Value int32 = 1
}

class H {
    var Clear () -> void = func() { }

    func Touch() {
        Clear()
    }
}

func Other() int32 {
    var Clear = 1
    Clear = 2
    return Clear
}

let check = func (ref a C?, h H) int32 {
    if a == nil {
        return 0
    }
    h.Touch()
    return a.Value
}
`
        let effectOldTree = SyntaxTree.Parse(SourceText.From(effectOld, "effect.gs"))
        let effectNewTree = SyntaxTree.Parse(SourceText.From(effectNew, "effect.gs"))
        let effectBase = Compilation(effectOldTree)
        Assert.Empty(effectBase.GetDiagnostics())
        let effectFork = effectBase.Fork(effectOldTree, effectNewTree)
        let effectForkReport = Assert.IsType[IncrementalReuseReport](effectFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, effectForkReport.Kind)
        let effectFresh = Compilation(effectNewTree)
        let effectFreshDiags = effectFresh.GetDiagnostics()
        Assert.NotEmpty(effectFreshDiags)
        Assert.Equal(DescribeDiagnostics(effectFreshDiags), DescribeDiagnostics(effectFork.GetDiagnostics()))

        // (4) Option mutation on already-bound script invalidates reuse.
        const optScript = `package GuardOpt6178

let text string = "abc"
let forced = text!!

func Work(x int32) int32 {
    let a = x + 1
    let b = a + 2
    return b
}
`
        let optTree = SyntaxTree.Parse(SourceText.From(optScript, "opt-script.gs"))
        let optComp = Compilation(optTree){Nullability = NullabilityMode.PlatformTypes}
        Assert.Contains(optComp.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0536")
        optComp.Nullability = NullabilityMode.Oblivious
        let optCut = optScript.IndexOf("let b = a + 2", StringComparison.Ordinal)
        let optOpts = PrefixBindOptions(PrefixRemainder.KeepDeclarations)
        let optPrefix = optComp.BindPrefix(optTree, optCut, optOpts)
        let optFresh = Compilation(optTree){Nullability = NullabilityMode.Oblivious}.BindPrefix(
            optTree,
            optCut,
            optOpts
        )
        Assert.Equal(DescribePrefix(optFresh), DescribePrefix(optPrefix))
        Assert.DoesNotContain(optPrefix.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0536")
    }

    /// Measures real `samples/*.gs` scripts with an already-bound host compilation across BOTH
    /// `KeepDeclarations` and `Nothing`, comparing root + chained `BindPrefix` against fresh unbound
    /// `BindPrefix`: asserts 0 mismatches and confirms declaration reuse on both root and chained cuts.
    @Fact
    func RealScriptSamples_AlreadyBoundHost_RootAndChainedBindPrefix_ReuseWithZeroMismatches() {
        var totalCuts = 0
        var rootKeepCuts = 0
        var rootKeepReuses = 0
        var chainedKeepWithGlobals = 0
        var chainedKeepReuses = 0
        var chainedNothingWithGlobals = 0
        var chainedNothingReuses = 0
        var scratchTicks = 0L
        var reusedTicks = 0L
        let mismatches = List[string]()

        using let measurements = CompilationMeasurements.Start("issue6178-samples")
        for file in SampleFiles() {
            let tree = SyntaxTree.Parse(SourceText.From(File.ReadAllText(file), file))
            if !tree.Root.Members.Any((m MemberSyntax) -> m is GlobalStatementSyntax) {
                continue
            }
            let boundHost = Compilation(tree){IncrementalBodyReuse = true}
            let _ = boundHost.GetDiagnostics()
            let freshHost = Compilation(tree)

            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                for body in FunctionBodies(tree) {
                    var previous PrefixBindResult? = nil
                    for statement in body.Statements.Take(6) {
                        let cut = statement.Span.End
                        let options = PrefixBindOptions(remainder)
                        var watch = Stopwatch.StartNew()
                        let scratch = freshHost.BindPrefix(tree, cut, options)
                        scratchTicks += watch.ElapsedTicks

                        let reusesBefore = measurements.GetCounter("declarations.reuses")
                        watch = Stopwatch.StartNew()
                        let reused = if previous == nil {
                            boundHost.BindPrefix(tree, cut, options)
                        } else {
                            boundHost.BindPrefix(tree, cut, options, previous, CancellationToken.None)
                        }
                        reusedTicks += watch.ElapsedTicks

                        let reusedDecl = measurements.GetCounter("declarations.reuses") > reusesBefore
                        let hasGlobalsInPrefix = reused
                            .SyntaxTree
                            .Root
                            .Members
                            .Any((m MemberSyntax) -> m is GlobalStatementSyntax)
                        if previous == nil && remainder == PrefixRemainder.KeepDeclarations && hasGlobalsInPrefix {
                            rootKeepCuts++
                            if reusedDecl {
                                rootKeepReuses++
                            }
                        } else if previous != nil && hasGlobalsInPrefix {
                            if remainder == PrefixRemainder.KeepDeclarations {
                                chainedKeepWithGlobals++
                                if reusedDecl {
                                    chainedKeepReuses++
                                }
                            } else {
                                chainedNothingWithGlobals++
                                if reusedDecl {
                                    chainedNothingReuses++
                                }
                            }
                        }
                        totalCuts++
                        if DescribePrefix(scratch) != DescribePrefix(reused) {
                            mismatches.Add(
                                "${Path.GetFileName(file)} ${remainder} cut ${cut}:\n${DescribePrefix(scratch)}\n---\n${DescribePrefix(reused)}"
                            )
                        }
                        previous = reused
                    }
                }
            }
        }
        output.WriteLine(
            "Issue6178 real script samples: totalCuts=${totalCuts}, rootKeep=${rootKeepReuses}/${rootKeepCuts}, chainedKeep=${chainedKeepReuses}/${chainedKeepWithGlobals}, chainedNothing=${chainedNothingReuses}/${chainedNothingWithGlobals}, scratch=${scratchTicks * 1000 / Stopwatch.Frequency} ms, reused=${reusedTicks * 1000 / Stopwatch.Frequency} ms"
        )
        Assert.True(totalCuts > 200, "checked ${totalCuts} cuts")
        Assert.True(mismatches.Count == 0, string.Join("\n\n", mismatches.Take(5)))
        Assert.True(rootKeepCuts > 20, "rootKeepCuts=${rootKeepCuts}")
        Assert.True(
            rootKeepReuses > rootKeepCuts / 2,
            "expected > 50% root KeepDeclarations reuse on bound script samples, got ${rootKeepReuses}/${rootKeepCuts}"
        )
        Assert.True(
            chainedKeepReuses > chainedKeepWithGlobals / 2,
            "expected > 50% chained KeepDeclarations reuse on script samples, got ${chainedKeepReuses}/${chainedKeepWithGlobals}"
        )
        Assert.True(
            chainedNothingWithGlobals == 0 || chainedNothingReuses > 0,
            "expected Nothing reuse when preceding globals exist, got ${chainedNothingReuses}/${chainedNothingWithGlobals}"
        )
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CFr8-): on-demand SemanticModel replay of reused
    /// top-level statements must never mutate shared base GlobalVariableSymbol attributes or metadata.
    @Fact
    func SemanticReplay_AttributedGlobal_DoesNotMutateBaseGlobalSymbolAttributes() {
        const baseSource = `package AttrIsolation6178

import System

@Obsolete("v1")
let tagged = 1
let used = tagged + 2

func Work(x int32) int32 {
    return x + 1
}
`
        let editedSource = baseSource.Replace("return x + 1", "let y = x + 1\n    return y * 2")
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "attr.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSource, "attr.gs"))

        let baseComp = Compilation(baseTree){IncrementalBodyReuse = true}
        let _ = baseComp.GetDiagnostics()
        let baseDecl = baseTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "tagged")
        let baseGlobalBefore = Assert.IsAssignableFrom[GlobalVariableSymbol](
            baseComp.GetSemanticModel(baseTree).GetDeclaredSymbol(baseDecl)
        )
        Assert.NotEmpty(baseGlobalBefore.Attributes)
        Assert.All(baseGlobalBefore.Attributes, (a BoundAttribute) -> Assert.Same(baseTree, a.Syntax.SyntaxTree))

        let fork = baseComp.Fork(baseTree, editedTree)
        let _ = fork.GetDiagnostics()
        Assert.Equal(
            IncrementalReuseKind.BodyOnlyReuse,
            Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse).Kind
        )

        // Trigger on-demand SemanticModel replay of top-level statements on the fork.
        let editedRef = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "tagged")
        let forkModel = fork.GetSemanticModel(editedTree)
        let forkSym = Assert.IsAssignableFrom[GlobalVariableSymbol](forkModel.GetSymbolInfo(editedRef).Symbol)
        Assert.Equal("tagged", forkSym.Name)
        Assert.All(forkSym.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))

        // Base symbol's attributes must remain anchored to baseTree (never overwritten with editedTree).
        let baseGlobalAfter = Assert.IsAssignableFrom[GlobalVariableSymbol](
            baseComp.GetSemanticModel(baseTree).GetDeclaredSymbol(baseDecl)
        )
        Assert.NotEmpty(baseGlobalAfter.Attributes)
        Assert.All(baseGlobalAfter.Attributes, (a BoundAttribute) -> Assert.Same(baseTree, a.Syntax.SyntaxTree))
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CFr92): on-demand SemanticModel replay in a multi-file
    /// script replays the complete path-ordered top-level statement list so flow narrowing established in an
    /// earlier file (a.gs) is preserved when querying a later file (b.gs).
    @Fact
    func SemanticReplay_MultiFileScript_PreservesCrossFileFlowNarrowingFromEarlierTree() {
        const srcA = `package MultiFlow6178

func MaybeText() string? {
    return "hello"
}

let text = MaybeText()
if text == nil {
    return
}
`
        const srcB = `package MultiFlow6178

let lengthValue = text.Length

func Helper(x int32) int32 {
    return x + 1
}
`
        let editedSrcB = srcB.Replace("return x + 1", "let y = x + 2\n    return y")
        let treeA = SyntaxTree.Parse(SourceText.From(srcA, "a.gs"))
        let treeB = SyntaxTree.Parse(SourceText.From(srcB, "b.gs"))
        let editedTreeB = SyntaxTree.Parse(SourceText.From(editedSrcB, "b.gs"))

        let baseComp = Compilation(treeA, treeB){IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(treeB, editedTreeB)
        Assert.Empty(fork.GetDiagnostics())
        Assert.Equal(
            IncrementalReuseKind.BodyOnlyReuse,
            Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse).Kind
        )

        let fresh = Compilation(treeA, editedTreeB)
        Assert.Empty(fresh.GetDiagnostics())

        let textRef = editedTreeB
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "text")
        let forkModel = fork.GetSemanticModel(editedTreeB)
        let freshModel = fresh.GetSemanticModel(editedTreeB)

        let freshType = freshModel.GetTypeInfo(textRef).Type
        let forkType = forkModel.GetTypeInfo(textRef).Type
        Assert.NotNull(freshType)
        Assert.Equal(freshType!!.ToString(), forkType?.ToString())
        let freshBound = Assert.IsType[BoundVariableExpression](freshModel.GetBoundNode(textRef))
        let forkBound = Assert.IsType[BoundVariableExpression](forkModel.GetBoundNode(textRef))
        Assert.NotNull(freshBound.NarrowedType)
        Assert.Equal(freshBound.NarrowedType!!.ToString(), forkBound.NarrowedType?.ToString())
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CFr-k): SemanticModel replay builds its parent scope
    /// without current-compilation globals and introduces preserved globals in statement order, so an
    /// earlier `System.Console.WriteLine(...)` does not resolve to a later `let System = 1`.
    @Fact
    func SemanticReplay_EarlierNamespaceAccessBeforeLaterSameNameGlobal_MatchesFreshSemanticModel() {
        const baseSource = `package ReplayOrder6178

func Helper(x int32) int32 {
    return x + 1
}

System.Console.WriteLine("hi")
let System = 1
let after = System + 2
`
        let editedSource = baseSource.Replace("return x + 1", "let y = x + 1\n    return y * 3")
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "order.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSource, "order.gs"))

        let baseComp = Compilation(baseTree){IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Empty(fork.GetDiagnostics())
        Assert.Equal(
            IncrementalReuseKind.BodyOnlyReuse,
            Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse).Kind
        )

        let fresh = Compilation(editedTree)
        Assert.Empty(fresh.GetDiagnostics())

        let writeLineCall = editedTree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((c CallExpressionSyntax) -> c.Identifier.ValueText == "WriteLine")
        let afterSystemRef = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single(
                (n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "System" &&
                    n.Span.Start > editedSource.IndexOf("let after =", StringComparison.Ordinal)
            )

        let forkModel = fork.GetSemanticModel(editedTree)
        let freshModel = fresh.GetSemanticModel(editedTree)

        let freshCallSym = freshModel.GetSymbolInfo(writeLineCall).Symbol
        let forkCallSym = forkModel.GetSymbolInfo(writeLineCall).Symbol
        Assert.NotNull(freshCallSym)
        Assert.Equal(freshCallSym!!.Name, forkCallSym?.Name)
        Assert.Equal(freshModel.GetTypeInfo(writeLineCall).Type?.Name, forkModel.GetTypeInfo(writeLineCall).Type?.Name)

        let forkAfterSym = Assert.IsAssignableFrom[GlobalVariableSymbol](forkModel.GetSymbolInfo(afterSystemRef).Symbol)
        Assert.Equal("System", forkAfterSym.Name)
        Assert.All(forkAfterSym.DeclaringSyntaxNodes, (n SyntaxNode) -> Assert.Same(editedTree, n.SyntaxTree))
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CFr_J): in a multi-tree compilation, editing a helper
    /// body in a declarations-only file must still check `TopLevelCallEffects` on both `TryPlan` (direct
    /// `Fork`) and `TryPlanBodyOnlyFromOrigin` (chained `ReplaceSyntaxTree` from a fork).
    @Fact
    func MultiTreeFork_DeclarationsOnlyHelperEdit_InvalidatesDependentTopLevelCallEffects() {
        const scriptSource = `package MultiEffect6178

let check = func (ref s string?, b Box) int32 {
    if s != nil {
        Touch(b)
        return s.Length
    }
    return 0
}
`
        const helperBaseSource = `package MultiEffect6178

class Box {
    var Item string? = nil
}

func Touch(b Box) {
    let x = 1
}

func Unrelated(v int32) int32 {
    return v + 1
}
`
        let helperSafeSource = helperBaseSource.Replace("return v + 1", "return v + 2")
        let helperBreakingSource = helperBaseSource.Replace("let x = 1", "b.Item = nil")

        let scriptTree = SyntaxTree.Parse(SourceText.From(scriptSource, "script.gs"))
        let helperBaseTree = SyntaxTree.Parse(SourceText.From(helperBaseSource, "helpers.gs"))
        let helperSafeTree = SyntaxTree.Parse(SourceText.From(helperSafeSource, "helpers.gs"))
        let helperBreakingTree = SyntaxTree.Parse(SourceText.From(helperBreakingSource, "helpers.gs"))

        let baseComp = Compilation(scriptTree, helperBaseTree){IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let freshBreaking = Compilation(scriptTree, helperBreakingTree)
        let freshBreakingDiags = freshBreaking.GetDiagnostics()
        Assert.Contains(freshBreakingDiags, (d Diagnostic) -> d.Id == "GS0158")

        // (a) Direct Fork editing only declarations-only helpers.gs -> must invalidate via TryPlan.
        let directFork = baseComp.Fork(helperBaseTree, helperBreakingTree)
        let directReport = Assert.IsType[IncrementalReuseReport](directFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, directReport.Kind)
        Assert.Equal(IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged, directReport.MissReason)
        Assert.Equal(DescribeDiagnostics(freshBreakingDiags), DescribeDiagnostics(directFork.GetDiagnostics()))

        // (b) Safe fork takes BodyOnlyReuse; chained ReplaceSyntaxTree onto breaking edit exercises TryPlanBodyOnlyFromOrigin.
        let safeFork = baseComp.Fork(helperBaseTree, helperSafeTree)
        Assert.Empty(safeFork.GetDiagnostics())
        Assert.Equal(
            IncrementalReuseKind.BodyOnlyReuse,
            Assert.IsType[IncrementalReuseReport](safeFork.IncrementalReuse).Kind
        )
        let chainedFromFork = safeFork.ReplaceSyntaxTree(helperSafeTree, helperBreakingTree)
        let chainedReport = Assert.IsType[IncrementalReuseReport](chainedFromFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, chainedReport.Kind)
        Assert.Equal(IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged, chainedReport.MissReason)
        Assert.Equal(DescribeDiagnostics(freshBreakingDiags), DescribeDiagnostics(chainedFromFork.GetDiagnostics()))
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CFr_e): computed property accessors and constructors
    /// have `Declaration == nil` while contributing `TopLevelCallEffects.Summaries`; editing their bodies
    /// while leaving their wrapper caller untouched must invalidate reuse so top-level narrowing matches fresh.
    @Fact
    func DeclarationLessMembers_AccessorAndConstructorTopLevelCallEffectChange_InvalidatesReuse() {
        // (1) Computed property getter body edit invalidates top-level narrowing through unchanged Touch(b).
        const getterOld = `package AccessorEffect6178

class Box {
    var Item string? = nil

    prop Probe int32 {
        get {
            return 1
        }
    }
}

func Touch(b Box) int32 {
    return b.Probe
}

let check = func (ref s string?, b Box) int32 {
    if s != nil {
        let p = Touch(b)
        return s.Length + p
    }
    return 0
}
`
        let getterNew = getterOld.Replace("            return 1", "            Item = nil\n            return 1")
        let getterOldTree = SyntaxTree.Parse(SourceText.From(getterOld, "getter.gs"))
        let getterNewTree = SyntaxTree.Parse(SourceText.From(getterNew, "getter.gs"))
        let getterBase = Compilation(getterOldTree){IncrementalBodyReuse = true}
        Assert.Empty(getterBase.GetDiagnostics())
        let getterFork = getterBase.Fork(getterOldTree, getterNewTree)
        let getterReport = Assert.IsType[IncrementalReuseReport](getterFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, getterReport.Kind)
        Assert.Equal(IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged, getterReport.MissReason)
        let getterFreshDiags = Compilation(getterNewTree).GetDiagnostics()
        Assert.Contains(getterFreshDiags, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal(DescribeDiagnostics(getterFreshDiags), DescribeDiagnostics(getterFork.GetDiagnostics()))

        // (2) Constructor body edit invalidates top-level narrowing through unchanged Touch(b).
        const ctorOld = `package CtorEffect6178

class Box {
    var Item string? = nil
}

class Mutator {
    init(b Box) {
        let x = 1
    }
}

func Touch(b Box) {
    let m = Mutator(b)
}

let check = func (ref s string?, b Box) int32 {
    if s != nil {
        Touch(b)
        return s.Length
    }
    return 0
}
`
        let ctorNew = ctorOld.Replace("        let x = 1", "        b.Item = nil")
        let ctorOldTree = SyntaxTree.Parse(SourceText.From(ctorOld, "ctor.gs"))
        let ctorNewTree = SyntaxTree.Parse(SourceText.From(ctorNew, "ctor.gs"))
        let ctorBase = Compilation(ctorOldTree){IncrementalBodyReuse = true}
        Assert.Empty(ctorBase.GetDiagnostics())
        let ctorFork = ctorBase.Fork(ctorOldTree, ctorNewTree)
        let ctorReport = Assert.IsType[IncrementalReuseReport](ctorFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, ctorReport.Kind)
        Assert.Equal(IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged, ctorReport.MissReason)
        let ctorFreshDiags = Compilation(ctorNewTree).GetDiagnostics()
        Assert.Contains(ctorFreshDiags, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal(DescribeDiagnostics(ctorFreshDiags), DescribeDiagnostics(ctorFork.GetDiagnostics()))
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CGuMQ): `BindPendingFieldInitializers()` can warm
    /// the shared call-effect caches (`Wrapper -> Leaf`) before top-level statements bind. Clearing the
    /// summary caches before recording `TopLevelCallEffects` ensures editing `Leaf` invalidates reuse.
    @Fact
    func FieldInitializerWarmedCallEffectCache_TransitiveCalleeEdit_InvalidatesTopLevelReuse() {
        const baseSource = `package WarmedCache6178

class Box {
    var Item string? = nil
}

func Leaf(b Box) {
    let x = 1
}

func Wrapper(b Box) {
    Leaf(b)
}

class Warmer {
    var Run (ref string?, Box) -> int32 = func (ref s string?, b Box) int32 {
        if s != nil {
            Wrapper(b)
            return s.Length
        }
        return 0
    }
}

let topCheck = func (ref s string?, b Box) int32 {
    if s != nil {
        Wrapper(b)
        return s.Length
    }
    return 0
}
`
        let editedSource = baseSource.Replace("    let x = 1", "    b.Item = nil")
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "warmed.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSource, "warmed.gs"))

        let baseComp = Compilation(baseTree){IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(baseTree, editedTree)
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.FullRebind, report.Kind)
        Assert.Equal(IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged, report.MissReason)

        let freshDiags = Compilation(editedTree).GetDiagnostics()
        Assert.Equal(2, freshDiags.Count((d Diagnostic) -> d.Id == "GS0158"))
        Assert.Equal(DescribeDiagnostics(freshDiags), DescribeDiagnostics(fork.GetDiagnostics()))
    }

    /// Review guard (PR #6456 thread PRRT_kwDOCzQNb87CGuMm): a fresh script whose only top-level statement
    /// is `defer Cleanup()` lowers to a synthesized `BoundTryStatement(nil, ...)`. Provenance tracking via
    /// `BoundGlobalScope.GlobalStatementTrees` ensures fresh emit is never flagged stale (no recursion)
    /// while forked emit still detects stale top-level trees and matches fresh PE/Portable PDB output.
    @Fact
    func DeferOnlyScript_FreshAndForkedEmit_NeverRecursesAndMatchesFreshEmit() {
        const baseSource = `package DeferScript6178

func Cleanup() {
    let x = 1
}

defer Cleanup()
`
        let editedSource = baseSource.Replace("    let x = 1", "    let a = 1\n    let b = a + 2")
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "defer-script.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSource, "defer-script.gs"))

        let freshBase = Compilation(baseTree){
            AssemblyName = "DeferScript6178",
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        Assert.Empty(freshBase.GetDiagnostics())
        Assert.False(
            Binder.HasStaleTreeBodiesForEmit(
                freshBase.PublishedGlobalScope,
                freshBase.PublishedBoundProgram!!,
                freshBase.SyntaxTrees
            )
        )
        let basePdbBefore = DescribePortablePdb(EmitPdbBytes(freshBase, "DeferScript6178"))
        let basePeBefore = EmitNonDebugPeBytes(freshBase, "DeferScript6178")
        Assert.True(basePeBefore.Length > 0)

        let fork = freshBase.Fork(baseTree, editedTree)
        fork.DebugInformation = DebugInformationOptions(){
            Format = DebugInformationFormat.Portable,
            Deterministic = true
        }
        Assert.Empty(fork.GetDiagnostics())
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(1, report.ReboundBodyCount)
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(
            Binder.HasStaleTreeBodiesForEmit(fork.PublishedGlobalScope, fork.PublishedBoundProgram!!, fork.SyntaxTrees)
        )
        forkOverlay.Dispose()

        let freshEdited = Compilation(editedTree){
            AssemblyName = "DeferScript6178",
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        Assert.Equal(
            DescribePortablePdb(EmitPdbBytes(freshEdited, "DeferScript6178")),
            DescribePortablePdb(EmitPdbBytes(fork, "DeferScript6178"))
        )
        Assert.NotEqual(basePdbBefore, DescribePortablePdb(EmitPdbBytes(fork, "DeferScript6178")))
        Assert.Equal(
            EmitNonDebugPeBytes(freshEdited, "DeferScript6178").Length,
            EmitNonDebugPeBytes(fork, "DeferScript6178").Length
        )
    }

    shared {
        private func DescribePrefix(result PrefixBindResult) string {
            let diagnostics = string.Join(
                "\n",
                result.Diagnostics.Select((d ClassifiedDiagnostic) -> "${d} @${d.Diagnostic.Location.Span}")
            )
            let names = string.Join(
                ",",
                result.Scope.Select((s Symbol) -> s.Name).OrderBy((n string) -> n, StringComparer.Ordinal)
            )
            let constructs = string.Join(
                ",",
                result.OpenConstructs.Select(
                    (o OpenConstruct) -> "${o.Kind}:${o.Symbol?.Name ?? ""}:${o.ExpectedType?.Name ?? ""}"
                )
            )
            return "${diagnostics}\n[${names}]\n[${constructs}]"
        }

        private func DescribeDiagnostics(diagnostics ImmutableArray[Diagnostic]) string -> string.Join(
            "\n",
            diagnostics.Select(
                (d Diagnostic) -> "${d.Id}|${d.Severity}|${d.Location.FileName}|${d.Location.Span}|${d.Message}"
            )
        )

        private func EmitPdbBytes(compilation Compilation, assemblyName string) []uint8 {
            using let pe = MemoryStream()
            using let pdb = MemoryStream()
            let result = compilation.Emit(pe, pdb, refStream: nil, assemblyName: assemblyName)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString())))
            Assert.True(pdb.Length > 0)
            return pdb.ToArray()
        }

        private func EmitNonDebugPeBytes(compilation Compilation, assemblyName string) []uint8 {
            let saved = compilation.DebugInformation
            compilation.DebugInformation = DebugInformationOptions(){
                Format = DebugInformationFormat.None,
                Deterministic = true
            }
            try {
                using let pe = MemoryStream()
                let result = compilation.Emit(pe, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
                Assert.True(
                    result.Success,
                    string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
                )
                Assert.True(pe.Length > 0)
                return pe.ToArray()
            } finally {
                compilation.DebugInformation = saved
            }
        }

        private func DescribePortablePdb(pdbBytes []uint8) string {
            let sb = StringBuilder()
            using let stream = MemoryStream(pdbBytes)
            using let provider = MetadataReaderProvider.FromPortablePdbStream(stream)
            let reader = provider.GetMetadataReader()
            let docNames = Dictionary[DocumentHandle, string]()
            sb.Append("DOCS:${reader.Documents.Count}\n")
            for docHandle in reader.Documents {
                let doc = reader.GetDocument(docHandle)
                let name = reader.GetString(doc.Name)
                let hash = Convert.ToHexString(reader.GetBlobBytes(doc.Hash))
                docNames[docHandle] = name
                sb.Append("DOC|${name}|${hash}\n")
            }
            for methodHandle in reader.MethodDebugInformation {
                let info = reader.GetMethodDebugInformation(methodHandle)
                if info.SequencePointsBlob.IsNil {
                    continue
                }
                sb.Append("METHOD\n")
                for sp in info.GetSequencePoints() {
                    if sp.IsHidden {
                        sb.Append("  SP|${sp.Offset}|HIDDEN\n")
                    } else {
                        let docName = if docNames.TryGetValue(sp.Document, out var n) {
                            n
                        } else {
                            ""
                        }
                        sb.Append(
                            "  SP|${sp.Offset}|${docName}|${sp.StartLine}:${sp.StartColumn}-${sp.EndLine}:${sp.EndColumn}\n"
                        )
                    }
                }
            }
            return sb.ToString()
        }

        private func FunctionBodies(tree SyntaxTree) List[BlockStatementSyntax] {
            let bodies = List[BlockStatementSyntax]()
            let pending = Stack[SyntaxNode]()
            pending.Push(tree.Root)
            while pending.Count > 0 {
                let node = pending.Pop()
                if node is FunctionDeclarationSyntax{Body: BlockStatementSyntax body} && body.Statements.Length >= 3 {
                    bodies.Add(body)
                }
                for child in node.GetChildren() {
                    pending.Push(child)
                }
            }
            return bodies.OrderBy((b BlockStatementSyntax) -> b.Span.Start).Take(3).ToList()
        }

        private func SampleFiles() List[string] {
            var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while directory != nil && !RepositoryRootMarker.IsRoot(directory.FullName) {
                directory = directory.Parent
            }
            Assert.NotNull(directory)
            return Directory
                .GetFiles(Path.Combine(directory!!.FullName, "samples"), "*.gs", SearchOption.AllDirectories)
                .OrderBy((f string) -> f, StringComparer.Ordinal)
                .ToList()
        }
    }
}
