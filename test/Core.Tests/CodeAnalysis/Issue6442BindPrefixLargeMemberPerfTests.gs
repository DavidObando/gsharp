// <copyright file="Issue6442BindPrefixLargeMemberPerfTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Diagnostics
import System.Linq
import System.Text
import System.Threading
import Xunit
import Xunit.Abstractions

/// Issue #6442 anti-regression guards:
/// 1) Sealed-region `BindPrefix` never forces an unbound `Fork` to bind inside `PrefixDiagnosticClassifier`.
/// 2) Full-host `BindPrefix` and `Fork` on a file with `shared { init { ... } }`, trailing diagnostics, and
///    active cross-body `CallEffects` use delta member reuse instead of bailing out to a full compilation bind.
/// 3) Shifted trailing diagnostics in unchanged methods relocate cleanly (`ReboundBodyCount == 1`) with exact
///    parity against fresh from-scratch binds.
/// 4) Root `BindPrefix` (Check 1, `previous == nil`) reuses an already-bound base compilation cleanly.
/// 5) Large narrowing + LINQ-heavy members scale sub-quadratically with prefix size.
open class Issue6442BindPrefixLargeMemberPerfTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    private func BuildFiller(index int32, methods int32) string {
        let sb = StringBuilder()
        sb.Append("package Repro6442\n\n")
        sb.Append("public class Box${index} {\n    public var Item string? = nil\n}\n\n")
        sb.Append("public class Filler${index} {\n")
        sb.Append(
            "    func Touch(b Box${index}) {\n        let x = 1\n        if x > 2 {\n            b.Item = nil\n        }\n    }\n"
        )
        sb.Append(
            "    func Use(ref s string?, b Box${index}) int32 {\n        if s != nil {\n            Touch(b)\n            return s.Length\n        }\n        return 0\n    }\n"
        )
        for m in 0 ... methods {
            sb.Append(
                "    func M${m}(x int32) int32 {\n        var y = x + ${m}\n        if y > 10 {\n            y = y - 1\n        }\n        return y\n    }\n"
            )
        }
        sb.Append("}\n")
        return sb.ToString()
    }

    private func BuildHostWithStaticInitAndTrailingDiagnostics(bodyStatements int32, trailingDiagMethods int32) string {
        let sb = StringBuilder()
        sb.Append("package Repro6442\n\n")
        sb.Append("import System\n")
        sb.Append("import System.Collections.Generic\n")
        sb.Append("import System.Collections.Immutable\n")
        sb.Append("import System.Linq\n\n")
        sb.Append("public partial class LargeEngine {\n")
        sb.Append("    shared {\n")
        sb.Append("        private var Seed int32 = 0\n")
        sb.Append("        init {\n")
        sb.Append("            Seed = 42\n")
        sb.Append("        }\n")
        sb.Append("    }\n\n")
        sb.Append("    public func OpenMember(items List[string], flag bool) int32 {\n")
        sb.Append("        var acc = Seed\n")
        for var i = 0; i < bodyStatements; i++ {
            let mod = i % 4
            if mod == 0 {
                sb.Append("        let s${i} string? = if flag { \"v${i}\" } else { nil }\n")
                sb.Append("        if s${i} != nil {\n")
                sb.Append("            acc = acc + s${i}.Length\n")
                sb.Append("        }\n")
            } else if mod == 1 {
                sb.Append(
                    "        let c${i} = items.Where((x string) -> x.Length > ${i % 5}).Select((x string) -> x.Length).Count()\n"
                )
                sb.Append("        acc = acc + c${i}\n")
            } else if mod == 2 {
                sb.Append("        let any${i} = items.Any((x string) -> x.Length == ${i % 7})\n")
                sb.Append("        if any${i} {\n")
                sb.Append("            acc = acc + 1\n")
                sb.Append("        }\n")
            } else {
                sb.Append("        let first${i} = items.FirstOrDefault()\n")
                sb.Append("        if first${i} != nil {\n")
                sb.Append("            acc = acc + first${i}.Length\n")
                sb.Append("        }\n")
            }
        }
        sb.Append("        return acc\n")
        sb.Append("    }\n\n")
        for var t = 0; t < trailingDiagMethods; t++ {
            sb.Append("    public func TrailingWarn${t}(s string) int32 {\n")
            sb.Append("        let forced = s!!\n")
            sb.Append("        return forced.Length + ${t}\n")
            sb.Append("    }\n\n")
        }
        sb.Append("}\n")
        return sb.ToString()
    }

    private func BuildSealedHostText(source string, targetBody BlockStatementSyntax, cut int32) string {
        let bodyOpenEnd = targetBody.OpenBraceToken.Span.End
        let bodyCloseEnd = targetBody.CloseBraceToken.Span.End
        let afterMethod = source.Substring(bodyCloseEnd)
        var depth = 1
        for tok in targetBody.DescendantTokens() {
            if tok.Span.Start < bodyOpenEnd {
                continue
            }
            if tok.Span.End > cut {
                break
            }
            if tok.Kind == SyntaxKind.OpenBraceToken {
                depth++
            } else if tok.Kind == SyntaxKind.CloseBraceToken {
                depth--
            }
        }
        let sb = StringBuilder(cut + depth * 2 + afterMethod.Length + 4)
        sb.Append(source, 0, cut)
        sb.Append('\n')
        for var i = 0; i < depth; i++ {
            if i + 1 < depth {
                sb.Append("}\n")
            } else {
                sb.Append("}")
            }
        }
        sb.Append(afterMethod)
        return sb.ToString()
    }

    private func CollectStatementEnds(body BlockStatementSyntax) List[int32] {
        return body
            .DescendantNodes()
            .OfType[StatementSyntax]()
            .Where((s StatementSyntax) -> s is not BlockStatementSyntax)
            .Select((s StatementSyntax) -> s.Span.End)
            .Distinct()
            .OrderBy((x int32) -> x)
            .ToList()
    }

    private func DescribeResult(result PrefixBindResult) string {
        let sb = StringBuilder()
        for entry in result.Diagnostics {
            let d = entry.Diagnostic
            sb.Append(
                "${entry.Finality}|${entry.Reason}|${d.Id}|${d.Severity}|${d.Location.FileName}|${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Message}\n"
            )
        }
        for oc in result.OpenConstructs {
            sb.Append("OC|${oc.Kind}|${oc.Symbol?.Name}|${oc.ExpectedType?.Name}\n")
        }
        return sb.ToString()
    }

    /// Guard 1 + 3 + 4 (#6442): Sealed-region BindPrefix on a partial class with a static initializer,
    /// 12 trailing methods carrying diagnostics, and active cross-body CallEffects in filler files:
    /// - Check 1 (no previous) reuses the base compilation (`ReboundBodyCount == 1`, 0 full passes).
    /// - Checks 2..N relocate all 12 trailing methods' shifted diagnostics (`ReboundBodyCount == 1`, NOT 13).
    /// - `PrefixDiagnosticClassifier` never forces the unbound `Fork` to bind (`fork.PublishedBoundProgram == nil`).
    /// - Every check matches a completely fresh unbound `Compilation.BindPrefix` byte-for-byte.
    @Fact
    func SealedRegionWithStaticInitAndTrailingDiagnostics_ReusesBaseAndNeverBindsFork() {
        let part1 = SyntaxTree.Parse(
            SourceText.From(
                "package Repro6442\n\npublic partial class LargeEngine {\n    public func Helper(x int32) int32 -> x + 1\n}\n",
                "engine.part1.gs"
            )
        )
        let hostSource = BuildHostWithStaticInitAndTrailingDiagnostics(bodyStatements: 24, trailingDiagMethods: 12)
        let baseTree = SyntaxTree.Parse(SourceText.From(hostSource, "engine.part2.gs"))
        let trees = List[SyntaxTree]()
        trees.Add(part1)
        for i in 0 ... 10 {
            trees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, 20), "filler${i}.gs")))
        }
        trees.Add(baseTree)

        let compilation = Compilation(trees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let baseDiags = compilation.GetDiagnostics()
        Assert.True(
            baseDiags.Count((d Diagnostic) -> d.Id == "GS0536") >= 12,
            "Expected at least 12 trailing GS0536 diagnostics in base compilation."
        )

        let targetMethod = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "OpenMember")
        let targetBody = targetMethod.Body!!
        let stmtEnds = CollectStatementEnds(targetBody)
        Assert.True(stmtEnds.Count >= 12)

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        var previous PrefixBindResult? = nil
        let sampleIndices = []int32{0, 5, 15, stmtEnds.Count / 2, stmtEnds.Count - 1}
        for var step = 0; step < sampleIndices.Length; step++ {
            let cut = stmtEnds[sampleIndices[step]]
            let sealedText = BuildSealedHostText(hostSource, targetBody, cut)
            let tree = SyntaxTree.Parse(SourceText.From(sealedText, "engine.part2.gs"))

            using let measurements = CompilationMeasurements.Start("issue6442-sealed-step-${step + 1}")
            let fork = compilation.Fork(baseTree, tree)
            let result = if previous != nil {
                fork.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }

            // Unbound fork must never be bound by PrefixDiagnosticClassifier when removed text is seal-only.
            Assert.Null(fork.PublishedBoundProgram)
            let report = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
            Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
            Assert.Equal(1, report.ReboundBodyCount)
            Assert.True(report.ReusedBodyCount >= 200)

            let fullPasses = measurements.GetCounter("bodies.full-program-passes")
            let deltaPasses = measurements.GetCounter("bodies.delta-fast-path")
            Assert.Equal(0L, fullPasses)
            Assert.Equal(1L, deltaPasses)

            // Verify exact parity against a completely fresh unbound compilation.
            let freshTrees = trees.Select(
                (t SyntaxTree) -> if object.ReferenceEquals(t, baseTree) {
                    tree
                } else {
                    t
                }
            )
                .ToArray()
            let freshComp = Compilation(freshTrees){IsLibrary = true}
            let freshResult = freshComp.BindPrefix(tree, cut, options)
            Assert.Equal(DescribeResult(freshResult), DescribeResult(result))

            previous = result
        }
    }

    /// Guard 2 (#6442): When full unsealed host text is passed (so `RemovedIsSealOnly` is false and
    /// `PrefixDiagnosticClassifier` queries `fork.GetDiagnostics()`), `fork` must use delta member reuse
    /// (`ReboundBodyCount == 0` when unchanged, `1` when edited) and never fall back to a full compilation
    /// bind despite `shared { init { ... } }` and non-empty `CallEffects`. Also verifies `RemovedIsSealOnly`
    /// stays false when real code or an unterminated `//` line comment precedes a closing brace.
    @Fact
    func FullHostTextWithStaticInitAndTrailingDiagnostics_NeverFallsBackToFullRebind_AndPreservesRestOfBody() {
        let hostSource = BuildHostWithStaticInitAndTrailingDiagnostics(bodyStatements: 16, trailingDiagMethods: 6)
        let baseTree = SyntaxTree.Parse(SourceText.From(hostSource, "engine.gs"))
        let trees = List[SyntaxTree]()
        for i in 0 ... 8 {
            trees.Add(SyntaxTree.Parse(SourceText.From(BuildFiller(i, 15), "filler${i}.gs")))
        }
        trees.Add(baseTree)

        let compilation = Compilation(trees.ToArray()){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let targetMethod = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "OpenMember")
        let targetBody = targetMethod.Body!!
        let stmtEnds = CollectStatementEnds(targetBody)
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Pass full unsealed hostSource on every cut so RemovedIsSealOnly == false and fork.GetDiagnostics() runs.
        var previous PrefixBindResult? = nil
        for idx in[]int32{0, stmtEnds.Count / 2, stmtEnds.Count - 2} {
            let cut = stmtEnds[idx]
            let tree = SyntaxTree.Parse(SourceText.From(hostSource, "engine.gs"))
            using let measurements = CompilationMeasurements.Start("issue6442-full-host")
            let fork = compilation.Fork(baseTree, tree)
            let result = if previous != nil {
                fork.BindPrefix(tree, cut, options, previous, CancellationToken.None)
            } else {
                fork.BindPrefix(tree, cut, options)
            }

            Assert.NotNull(fork.PublishedBoundProgram)
            let forkReport = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, forkReport.Kind)
            Assert.Equal(0, forkReport.ReboundBodyCount)
            Assert.True(forkReport.ReusedBodyCount >= 100)

            let succReport = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, succReport.Kind)
            Assert.Equal(1, succReport.ReboundBodyCount)
            Assert.Equal(0L, measurements.GetCounter("bodies.full-program-passes"))

            let freshTrees = trees.Select(
                (t SyntaxTree) -> if object.ReferenceEquals(t, baseTree) {
                    tree
                } else {
                    t
                }
            )
                .ToArray()
            let freshComp = Compilation(freshTrees){IsLibrary = true}
            let freshResult = freshComp.BindPrefix(tree, cut, options)
            Assert.Equal(DescribeResult(freshResult), DescribeResult(result))
            previous = result
        }

        // Edge case: a `//` line comment without newline right at `cut` followed by `}` on the same line
        // must NOT skip `source.GetDiagnostics()` because the host text comments out the brace.
        let commentSrc = "package CommentCut\n\nfunc F() int32 {\n    let a = 1 // comment }\n    return a\n}\n\nfunc Trailing(s string) int32 {\n    let forced = s!!\n    return forced.Length\n}\n"
        let commentTree = SyntaxTree.Parse(SourceText.From(commentSrc, "comment.gs"))
        let commentComp = Compilation(commentTree){IsLibrary = true}
        let cutBeforeBrace = commentSrc.IndexOf("}", StringComparison.Ordinal)
        let commentRes = commentComp.BindPrefix(commentTree, cutBeforeBrace, options)
        Assert.NotNull(commentComp.PublishedBoundProgram)
        Assert.Contains(commentRes.Diagnostics, (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0536")

        // Edge case: removed statements inside a method that change a trailing caller's narrowing must
        // still be classified as FutureDependent (`rest-of-body`) when host text keeps the removed statements.
        let restOfBodySrc = "package RestOfBody\n\n" +
            "class Holder { var Item string? = nil }\n\n" +
            "func Mutator(h Holder) {\n" +
            "    let a = 1\n" +
            "    h.Item = nil\n" +
            "}\n\n" +
            "func Caller(ref s string?, h Holder) int32 {\n" +
            "    if s != nil {\n" +
            "        Mutator(h)\n" +
            "        let forced = s!!\n" +
            "        return forced.Length\n" +
            "    }\n" +
            "    return 0\n" +
            "}\n"
        let robTree = SyntaxTree.Parse(SourceText.From(restOfBodySrc, "rob.gs"))
        let robComp = Compilation(robTree){IsLibrary = true}
        let robCut = restOfBodySrc.IndexOf("let a = 1", StringComparison.Ordinal) + "let a = 1".Length
        let robResult = robComp.BindPrefix(robTree, robCut, options)
        let gs0536 = robResult.Diagnostics.FirstOrDefault((d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0536")
        Assert.NotNull(gs0536)
        let nonNullGs0536 = gs0536!!
        Assert.Equal(DiagnosticFinality.FutureDependent, nonNullGs0536.Finality)
        Assert.Equal("rest-of-body", nonNullGs0536.Reason)
    }

    /// Guard 5 (#6442): Large synthetic member scaling (N = 60 vs N = 240 statements, 4x size) with
    /// nested narrowing, LINQ extension overloads, and trailing diagnostics must scale sub-quadratically
    /// in allocations and perform strictly 1 body rebind per cut with 0 full-program passes.
    @Fact
    func LargeSyntheticMember_ScalesSubQuadratically_AndPreservesHierarchyNullability() {
        let smallAlloc = MeasureLargeMemberSteadyAlloc(bodyStatements: 60)
        let largeAlloc = MeasureLargeMemberSteadyAlloc(bodyStatements: 240)
        let ratio = float64(largeAlloc) / Math.Max(1.0, float64(smallAlloc))
        output.WriteLine(
            "Large member steady-state alloc: N=60 -> ${smallAlloc / 1024} KB, N=240 (4x) -> ${largeAlloc / 1024} KB, ratio=${ratio:F2}x"
        )
        // Linear scaling for 4x statements is <= 4x; quadratic would be ~16x.
        Assert.True(
            ratio < 6.5,
            "Expected sub-quadratic allocation scaling for 4x larger open member, got ${ratio:F2}x (N=60: ${smallAlloc}, N=240: ${largeAlloc})."
        )

        // Verify cached CLR hierarchy projection preserves exact inner nullability and cross-assembly
        // interface reachability (`IOrderedEnumerable[T]` -> `sequence[T]`) across repeated binds
        // and after ClearProcessCaches().
        let nullSrc = "package HierNull\n\n" +
            "import System.Collections.Generic\n" +
            "import System.Linq\n\n" +
            "func Check(items List[string?]) int32 {\n" +
            "    let ordered sequence[string?] = items.OrderBy((s string?) -> s?.Length ?? 0)\n" +
            "    let first = ordered.First()\n" +
            "    return first.Length\n" +
            "}\n"
        let nullTree = SyntaxTree.Parse(SourceText.From(nullSrc, "hier.gs"))
        let diags1 = Compilation(nullTree){IsLibrary = true}.GetDiagnostics()
        let diags2 = Compilation(nullTree){IsLibrary = true}.GetDiagnostics()
        Compilation.ClearProcessCaches()
        let diags3 = Compilation(nullTree){IsLibrary = true}.GetDiagnostics()
        Assert.Contains(diags1, (d Diagnostic) -> d.Id == "GS0158")
        Assert.DoesNotContain(diags1, (d Diagnostic) -> d.Id == "GS0155")
        Assert.Equal(diags1.Length, diags2.Length)
        Assert.Equal(diags1.Length, diags3.Length)
    }

    private func MeasureLargeMemberSteadyAlloc(bodyStatements int32) int64 {
        let hostSource = BuildHostWithStaticInitAndTrailingDiagnostics(bodyStatements, trailingDiagMethods: 8)
        let baseTree = SyntaxTree.Parse(SourceText.From(hostSource, "large_${bodyStatements}.gs"))
        let compilation = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = compilation.GetDiagnostics()

        let targetMethod = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "OpenMember")
        let targetBody = targetMethod.Body!!
        let stmtEnds = CollectStatementEnds(targetBody)
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)

        // Warm up check 1 near the end of the member, then measure steady-state cuts at the end.
        let cut1 = stmtEnds[stmtEnds.Count - 4]
        let t1 = SyntaxTree.Parse(
            SourceText.From(BuildSealedHostText(hostSource, targetBody, cut1), baseTree.Text.FileName)
        )
        var prev = compilation.Fork(baseTree, t1).BindPrefix(t1, cut1, options)

        let allocs = List[int64]()
        for offset in[]int32{3, 2, 1} {
            let cut = stmtEnds[stmtEnds.Count - offset]
            let tree = SyntaxTree.Parse(
                SourceText.From(BuildSealedHostText(hostSource, targetBody, cut), baseTree.Text.FileName)
            )
            using let measurements = CompilationMeasurements.Start("issue6442-scale-${bodyStatements}")
            let alloc0 = GC.GetAllocatedBytesForCurrentThread()
            let fork = compilation.Fork(baseTree, tree)
            let result = fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            let alloc = GC.GetAllocatedBytesForCurrentThread() - alloc0
            Assert.Null(fork.PublishedBoundProgram)
            let rep = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, rep.Kind)
            Assert.Equal(1, rep.ReboundBodyCount)
            Assert.Equal(0L, measurements.GetCounter("bodies.full-program-passes"))
            allocs.Add(alloc)
            prev = result
        }
        allocs.Sort()
        return allocs[allocs.Count / 2]
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87Bam5G):
    /// When `CallEffects` is empty and another file carries a fixed-phase diagnostic (causing
    /// `TryBindProgramDelta` to bail out early before `TryExpandDirtyListForCallEffectChanges`),
    /// relocated trailing diagnostics in the edited file must still be invalidated so the fallback
    /// full pass rebinds them onto the new `SourceText` and shifted span instead of reusing stale spans.
    @Fact
    func EmptyCallEffectsWithFixedPhaseDiagnostic_EarlyDeltaBailout_RebindsTrailingDiagnosticOntoNewText() {
        let otherSrc = "package EarlyBail6442\n\n" +
            "public class StaticInitDiagHost {\n" +
            "    shared {\n" +
            "        init {\n" +
            "            let msg string = \"ok\"\n" +
            "            let forced = msg!!\n" +
            "            let _ = forced.Length\n" +
            "        }\n" +
            "    }\n" +
            "}\n"
        let baseEditedSrc = "package EarlyBail6442\n\n" +
            "public class EditedHost {\n" +
            "    public func OpenMember(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let b = a + 2\n" +
            "        return b\n" +
            "    }\n\n" +
            "    public func Trailing(s string) int32 {\n" +
            "        let forced = s!!\n" +
            "        return forced.Length\n" +
            "    }\n" +
            "}\n"
        let otherTree = SyntaxTree.Parse(SourceText.From(otherSrc, "other.gs"))
        let baseEditedTree = SyntaxTree.Parse(SourceText.From(baseEditedSrc, "edited.gs"))
        let compilation = Compilation(otherTree, baseEditedTree){IsLibrary = true, IncrementalBodyReuse = true}
        let baseDiags = compilation.GetDiagnostics()
        Assert.Equal(2, baseDiags.Count((d Diagnostic) -> d.Id == "GS0536"))

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        // Cut 1: short sealed body so check 2 shifts Trailing's span forward on a new SourceText.
        let editedSrc1 = "package EarlyBail6442\n\n" +
            "public class EditedHost {\n" +
            "    public func OpenMember(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "}\n\n" +
            "    public func Trailing(s string) int32 {\n" +
            "        let forced = s!!\n" +
            "        return forced.Length\n" +
            "    }\n" +
            "}\n"
        let cut1 = editedSrc1.IndexOf("let a = x + 1", StringComparison.Ordinal) + "let a = x + 1".Length
        let tree1 = SyntaxTree.Parse(SourceText.From(editedSrc1, "edited.gs"))
        let r1 = compilation.Fork(baseEditedTree, tree1).BindPrefix(tree1, cut1, options)
        let fresh1 = Compilation(otherTree, tree1){IsLibrary = true}.BindPrefix(tree1, cut1, options)
        Assert.Equal(DescribeResult(fresh1), DescribeResult(r1))
        let expectedBangPos1 = editedSrc1.IndexOf("s!!", StringComparison.Ordinal) + 1
        let trailingDiag1 = r1
            .Diagnostics
            .Select((cd ClassifiedDiagnostic) -> cd.Diagnostic)
            .FirstOrDefault(
            (d Diagnostic) -> d.Id == "GS0536" && d.Location.FileName != nil && d.Location.FileName!!.EndsWith(
                "edited.gs",
                StringComparison.Ordinal
            )
        )
        Assert.NotNull(trailingDiag1)
        let nonNullTrailing1 = trailingDiag1!!
        Assert.True(object.ReferenceEquals(r1.SyntaxTree.Text, nonNullTrailing1.Location.Text))
        Assert.Equal(expectedBangPos1, nonNullTrailing1.Location.Span.Start)

        let editedSrc2 = "package EarlyBail6442\n\n" +
            "public class EditedHost {\n" +
            "    public func OpenMember(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        let extraPaddingVariable = a + 100\n" +
            "        let b = extraPaddingVariable + 2\n" +
            "}\n\n" +
            "    public func Trailing(s string) int32 {\n" +
            "        let forced = s!!\n" +
            "        return forced.Length\n" +
            "    }\n" +
            "}\n"
        let cut2 = editedSrc2.IndexOf("let b = extraPaddingVariable + 2", StringComparison.Ordinal) +
            "let b = extraPaddingVariable + 2".Length
        let tree2 = SyntaxTree.Parse(SourceText.From(editedSrc2, "edited.gs"))

        using let measurements = CompilationMeasurements.Start("issue6442-early-bail-reloc")
        let fork2 = compilation.Fork(baseEditedTree, tree2)
        let r2 = fork2.BindPrefix(tree2, cut2, options, r1, CancellationToken.None)
        Assert.Equal(1L, measurements.GetCounter("bodies.full-program-passes"))

        let fresh2 = Compilation(otherTree, tree2){IsLibrary = true}.BindPrefix(tree2, cut2, options)
        Assert.Equal(DescribeResult(fresh2), DescribeResult(r2))

        // Verify the trailing GS0536 diagnostic points to r2.SyntaxTree.Text (not stale r1 text) at the shifted span.
        let expectedBangPos = editedSrc2.IndexOf("s!!", StringComparison.Ordinal) + 1
        let trailingDiag = r2
            .Diagnostics
            .Select((cd ClassifiedDiagnostic) -> cd.Diagnostic)
            .FirstOrDefault(
            (d Diagnostic) -> d.Id == "GS0536" && d.Location.FileName != nil && d.Location.FileName!!.EndsWith(
                "edited.gs",
                StringComparison.Ordinal
            )
        )
        Assert.NotNull(trailingDiag)
        let nonNullTrailing = trailingDiag!!
        Assert.True(object.ReferenceEquals(r2.SyntaxTree.Text, nonNullTrailing.Location.Text))
        Assert.Equal(expectedBangPos, nonNullTrailing.Location.Span.Start)
    }
}
