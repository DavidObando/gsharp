// <copyright file="Issue6426BindPrefixIncrementalReuseTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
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
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit
import Xunit.Abstractions

/// ADR-0225 D6.6 / #6426: BindPrefix with `previous` reuses unchanged bodies immediately on the first
/// reuse (check 2), scales O(edited member) instead of O(all bodies in compilation), never falls back to
/// FullRebind/OverlayMappingFailed on successive cuts in partial classes (including src/Core Binder.gs),
/// and preserves exact diagnostic/classification/scope parity with a fresh BindPrefix.
open class Issue6426BindPrefixIncrementalReuseTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    private const TargetSource string = "package Repro\n\n" +
        "import System\n" +
        "import System.IO\n" +
        "import System.Collections.Generic\n" +
        "import System.Diagnostics.CodeAnalysis\n\n" +
        "public class ProjectState {\n" +
        "    public prop AssemblyName string? -> nil\n" +
        "}\n\n" +
        "open class Workspace {\n" +
        "    private let projects Dictionary[string, ProjectState] = Dictionary[string, ProjectState]()\n\n" +
        "    func TryGet(path string, @NotNullWhen(true) out project ProjectState?) bool {\n" +
        "        project = nil\n" +
        "        if string.IsNullOrEmpty(path) {\n" +
        "            return false\n" +
        "        }\n" +
        "        let name = Path.GetFileNameWithoutExtension(path)\n" +
        "        if string.IsNullOrEmpty(name) {\n" +
        "            return false\n" +
        "        }\n" +
        "        for candidate in projects.Values {\n" +
        "            let candidateName = Normalize(candidate.AssemblyName)\n" +
        "            if string.IsNullOrEmpty(candidateName) {\n" +
        "                continue\n" +
        "            }\n" +
        "            if string.Equals(candidateName, name, StringComparison.OrdinalIgnoreCase) {\n" +
        "                project = candidate\n" +
        "                return true\n" +
        "            }\n" +
        "        }\n" +
        "        return false\n" +
        "    }\n\n" +
        "    private func Normalize(s string?) string? {\n" +
        "        return s\n" +
        "    }\n\n" +
        "    func Other() int32 {\n" +
        "        return 1\n" +
        "    }\n" +
        "}\n"

    private func BuildFiller(index int32, methods int32) string {
        let sb = StringBuilder()
        sb.Append("package Repro\n\npublic class Filler${index} {\n")
        for m in 0 ... methods {
            sb.Append(
                "    func M${m}(x int32) int32 {\n        var y = x + ${m}\n        if y > 10 {\n            y = y - 1\n        }\n        return y\n    }\n\n"
            )
        }
        sb.Append("}\n")
        return sb.ToString()
    }

    /// Bug 1: Check 2 (first BindPrefix call passing `previous`) must immediately reuse all unchanged
    /// bodies from check 1 instead of rebinding every body in the compilation.
    @Fact
    func FirstReuseWithPrevious_ReusesUnchangedBodiesImmediately() {
        let fillerCount = 50
        let methodsPerFiller = 40
        let trees = List[SyntaxTree](fillerCount + 1)
        for i in 0 ... fillerCount {
            trees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, methodsPerFiller), "filler${i}.gs")))
        }
        let baseTree = SyntaxTree.Parse(SourceText.From(TargetSource, "workspace.gs"))
        trees.Add(baseTree)

        let compilation = Compilation(trees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let head = "    func TryGet(path string, @NotNullWhen(true) out project ProjectState?) bool {\n"
        let bodyStart = TargetSource.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = TargetSource.IndexOf("    }\n\n    private func Normalize", StringComparison.Ordinal)
        let lines = TargetSource.Substring(bodyStart, bodyEnd - bodyStart).Split('\n')
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        var previous PrefixBindResult? = nil
        var written = ""
        var check = 0
        for line in lines {
            if line == "" {
                continue
            }
            written = written + line + "\n"
            let prefixText = TargetSource.Substring(0, bodyStart) + written
            let full = prefixText + TargetSource.Substring(bodyStart + written.Length)
            let tree = SyntaxTree.Parse(SourceText.From(full, "workspace.gs"))
            let fork = compilation.Fork(baseTree, tree)
            let result = if previous != nil {
                fork.BindPrefix(tree, prefixText.Length, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, prefixText.Length, options)
            }
            check++
            if check >= 2 {
                let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
                output.WriteLine(
                    "check ${check}: kind=${report.Kind} miss=${report.MissReason} reused=${report.ReusedBodyCount} rebound=${report.ReboundBodyCount}"
                )
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
                Assert.True(
                    report.ReusedBodyCount >= fillerCount * methodsPerFiller,
                    "check ${check} expected >= ${fillerCount * methodsPerFiller} reused bodies, got reused=${report.ReusedBodyCount} rebound=${report.ReboundBodyCount}"
                )
                Assert.True(
                    report.ReboundBodyCount <= 2,
                    "check ${check} expected <= 2 rebound bodies, got reused=${report.ReusedBodyCount} rebound=${report.ReboundBodyCount}"
                )
            }
            previous = result
            if check >= 4 {
                break
            }
        }
        Assert.Equal(4, check)
    }

    /// Bug 3 (synthetic): successive cuts in a member of a partial class must never fall back to
    /// FullRebind/OverlayMappingFailed on alternate checks.
    @Fact
    func PartialClass_SuccessiveCuts_NeverFallbackToOverlayMappingFailed() {
        let part1Source = "package Repro\n\n" +
            "partial class Engine {\n" +
            "    func OtherPart(x int32) int32 {\n" +
            "        return x + 1\n" +
            "    }\n" +
            "}\n"
        let part2Source = "package Repro\n\n" +
            "partial class Engine {\n" +
            "    func Compute(n int32) int32 {\n" +
            "        var sum = 0\n" +
            "        let a = OtherPart(n)\n" +
            "        sum = sum + a\n" +
            "        let b = Helper(sum)\n" +
            "        sum = sum + b\n" +
            "        if sum > 10 {\n" +
            "            sum = sum - 5\n" +
            "        }\n" +
            "        let c = sum * 2\n" +
            "        return c\n" +
            "    }\n\n" +
            "    private func Helper(v int32) int32 {\n" +
            "        return v * 3\n" +
            "    }\n" +
            "}\n"

        let part1Tree = SyntaxTree.Parse(SourceText.From(part1Source, "engine.part1.gs"))
        let baseTree = SyntaxTree.Parse(SourceText.From(part2Source, "engine.part2.gs"))
        let fillerTrees = List[SyntaxTree]()
        fillerTrees.Add(part1Tree)
        for i in 0 ... 20 {
            fillerTrees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, 20), "filler${i}.gs")))
        }
        fillerTrees.Add(baseTree)

        let compilation = Compilation(fillerTrees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let head = "    func Compute(n int32) int32 {\n"
        let bodyStart = part2Source.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = part2Source.IndexOf("    }\n\n    private func Helper", StringComparison.Ordinal)
        let lines = part2Source.Substring(bodyStart, bodyEnd - bodyStart).Split('\n')
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        var previous PrefixBindResult? = nil
        var written = ""
        var check = 0
        for line in lines {
            if line == "" {
                continue
            }
            written = written + line + "\n"
            let prefixText = part2Source.Substring(0, bodyStart) + written
            let full = prefixText + part2Source.Substring(bodyStart + written.Length)
            let tree = SyntaxTree.Parse(SourceText.From(full, "engine.part2.gs"))
            let fork = compilation.Fork(baseTree, tree)
            let fresh = fork.BindPrefix(tree, prefixText.Length, options)
            var reused PrefixBindResult
            if previous != nil {
                using let measurements = CompilationMeasurements.Start("issue6426-partial")
                reused = fork.BindPrefix(tree, prefixText.Length, options, previous, CancellationToken.None)
                AssertDeltaReuseCounters(measurements, 1L, "partial check ${check + 1}")
            } else {
                reused = fork.BindPrefix(tree, prefixText.Length, options)
            }
            check++
            if check >= 2 {
                let report = Assert.IsType[IncrementalReuseReport](reused.Compilation.IncrementalReuse)
                output.WriteLine(
                    "partial check ${check}: kind=${report.Kind} miss=${report.MissReason} detail=${report.MissDetail} reused=${report.ReusedBodyCount} rebound=${report.ReboundBodyCount}"
                )
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
                Assert.True(report.ReusedBodyCount >= 400)
                Assert.Equal(1, report.ReboundBodyCount)
            }
            Assert.Equal(DescribeResult(fresh), DescribeResult(reused))
            previous = reused
        }
        Assert.True(check >= 8)
    }

    /// Deterministic CI-safe anti-regression guard (#6426): compares N=400 vs N=4,000 filler bodies
    /// (10x scale) on exact work counters and compiler events (ADR-0238), proving steady-state
    /// BindPrefix(previous) is O(edited member) in both CPU work and managed allocations.
    @Fact
    func SteadyStateReuse_AllocationsAndWorkCounters_AreIndependentOfFillerCount() {
        let small = MeasureSyntheticScaling(10, 40)
        let large = MeasureSyntheticScaling(100, 40)
        let allocRatio = float64(large.MedianAllocBytes) / float64(Math.Max(1L, small.MedianAllocBytes))
        let timeRatio = large.MedianMs / Math.Max(small.MedianMs, 1.0)
        output.WriteLine(
            "allocation/counter guard: N=400 alloc=${small.MedianAllocBytes} B (${small.MedianMs:F2} ms), " +
                "N=4000 alloc=${large.MedianAllocBytes} B (${large.MedianMs:F2} ms), " +
                "allocRatio=${allocRatio:F2}x, timeRatio=${timeRatio:F2}x"
        )
        // Check 2 (first call with previous) must immediately reuse every unchanged body and rebind only 1.
        Assert.Equal(403, small.Check2Reused)
        Assert.Equal(1, small.Check2Rebound)
        Assert.Equal(4003, large.Check2Reused)
        Assert.Equal(1, large.Check2Rebound)
        // 10x more filler bodies must keep the steady-state work near O(1). Allocation and time are only logged.
        AssertWorkIndependentOfBodyCount(small, large, "10x filler")
        Assert.True(
            large.MedianAllocBytes < 2L * 1024L * 1024L,
            "N=4000 steady-state allocated ${large.MedianAllocBytes} B (expected < 2 MiB)"
        )
    }

    /// Bug 2: steady-state BindPrefix(previous) across 2,000 vs 8,000 vs 16,000 filler bodies must
    /// stay O(edited member): the compiler events of a check stay flat in the filler body count.
    @Fact
    func SteadyStateReuse_ScalesSubLinearlyWithFillerBodyCount() {
        let m2000 = MeasureSyntheticScaling(50, 40)
        let m8000 = MeasureSyntheticScaling(200, 40)
        let m16000 = MeasureSyntheticScaling(400, 40)
        output.WriteLine(
            "scaling steady-state median ms: 2000=${m2000.MedianMs:F2} ms (check2=${m2000.Check2Ms:F2} ms, alloc=${m2000.MedianAllocBytes} B), " +
                "8000=${m8000.MedianMs:F2} ms (check2=${m8000.Check2Ms:F2} ms, alloc=${m8000.MedianAllocBytes} B), " +
                "16000=${m16000.MedianMs:F2} ms (check2=${m16000.Check2Ms:F2} ms, alloc=${m16000.MedianAllocBytes} B)"
        )
        // Check 2 must reuse immediately at all scales, rebinding only the single open member.
        Assert.Equal(2003, m2000.Check2Reused)
        Assert.Equal(1, m2000.Check2Rebound)
        Assert.Equal(8003, m8000.Check2Reused)
        Assert.Equal(1, m8000.Check2Rebound)
        Assert.Equal(16003, m16000.Check2Reused)
        Assert.Equal(1, m16000.Check2Rebound)
        // Pre-fix steady state was ~17 us per unchanged body. The work must not grow with the body count.
        AssertWorkIndependentOfBodyCount(m2000, m16000, "8x filler")
    }

    private data struct ScalingMeasurement(
        Check2Ms float64,
        Check2Reused int32,
        Check2Rebound int32,
        MedianMs float64,
        MedianAllocBytes int64,
        SteadyWork IReadOnlyDictionary[string, int64]
    )

    // ADR-0238: steady-state checks must do work independent of the unchanged bodies. Each compiler
    // event counter of the larger workspace may grow only by a constant factor plus setup work.
    private func AssertWorkIndependentOfBodyCount(small ScalingMeasurement, large ScalingMeasurement, label string) {
        Assert.True(small.SteadyWork.ContainsKey("binder.expressions"))
        // `input.methods` counts the workspace and `bodies.cache-hits` counts one lookup per reused body;
        // both grow with the body count by design.
        let violations = CompilerEventRecorder
            .SuperlinearCounters(small.SteadyWork, large.SteadyWork)
            .Where((line string) -> !line.StartsWith("input.methods:") && !line.StartsWith("bodies.cache-hits:"))
            .ToList()
        Assert.True(
            violations.Count == 0,
            "$label steady-state work grew with the body count:\n" + string.Join("\n", violations)
        )
    }

    private func AddWork(total Dictionary[string, int64], work IReadOnlyDictionary[string, int64]) {
        for entry in work {
            total[entry.Key] = (
                if total.TryGetValue(entry.Key, out var value) {
                    value
                } else {
                    0
                }
            ) +
                entry.Value
        }
    }

    private func AssertDeltaReuseCounters(
        measurements CompilationMeasurements,
        expectedDeltaChecks int64,
        context string
    ) {
        Assert.Equal(expectedDeltaChecks, measurements.GetCounter("bodies.delta-fast-path"))
        Assert.True(
            measurements.GetCounter("bodies.full-program-passes") == 0L,
            "${context}: expected 0 full-program passes, got ${measurements.GetCounter("bodies.full-program-passes")}"
        )
        Assert.True(
            measurements.GetCounter("bodies.whole-program-analyzer-sweeps") == 0L,
            "${context}: expected 0 whole-program analyzer sweeps, got ${measurements.GetCounter("bodies.whole-program-analyzer-sweeps")}"
        )
        Assert.True(
            measurements.GetCounter("emit.function-sorts") == 0L,
            "${context}: expected 0 eager OrderedFunctions sorts, got ${measurements.GetCounter("emit.function-sorts")}"
        )
        Assert.True(
            measurements.GetCounter("binding.body-cacheability-walks") == 0L,
            "${context}: expected 0 body-cacheability walks, got ${measurements.GetCounter("binding.body-cacheability-walks")}"
        )
        Assert.True(
            measurements.GetCounter("semantic-model.partition-builds") == 0L,
            "${context}: expected 0 SemanticModel partition builds, got ${measurements.GetCounter("semantic-model.partition-builds")}"
        )
        Assert.True(
            measurements.GetCounter("syntax.parent-index-builds") <= 1L,
            "${context}: expected <= 1 SyntaxTree parent-index build (edited tree only), got ${measurements.GetCounter("syntax.parent-index-builds")}"
        )
    }

    private func MeasureSyntheticScaling(fillerCount int32, methodsPerFiller int32) ScalingMeasurement {
        let trees = List[SyntaxTree](fillerCount + 1)
        for i in 0 ... fillerCount {
            trees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, methodsPerFiller), "filler${i}.gs")))
        }
        let baseTree = SyntaxTree.Parse(SourceText.From(TargetSource, "workspace.gs"))
        trees.Add(baseTree)

        let compilation = Compilation(trees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let head = "    func TryGet(path string, @NotNullWhen(true) out project ProjectState?) bool {\n"
        let bodyStart = TargetSource.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = TargetSource.IndexOf("    }\n\n    private func Normalize", StringComparison.Ordinal)
        let lines = TargetSource.Substring(bodyStart, bodyEnd - bodyStart).Split('\n')
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        var previous PrefixBindResult? = nil
        var written = ""
        var check = 0
        var check2Ms = 0.0
        var check2Reused = 0
        var check2Rebound = 0
        let steadyTimes = List[float64]()
        let steadyAllocs = List[int64]()
        let steadyWork = Dictionary[string, int64](StringComparer.Ordinal)
        for line in lines {
            if line == "" {
                continue
            }
            written = written + line + "\n"
            let prefixText = TargetSource.Substring(0, bodyStart) + written
            let full = prefixText + TargetSource.Substring(bodyStart + written.Length)
            let tree = SyntaxTree.Parse(SourceText.From(full, "workspace.gs"))
            let isReuseCheck = previous != nil
            var elapsedMs = 0.0
            var allocatedBytes = 0L
            var work IReadOnlyDictionary[string, int64] = Dictionary[string, int64]()
            var result PrefixBindResult
            if isReuseCheck {
                using let events = CompilerEventRecorder("issue6426-guard")
                let measurements = events.Measurements
                let allocBefore = GC.GetAllocatedBytesForCurrentThread()
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(baseTree, tree)
                result = fork.BindPrefix(tree, prefixText.Length, options, previous, CancellationToken.None)
                elapsedMs = sw.Elapsed.TotalMilliseconds
                allocatedBytes = GC.GetAllocatedBytesForCurrentThread() - allocBefore
                work = events.Counters
                AssertDeltaReuseCounters(
                    measurements,
                    1L,
                    "synthetic N=${fillerCount * methodsPerFiller} check ${check + 1}"
                )
            } else {
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(baseTree, tree)
                result = fork.BindPrefix(tree, prefixText.Length, options)
                elapsedMs = sw.Elapsed.TotalMilliseconds
            }
            check++
            if check == 2 {
                let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
                check2Ms = elapsedMs
                check2Reused = report.ReusedBodyCount
                check2Rebound = report.ReboundBodyCount
            } else if check >= 3 {
                let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
                Assert.Equal(fillerCount * methodsPerFiller + 3, report.ReusedBodyCount)
                Assert.Equal(1, report.ReboundBodyCount)
                steadyTimes.Add(elapsedMs)
                steadyAllocs.Add(allocatedBytes)
                AddWork(steadyWork, work)
            }
            previous = result
        }
        steadyTimes.Sort()
        steadyAllocs.Sort()
        let median = steadyTimes[steadyTimes.Count / 2]
        let medianAlloc = steadyAllocs[steadyAllocs.Count / 2]
        return ScalingMeasurement(check2Ms, check2Reused, check2Rebound, median, medianAlloc, steadyWork)
    }

    /// Bug 1 + Bug 2 + Bug 3 on real src/Core: replay Binder.gs `BindNonNullableTypeClause` across
    /// 12 statement cuts with balanced host text. Asserts 0 OverlayMappingFailed fallbacks, immediate
    /// reuse on check 2, one rebound body per steady-state check, and exact parity on sampled cuts.
    @Fact
    func RealSrcCore_BinderBindNonNullableTypeClause_ReusesEveryCutWithinBudget() {
        let root = RepositoryRootMarker.Locate()
        Assert.NotNull(root)
        let coreDir = Path.Combine(root!!, "src", "Core")
        let files = Directory.GetFiles(coreDir, "*.gs", SearchOption.AllDirectories)
        Array.Sort(files, StringComparer.Ordinal)

        let trees = List[SyntaxTree](files.Length)
        var binderTree SyntaxTree? = nil
        var binderSource = ""
        var boundScopeTree SyntaxTree? = nil
        var boundScopeSource = ""
        for file in files {
            let text = File.ReadAllText(file)
            let tree = SyntaxTree.Parse(SourceText.From(text, file))
            trees.Add(tree)
            if file.EndsWith(Path.Combine("CodeAnalysis", "Binding", "Binder.gs"), StringComparison.OrdinalIgnoreCase) {
                binderTree = tree
                binderSource = text
            } else if file.EndsWith(
                Path.Combine("CodeAnalysis", "Binding", "BoundScope.gs"),
                StringComparison.OrdinalIgnoreCase
            ) {
                boundScopeTree = tree
                boundScopeSource = text
            }
        }
        Assert.NotNull(binderTree)
        Assert.NotNull(boundScopeTree)

        let extraRefNames = []string{
            "System.Reflection.MetadataLoadContext.dll",
            "Microsoft.VisualStudio.Validation.dll",
            "Gsharp.Runtime.Values.dll",
            "Gsharp.Runtime.Channels.dll"
        }
        let extraRefs = List[string]()
        for name in extraRefNames {
            let candidate = Path.Combine(AppContext.BaseDirectory, name)
            if File.Exists(candidate) {
                extraRefs.Add(candidate)
            }
        }
        let refs = if extraRefs.Count > 0 {
            ReferenceResolver.WithRuntimeReferences(extraRefs)
        } else {
            ReferenceResolver.Default()
        }
        let compilation = Compilation(refs, trees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let baseSw = Stopwatch.StartNew()
        let baseDiags = compilation.GetDiagnostics()
        output.WriteLine(
            "src/Core base bind: ${baseSw.Elapsed.TotalMilliseconds:F1} ms; ${baseDiags.Length} diags (${baseDiags.Count((d Diagnostic) -> d.IsError)} errors)"
        )
        let binderDiags = baseDiags
            .Where(
                (d Diagnostic) -> d.Location.FileName != nil &&
                    d.Location.FileName!!.EndsWith("Binder.gs", StringComparison.OrdinalIgnoreCase)
            )
            .Take(5)
            .ToList()
        for bd in binderDiags {
            output.WriteLine("  base Binder.gs diag: ${bd.Id} ${bd.Severity} @${bd.Location.Span.Start}: ${bd.Message}")
        }

        let targetMethod = binderTree!!
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "BindNonNullableTypeClause")
        let targetBody = targetMethod.Body!!
        let statements = targetBody.Statements.Take(12).ToList()
        Assert.Equal(12, statements.Count)

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var previous PrefixBindResult? = nil
        var check = 0
        var overlayFailures = 0
        let steadyTimes = List[float64]()
        for stmt in statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(binderSource, binderTree!!.Text.FileName))
            var forkMs = 0.0
            var bindMs = 0.0
            var forkWasBound = false
            var result PrefixBindResult
            if previous != nil {
                using let measurements = CompilationMeasurements.Start("issue6426-src-core-binder")
                let forkSw = Stopwatch.StartNew()
                let fork = compilation.Fork(binderTree!!, tree)
                forkMs = forkSw.Elapsed.TotalMilliseconds
                let bindSw = Stopwatch.StartNew()
                result = fork.BindPrefix(tree, cut, options, previous, CancellationToken.None)
                bindMs = bindSw.Elapsed.TotalMilliseconds
                forkWasBound = fork.PublishedBoundProgram != nil
                AssertDeltaReuseCounters(measurements, 1L, "src/Core Binder.gs check ${check + 1}")
            } else {
                let forkSw = Stopwatch.StartNew()
                let fork = compilation.Fork(binderTree!!, tree)
                forkMs = forkSw.Elapsed.TotalMilliseconds
                let bindSw = Stopwatch.StartNew()
                result = fork.BindPrefix(tree, cut, options)
                bindMs = bindSw.Elapsed.TotalMilliseconds
                forkWasBound = fork.PublishedBoundProgram != nil
            }
            let elapsedMs = forkMs + bindMs
            check++
            let report = result.Compilation.IncrementalReuse
            output.WriteLine(
                "src/Core Binder.gs check ${check}: total=${elapsedMs:F1} ms (fork=${forkMs:F1} ms, bindPrefix=${bindMs:F1} ms, forkBound=${forkWasBound}); kind=${report?.Kind} miss=${report?.MissReason} reused=${report?.ReusedBodyCount} rebound=${report?.ReboundBodyCount}"
            )
            if check >= 2 {
                let nonNullReport = Assert.IsType[IncrementalReuseReport](report)
                if nonNullReport.MissReason == IncrementalReuseMissReason.OverlayMappingFailed {
                    overlayFailures++
                }
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, nonNullReport.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, nonNullReport.MissReason)
                Assert.True(
                    nonNullReport.ReusedBodyCount >= 8000,
                    "check ${check}: expected >= 8000 reused bodies, got ${nonNullReport.ReusedBodyCount}"
                )
                Assert.Equal(1, nonNullReport.ReboundBodyCount)
                if check >= 3 {
                    steadyTimes.Add(elapsedMs)
                }
            }
            previous = result
        }
        Assert.Equal(0, overlayFailures)
        steadyTimes.Sort()
        let medianMs = steadyTimes[steadyTimes.Count / 2]
        output.WriteLine("src/Core Binder.gs steady-state median: ${medianMs:F1} ms")
        // Binder.gs is a 14,000-line partial file with a 920-line target method; pre-fix was 15,356 ms on
        // check 2 and 25,000+ ms on alternate FullRebind/OverlayMappingFailed checks. ADR-0238: the reuse
        // counters above are the assertion; the time is only logged.

        // Also verify BoundScope.gs (non-partial src/Core file from issue #6426: pre-fix check 2 rebound
        // all bodies in ~15 s and steady-state was ~1.05 s).
        let boundScopeMethod = boundScopeTree!!
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Body != nil && f.Body.Statements.Length >= 8)
        let bsStatements = boundScopeMethod.Body!!.Statements.Take(8).ToList()
        var bsPrev PrefixBindResult? = nil
        var bsCheck = 0
        let bsSteadyTimes = List[float64]()
        for stmt in bsStatements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(boundScopeSource, boundScopeTree!!.Text.FileName))
            var elapsedMs = 0.0
            var result PrefixBindResult
            if bsPrev != nil {
                using let measurements = CompilationMeasurements.Start("issue6426-src-core-boundscope")
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(boundScopeTree!!, tree)
                result = fork.BindPrefix(tree, cut, options, bsPrev, CancellationToken.None)
                elapsedMs = sw.Elapsed.TotalMilliseconds
                AssertDeltaReuseCounters(measurements, 1L, "src/Core BoundScope.gs check ${bsCheck + 1}")
            } else {
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(boundScopeTree!!, tree)
                result = fork.BindPrefix(tree, cut, options)
                elapsedMs = sw.Elapsed.TotalMilliseconds
            }
            bsCheck++
            let r = result.Compilation.IncrementalReuse
            output.WriteLine(
                "src/Core BoundScope.gs check ${bsCheck}: ${elapsedMs:F1} ms; kind=${r?.Kind} miss=${r?.MissReason} reused=${r?.ReusedBodyCount} rebound=${r?.ReboundBodyCount}"
            )
            if bsCheck >= 2 {
                let nonNull = Assert.IsType[IncrementalReuseReport](r)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, nonNull.Kind)
                Assert.Equal(IncrementalReuseMissReason.None, nonNull.MissReason)
                Assert.True(nonNull.ReusedBodyCount >= 8000)
                Assert.Equal(1, nonNull.ReboundBodyCount)
                if bsCheck >= 3 {
                    bsSteadyTimes.Add(elapsedMs)
                }
            }
            bsPrev = result
        }
        bsSteadyTimes.Sort()
        let bsMedianMs = bsSteadyTimes[bsSteadyTimes.Count / 2]
        output.WriteLine("src/Core BoundScope.gs steady-state median: ${bsMedianMs:F1} ms")
    }

    /// Parity: when the open member grows/shrinks (shifting later member spans) and other members in the
    /// edited file carry diagnostics or warnings, BindPrefix with `previous` must match a fresh uncached
    /// BindPrefix byte-for-byte in diagnostics, classifications, reasons, open constructs, and scope.
    @Fact
    func Parity_EditedMemberGrowthAndSiblingDiagnostics_MatchesFreshBindExactly() {
        let baseSource = "package Repro\n\n" +
            "public class Target {\n" +
            "    func Before() int32 {\n" +
            "        let unused = 1\n" +
            "        return 2\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        var total = x\n" +
            "        return total\n" +
            "    }\n\n" +
            "    func After() int32 {\n" +
            "        let bad int32 = \"wrong\"\n" +
            "        return bad\n" +
            "    }\n" +
            "}\n"

        let fillerTrees = List[SyntaxTree]()
        for i in 0 ... 10 {
            fillerTrees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, 10), "filler${i}.gs")))
        }
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSource, "target.gs"))
        fillerTrees.Add(baseTree)

        let compilation = Compilation(fillerTrees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let edits = []string{
            "        var total = x\n",
            "        var total = x\n        total = total + 1\n",
            "        var total = x\n        total = total + 1\n        let bad string = 42\n",
            "        var total = x\n        total = total + 1\n        total = total * 2\n        return total\n"
        }
        let head = "    func Edited(x int32) int32 {\n"
        let bodyStart = baseSource.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = baseSource.IndexOf("    }\n\n    func After", StringComparison.Ordinal)
        let prefixHeader = baseSource.Substring(0, bodyStart)
        let suffixTail = baseSource.Substring(bodyEnd)
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, true)

        var previous PrefixBindResult? = nil
        for edit in edits {
            let full = prefixHeader + edit + suffixTail
            let cut = prefixHeader.Length + edit.Length
            let tree = SyntaxTree.Parse(SourceText.From(full, "target.gs"))
            let fork = compilation.Fork(baseTree, tree)
            let fresh = fork.BindPrefix(tree, cut, options)
            let reused = if previous != nil {
                fork.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            Assert.Equal(DescribeResult(fresh), DescribeResult(reused))
            previous = reused
        }
    }

    /// Guard (#6426 review): a compilation with N top-level functions (not class methods) must also
    /// stay O(1) per steady-state BindPrefix(previous) check in both work counters and allocations.
    @Fact
    func TopLevelFunctions_SteadyStateReuse_ScalesSubLinearlyInWork() {
        let small = MeasureTopLevelFunctionScaling(400)
        let large = MeasureTopLevelFunctionScaling(4000)
        let allocRatio = float64(large.MedianAllocBytes) / float64(Math.Max(1L, small.MedianAllocBytes))
        let timeRatio = large.MedianMs / Math.Max(small.MedianMs, 1.0)
        output.WriteLine(
            "top-level function guard: N=400 alloc=${small.MedianAllocBytes} B (${small.MedianMs:F2} ms), " +
                "N=4000 alloc=${large.MedianAllocBytes} B (${large.MedianMs:F2} ms), " +
                "allocRatio=${allocRatio:F2}x, timeRatio=${timeRatio:F2}x"
        )
        Assert.Equal(403, small.Check2Reused)
        Assert.Equal(1, small.Check2Rebound)
        Assert.Equal(4003, large.Check2Reused)
        Assert.Equal(1, large.Check2Rebound)
        AssertWorkIndependentOfBodyCount(small, large, "10x top-level function")
    }

    private func MeasureTopLevelFunctionScaling(topLevelCount int32) ScalingMeasurement {
        let sb = StringBuilder()
        sb.Append("package Repro\n\n")
        for i in 0 ... topLevelCount {
            sb.Append("func Top${i}(x int32) int32 {\n    return x + ${i}\n}\n\n")
        }
        let fillerTree = SyntaxTree.Parse(SourceText.From(sb.ToString(), "top_fillers.gs"))
        let baseTree = SyntaxTree.Parse(SourceText.From(TargetSource, "workspace.gs"))
        let compilation = Compilation(fillerTree, baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let head = "    func TryGet(path string, @NotNullWhen(true) out project ProjectState?) bool {\n"
        let bodyStart = TargetSource.IndexOf(head, StringComparison.Ordinal) + head.Length
        let bodyEnd = TargetSource.IndexOf("    }\n\n    private func Normalize", StringComparison.Ordinal)
        let lines = TargetSource.Substring(bodyStart, bodyEnd - bodyStart).Split('\n')
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        var previous PrefixBindResult? = nil
        var written = ""
        var check = 0
        var check2Ms = 0.0
        var check2Reused = 0
        var check2Rebound = 0
        let steadyTimes = List[float64]()
        let steadyAllocs = List[int64]()
        let steadyWork = Dictionary[string, int64](StringComparer.Ordinal)
        for line in lines {
            if line == "" {
                continue
            }
            written = written + line + "\n"
            let prefixText = TargetSource.Substring(0, bodyStart) + written
            let full = prefixText + TargetSource.Substring(bodyStart + written.Length)
            let tree = SyntaxTree.Parse(SourceText.From(full, "workspace.gs"))
            var elapsedMs = 0.0
            var allocatedBytes = 0L
            var work IReadOnlyDictionary[string, int64] = Dictionary[string, int64]()
            var result PrefixBindResult
            if previous != nil {
                using let events = CompilerEventRecorder("issue6426-toplevel-guard")
                let measurements = events.Measurements
                let allocBefore = GC.GetAllocatedBytesForCurrentThread()
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(baseTree, tree)
                result = fork.BindPrefix(tree, prefixText.Length, options, previous, CancellationToken.None)
                elapsedMs = sw.Elapsed.TotalMilliseconds
                allocatedBytes = GC.GetAllocatedBytesForCurrentThread() - allocBefore
                work = events.Counters
                AssertDeltaReuseCounters(measurements, 1L, "top-level N=${topLevelCount} check ${check + 1}")
            } else {
                let sw = Stopwatch.StartNew()
                let fork = compilation.Fork(baseTree, tree)
                result = fork.BindPrefix(tree, prefixText.Length, options)
                elapsedMs = sw.Elapsed.TotalMilliseconds
            }
            check++
            if check == 2 {
                let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                check2Ms = elapsedMs
                check2Reused = report.ReusedBodyCount
                check2Rebound = report.ReboundBodyCount
            } else if check >= 3 {
                let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
                Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
                Assert.Equal(topLevelCount + 3, report.ReusedBodyCount)
                Assert.Equal(1, report.ReboundBodyCount)
                steadyTimes.Add(elapsedMs)
                steadyAllocs.Add(allocatedBytes)
                AddWork(steadyWork, work)
            }
            previous = result
        }
        steadyTimes.Sort()
        steadyAllocs.Sort()
        return ScalingMeasurement(
            check2Ms,
            check2Reused,
            check2Rebound,
            steadyTimes[steadyTimes.Count / 2],
            steadyAllocs[steadyAllocs.Count / 2],
            steadyWork
        )
    }

    /// Guard (#6426 review): after multiple reused cuts, SemanticModel queries inside an unchanged
    /// diagnostic-free sibling method still resolve types, symbols, and locals; and a partial-class part
    /// containing only `shared { init { ... } }` exposes locals declared before the cut in Scope.
    @Fact
    func SemanticModel_UnchangedSiblingBodyAndPartialSharedInit_MatchFreshBind() {
        let source = "package Repro\n\n" +
            "public class Target {\n" +
            "    func Sibling(n int32) int32 {\n" +
            "        let doubled = n * 2\n" +
            "        return doubled + 1\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        let c = b + 3\n" +
            "        return c\n" +
            "    }\n" +
            "}\n"
        let baseTree = SyntaxTree.Parse(SourceText.From(source, "target.gs"))
        let compilation = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let editedBody = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var previous PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(source, "target.gs"))
            let fork = compilation.Fork(baseTree, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if previous != nil {
                fork.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            previous = reused
            lastReused = reused
        }
        let reusedResult = lastReused!!
        let freshResult = lastFresh!!
        let reusedModel = reusedResult.Compilation.GetSemanticModel(reusedResult.SyntaxTree)
        let freshModel = freshResult.Compilation.GetSemanticModel(freshResult.SyntaxTree)
        let reusedSibling = reusedResult
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling")
        let freshSibling = freshResult
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling")
        let reusedLocalDecl = reusedSibling.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        let freshLocalDecl = freshSibling.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        Assert.Equal(
            freshModel.GetDeclaredSymbol(freshLocalDecl)?.Name,
            reusedModel.GetDeclaredSymbol(reusedLocalDecl)?.Name
        )
        Assert.NotNull(reusedModel.GetDeclaredSymbol(reusedLocalDecl))
        let reusedReturnExpr = reusedSibling.DescendantNodes().OfType[ReturnStatementSyntax]().First().Expression!!
        let freshReturnExpr = freshSibling.DescendantNodes().OfType[ReturnStatementSyntax]().First().Expression!!
        Assert.Equal(
            freshModel.GetTypeInfo(freshReturnExpr).Type?.Name,
            reusedModel.GetTypeInfo(reusedReturnExpr).Type?.Name
        )
        Assert.Equal("int32", reusedModel.GetTypeInfo(reusedReturnExpr).Type?.Name)

        // Partial-class part containing only `shared { init { ... } }`: Scope must include locals before cut.
        let part1 = SyntaxTree.Parse(
            SourceText.From(
                "package Repro\n\npartial class SharedHolder {\n    shared {\n        var Seed int32 = 0\n    }\n}\n",
                "holder.part1.gs"
            )
        )
        let part2Source = "package Repro\n\npartial class SharedHolder {\n    shared {\n        init {\n            let secret = 42\n            Seed = secret\n        }\n    }\n}\n"
        let part2 = SyntaxTree.Parse(SourceText.From(part2Source, "holder.part2.gs"))
        let partialComp = Compilation(part1, part2){IsLibrary = true}
        let cutAfterSecret = part2Source.IndexOf("let secret = 42", StringComparison.Ordinal) + "let secret = 42".Length
        let scopeResult = partialComp.BindPrefix(
            part2,
            cutAfterSecret,
            PrefixBindOptions(PrefixRemainder.KeepDeclarations, includeScope: true)
        )
        Assert.Contains(scopeResult.Scope, (sym Symbol) -> sym.Name == "secret")
    }

    /// Guard (#6426 review): incremental DocumentationValidator must match cold-pass symbol sets
    /// (secondary partial-class properties, abstract methods excluded), preserve GS0229-before-GS0228
    /// phase order, keep diagnostics across sequential A-then-B edits, and never drop uncached tree
    /// warnings across independent forks.
    @Fact
    func DocumentationValidator_IncrementalCache_PreservesParityOrderingSequentialAndForkCoverage() {
        let part1 = SyntaxTree.Parse(
            SourceText.From(
                "package DocP\n\n/// Doc for type.\npublic partial class Widget {\n    /// Doc for M1.\n    /// @param wrong Mismatch.\n    public func M1(a int32) int32 {\n        return a\n    }\n}\n\n/// Doc for interface.\npublic interface IAbsBase {\n    func AbsM() int32;\n}\n",
                "part1.gs"
            )
        )
        let part2Source = "package DocP\n\npublic partial class Widget {\n    public prop UndocProp int32 { get { return 1 } }\n    public func UndocMethod() int32 {\n        return 2\n    }\n}\n"
        let part2 = SyntaxTree.Parse(SourceText.From(part2Source, "part2.gs"))
        let baseComp = Compilation(part1, part2){IsLibrary = true, WarnOnMissingDocumentation = true}
        let _ = baseComp.GetDiagnostics()

        // 1. Edit secondary partial-class part2: GS0229 must precede GS0228, UndocProp must still get GS0228,
        // and abstract interface method AbsM (absent from program.Functions) must not gain a spurious diagnostic.
        let part2Edited = SyntaxTree.Parse(SourceText.From(part2Source.Replace("return 2", "return 3"), "part2.gs"))
        let forkPart2 = baseComp.Fork(part2, part2Edited)
        let freshPart2 = Compilation(part1, part2Edited){IsLibrary = true, WarnOnMissingDocumentation = true}
        let forkIds = forkPart2.GetDiagnostics().Select((d Diagnostic) -> "${d.Id}:${d.Message}").ToArray()
        let freshIds = freshPart2.GetDiagnostics().Select((d Diagnostic) -> "${d.Id}:${d.Message}").ToArray()
        Assert.Equal(freshIds, forkIds)
        Assert.Contains(
            forkIds,
            (s string) -> s.StartsWith("GS0228:", StringComparison.Ordinal) && s.Contains("UndocProp")
        )
        let gs0229Idx = Array.FindIndex(forkIds, (s string) -> s.StartsWith("GS0229:", StringComparison.Ordinal))
        let gs0228Idx = Array.FindIndex(forkIds, (s string) -> s.StartsWith("GS0228:", StringComparison.Ordinal))
        Assert.True(
            gs0229Idx >= 0 && gs0228Idx > gs0229Idx,
            "Expected GS0229 before GS0228, got: ${string.Join(", ", forkIds)}"
        )

        // 2. Sequential edits: edit A (with unknown doc tag GS0231), query diagnostics, then edit B;
        // A's GS0231 must not disappear.
        let fileASource = "package DocSeq\n\n/// Doc for FA.\n/// @bogusTag unknown.\nfunc FA() int32 {\n    return 1\n}\n"
        let fileBSource = "package DocSeq\n\nfunc FB() int32 {\n    return 2\n}\n"
        let treeA1 = SyntaxTree.Parse(SourceText.From(fileASource, "a.gs"))
        let treeB1 = SyntaxTree.Parse(SourceText.From(fileBSource, "b.gs"))
        let seq0 = Compilation(treeA1, treeB1){IsLibrary = true}
        let _ = seq0.GetDiagnostics()
        let treeA2 = SyntaxTree.Parse(SourceText.From(fileASource.Replace("return 1", "return 10"), "a.gs"))
        let seq1 = seq0.ReplaceSyntaxTree(treeA1, treeA2)
        Assert.Contains(seq1.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0231")
        let treeB2 = SyntaxTree.Parse(SourceText.From(fileBSource.Replace("return 2", "return 20"), "b.gs"))
        let seq2 = seq1.ReplaceSyntaxTree(treeB1, treeB2)
        Assert.Contains(seq2.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0231")

        // 3. Independent forks without prior base GetDiagnostics: forkA edits A (cold validation), then
        // independent forkB edits B — forkB must still report original A's GS0231.
        let unprimed = Compilation(treeA1, treeB1){IsLibrary = true}
        let forkA = unprimed.Fork(treeA1, treeA2)
        Assert.Contains(forkA.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0231")
        let forkB = unprimed.Fork(treeB1, treeB2)
        Assert.Contains(forkB.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0231")
    }

    /// Guard (#6426 review): fixed-phase GS0219 diagnostics refresh spans when an earlier method grows,
    /// and span-guided SyntaxTree.GetParent handles deep 20,000-level postfix chains without stack overflow.
    @Fact
    func FixedPhaseGS0219SpanRefresh_AndDeepPostfixGetParent_PreserveCorrectness() {
        // 1. Growing a method before a ref struct with GS0219 must report GS0219 at the shifted span & new SourceText.
        let baseSrc = "package RefP\n\nfunc Before() int32 {\n    return 1\n}\n\nref struct Holder(scoped Data readonly span[byte]) {\n}\n"
        let editedSrc = "package RefP\n\nfunc Before() int32 {\n    let a = 1\n    let b = a + 2\n    return b\n}\n\nref struct Holder(scoped Data readonly span[byte]) {\n}\n"
        let t1 = SyntaxTree.Parse(SourceText.From(baseSrc, "holder.gs"))
        let t2 = SyntaxTree.Parse(SourceText.From(editedSrc, "holder.gs"))
        let baseComp = Compilation(t1){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()
        let fork = baseComp.Fork(t1, t2)
        let fresh = Compilation(t2){IsLibrary = true}
        let forkDiags = fork.GetDiagnostics()
        let freshDiags = fresh.GetDiagnostics()
        Assert.Contains(freshDiags, (d Diagnostic) -> d.Id == "GS0219")
        Assert.Equal(freshDiags.Length, forkDiags.Length)
        for var i = 0; i < freshDiags.Length; i++ {
            Assert.Equal(freshDiags[i].Id, forkDiags[i].Id)
            Assert.Equal(freshDiags[i].Location.Span.Start, forkDiags[i].Location.Span.Start)
            Assert.Equal(freshDiags[i].Location.Span.Length, forkDiags[i].Location.Span.Length)
            Assert.Same(t2.Text, forkDiags[i].Location.Text)
        }

        // 2. Deep 20,000-level postfix `!!` chain: GetParent must stay iterative and never stack-overflow.
        let deepSb = StringBuilder(45000)
        deepSb.Append("package Deep\nfunc F(x string?) string -> x")
        for var i = 0; i < 20000; i++ {
            deepSb.Append("!!")
        }
        deepSb.Append("\n")
        let deepTree = SyntaxTree.Parse(SourceText.From(deepSb.ToString(), "deep.gs"))
        let innermost = deepTree.Root.DescendantNodes().OfType[NameExpressionSyntax]().First()
        let parent = deepTree.GetParent(innermost)
        Assert.NotNull(parent)

        // 3. Non-body managed-reference diagnostic (`shared { var Value managed[int32] }`) must refresh its
        // shifted span and SourceText when an earlier method grows.
        let mgBase = "package MgP\n\nfunc Before() int32 {\n    return 1\n}\n\nclass Bad {\n    shared {\n        var Value managed[int32]\n    }\n}\n"
        let mgEdit = "package MgP\n\nfunc Before() int32 {\n    let a = 1\n    let b = a + 2\n    return b\n}\n\nclass Bad {\n    shared {\n        var Value managed[int32]\n    }\n}\n"
        let mgT1 = SyntaxTree.Parse(SourceText.From(mgBase, "mg.gs"))
        let mgT2 = SyntaxTree.Parse(SourceText.From(mgEdit, "mg.gs"))
        let mgComp = Compilation(mgT1){IsLibrary = true}
        let _ = mgComp.GetDiagnostics()
        let mgFork = mgComp.Fork(mgT1, mgT2)
        let mgFresh = Compilation(mgT2){IsLibrary = true}
        let mgForkDiags = mgFork.GetDiagnostics()
        let mgFreshDiags = mgFresh.GetDiagnostics()
        Assert.NotEmpty(mgFreshDiags)
        Assert.Equal(mgFreshDiags.Length, mgForkDiags.Length)
        for var i = 0; i < mgFreshDiags.Length; i++ {
            Assert.Equal(mgFreshDiags[i].Id, mgForkDiags[i].Id)
            Assert.Equal(mgFreshDiags[i].Location.Span.Start, mgForkDiags[i].Location.Span.Start)
            Assert.Equal(mgFreshDiags[i].Location.Span.Length, mgForkDiags[i].Location.Span.Length)
            Assert.Same(mgT2.Text, mgForkDiags[i].Location.Text)
        }
    }

    /// Guard (#6426 review round 2): changing `Touch`'s call-effect summary across prefix cuts
    /// (both adding `N = nil` and removing it) invalidates `Use`'s narrowing of `N` and matches a
    /// fresh BindPrefix byte-for-byte, while subsequent edits that keep summaries unchanged reuse `Use`.
    @Fact
    func CallEffectChangeInPrefixCut_InvalidatesCallerNarrowing_AndMatchesFreshBind() {
        let prefix = "package EffectP\n\n" +
            "class Box {\n" +
            "    var Item string? = nil\n" +
            "}\n\n" +
            "func Touch(b Box) {\n"
        let middle = "}\n\n" +
            "func Use(ref s string?, b Box) int32 {\n" +
            "    if s != nil {\n" +
            "        Touch(b)\n" +
            "        return s.Length\n" +
            "    }\n" +
            "    return 0\n" +
            "}\n\n" +
            "func Other(v int32) int32 {\n"
        let tail = "}\n"
        let baseSrc = prefix + "    let x = 1\n" + middle + "    let a = v + 1\n    return a\n" + tail
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSrc, "effects.gs"))
        let compilation = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Check 1: `Touch` writes no `string?` storage (`{ let x = 1 }`) -> `ref s` stays narrowed in `Use`.
        let src1 = prefix + "    let x = 1\n" + middle + "    let a = v + 1\n" + tail
        let cut1 = src1.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tree1 = SyntaxTree.Parse(SourceText.From(src1, "effects.gs"))
        let fork1 = compilation.Fork(baseTree, tree1)
        let r1 = fork1.BindPrefix(tree1, cut1, options)
        let fresh1 = fork1.BindPrefix(tree1, cut1, options)
        Assert.Equal(DescribeResult(fresh1), DescribeResult(r1))
        Assert.DoesNotContain(
            r1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 2: `Touch` gains `b.Item = nil` (changing its call-effect summary) while `Use` is unchanged ->
        // `Use` MUST rebind and report the exact same nullability error on `s.Length` as a fresh BindPrefix.
        let src2 = prefix + "    let x = 1\n    b.Item = nil\n" + middle + "    let a = v + 1\n" + tail
        let cut2 = src2.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tree2 = SyntaxTree.Parse(SourceText.From(src2, "effects.gs"))
        let fork2 = compilation.Fork(baseTree, tree2)
        let r2 = fork2.BindPrefix(tree2, cut2, options, r1, CancellationToken.None)
        let fresh2 = fork2.BindPrefix(tree2, cut2, options)
        Assert.Equal(DescribeResult(fresh2), DescribeResult(r2))
        Assert.Contains(
            r2.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 3: cut advances inside `Other` while `Touch` keeps the same summary -> both `Touch` and
        // `Use` are reused (`Use`'s `s.Length` diagnostic relocates cleanly onto the new SourceText, #6442).
        let src3 = prefix + "    let x = 1\n    b.Item = nil\n" + middle + "    let a = v + 1\n    return a\n" + tail
        let cut3 = src3.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let tree3 = SyntaxTree.Parse(SourceText.From(src3, "effects.gs"))
        let fork3 = compilation.Fork(baseTree, tree3)
        let r3 = fork3.BindPrefix(tree3, cut3, options, r2, CancellationToken.None)
        let fresh3 = fork3.BindPrefix(tree3, cut3, options)
        Assert.Equal(DescribeResult(fresh3), DescribeResult(r3))
        let rep3 = Assert.IsType[IncrementalReuseReport](r3.Compilation.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, rep3.Kind)
        Assert.Equal(1, rep3.ReboundBodyCount)

        // Check 4: `Touch` removes `b.Item = nil` -> summary shrinks back to empty -> `Use` MUST rebind and clear error.
        let src4 = prefix + "    let x = 1\n" + middle + "    let a = v + 1\n    return a\n" + tail
        let cut4 = src4.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let tree4 = SyntaxTree.Parse(SourceText.From(src4, "effects.gs"))
        let fork4 = compilation.Fork(baseTree, tree4)
        let r4 = fork4.BindPrefix(tree4, cut4, options, r3, CancellationToken.None)
        let fresh4 = fork4.BindPrefix(tree4, cut4, options)
        Assert.Equal(DescribeResult(fresh4), DescribeResult(r4))
        Assert.DoesNotContain(
            r4.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 5: now that `Use` has no diagnostic and `Touch`'s summary is unchanged, editing `Other` reuses both.
        let src5 = prefix + "    let x = 1\n" + middle + "    let a = v + 2\n    return a\n" + tail
        let cut5 = src5.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let tree5 = SyntaxTree.Parse(SourceText.From(src5, "effects.gs"))
        let fork5 = compilation.Fork(baseTree, tree5)
        let r5 = fork5.BindPrefix(tree5, cut5, options, r4, CancellationToken.None)
        let fresh5 = fork5.BindPrefix(tree5, cut5, options)
        Assert.Equal(DescribeResult(fresh5), DescribeResult(r5))
        let rep5 = Assert.IsType[IncrementalReuseReport](r5.Compilation.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, rep5.Kind)
        Assert.Equal(1, rep5.ReboundBodyCount)
    }

    /// Guard (#6426 review round 2): concurrent SemanticModel queries (including GetMemberGroup on
    /// succeeded and failed calls with RecordMemberGroups = true) on reused sibling bodies are race-free
    /// and match fresh binds; and `shared { init { ... } }` in an edited file retains valid SemanticModel
    /// anchors after prefix cuts advance in an ordinary method.
    @Fact
    func ConcurrentSemanticModelAndMemberGroup_AndEditedFileSharedInit_MatchFreshBind() {
        let src = "package ConcP\n\n" +
            "public class Target {\n" +
            "    func Over(a int32) int32 -> a\n" +
            "    func Over(a string) int32 -> a.Length\n\n" +
            "    func Sibling1(n int32) int32 {\n" +
            "        let v = Over(n)\n" +
            "        return v + 1\n" +
            "    }\n\n" +
            "    func Sibling2(s string) int32 {\n" +
            "        let w = Over(s)\n" +
            "        return w + 2\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        return b\n" +
            "    }\n" +
            "}\n"
        let baseTree = SyntaxTree.Parse(SourceText.From(src, "conc.gs"))
        let compilation = Compilation(baseTree){
            IsLibrary = true,
            IncrementalBodyReuse = true,
            RecordMemberGroups = true
        }
        let _ = compilation.GetDiagnostics()

        let editedBody = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var prev PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(src, "conc.gs"))
            let fork = compilation.Fork(baseTree, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if prev != nil {
                fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            prev = reused
            lastReused = reused
        }
        let reusedModel = lastReused!!.Compilation.GetSemanticModel(lastReused!!.SyntaxTree)
        let freshModel = lastFresh!!.Compilation.GetSemanticModel(lastFresh!!.SyntaxTree)
        let reusedSib1 = lastReused!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling1")
        let reusedSib2 = lastReused!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling2")
        let freshSib1 = lastFresh!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling1")

        let sib1Call = reusedSib1.DescendantNodes().OfType[CallExpressionSyntax]().First()
        let sib2Call = reusedSib2.DescendantNodes().OfType[CallExpressionSyntax]().First()
        let freshSib1Call = freshSib1.DescendantNodes().OfType[CallExpressionSyntax]().First()
        let sib1Decl = reusedSib1.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        let sib2Decl = reusedSib2.DescendantNodes().OfType[VariableDeclarationSyntax]().First()

        let expectedGroupCount = freshModel.GetMemberGroup(freshSib1Call).Length
        Assert.Equal(2, expectedGroupCount)

        // Hammer concurrent readers while on-demand sibling indexing runs on both Sibling1 and Sibling2.
        let tasks = List[Task]()
        for var t = 0; t < 8; t++ {
            let worker = t
            tasks.Add(
                Task.Run(
                    () -> {
                        for var iter = 0; iter < 15; iter++ {
                            if (worker + iter) % 2 == 0 {
                                Assert.Equal(2, reusedModel.GetMemberGroup(sib1Call).Length)
                                Assert.Equal("int32", reusedModel.GetTypeInfo(sib1Call).Type?.Name)
                                Assert.Equal("v", reusedModel.GetDeclaredSymbol(sib1Decl)?.Name)
                                Assert.Contains(
                                    reusedModel.LookupSymbols(sib1Decl.Span.End),
                                    (s Symbol) -> s.Name == "v"
                                )
                            } else {
                                Assert.Equal(2, reusedModel.GetMemberGroup(sib2Call).Length)
                                Assert.Equal("int32", reusedModel.GetTypeInfo(sib2Call).Type?.Name)
                                Assert.Equal("w", reusedModel.GetDeclaredSymbol(sib2Decl)?.Name)
                                Assert.Contains(
                                    reusedModel.LookupSymbols(sib2Decl.Span.End),
                                    (s Symbol) -> s.Name == "w"
                                )
                            }
                        }
                    }
                )
            )
        }
        Task.WaitAll(tasks.ToArray())

        // 2. Edited file containing `shared { init { ... } }`: advancing cuts in an ordinary method must keep
        // SemanticModel locals and types inside `shared { init }` anchored to the current tree.
        let initSrc = "package InitP\n\n" +
            "public class Holder {\n" +
            "    shared {\n" +
            "        var Value int32 = 0\n" +
            "        init {\n" +
            "            let seed = 42\n" +
            "            Value = seed\n" +
            "        }\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        return b\n" +
            "    }\n" +
            "}\n"
        let initBase = SyntaxTree.Parse(SourceText.From(initSrc, "init.gs"))
        let initComp = Compilation(initBase){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = initComp.GetDiagnostics()
        let initCut1 = initSrc.IndexOf("let a = x + 1", StringComparison.Ordinal) + "let a = x + 1".Length
        let initCut2 = initSrc.IndexOf("let b = a + 2", StringComparison.Ordinal) + "let b = a + 2".Length
        let initT1 = SyntaxTree.Parse(SourceText.From(initSrc, "init.gs"))
        let initR1 = initComp.Fork(initBase, initT1).BindPrefix(initT1, initCut1, options)
        let initT2 = SyntaxTree.Parse(SourceText.From(initSrc, "init.gs"))
        let initR2 = initComp
            .Fork(initBase, initT2)
            .BindPrefix(initT2, initCut2, options, initR1, CancellationToken.None)
        let initModel = initR2.Compilation.GetSemanticModel(initR2.SyntaxTree)
        let seedDecl = initR2
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .First((v VariableDeclarationSyntax) -> v.Identifier.ValueText == "seed")
        Assert.Equal("seed", initModel.GetDeclaredSymbol(seedDecl)?.Name)
        Assert.Equal("int32", initModel.GetTypeInfo(seedDecl.Initializer!!).Type?.Name)
    }

    /// Guard (#6426 review round 2): `IsDeferringUserGenericConstraintChecks` stops at the same
    /// `CreateBodyPassBoundaryScope` boundary as `SetDeferUserGenericConstraintChecks`.
    @Fact
    func BoundScopePassBoundary_DeferUserGenericConstraintChecks_RoundTripsLocally() {
        let root = BoundScope(parent: nil)
        let sharedDecl = BoundScope(root)
        let boundary = sharedDecl.CreateBodyPassBoundaryScope()
        Assert.False(root.IsDeferringUserGenericConstraintChecks())
        Assert.False(boundary.IsDeferringUserGenericConstraintChecks())
        boundary.SetDeferUserGenericConstraintChecks(true)
        Assert.True(boundary.IsDeferringUserGenericConstraintChecks())
        Assert.False(sharedDecl.IsDeferringUserGenericConstraintChecks())
        Assert.False(root.IsDeferringUserGenericConstraintChecks())
        boundary.SetDeferUserGenericConstraintChecks(false)
        Assert.False(boundary.IsDeferringUserGenericConstraintChecks())
    }

    /// Guard (#6426 review round 3, findings 1 & 2):
    /// 1) When a delta expands callers invalidated by a call-effect change and then falls back due to
    ///    synthesis in the dirty body, the full-program fallback preserves those invalidated callers.
    /// 2) When an unrelated synthesis edit forces a full-program pass that reuses `Use` from `baseProgram`,
    ///    the resulting DeltaSnapshot carries forward `Use`'s dependency on `Touch` so a subsequent delta
    ///    editing `Touch` still invalidates `Use`.
    @Fact
    func DeltaFallbackAfterSynthesis_PreservesCallEffectInvalidations_AndCarryForwardAfterFullPass() {
        let useSrc = "package SynthEff\n\n" +
            "class Box {\n" +
            "    var Item string? = nil\n" +
            "}\n\n" +
            "func Use(ref s string?, b Box) int32 {\n" +
            "    if s != nil {\n" +
            "        Touch(b)\n" +
            "        return s.Length\n" +
            "    }\n" +
            "    return 0\n" +
            "}\n"
        let touchPrefix = "package SynthEff\n\nfunc Touch(b Box) {\n"
        let touchMid = "}\n\nfunc Synth() int32 {\n"
        let touchTail = "}\n\nfunc Other(v int32) int32 {\n    let a = v + 1\n    return a\n}\n"

        let useTree = SyntaxTree.Parse(SourceText.From(useSrc, "use.gs"))
        let baseTouchSrc = touchPrefix + "    let x = 1\n" + touchMid + "    return 1\n" + touchTail
        let baseTouchTree = SyntaxTree.Parse(SourceText.From(baseTouchSrc, "touch.gs"))
        let compilation = Compilation(useTree, baseTouchTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Check 1: baseline prefix bind (Touch writes nothing -> Use has no Length error).
        let t1 = SyntaxTree.Parse(SourceText.From(baseTouchSrc, "touch.gs"))
        let cut1 = baseTouchSrc.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let r1 = compilation.Fork(baseTouchTree, t1).BindPrefix(t1, cut1, options)
        Assert.DoesNotContain(
            r1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Sub-test A (Finding 1): Touch adds BOTH `b.Item = nil` AND an anonymous object (synthesis rejects delta).
        let srcSynthAndWrite = touchPrefix +
            "    let o = object { let A = 1 }\n    b.Item = nil\n" +
            touchMid +
            "    return 1\n" +
            touchTail
        let cutA = srcSynthAndWrite.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tA = SyntaxTree.Parse(SourceText.From(srcSynthAndWrite, "touch.gs"))
        let forkA = compilation.Fork(baseTouchTree, tA)
        let rA = forkA.BindPrefix(tA, cutA, options, r1, CancellationToken.None)
        let freshA = forkA.BindPrefix(tA, cutA, options)
        Assert.Equal(DescribeResult(freshA), DescribeResult(rA))
        Assert.Contains(
            rA.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Sub-test B (Finding 2): unrelated `Synth` gains an anonymous object -> forces full pass reusing `Use`
        // and `Touch`, then a subsequent delta edits `Touch` to add `b.Item = nil` -> `Use` MUST still invalidate.
        let srcUnrelatedSynth = touchPrefix +
            "    let x = 1\n" +
            touchMid +
            "    let o = object { let Z = 1 }\n    return o.Z\n" +
            touchTail
        let cutB1 = srcUnrelatedSynth.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tB1 = SyntaxTree.Parse(SourceText.From(srcUnrelatedSynth, "touch.gs"))
        let forkB1 = compilation.Fork(baseTouchTree, tB1)
        let rB1 = forkB1.BindPrefix(tB1, cutB1, options, r1, CancellationToken.None)
        Assert.DoesNotContain(
            rB1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        let srcTouchWriteAfterFull = touchPrefix +
            "    let x = 1\n    b.Item = nil\n" +
            touchMid +
            "    let o = object { let Z = 1 }\n    return o.Z\n" +
            touchTail
        let cutB2 = srcTouchWriteAfterFull.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tB2 = SyntaxTree.Parse(SourceText.From(srcTouchWriteAfterFull, "touch.gs"))
        let forkB2 = compilation.Fork(baseTouchTree, tB2)
        let rB2 = forkB2.BindPrefix(tB2, cutB2, options, rB1, CancellationToken.None)
        let freshB2 = forkB2.BindPrefix(tB2, cutB2, options)
        Assert.Equal(DescribeResult(freshB2), DescribeResult(rB2))
        Assert.Contains(
            rB2.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )
    }

    /// Guard (#6426 review round 3, findings 3 & 5):
    /// 3) Writing a local named after a callable field (`Clear`) invalidates callers via `CompilationWritesFieldName`.
    /// 5) Removing a definite non-null return proof (`F[T class?](v T) T`) invalidates callers via `FunctionReturnsDefinitelyNonNull`.
    @Fact
    func CallableFieldWriteAndNonNullReturnProof_InvalidateCallersOnDelta() {
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Sub-test A (Finding 3): `Other` assigns local `Clear = 2` -> `H.Touch` effects change -> `Run` reports GS0158.
        let cfPrefix = "package CfP\n\n" +
            "class C {\n    var Value int32 = 1\n}\n\n" +
            "class H {\n    var Clear () -> void = func() { }\n    func Touch() {\n        Clear()\n    }\n}\n\n" +
            "func Run(ref a C?, h H) int32 {\n    if a == nil {\n        return 0\n    }\n    h.Touch()\n    return a.Value\n}\n\n" +
            "func Other() int32 {\n"
        let cfBase = cfPrefix + "    var x = 1\n    x = 2\n    return x\n}\n"
        let cfBaseTree = SyntaxTree.Parse(SourceText.From(cfBase, "cf.gs"))
        let cfComp = Compilation(cfBaseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = cfComp.GetDiagnostics()

        let cfT1 = SyntaxTree.Parse(SourceText.From(cfBase, "cf.gs"))
        let cfCut1 = cfBase.IndexOf("return x", StringComparison.Ordinal) + "return x".Length
        let cfR1 = cfComp.Fork(cfBaseTree, cfT1).BindPrefix(cfT1, cfCut1, options)
        Assert.DoesNotContain(cfR1.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0158")

        let cfSrc2 = cfPrefix + "    var Clear = 1\n    Clear = 2\n    return Clear\n}\n"
        let cfCut2 = cfSrc2.IndexOf("return Clear", StringComparison.Ordinal) + "return Clear".Length
        let cfT2 = SyntaxTree.Parse(SourceText.From(cfSrc2, "cf.gs"))
        let cfFork2 = cfComp.Fork(cfBaseTree, cfT2)
        let cfR2 = cfFork2.BindPrefix(cfT2, cfCut2, options, cfR1, CancellationToken.None)
        let cfFresh2 = cfFork2.BindPrefix(cfT2, cfCut2, options)
        Assert.Equal(DescribeResult(cfFresh2), DescribeResult(cfR2))
        Assert.Contains(cfR2.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0158")

        // Sub-test B (Finding 5): `F[T class?](v T) T` changes `return 1` -> `return v`, invalidating `Caller`.
        let nnCallerSrc = "package NnP\n\nfunc Caller[T class?](v T) object {\n    let x = F[T](v)\n    return x\n}\n"
        let nnBaseSrc = "package NnP\n\nfunc F[T class?](v T) T {\n    return 1\n}\n"
        let nnCallerTree = SyntaxTree.Parse(SourceText.From(nnCallerSrc, "caller.gs"))
        let nnBaseTree = SyntaxTree.Parse(SourceText.From(nnBaseSrc, "callee.gs"))
        let nnComp = Compilation(nnCallerTree, nnBaseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = nnComp.GetDiagnostics()

        let nnT1 = SyntaxTree.Parse(SourceText.From(nnBaseSrc, "callee.gs"))
        let nnCut1 = nnBaseSrc.IndexOf("return 1", StringComparison.Ordinal) + "return 1".Length
        let nnR1 = nnComp.Fork(nnBaseTree, nnT1).BindPrefix(nnT1, nnCut1, options)
        Assert.DoesNotContain(
            nnR1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Location.FileName == "caller.gs"
        )

        let nnSrc2 = "package NnP\n\nfunc F[T class?](v T) T {\n    return v\n}\n"
        let nnCut2 = nnSrc2.IndexOf("return v", StringComparison.Ordinal) + "return v".Length
        let nnT2 = SyntaxTree.Parse(SourceText.From(nnSrc2, "callee.gs"))
        let nnFork2 = nnComp.Fork(nnBaseTree, nnT2)
        let nnR2 = nnFork2.BindPrefix(nnT2, nnCut2, options, nnR1, CancellationToken.None)
        let nnFresh2 = nnFork2.BindPrefix(nnT2, nnCut2, options)
        Assert.Equal(DescribeResult(nnFresh2), DescribeResult(nnR2))
        Assert.Contains(nnR2.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Location.FileName == "caller.gs")
    }

    /// Guard (#6426 review round 3, finding 4): mutating `PreprocessorSymbols` or `AssemblyName` on a
    /// body-only `ReplaceSyntaxTree` successor before its first query clears `reusedBaseProgram` and
    /// delta flags so the successor binds cleanly from scratch.
    @Fact
    func ReplaceSyntaxTree_MutatingPreprocessorSymbolsBeforeFirstQuery_ClearsIncrementalDeltaState() {
        let src1 = "package PpP\n\nfunc Guarded() {\n    @If(@defined(\"ENABLE_ERR\")) {\n        MissingSymbol()\n    }\n}\n\nfunc MainVal() int32 {\n    return 1\n}\n"
        let src2 = "package PpP\n\nfunc Guarded() {\n    @If(@defined(\"ENABLE_ERR\")) {\n        MissingSymbol()\n    }\n}\n\nfunc MainVal() int32 {\n    return 2\n}\n"
        let t1 = SyntaxTree.Parse(SourceText.From(src1, "pp.gs"))
        let t2 = SyntaxTree.Parse(SourceText.From(src2, "pp.gs"))
        let baseComp = Compilation(t1){IsLibrary = true, IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let successor = baseComp.ReplaceSyntaxTree(t1, t2)
        successor.PreprocessorSymbols = ImmutableHashSet.Create[string](StringComparer.Ordinal, "ENABLE_ERR")
        let fresh = Compilation(t2){
            IsLibrary = true,
            PreprocessorSymbols = ImmutableHashSet.Create[string](StringComparer.Ordinal, "ENABLE_ERR")
        }
        let succDiags = successor.GetDiagnostics()
        let freshDiags = fresh.GetDiagnostics()
        Assert.Contains(freshDiags, (d Diagnostic) -> d.Id == "GS0130")
        Assert.Equal(
            freshDiags.Select((d Diagnostic) -> "${d.Id}:${d.Location.Span.Start}").ToArray(),
            succDiags.Select((d Diagnostic) -> "${d.Id}:${d.Location.Span.Start}").ToArray()
        )
    }

    /// Guard (#6426 review round 3, finding 6): on-demand SemanticModel rebinding of a reused sibling body
    /// seeds the bound program's synthesized anonymous-type cache so distinct anonymous shapes in multiple
    /// unchanged siblings keep their exact `<>AnonymousTypeN` identities.
    @Fact
    func SemanticModel_OnDemandSiblingRebind_PreservesAnonymousTypeIdentities() {
        let src = "package AnonSib\n\n" +
            "public class Target {\n" +
            "    func Sibling1() int32 {\n" +
            "        let a = object { let X = 1 }\n" +
            "        return a.X\n" +
            "    }\n\n" +
            "    func Sibling2() int32 {\n" +
            "        let b = object { let Y = \"hi\" }\n" +
            "        return b.Y.Length\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let p = x + 1\n" +
            "        let q = p + 2\n" +
            "        return q\n" +
            "    }\n" +
            "}\n"
        let baseTree = SyntaxTree.Parse(SourceText.From(src, "anonsib.gs"))
        let compilation = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let editedBody = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var prev PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(src, "anonsib.gs"))
            let fork = compilation.Fork(baseTree, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if prev != nil {
                fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            prev = reused
            lastReused = reused
        }
        let reusedModel = lastReused!!.Compilation.GetSemanticModel(lastReused!!.SyntaxTree)
        let freshModel = lastFresh!!.Compilation.GetSemanticModel(lastFresh!!.SyntaxTree)

        let reusedSib2Anon = lastReused!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling2")
            .DescendantNodes()
            .OfType[AnonymousClassExpressionSyntax]()
            .First()
        let freshSib2Anon = lastFresh!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling2")
            .DescendantNodes()
            .OfType[AnonymousClassExpressionSyntax]()
            .First()

        let reusedType = reusedModel.GetTypeInfo(reusedSib2Anon).Type
        let freshType = freshModel.GetTypeInfo(freshSib2Anon).Type
        Assert.NotNull(reusedType)
        Assert.NotNull(freshType)
        Assert.Equal(freshType!!.Name, reusedType!!.Name)
        Assert.Equal("<>AnonymousType1", reusedType!!.Name)
    }

    /// Guard (#6426 review round 4, findings 1 & 2):
    /// 1) Early delta bailout (e.g. existing GS0219 elsewhere) disables body reuse when cross-body
    ///    call-effect dependencies exist so callers never retain obsolete narrowing.
    /// 2) Adding a call from `Touch` to a pure `Leaf` (summary stays equivalent) still retains the
    ///    `Leaf -> Touch` edge so a subsequent write in `Leaf` invalidates `Use`.
    @Fact
    func EarlyDeltaBailoutAndPureTransitiveCalleeEdge_InvalidateCallersCorrectly() {
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Sub-test A (Finding 1): existing GS0219 in another file forces early delta exit before
        // dependency expansion; editing `Touch` to write `b.Item = nil` must still invalidate `Use`.
        let refErrSrc = "package EarlyP\n\nref struct BadRef(scoped Data readonly span[byte]) {\n}\n"
        let useSrc = "package EarlyP\n\nclass Box {\n    var Item string? = nil\n}\n\n" +
            "func Use(ref s string?, b Box) int32 {\n    if s != nil {\n        Touch(b)\n        return s.Length\n    }\n    return 0\n}\n"
        let touchPrefix = "package EarlyP\n\nfunc Touch(b Box) {\n"
        let touchTail = "}\n\nfunc Other(v int32) int32 {\n    let a = v + 1\n    return a\n}\n"
        let refErrTree = SyntaxTree.Parse(SourceText.From(refErrSrc, "badref.gs"))
        let useTree = SyntaxTree.Parse(SourceText.From(useSrc, "use.gs"))
        let baseTouchSrc = touchPrefix + "    let x = 1\n" + touchTail
        let baseTouchTree = SyntaxTree.Parse(SourceText.From(baseTouchSrc, "touch.gs"))
        let compA = Compilation(refErrTree, useTree, baseTouchTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compA.GetDiagnostics()

        let tA1 = SyntaxTree.Parse(SourceText.From(baseTouchSrc, "touch.gs"))
        let cutA1 = baseTouchSrc.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let rA1 = compA.Fork(baseTouchTree, tA1).BindPrefix(tA1, cutA1, options)
        Assert.Contains(rA1.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0219")
        Assert.DoesNotContain(
            rA1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        let srcA2 = touchPrefix + "    let x = 1\n    b.Item = nil\n" + touchTail
        let cutA2 = srcA2.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tA2 = SyntaxTree.Parse(SourceText.From(srcA2, "touch.gs"))
        let forkA2 = compA.Fork(baseTouchTree, tA2)
        let rA2 = forkA2.BindPrefix(tA2, cutA2, options, rA1, CancellationToken.None)
        let freshA2 = forkA2.BindPrefix(tA2, cutA2, options)
        Assert.Equal(DescribeResult(freshA2), DescribeResult(rA2))
        Assert.Contains(
            rA2.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Sub-test B (Finding 2): Check 2 edits `Touch` to call pure `Leaf` (summary stays empty),
        // then Check 3 edits `Leaf` to write `b.Item = nil` -> `Use` MUST invalidate via `Leaf -> Touch -> Use`.
        let chainUseSrc = "package ChainP\n\nclass Box {\n    var Item string? = nil\n}\n\n" +
            "func Use(ref s string?, b Box) int32 {\n    if s != nil {\n        Touch(b)\n        return s.Length\n    }\n    return 0\n}\n"
        let chainPrefix = "package ChainP\n\nfunc Touch(b Box) {\n"
        let chainMid = "}\n\nfunc Leaf(b Box) {\n"
        let chainTail = "}\n\nfunc Other(v int32) int32 {\n    let a = v + 1\n    return a\n}\n"
        let chainUseTree = SyntaxTree.Parse(SourceText.From(chainUseSrc, "chain_use.gs"))
        let chainBaseSrc = chainPrefix + "    let x = 1\n" + chainMid + "    let y = 1\n" + chainTail
        let chainBaseTree = SyntaxTree.Parse(SourceText.From(chainBaseSrc, "chain_edit.gs"))
        let compB = Compilation(chainUseTree, chainBaseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compB.GetDiagnostics()

        let tB1 = SyntaxTree.Parse(SourceText.From(chainBaseSrc, "chain_edit.gs"))
        let cutB1 = chainBaseSrc.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let rB1 = compB.Fork(chainBaseTree, tB1).BindPrefix(tB1, cutB1, options)
        Assert.DoesNotContain(
            rB1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 2: `Touch` starts calling pure `Leaf(b)` — summary unchanged, `Leaf -> Touch` edge recorded.
        let srcB2 = chainPrefix + "    Leaf(b)\n" + chainMid + "    let y = 1\n" + chainTail
        let cutB2 = srcB2.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tB2 = SyntaxTree.Parse(SourceText.From(srcB2, "chain_edit.gs"))
        let forkB2 = compB.Fork(chainBaseTree, tB2)
        let rB2 = forkB2.BindPrefix(tB2, cutB2, options, rB1, CancellationToken.None)
        Assert.DoesNotContain(
            rB2.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 3: `Leaf` adds `b.Item = nil` -> `Use` MUST invalidate and report Length error.
        let srcB3 = chainPrefix + "    Leaf(b)\n" + chainMid + "    b.Item = nil\n" + chainTail
        let cutB3 = srcB3.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tB3 = SyntaxTree.Parse(SourceText.From(srcB3, "chain_edit.gs"))
        let forkB3 = compB.Fork(chainBaseTree, tB3)
        let rB3 = forkB3.BindPrefix(tB3, cutB3, options, rB2, CancellationToken.None)
        let freshB3 = forkB3.BindPrefix(tB3, cutB3, options)
        Assert.Equal(DescribeResult(freshB3), DescribeResult(rB3))
        Assert.Contains(
            rB3.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )
    }

    /// Guard (#6426 review round 4, findings 3, 4 & 5):
    /// 3) Call-effect queries inside `shared { init { ... } }` record their consumer so editing a pure
    ///    callee to write nullable storage invalidates the static initializer.
    /// 4) Member-level forks run `DocumentationValidator.ValidateActive` so newly added public class
    ///    methods receive `GS0228` / `GS0229` diagnostics.
    /// 5) On-demand `BindStaticInitializersForSemanticModel` seeds `BodyPassAnonymousTypeCache` so
    ///    anonymous shapes inside `shared { init }` keep exact `<>AnonymousTypeN` identities.
    @Fact
    func StaticInitCallEffectsAndAnonIdentity_AndMemberLevelForkDocs_MatchFreshBind() {
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Sub-test A (Finding 3): `shared { init }` narrows a ref parameter across `Touch(b)` in another file.
        let initFileSrc = "package SiEff\n\nclass Box {\n    var Item string? = nil\n}\n\n" +
            "class InitHost {\n    shared {\n        var Val int32 = 0\n" +
            "        init {\n            let b = Box()\n            let fn = func(ref s string?) int32 {\n                if s != nil {\n                    Touch(b)\n                    return s.Length\n                }\n                return 0\n            }\n            var v string? = \"ok\"\n            Val = fn(ref v)\n        }\n    }\n}\n"
        let touchPrefix = "package SiEff\n\nfunc Touch(b Box) {\n"
        let touchTail = "}\n\nfunc Other(v int32) int32 {\n    let a = v + 1\n    return a\n}\n"
        let initTree = SyntaxTree.Parse(SourceText.From(initFileSrc, "init_host.gs"))
        let touchBaseSrc = touchPrefix + "    let x = 1\n" + touchTail
        let touchBaseTree = SyntaxTree.Parse(SourceText.From(touchBaseSrc, "si_touch.gs"))
        let compA = Compilation(initTree, touchBaseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compA.GetDiagnostics()

        let tA1 = SyntaxTree.Parse(SourceText.From(touchBaseSrc, "si_touch.gs"))
        let cutA1 = touchBaseSrc.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let rA1 = compA.Fork(touchBaseTree, tA1).BindPrefix(tA1, cutA1, options)
        Assert.DoesNotContain(
            rA1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        let srcA2 = touchPrefix + "    b.Item = nil\n" + touchTail
        let cutA2 = srcA2.IndexOf("let a = v + 1", StringComparison.Ordinal) + "let a = v + 1".Length
        let tA2 = SyntaxTree.Parse(SourceText.From(srcA2, "si_touch.gs"))
        let forkA2 = compA.Fork(touchBaseTree, tA2)
        let rA2 = forkA2.BindPrefix(tA2, cutA2, options, rA1, CancellationToken.None)
        let freshA2 = forkA2.BindPrefix(tA2, cutA2, options)
        Assert.Equal(DescribeResult(freshA2), DescribeResult(rA2))
        Assert.Contains(
            rA2.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Sub-test B (Finding 4): member-level fork adding new public class methods must report GS0228 / GS0229.
        let docSrc1 = "package DocFork\n\n/// Host docs.\npublic class DocHost {\n    /// Existing docs.\n    public func Existing() int32 {\n        return 1\n    }\n}\n"
        let docSrc2 = "package DocFork\n\n/// Host docs.\npublic class DocHost {\n    /// Existing docs.\n    public func Existing() int32 {\n        return 1\n    }\n\n    public func AddedUndoc() int32 {\n        return 2\n    }\n\n    /// Added bad param.\n    /// @param bogus Wrong.\n    public func AddedBadParam(x int32) int32 {\n        return x\n    }\n}\n"
        let docT1 = SyntaxTree.Parse(SourceText.From(docSrc1, "doc_host.gs"))
        let docT2 = SyntaxTree.Parse(SourceText.From(docSrc2, "doc_host.gs"))
        let docBase = Compilation(docT1){IsLibrary = true, WarnOnMissingDocumentation = true}
        Assert.Empty(docBase.GetDiagnostics())

        let docFork = docBase.Fork(docT1, docT2)
        let docFresh = Compilation(docT2){IsLibrary = true, WarnOnMissingDocumentation = true}
        let docReport = Assert.IsType[IncrementalReuseReport](docFork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, docReport.Kind)
        let forkDocIds = docFork.GetDiagnostics().Select((d Diagnostic) -> "${d.Id}:${d.Message}").ToArray()
        let freshDocIds = docFresh.GetDiagnostics().Select((d Diagnostic) -> "${d.Id}:${d.Message}").ToArray()
        Assert.Equal(freshDocIds, forkDocIds)
        Assert.Contains(forkDocIds, (s string) -> s.StartsWith("GS0228:", StringComparison.Ordinal))
        Assert.Contains(forkDocIds, (s string) -> s.StartsWith("GS0229:", StringComparison.Ordinal))

        // Sub-test C (Finding 5): on-demand `shared { init }` SemanticModel rebind preserves `<>AnonymousType1`.
        let anonInitSrc = "package AnonSi\n\npublic class Target {\n" +
            "    func Sibling() int32 {\n        let a = object { let X = 1 }\n        return a.X\n    }\n\n" +
            "    shared {\n        var Val int32 = 0\n        init {\n            let b = object { let Y = \"hi\" }\n            Val = b.Y.Length\n        }\n    }\n\n" +
            "    func Edited(x int32) int32 {\n        let p = x + 1\n        let q = p + 2\n        return q\n    }\n}\n"
        let anonInitBase = SyntaxTree.Parse(SourceText.From(anonInitSrc, "anonsi.gs"))
        let anonInitComp = Compilation(anonInitBase){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = anonInitComp.GetDiagnostics()
        let anonEdited = anonInitBase
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        var anonPrev PrefixBindResult? = nil
        var anonReused PrefixBindResult? = nil
        var anonFresh PrefixBindResult? = nil
        for stmt in anonEdited.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(anonInitSrc, "anonsi.gs"))
            let fork = anonInitComp.Fork(anonInitBase, tree)
            anonFresh = fork.BindPrefix(tree, cut, options)
            let reused = if anonPrev != nil {
                fork.BindPrefix(tree, cut, options, anonPrev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            anonPrev = reused
            anonReused = reused
        }
        let reusedInitModel = anonReused!!.Compilation.GetSemanticModel(anonReused!!.SyntaxTree)
        let freshInitModel = anonFresh!!.Compilation.GetSemanticModel(anonFresh!!.SyntaxTree)
        let reusedInitAnon = anonReused!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[StaticInitializerBlockSyntax]()
            .First()
            .DescendantNodes()
            .OfType[AnonymousClassExpressionSyntax]()
            .First()
        let freshInitAnon = anonFresh!!
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[StaticInitializerBlockSyntax]()
            .First()
            .DescendantNodes()
            .OfType[AnonymousClassExpressionSyntax]()
            .First()
        let reusedInitType = reusedInitModel.GetTypeInfo(reusedInitAnon).Type
        let freshInitType = freshInitModel.GetTypeInfo(freshInitAnon).Type
        Assert.NotNull(reusedInitType)
        Assert.NotNull(freshInitType)
        Assert.Equal(freshInitType!!.Name, reusedInitType!!.Name)
        Assert.Equal("<>AnonymousType1", reusedInitType!!.Name)
    }

    /// Guard (#6426 review round 5): after successive prefix cuts in a partial class, `SemanticModel.GetSymbolInfo`
    /// on current-tree instance and `shared` field type-clause tokens resolves the field's declared type symbol.
    @Fact
    func PartialClass_SuccessiveCuts_FieldTypeClauseTokensResolveViaGetSymbolInfo() {
        let helperSrc = "package PartialFieldTok\n\npublic class CustomType {\n    var Value int32 = 1\n}\n"
        let part1Src = "package PartialFieldTok\n\npublic partial class PartialHost {\n    func Part1Method() int32 {\n        return 1\n    }\n}\n"
        let part2Src = "package PartialFieldTok\n\npublic partial class PartialHost {\n" +
            "    var InstanceField CustomType = CustomType()\n\n" +
            "    shared {\n" +
            "        var SharedField CustomType = CustomType()\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        let c = b + 3\n" +
            "        return c\n" +
            "    }\n" +
            "}\n"
        let helperTree = SyntaxTree.Parse(SourceText.From(helperSrc, "helper.gs"))
        let part1Tree = SyntaxTree.Parse(SourceText.From(part1Src, "host.part1.gs"))
        let part2Base = SyntaxTree.Parse(SourceText.From(part2Src, "host.part2.gs"))
        let compilation = Compilation(helperTree, part1Tree, part2Base){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let editedBody = part2Base
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var prev PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(part2Src, "host.part2.gs"))
            let fork = compilation.Fork(part2Base, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if prev != nil {
                fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            prev = reused
            lastReused = reused
        }

        let reusedModel = lastReused!!.Compilation.GetSemanticModel(lastReused!!.SyntaxTree)
        let freshModel = lastFresh!!.Compilation.GetSemanticModel(lastFresh!!.SyntaxTree)
        let reusedFields = lastReused!!.SyntaxTree.Root.DescendantNodes().OfType[FieldDeclarationSyntax]().ToList()
        let freshFields = lastFresh!!.SyntaxTree.Root.DescendantNodes().OfType[FieldDeclarationSyntax]().ToList()
        Assert.Equal(2, reusedFields.Count)
        Assert.Equal(2, freshFields.Count)
        for var i = 0; i < reusedFields.Count; i++ {
            let reusedTok = reusedFields[i].Type!!
                .DescendantTokens()
                .First((t SyntaxToken) -> t.Kind == SyntaxKind.IdentifierToken && t.ValueText == "CustomType")
            let freshTok = freshFields[i].Type!!
                .DescendantTokens()
                .First((t SyntaxToken) -> t.Kind == SyntaxKind.IdentifierToken && t.ValueText == "CustomType")
            let reusedSym = reusedModel.GetSymbolInfo(reusedTok).Symbol
            let freshSym = freshModel.GetSymbolInfo(freshTok).Symbol
            Assert.NotNull(freshSym)
            Assert.NotNull(reusedSym)
            Assert.Equal("CustomType", reusedSym!!.Name)
            Assert.Equal(freshSym!!.Name, reusedSym!!.Name)
        }
    }

    /// Guard (#6426 review round 6, findings 1 & 2):
    /// 1) When `BuildMemberLevelPlan` reports `BodyOnlyReuse` (e.g. changing `C.F` from `return 1` to
    ///    `return 2` plus adding a trailing newline, with no mapped tree index), delta reuse must NOT
    ///    run and the fork must rebind `C.F` to emit `return 2` identically to a fresh compilation.
    /// 2) When a prefix edit adds or changes a class method on a member-level fork (no mapped tree index),
    ///    both `SemanticModel` (method symbols, expression types, locals) and `OpenConstruct` (`Symbol`
    ///    and return `ExpectedType`) must match a fresh `BindPrefix`.
    @Fact
    func MemberLevelForkWithoutMappedTreeIndex_RebindsChangedBody_AndPreservesPrefixSemanticModelAndOpenConstruct() {
        // Sub-test A (Finding 1): change `C.F` from `return 1` to `return 2` and add a trailing newline.
        let src1 = "package MlfP\n\npublic class C {\n    public func F() int32 {\n        return 1\n    }\n}\n"
        let src2 = "package MlfP\n\npublic class C {\n    public func F() int32 {\n        return 2\n    }\n}\n\n"
        let t1 = SyntaxTree.Parse(SourceText.From(src1, "c.gs"))
        let t2 = SyntaxTree.Parse(SourceText.From(src2, "c.gs"))
        let baseComp = Compilation(t1){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = baseComp.GetDiagnostics()

        let fork = baseComp.Fork(t1, t2)
        let fresh = Compilation(t2){IsLibrary = true}
        let forkDiags = fork.GetDiagnostics()
        let freshDiags = fresh.GetDiagnostics()
        Assert.Equal(freshDiags.Length, forkDiags.Length)

        let forkPe = MemoryStream()
        let freshPe = MemoryStream()
        Assert.True(fork.Emit(forkPe).Success)
        Assert.True(fresh.Emit(freshPe).Success)
        Assert.Equal(freshPe.ToArray(), forkPe.ToArray())

        // Sub-test B (Finding 2): prefix check 2 adds a new class method so `ReplaceSyntaxTreeCore` creates a
        // `MemberLevelReuse` fork (no mapped tree index) with `tree.Prefix != nil`. Both `OpenConstruct`
        // (`Symbol` + return `ExpectedType`) and `SemanticModel` (method, local, expression types) must match fresh.
        let mBaseSrc = "package MlfPrefix\n\npublic class Widget {\n    public func Existing() int32 {\n        return 1\n    }\n}\n"
        let mAddedSrc = "package MlfPrefix\n\npublic class Widget {\n    public func Existing() int32 {\n        return 1\n    }\n\n    public func Added(n int32) string {\n        let localVal = n + 1\n        return localVal.ToString()\n    }\n}\n"
        let mBaseTree = SyntaxTree.Parse(SourceText.From(mBaseSrc, "widget.gs"))
        let mAddedTree = SyntaxTree.Parse(SourceText.From(mAddedSrc, "widget.gs"))
        let mBaseComp = Compilation(mBaseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = mBaseComp.GetDiagnostics()

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, includeScope: true)
        let cut1 = mBaseSrc.IndexOf("return 1", StringComparison.Ordinal) + "return 1".Length
        let t1Base = SyntaxTree.Parse(SourceText.From(mBaseSrc, "widget.gs"))
        let r1 = mBaseComp.Fork(mBaseTree, t1Base).BindPrefix(t1Base, cut1, options)

        let mFork = mBaseComp.Fork(mBaseTree, mAddedTree)
        let cutAfterLocal = mAddedSrc.IndexOf("let localVal = n + 1", StringComparison.Ordinal) +
            "let localVal = n + 1".Length
        let forkRes = mFork.BindPrefix(mAddedTree, cutAfterLocal, options, r1, CancellationToken.None)
        let freshRes = Compilation(mAddedTree){IsLibrary = true}.BindPrefix(mAddedTree, cutAfterLocal, options)

        let mReport = Assert.IsType[IncrementalReuseReport](forkRes.Compilation.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, mReport.Kind)

        // OpenConstruct must preserve the new method symbol and its return type (`string`).
        Assert.Equal(DescribeResult(freshRes), DescribeResult(forkRes))
        Assert.Contains(
            forkRes.OpenConstructs,
            (o OpenConstruct) -> o.Symbol?.Name == "Added" && o.ExpectedType?.Name == "string"
        )
        Assert.Contains(forkRes.Scope, (s Symbol) -> s.Name == "localVal")

        // SemanticModel on the member-level fork prefix tree must resolve method, local, and expression types.
        let forkModel = forkRes.Compilation.GetSemanticModel(forkRes.SyntaxTree)
        let addedDecl = forkRes
            .SyntaxTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Added")
        Assert.Equal("Added", forkModel.GetDeclaredSymbol(addedDecl)?.Name)
        let localDecl = addedDecl.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        Assert.Equal("localVal", forkModel.GetDeclaredSymbol(localDecl)?.Name)
        Assert.Equal("int32", forkModel.GetTypeInfo(localDecl.Initializer!!).Type?.Name)

        // Also verify includeScope: false so TryLookupOpenConstructSymbolFast's fast-path guard is exercised directly.
        let optionsNoScope = PrefixBindOptions(PrefixRemainder.KeepDeclarations, includeScope: false)
        let t1NoScope = SyntaxTree.Parse(SourceText.From(mBaseSrc, "widget.gs"))
        let r1NoScope = mBaseComp.Fork(mBaseTree, t1NoScope).BindPrefix(t1NoScope, cut1, optionsNoScope)
        let forkResNoScope = mFork.BindPrefix(
            mAddedTree,
            cutAfterLocal,
            optionsNoScope,
            r1NoScope,
            CancellationToken.None
        )
        let freshResNoScope = Compilation(mAddedTree){IsLibrary = true}.BindPrefix(
            mAddedTree,
            cutAfterLocal,
            optionsNoScope
        )
        let mReportNoScope = Assert.IsType[IncrementalReuseReport](forkResNoScope.Compilation.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, mReportNoScope.Kind)
        Assert.Equal(DescribeResult(freshResNoScope), DescribeResult(forkResNoScope))
        Assert.Contains(
            forkResNoScope.OpenConstructs,
            (o OpenConstruct) -> o.Symbol?.Name == "Added" && o.ExpectedType?.Name == "string"
        )
    }

    /// Guard (#6426 review round 7, findings 1, 2 & 3):
    /// 1) `SetSpeculativeTreeAlias` and referencing-tree state stop at `CreateBodyPassBoundaryScope`
    ///    without leaking into the shared declaration scope or a sibling pass.
    /// 2) Removing a call to an imported suspending function (which reported `GS0558` without any
    ///    source function suspending) clears `GS0558` on the next prefix cut instead of replaying stale
    ///    `baseDelta.SuspensionDiagnostics`.
    /// 3) `SyntaxTreeDeclarationScan` inspects owner annotations via `DiagnosticSuppressionMap.GetAnnotations`
    ///    so block-level `@If` / `@DefineSymbol` / `@UndefineSymbol` annotations are never missed.
    @Fact
    func PassBoundaryTreeAlias_SuspensionDiagnosticClear_AndBlockConditionalScan_PreserveCorrectness() {
        // 1. Speculative tree alias & referencing-tree isolation across CreateBodyPassBoundaryScope.
        let root = BoundScope(parent: nil)
        let sharedDecl = BoundScope(root)
        let pass1 = sharedDecl.CreateBodyPassBoundaryScope()
        let pass2 = sharedDecl.CreateBodyPassBoundaryScope()
        let oldTree = SyntaxTree.Parse(SourceText.From("package S\nfunc F() int32 -> 1\n", "a.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From("package S\nfunc F() int32 -> 2\n", "a.gs"))
        pass1.SetSpeculativeTreeAlias(newTree, oldTree)
        let prev1 = pass1.SetCurrentReferencingSyntaxTree(newTree)
        Assert.Same(oldTree, pass1.GetCurrentReferencingSyntaxTreeForCache())
        pass1.SetCurrentReferencingSyntaxTree(prev1)
        // Sibling pass over the same cached declaration scope must NOT see pass1's speculative alias.
        let prev2 = pass2.SetCurrentReferencingSyntaxTree(newTree)
        Assert.Same(newTree, pass2.GetCurrentReferencingSyntaxTreeForCache())
        pass2.SetCurrentReferencingSyntaxTree(prev2)

        // 2. Removing a call to an imported suspending function (which reported `GS0558` without any
        // source function suspending) must clear `GS0558` on the next prefix cut rather than replaying
        // stale `baseDelta.SuspensionDiagnostics`.
        let libSrc = "package SuspLib\n\npublic suspend func Imp() int32 {\n    return 1\n}\n"
        let libTree = SyntaxTree.Parse(SourceText.From(libSrc, "susplib.gs"))
        let libComp = Compilation(libTree){IsLibrary = true, AssemblyName = "SuspLib6426"}
        let libPath = Path.Combine(AppContext.BaseDirectory, "SuspLib6426_" + Guid.NewGuid().ToString("N") + ".dll")
        try {
            let libPe = MemoryStream()
            Assert.True(libComp.Emit(libPe).Success)
            File.WriteAllBytes(libPath, libPe.ToArray())
            using let suspRefs = ReferenceResolver.WithRuntimeReferences([]string{libPath})

            let suspPrefix = "package SuspP\n\nimport SuspLib\n\npublic open class Reader {\n    public open func Read() int32 {\n"
            let suspTail = "    }\n}\n"
            let suspSrc1 = suspPrefix + "        return Imp()\n" + suspTail
            let suspSrc2 = suspPrefix + "        return 0\n" + suspTail
            let suspBase = SyntaxTree.Parse(SourceText.From(suspSrc1, "susp.gs"))
            let suspComp = Compilation(suspRefs, suspBase){IsLibrary = true, IncrementalBodyReuse = true}
            let _ = suspComp.GetDiagnostics()
            let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
            let suspT1 = SyntaxTree.Parse(SourceText.From(suspSrc1, "susp.gs"))
            let suspCut1 = suspSrc1.IndexOf("Imp()", StringComparison.Ordinal) + "Imp()".Length
            let suspR1 = suspComp.Fork(suspBase, suspT1).BindPrefix(suspT1, suspCut1, options)
            Assert.Contains(suspR1.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0558")

            let suspT2 = SyntaxTree.Parse(SourceText.From(suspSrc2, "susp.gs"))
            let suspCut2 = suspSrc2.IndexOf("return 0", StringComparison.Ordinal) + "return 0".Length
            let suspFork2 = suspComp.Fork(suspBase, suspT2)
            let suspR2 = suspFork2.BindPrefix(suspT2, suspCut2, options, suspR1, CancellationToken.None)
            let suspFresh2 = suspFork2.BindPrefix(suspT2, suspCut2, options)
            Assert.Equal(DescribeResult(suspFresh2), DescribeResult(suspR2))
            Assert.DoesNotContain(suspR2.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0558")
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }

        // 3. Block-level `@If` and `@DefineSymbol` annotations must be detected by SyntaxTreeDeclarationScan.
        let blockIfTree = SyntaxTree.Parse(
            SourceText.From(
                "package BlkP\n\nfunc F() int32 {\n    @If(@defined(\"FLAG\")) {\n        return 1\n    }\n    return 0\n}\n",
                "blk_if.gs"
            )
        )
        let blockIfScan = SyntaxTreeDeclarationScan.Get(blockIfTree)
        blockIfScan.EnsureBodyFacts()
        Assert.True(blockIfScan.HasConditionalInclusion)
        Assert.True(blockIfScan.HasConditionalCompilationAnnotation)

        let blockDefTree = SyntaxTree.Parse(
            SourceText.From(
                "package BlkP\n\nfunc F() int32 {\n    @DefineSymbol(\"LOCAL_FLAG\") {\n        return 1\n    }\n    return 0\n}\n",
                "blk_def.gs"
            )
        )
        let blockDefScan = SyntaxTreeDeclarationScan.Get(blockDefTree)
        blockDefScan.EnsureBodyFacts()
        Assert.True(blockDefScan.HasConditionalCompilationAnnotation)
    }

    /// Guard (#6426 review round 8): `StructTakesReferenceToMemberName` records `currentSummaryCallee`
    /// in addition to `CurrentCallEffectConsumer`, so when two callers narrow a `ref string?` across a
    /// method writing a private field (second caller hits the cached summary), adding a reference to
    /// that private field elsewhere invalidates BOTH callers.
    @Fact
    func StructRefDependency_TwoCallersWithCachedSummary_InvalidatesBothCallers() {
        let callersSrc = "package TwoRef\n\n" +
            "func Caller1(ref s string?, c Holder) int32 {\n" +
            "    if s != nil {\n" +
            "        c.Touch()\n" +
            "        return s.Length\n" +
            "    }\n" +
            "    return 0\n" +
            "}\n\n" +
            "func Caller2(ref s string?, c Holder) int32 {\n" +
            "    if s != nil {\n" +
            "        c.Touch()\n" +
            "        return s.Length\n" +
            "    }\n" +
            "    return 0\n" +
            "}\n"
        let holderPrefix = "package TwoRef\n\nfunc TakeRef(ref x string?) { }\n\npublic class Holder {\n" +
            "    private var secret string? = nil\n\n" +
            "    public func Touch() {\n" +
            "        secret = nil\n" +
            "    }\n\n" +
            "    public func Other() {\n"
        let holderTail = "    }\n}\n"

        let callersTree = SyntaxTree.Parse(SourceText.From(callersSrc, "callers.gs"))
        let baseHolderSrc = holderPrefix + "        let x = 1\n" + holderTail
        let baseHolderTree = SyntaxTree.Parse(SourceText.From(baseHolderSrc, "holder.gs"))
        let comp = Compilation(callersTree, baseHolderTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = comp.GetDiagnostics()

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let t1 = SyntaxTree.Parse(SourceText.From(baseHolderSrc, "holder.gs"))
        let cut1 = baseHolderSrc.IndexOf("let x = 1", StringComparison.Ordinal) + "let x = 1".Length
        let r1 = comp.Fork(baseHolderTree, t1).BindPrefix(t1, cut1, options)
        Assert.DoesNotContain(
            r1.Diagnostics,
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )

        // Check 2: `Other()` takes a reference to `secret` -> BOTH `Caller1` and `Caller2` must invalidate
        // and report the `s.Length` nullability error, matching a fresh BindPrefix byte-for-byte.
        let editedHolderSrc = holderPrefix + "        TakeRef(ref secret)\n" + holderTail
        let cut2 = editedHolderSrc.IndexOf("TakeRef(ref secret)", StringComparison.Ordinal) +
            "TakeRef(ref secret)".Length
        let t2 = SyntaxTree.Parse(SourceText.From(editedHolderSrc, "holder.gs"))
        let fork2 = comp.Fork(baseHolderTree, t2)
        let r2 = fork2.BindPrefix(t2, cut2, options, r1, CancellationToken.None)
        let fresh2 = fork2.BindPrefix(t2, cut2, options)
        Assert.Equal(DescribeResult(fresh2), DescribeResult(r2))
        let lengthErrors = r2.Diagnostics.Count(
            (d ClassifiedDiagnostic) -> d.Diagnostic.Message.Contains("Length", StringComparison.Ordinal)
        )
        Assert.Equal(2, lengthErrors)
    }

    /// Guard (#6426 review round 9, findings 1 & 2):
    /// 1) Rebuilding a merged partial-class declaration copies primary-constructor parameter syntax from
    ///    the replacement part so `SemanticModel.GetSymbolInfo` resolves primary-constructor parameter
    ///    type tokens across successive cuts.
    /// 2) `SymbolMemberOverlay.SetStateMachineType` invalidates `needsTypeMemo` so a cached `false`
    ///    never prevents materializing a type whose method subsequently acquires an overlay state machine.
    @Fact
    func PartialClassPrimaryCtorTypeToken_AndOverlaySetStateMachineTypeMemoInvalidation_PreserveCorrectness() {
        // 1. Partial class with primary constructor: GetSymbolInfo on primary-ctor parameter type token.
        let helperSrc = "package PartialCtor\n\npublic class ParamType {\n    var V int32 = 1\n}\n"
        let part1Src = "package PartialCtor\n\npublic partial class CtorHost(item ParamType) {\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        return b + item.V\n" +
            "    }\n" +
            "}\n"
        let part2Src = "package PartialCtor\n\npublic partial class CtorHost {\n" +
            "    func Other() int32 {\n        return 1\n    }\n" +
            "}\n"
        let helperTree = SyntaxTree.Parse(SourceText.From(helperSrc, "paramtype.gs"))
        let part1Base = SyntaxTree.Parse(SourceText.From(part1Src, "ctor.part1.gs"))
        let part2Tree = SyntaxTree.Parse(SourceText.From(part2Src, "ctor.part2.gs"))
        let comp = Compilation(helperTree, part1Base, part2Tree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = comp.GetDiagnostics()

        let editedBody = part1Base
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var prev PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(part1Src, "ctor.part1.gs"))
            let fork = comp.Fork(part1Base, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if prev != nil {
                fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            prev = reused
            lastReused = reused
        }
        let reusedModel = lastReused!!.Compilation.GetSemanticModel(lastReused!!.SyntaxTree)
        let freshModel = lastFresh!!.Compilation.GetSemanticModel(lastFresh!!.SyntaxTree)
        let reusedStruct = lastReused!!.SyntaxTree.Root.DescendantNodes().OfType[StructDeclarationSyntax]().First()
        let freshStruct = lastFresh!!.SyntaxTree.Root.DescendantNodes().OfType[StructDeclarationSyntax]().First()
        let reusedParamTok = reusedStruct.PrimaryConstructorParameters!!
            .First()
            .Type!!
            .DescendantTokens()
            .First((t SyntaxToken) -> t.Kind == SyntaxKind.IdentifierToken && t.ValueText == "ParamType")
        let freshParamTok = freshStruct.PrimaryConstructorParameters!!
            .First()
            .Type!!
            .DescendantTokens()
            .First((t SyntaxToken) -> t.Kind == SyntaxKind.IdentifierToken && t.ValueText == "ParamType")
        let reusedSym = reusedModel.GetSymbolInfo(reusedParamTok).Symbol
        let freshSym = freshModel.GetSymbolInfo(freshParamTok).Symbol
        Assert.NotNull(freshSym)
        Assert.NotNull(reusedSym)
        Assert.Equal("ParamType", reusedSym!!.Name)
        Assert.Equal(freshSym!!.Name, reusedSym!!.Name)

        // 2. SymbolMemberOverlay.SetStateMachineType must clear needsTypeMemo so a cached `false`
        // for a StructSymbol is invalidated when one of its methods later gets an overlay state machine.
        let smTree = SyntaxTree.Parse(
            SourceText.From(
                "package SmMemo\n\npublic class Runner {\n    public func Run() int32 {\n        return 1\n    }\n}\n",
                "runner.gs"
            )
        )
        let smComp = Compilation(smTree){IsLibrary = true}
        let _ = smComp.GetDiagnostics()
        let runnerStruct = smComp.GlobalScope.Structs.First((s StructSymbol) -> s.Name == "Runner")
        let runMethod = runnerStruct.Methods.First((m FunctionSymbol) -> m.Name == "Run")
        let overlay = SymbolMemberOverlay(
            Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance),
            Dictionary[PropertySymbol, (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)](
                ReferenceEqualityComparer.Instance
            ),
            Dictionary[
                EventSymbol,
                (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
            ](ReferenceEqualityComparer.Instance),
            Dictionary[StructSymbol, StructMethodOverlay](ReferenceEqualityComparer.Instance)
        )
        // First materialization caches `false` in `needsTypeMemo` and returns `runnerStruct` unchanged.
        Assert.Same(runnerStruct, overlay.MaterializeSymbol(runnerStruct))
        // Setting an overlay state machine on `runMethod` must clear `needsTypeMemo`.
        let fakeStateMachine = System.Object()
        overlay.SetStateMachineType(runMethod, fakeStateMachine)
        let materialized = Assert.IsType[StructSymbol](overlay.MaterializeSymbol(runnerStruct))
        Assert.NotSame(runnerStruct, materialized)
    }

    /// Guard (#6426 review round 10): `ValidateActiveIncremental` orders partial-class type and property
    /// `GS0228` diagnostics identically to `ValidateActive` (used by member-level forks): for partial `C`
    /// in `a.gs` with property `Q` in `b.gs`, followed by `D` with property `P` in `a.gs`, both paths
    /// must emit `C, Q, D, P` (never `C, D, P, Q`).
    @Fact
    func DocumentationValidator_PartialClassCrossFileOrder_MatchesValidateActiveExactly() {
        let aSrc1 = "package DocOrd\n\n" +
            "public partial class C {\n" +
            "    /// Doc for M.\n" +
            "    public func M() int32 {\n        return 1\n    }\n" +
            "}\n\n" +
            "public class D {\n" +
            "    public prop P int32 { get { return 1 } }\n" +
            "}\n"
        let bSrc = "package DocOrd\n\n" +
            "public partial class C {\n" +
            "    public prop Q int32 { get { return 2 } }\n" +
            "}\n"
        let a1 = SyntaxTree.Parse(SourceText.From(aSrc1, "a.gs"))
        let b1 = SyntaxTree.Parse(SourceText.From(bSrc, "b.gs"))
        let baseComp = Compilation(a1, b1){IsLibrary = true, WarnOnMissingDocumentation = true}
        let baseDiags = baseComp.GetDiagnostics()

        // Reference order directly from ValidateActive (the path member-level forks use).
        let activeBag = DiagnosticBag()
        let baseProgram = baseComp.BoundProgram
        DocumentationValidator.ValidateActive(
            baseComp.SyntaxTrees,
            baseProgram.Functions.Keys.ToImmutableArray(),
            baseProgram.Structs,
            activeBag,
            warnOnMissingDocs: true,
            baseComp.ConditionalCompilation
        )
        let expectedOrder = activeBag
            .ToImmutableArray()
            .Where((d Diagnostic) -> d.Id == "GS0228")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal(4, expectedOrder.Length)
        Assert.Contains("'C'", expectedOrder[0])
        Assert.Contains("'Q'", expectedOrder[1])
        Assert.Contains("'D'", expectedOrder[2])
        Assert.Contains("'P'", expectedOrder[3])

        // Base ValidateActiveIncremental must match ValidateActive order (`C, Q, D, P`).
        let baseOrder = baseDiags
            .Where((d Diagnostic) -> d.Id == "GS0228")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal(expectedOrder, baseOrder)

        // Body-only fork editing `a.gs` must also match `C, Q, D, P`.
        let a2 = SyntaxTree.Parse(SourceText.From(aSrc1.Replace("return 1", "return 10"), "a.gs"))
        let bodyFork = baseComp.Fork(a1, a2)
        let bodyForkOrder = bodyFork
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0228")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal(expectedOrder, bodyForkOrder)

        // Member-level fork adding a documented method to `D` (uses ValidateActive) must match fresh exactly.
        let aMemberSrc = aSrc1.Replace(
            "public prop P int32 { get { return 1 } }",
            "public prop P int32 { get { return 1 } }\n    /// Doc for Extra.\n    public func Extra() int32 { return 3 }"
        )
        let aMember = SyntaxTree.Parse(SourceText.From(aMemberSrc, "a.gs"))
        let memberFork = baseComp.Fork(a1, aMember)
        let memberFresh = Compilation(aMember, b1){IsLibrary = true, WarnOnMissingDocumentation = true}
        Assert.Equal(
            memberFresh
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Id == "GS0228")
                .Select((d Diagnostic) -> d.Message)
                .ToArray(),
            memberFork
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Id == "GS0228")
                .Select((d Diagnostic) -> d.Message)
                .ToArray()
        )
    }

    /// Guard (#6426 review round 11): after successive reused prefix cuts, a field referenced only by
    /// an unchanged reused sibling method keeps its declaration-symbol entry in `SemanticModel` so
    /// `GetDeclaredSymbol` and `GetSymbolInfo` on the field identifier resolve identically to a fresh bind.
    @Fact
    func SemanticModel_FieldsReferencedOnlyByReusedSiblingMethod_ResolveIdentifiers() {
        let src = "package FieldSymP\n\n" +
            "public interface IHaveConst {\n" +
            "    shared {\n" +
            "        const Tag int32 = 7\n" +
            "    }\n" +
            "}\n\n" +
            "public class Target {\n" +
            "    var OnlyInSibling int32 = 10\n\n" +
            "    shared {\n" +
            "        var SharedOnlyInSibling int32 = 20\n" +
            "    }\n\n" +
            "    func Sibling() int32 {\n" +
            "        return OnlyInSibling + SharedOnlyInSibling + IHaveConst.Tag\n" +
            "    }\n\n" +
            "    func Edited(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        let c = b + 3\n" +
            "        return c\n" +
            "    }\n" +
            "}\n"
        let baseTree = SyntaxTree.Parse(SourceText.From(src, "fieldsym.gs"))
        let comp = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = comp.GetDiagnostics()

        let editedBody = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Edited")
            .Body!!
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var prev PrefixBindResult? = nil
        var lastReused PrefixBindResult? = nil
        var lastFresh PrefixBindResult? = nil
        for stmt in editedBody.Statements {
            let cut = stmt.Span.End
            let tree = SyntaxTree.Parse(SourceText.From(src, "fieldsym.gs"))
            let fork = comp.Fork(baseTree, tree)
            lastFresh = fork.BindPrefix(tree, cut, options)
            let reused = if prev != nil {
                fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }
            prev = reused
            lastReused = reused
        }

        let reusedModel = lastReused!!.Compilation.GetSemanticModel(lastReused!!.SyntaxTree)
        let freshModel = lastFresh!!.Compilation.GetSemanticModel(lastFresh!!.SyntaxTree)
        let reusedFields = lastReused!!.SyntaxTree.Root.DescendantNodes().OfType[FieldDeclarationSyntax]().ToList()
        let freshFields = lastFresh!!.SyntaxTree.Root.DescendantNodes().OfType[FieldDeclarationSyntax]().ToList()
        Assert.Equal(3, reusedFields.Count)
        Assert.Equal(3, freshFields.Count)
        for var i = 0; i < reusedFields.Count; i++ {
            let reusedId = reusedFields[i].Identifier
            let freshId = freshFields[i].Identifier
            let reusedDeclSym = reusedModel.GetDeclaredSymbol(reusedId)
            let freshDeclSym = freshModel.GetDeclaredSymbol(freshId)
            Assert.NotNull(freshDeclSym)
            Assert.NotNull(reusedDeclSym)
            Assert.Equal(freshDeclSym!!.Name, reusedDeclSym!!.Name)

            let reusedInfoSym = reusedModel.GetSymbolInfo(reusedId).Symbol
            let freshInfoSym = freshModel.GetSymbolInfo(freshId).Symbol
            Assert.NotNull(freshInfoSym)
            Assert.NotNull(reusedInfoSym)
            Assert.Equal(freshInfoSym!!.Name, reusedInfoSym!!.Name)
        }
    }

    /// Guard (#6426 review round 12): when a chained origin-based fork reuses a preceding fork's
    /// `BoundProgram` on a method-only delta after the preceding fork modified a `shared { init { ... } }`
    /// block (`1 -> 2`), the new overlay must carry forward the preceding fork's bound static-initializer
    /// state so emitted IL retains `2` (never reverting to the origin's `1`).
    @Fact
    func ChainedFork_MethodOnlyDeltaAfterSharedInitEdit_PreservesUpdatedStaticInitializer() {
        let part1Src = "package ChainInit\n\npublic partial class Holder {\n    shared {\n        public var Value int32 = 0\n    }\n}\n"
        let part2Origin = "package ChainInit\n\npublic partial class Holder {\n" +
            "    shared {\n        init {\n            Value = 1\n        }\n    }\n\n" +
            "    public func Edited(x int32) int32 {\n        let a = x + 1\n        return a\n    }\n}\n"
        let part2Check2 = "package ChainInit\n\npublic partial class Holder {\n" +
            "    shared {\n        init {\n            Value = 2\n        }\n    }\n\n" +
            "    public func Edited(x int32) int32 {\n        let a = x + 1\n        return a\n    }\n}\n"
        let part2Check3 = "package ChainInit\n\npublic partial class Holder {\n" +
            "    shared {\n        init {\n            Value = 2\n        }\n    }\n\n" +
            "    public func Edited(x int32) int32 {\n        let a = x + 10\n        return a\n    }\n}\n"

        let p1 = SyntaxTree.Parse(SourceText.From(part1Src, "h.part1.gs"))
        let p2Origin = SyntaxTree.Parse(SourceText.From(part2Origin, "h.part2.gs"))
        let baseComp = Compilation(p1, p2Origin){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = baseComp.GetDiagnostics()

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        // Check 1: origin prefix compilation has `Value = 1` in `shared { init }`.
        let p2T1 = SyntaxTree.Parse(SourceText.From(part2Origin, "h.part2.gs"))
        let cut1 = part2Origin.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let r1 = baseComp.Fork(p2Origin, p2T1).BindPrefix(p2T1, cut1, options)
        // Pin r1 as shared with forks so Check 2 takes the non-retiring fork path (`ApplyForkPlan`),
        // storing `Value = 2` in r2's overlay while r1's origin scope keeps `Value = 1`.
        let _ = r1.Compilation.Fork(r1.SyntaxTree, r1.SyntaxTree)

        // Check 2: non-retiring fork changes `shared { init }` from `Value = 1` to `Value = 2`.
        let p2T2 = SyntaxTree.Parse(SourceText.From(part2Check2, "h.part2.gs"))
        let cut2 = part2Check2.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let r2 = baseComp.Fork(p2Origin, p2T2).BindPrefix(p2T2, cut2, options, r1, CancellationToken.None)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, r2.Compilation.IncrementalReuse?.Kind)

        // Check 3: chained fork (`ApplyForkPlanFromOrigin`) keeps `Value = 2` and edits only `Edited`
        // (`x + 1` -> `x + 10`), taking the method-only delta fast path while carrying forward r2's
        // bound static initializer (`Value = 2`, never reverting to origin's `Value = 1`).
        let p2T3 = SyntaxTree.Parse(SourceText.From(part2Check3, "h.part2.gs"))
        let cut3 = part2Check3.IndexOf("return a", StringComparison.Ordinal) + "return a".Length
        let r3 = baseComp.Fork(p2Origin, p2T3).BindPrefix(p2T3, cut3, options, r2, CancellationToken.None)
        let r3Report = Assert.IsType[IncrementalReuseReport](r3.Compilation.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, r3Report.Kind)
        Assert.Equal(1, r3Report.ReboundBodyCount)

        let fresh3 = Compilation(p1, r3.SyntaxTree){IsLibrary = true}
        let r3Pe = MemoryStream()
        let fresh3Pe = MemoryStream()
        Assert.True(r3.Compilation.Emit(r3Pe).Success)
        Assert.True(fresh3.Emit(fresh3Pe).Success)
        Assert.Equal(fresh3Pe.ToArray(), r3Pe.ToArray())
    }

    private func DescribeResult(result PrefixBindResult) string {
        let sb = StringBuilder()
        sb.Append("D=").Append(result.Diagnostics.Length).Append('\n')
        for d in result.Diagnostics {
            sb
                .Append(d.Finality)
                .Append('|')
                .Append(d.Reason)
                .Append('|')
                .Append(d.Diagnostic.Id)
                .Append('|')
                .Append(d.Diagnostic.Severity)
                .Append('|')
                .Append(d.Diagnostic.Location.Span.Start)
                .Append(':')
                .Append(d.Diagnostic.Location.Span.Length)
                .Append('|')
                .Append(d.Diagnostic.Message)
                .Append('\n')
        }
        sb.Append("O=").Append(result.OpenConstructs.Length).Append('\n')
        for o in result.OpenConstructs {
            sb
                .Append(o.Kind)
                .Append('|')
                .Append(o.Symbol?.Name ?? "")
                .Append('|')
                .Append(o.ExpectedType?.Name ?? "")
                .Append('\n')
        }
        sb.Append("S=").Append(result.Scope.Length).Append('\n')
        for s in result.Scope.OrderBy((sym Symbol) -> sym.Name, StringComparer.Ordinal) {
            sb.Append(s.Kind).Append(':').Append(s.Name).Append('\n')
        }
        return sb.ToString()
    }
}
