// <copyright file="IncrementalSemanticModelTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Threading
import Xunit
import Xunit.Abstractions

/// ADR-0106 — the incremental LSP `SemanticModel` build. These tests prove
/// that building the model with the per-tree / per-body memo caches warm
/// (the incremental path) produces results identical to a from-scratch build
/// (the `useIncrementalCaches: false` oracle): `Resolve` over every
/// token and the `globals` map
/// agree. They also prove the incremental path actually reuses unchanged files
/// rather than re-walking them, and that non-body-only edits stay correct.
@Collection("IncrementalSemanticModel")
open class IncrementalSemanticModelTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    @Fact
    func BodyOnlyEdit_IncrementalModel_MatchesFullRebuild() {
        let project = NewProject()
        let comp1 = project.GetCompilation()
        // Warm the per-tree / per-body memo caches with the first compilation.
        let _ = SemanticLookup.BuildModelForTest(comp1, useIncrementalCaches: true)
        // Body-only edit to b.gs: change only the argument literal.
        project.UpdateFile(FileB, SourceB.Replace("Box(n)", "Box(n + 0)"))
        let comp2 = project.GetCompilation()
        // The ADR-0105 fast path engaged (single body-only edit), so the model
        // build runs over a reused global scope — exactly the scenario the
        // incremental build must keep identical.
        Assert.Same(comp1.GlobalScope, comp2.GlobalScope)
        AssertModelsEquivalent(comp2)
    }

    @Fact
    func BodyOnlyEdit_ReusesUnchangedFiles_AndRecomputesEditedFile() {
        let project = NewProject()
        let comp1 = project.GetCompilation()
        let _ = SemanticLookup.BuildModelForTest(comp1, useIncrementalCaches: true)
        // Edit a method body in a.gs (the V + 0 keeps the signature identical).
        project.UpdateFile(FileA, SourceA.Replace("return local", "return local + 0"))
        let comp2 = project.GetCompilation()
        Assert.Same(comp1.GlobalScope, comp2.GlobalScope)
        SemanticLookup.ResetIncrementalCacheCounters()
        let _ = SemanticLookup.BuildModelForTest(comp2, useIncrementalCaches: true)
        let nodeStats = SemanticLookup.NodeBucketCacheStats
        // Four files; only a.gs changed. The three unchanged trees are served
        // from the per-tree memo (instance identity), and exactly one tree
        // (a.gs) misses and is re-collected.
        Assert.True(nodeStats.Hits >= int64(3), "expected >= 3 node-bucket hits, got ${nodeStats.Hits}")
        Assert.True(nodeStats.Misses >= int64(1), "expected >= 1 node-bucket miss, got ${nodeStats.Misses}")
    }

    @Fact
    func SignatureEdit_FallsBackToFullRebuild_ModelStaysCorrect() {
        let project = NewProject()
        let comp1 = project.GetCompilation()
        let _ = SemanticLookup.BuildModelForTest(comp1, useIncrementalCaches: true)
        // Change the parameter type of Compute: a signature edit. ProjectState
        // falls back to a full rebuild (no reused global scope).
        project.UpdateFile(FileC, SourceC.Replace("func Compute(x int32)", "func Compute(x int64)"))
        let comp2 = project.GetCompilation()
        Assert.NotSame(comp1.GlobalScope, comp2.GlobalScope)
        AssertModelsEquivalent(comp2)
    }

    @Fact
    func MultipleFilesChanged_FallsBackToFullRebuild_ModelStaysCorrect() {
        let project = NewProject()
        let comp1 = project.GetCompilation()
        let _ = SemanticLookup.BuildModelForTest(comp1, useIncrementalCaches: true)
        project.UpdateFile(FileA, SourceA.Replace("return local", "return local + 1"))
        project.UpdateFile(FileC, SourceC.Replace("return sum + x", "return sum + x + 1"))
        let comp2 = project.GetCompilation()
        Assert.NotSame(comp1.GlobalScope, comp2.GlobalScope)
        AssertModelsEquivalent(comp2)
    }

    @Fact
    func BodyOnlyEdit_CrossFileReferences_ResolveCorrectly() {
        let project = NewProject()
        let comp1 = project.GetCompilation()
        let _ = SemanticLookup.BuildModelForTest(comp1, useIncrementalCaches: true)
        project.UpdateFile(FileB, SourceB.Replace("Box(n)", "Box(n + 0)"))
        let comp2 = project.GetCompilation()
        Assert.Same(comp1.GlobalScope, comp2.GlobalScope)
        // MakeBox is declared in b.gs and called in d.gs — references must
        // include both the declaration and the cross-file call site.
        let makeBox = comp2.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "MakeBox")
        let references = SemanticLookup.FindReferences(comp2, makeBox).ToList()
        Assert.Contains(references, (t SyntaxToken) -> Path.GetFileName(t.SyntaxTree.Text.FileName) == "b.gs")
        Assert.Contains(references, (t SyntaxToken) -> Path.GetFileName(t.SyntaxTree.Text.FileName) == "d.gs")
    }

    // ADR-0238: these tests assert compiler events, not elapsed time. Timings are only logged.
    @Fact
    func Issue4659_LargeBindingSource_ModelSemanticTokensInlayHintsAndHover_DoBoundedWork() {
        // Keep the benchmark input fixed while the live Binder.gs continues to grow.
        let source = File.ReadAllText(
            Path.Combine(LocateRepoRoot(), "test", "LanguageServer.Tests", "TestData", "BinderIssue6673.gs.txt")
        )
        Assert.True(source.Length > 100_000)
        let content = LanguageServerTestHelpers.Content(source)
        let hoverPos = LanguageServerTestHelpers.PositionOf(source, "partial class Binder")
        let targetPos = Position(hoverPos.Line, hoverPos.Character + "partial class ".Length)

        using let events = CompilerEventRecorder("issue4659-large")
        let compilation = ServerCompilation.Create(content.SyntaxTree)
        let binderToken = SemanticLookup.FindTokenAt(content.SyntaxTree, SemanticLookup.ToOffset(content, targetPos))
        let modelSw = Stopwatch.StartNew()
        let binderSymbol = SemanticLookup.ResolveSymbol(compilation, binderToken)
        output.WriteLine("ResolveSymbol (model cache warm-up): ${modelSw.Elapsed}")
        Assert.NotNull(binderSymbol)
        Assert.Equal("Binder", binderSymbol!!.Name)
        Assert.Equal(int64(1), events.PhaseStarts("lsp.model-build"))
        // Each function body is bound once for the whole model.
        let functions = events.Counter("input.methods")
        Assert.True(functions > 0)
        Assert.True(
            events.Counter("bodies.bound") <= functions,
            "bound ${events.Counter("bodies.bound")} bodies for $functions functions"
        )
        // #6678: the binder read the use-site attributes of a CLR method, field or property again at
        // every use. The cache now reads them once per binding cache, whatever the number of uses.
        let reads = events.UseSiteReads
        output.WriteLine("Use-site attribute reads: ${reads.Values.Sum()} over ${reads.Count} members")
        Assert.NotEmpty(reads)
        let repeated = reads
            .Where(
                (pair KeyValuePair[string, int64]) -> !IsTypeReadKey(pair.Key) && pair.Value > MaxUseSiteReadsPerMember
            )
            .Select((pair KeyValuePair[string, int64]) -> "${pair.Key} x${pair.Value}")
            .ToList()
        Assert.True(repeated.Count == 0, "Use-site attributes read once per use:\n" + string.Join("\n", repeated))
        events.Reset()

        // A hang guard only: a stuck feature fails the test instead of the job.
        using let hangGuard = CancellationTokenSource(TimeSpan.FromMinutes(10))
        let sw = Stopwatch.StartNew()
        let phase = Stopwatch.StartNew()
        let document = SemanticTokensDocument(SemanticTokensHandler.Legend)
        let builder = document.Create()
        SemanticTokensComputer.Tokenize(builder, content, hangGuard.Token, compilation)
        builder.Commit()
        Assert.NotEmpty(document.GetSemanticTokens().Data)
        output.WriteLine("Tokenize: ${phase.Elapsed}")
        phase.Restart()
        let hints = InlayHintComputer.ComputeHints(content, ct: hangGuard.Token)
        Assert.NotEmpty(hints)
        output.WriteLine("Inlay hints: ${phase.Elapsed}")
        phase.Restart()
        let hover = HoverComputer.ComputeHover(content, targetPos, hangGuard.Token, compilation)
        Assert.NotNull(hover)
        Assert.Contains("Binder", hover!!.Contents.ToString(), StringComparison.Ordinal)
        output.WriteLine("Hover: ${phase.Elapsed}")
        output.WriteLine("Feature total: ${sw.Elapsed}")
        // The features reuse the model and its bound bodies.
        Assert.Equal(int64(0), events.PhaseStarts("lsp.model-build"))
        Assert.Equal(int64(0), events.Counter("bodies.bound"))
        Assert.Empty(events.UseSiteReads)
    }

    @Fact
    func Issue4659_LargeMultiHoleInterpolatedString_TokenizeAndFindTokenAt_GrowLinearly() {
        let small = MeasureMultiHoleString(600)
        let large = MeasureMultiHoleString(1200)
        Assert.True(small.ContainsKey("parser.peeks"))
        Assert.True(small.ContainsKey("syntax.span-computations"))
        let violations = CompilerEventRecorder.SuperlinearCounters(small, large)
        Assert.True(violations.Count == 0, "Superlinear work:\n" + string.Join("\n", violations))
    }

    // A read key is "purpose|module|token|declaring type|member"; a type definition token starts with 02.
    // ponytail: type reads go through the uncached symbol path and still repeat per use (#6703).
    private func IsTypeReadKey(key string) bool -> key.Split('|')[2].StartsWith("02", StringComparison.Ordinal)

    private func MeasureMultiHoleString(holeCount int32) IReadOnlyDictionary[string, int64] {
        let holes = string.Concat(Enumerable.Repeat("$${\"$$item\"} $$item-", holeCount))
        let source = "package P\nfunc Format(item int32) string {\n    return \"" + holes + "\"\n}\n"
        using let events = CompilerEventRecorder("issue4659-holes")
        let sw = Stopwatch.StartNew()
        let content = LanguageServerTestHelpers.Content(source)
        let _ = ServerCompilation.Create(content.SyntaxTree)
        let document = SemanticTokensDocument(SemanticTokensHandler.Legend)
        let builder = document.Create()
        SemanticTokensComputer.Tokenize(builder, content)
        builder.Commit()
        let data = document.GetSemanticTokens().Data
        Assert.True(data.Length >= holeCount * 2 * 5)
        let lastHoleIndex = source.LastIndexOf("item", StringComparison.Ordinal)
        let found = SemanticLookup.FindTokenAt(content.SyntaxTree, lastHoleIndex)
        Assert.NotNull(found)
        Assert.Equal("item", found!!.Text)
        let resolved = SemanticLookup.ResolveSymbol(ServerCompilation.Create(content.SyntaxTree), found)
        Assert.NotNull(resolved)
        Assert.Equal("item", resolved!!.Name)
        output.WriteLine("$holeCount holes: ${sw.Elapsed}")
        return events.Counters
    }

    shared {
        // Separate binding caches and generic instantiations with one display name can read a member a
        // few times. Before the #6678 fix, one member was read 65 times.
        private const MaxUseSiteReadsPerMember int64 = 4
        private const FileA string = "/test/a.gs"
        private const FileB string = "/test/b.gs"
        private const FileC string = "/test/c.gs"
        private const FileD string = "/test/d.gs"
        private const SourceA string = "package P\n" +
            "class Box {\n" +
            "    var V int32\n" +
            "    init(v int32) {\n" +
            "        V = v\n" +
            "    }\n" +
            "    func Get() int32 {\n" +
            "        var local = V\n" +
            "        return local\n" +
            "    }\n" +
            "}\n"
        private const SourceB string = "package P\n" +
            "func MakeBox(n int32) int32 {\n" +
            "    var b = Box(n)\n" +
            "    return b.Get()\n" +
            "}\n"
        private const SourceC string = "package P\n" +
            "func Compute(x int32) int32 {\n" +
            "    var sum = 0\n" +
            "    for i, v in [1, 2, 3] {\n" +
            "        sum = sum + v\n" +
            "    }\n" +
            "    return sum + x\n" +
            "}\n"
        private const SourceD string = "package P\n" +
            "func Total() int32 {\n" +
            "    return MakeBox(2) + Compute(3)\n" +
            "}\n"

        private func NewProject() ProjectState {
            let project = ProjectState("/test/project.gsproj")
            project.UpdateFile(FileA, SourceA)
            project.UpdateFile(FileB, SourceB)
            project.UpdateFile(FileC, SourceC)
            project.UpdateFile(FileD, SourceD)
            return project
        }

        private func AssertModelsEquivalent(compilation Compilation) {
            let incremental = SemanticLookup.BuildModelForTest(compilation, useIncrementalCaches: true)
            let full = SemanticLookup.BuildModelForTest(compilation, useIncrementalCaches: false)
            // 1. Resolve agrees for every identifier token in every file.
            var tokenCount = 0
            for tree in compilation.SyntaxTrees {
                for token in SemanticLookup.EnumerateIdentifierTokens(tree) {
                    tokenCount++
                    let a Symbol? = incremental.Resolve(token)
                    let b Symbol? = full.Resolve(token)
                    Assert.True(
                        object.ReferenceEquals(a, b),
                        "Resolve mismatch for '${token.Text}' at ${token.SyntaxTree.Text.FileName}:${token.Span.Start} — incremental=${Describe(a)}, full=${Describe(b)}"
                    )
                }
            }
            Assert.True(tokenCount > 0)
            // 2. The globals map agrees (same keys, same symbol instances).
            let incrementalGlobals = incremental.GlobalsSnapshot
            let fullGlobals = full.GlobalsSnapshot
            Assert.Equal(fullGlobals.Count, incrementalGlobals.Count)
            for pair in fullGlobals {
                Assert.True(
                    incrementalGlobals.TryGetValue(pair.Key, out var value),
                    "globals missing key '${pair.Key}'"
                )
                Assert.Same(pair.Value, value)
            }
        }

        private func Describe(symbol Symbol?) string -> if symbol == nil {
            "<null>"
        } else {
            "${symbol.Kind}:${symbol.Name}"
        }

        private func DescendantsOfType[T SyntaxNode](root SyntaxNode) sequence[T] {
            if root is T match {
                yield match
            }
            for child in root.GetChildren() {
                for descendant in DescendantsOfType[T](child) {
                    yield descendant
                }
            }
        }

        private func LocateRepoRoot() string {
            for var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory);
                directory != nil;
                directory = directory!!.Parent {
                if RepositoryRootMarker.IsRoot(directory.FullName) {
                    return directory.FullName
                }
            }
            throw DirectoryNotFoundException("Unable to locate repository root")
        }
    }
}
