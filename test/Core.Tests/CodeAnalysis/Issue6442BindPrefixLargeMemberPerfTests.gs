// <copyright file="Issue6442BindPrefixLargeMemberPerfTests.gs" company="GSharp">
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
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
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
            let freshTrees = trees
                .Select((t SyntaxTree) -> if object.ReferenceEquals(t, baseTree) { tree } else { t })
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

            let freshTrees = trees
                .Select((t SyntaxTree) -> if object.ReferenceEquals(t, baseTree) { tree } else { t })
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
    /// in compiler events and perform strictly 1 body rebind per cut with 0 full-program passes.
    @Fact
    func LargeSyntheticMember_ScalesSubQuadratically_AndPreservesHierarchyNullability() {
        // ADR-0238: compare compiler events, not allocated bytes.
        let small = MeasureLargeMemberSteadyWork(bodyStatements: 60)
        let large = MeasureLargeMemberSteadyWork(bodyStatements: 240)
        Assert.True(small.ContainsKey("binder.expressions"))
        // Linear scaling for 4x statements is <= 4x; quadratic would be ~16x.
        let violations = CompilerEventRecorder.SuperlinearCounters(small, large, maxRatio: 6.5)
        Assert.True(
            violations.Count == 0,
            "Expected sub-quadratic work for a 4x larger open member:\n" + string.Join("\n", violations)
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

    private func MeasureLargeMemberSteadyWork(bodyStatements int32) IReadOnlyDictionary[string, int64] {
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

        let work = Dictionary[string, int64](StringComparer.Ordinal)
        for offset in[]int32{3, 2, 1} {
            let cut = stmtEnds[stmtEnds.Count - offset]
            let tree = SyntaxTree.Parse(
                SourceText.From(BuildSealedHostText(hostSource, targetBody, cut), baseTree.Text.FileName)
            )
            using let events = CompilerEventRecorder("issue6442-scale-${bodyStatements}")
            let measurements = events.Measurements
            let fork = compilation.Fork(baseTree, tree)
            let result = fork.BindPrefix(tree, cut, options, prev, CancellationToken.None)
            Assert.Null(fork.PublishedBoundProgram)
            let rep = Assert.IsType[IncrementalReuseReport](result.Compilation.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, rep.Kind)
            Assert.Equal(1, rep.ReboundBodyCount)
            Assert.Equal(0L, measurements.GetCounter("bodies.full-program-passes"))
            for entry in events.Counters {
                work[entry.Key] = (if work.TryGetValue(entry.Key, out var value) { value } else { 0 }) + entry.Value
            }
            prev = result
        }
        return work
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
                (d Diagnostic) -> d.Id == "GS0536" &&
                    d.Location.FileName != nil &&
                    d.Location.FileName!!.EndsWith("edited.gs", StringComparison.Ordinal)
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
                (d Diagnostic) -> d.Id == "GS0536" &&
                    d.Location.FileName != nil &&
                    d.Location.FileName!!.EndsWith("edited.gs", StringComparison.Ordinal)
            )
        Assert.NotNull(trailingDiag)
        let nonNullTrailing = trailingDiag!!
        Assert.True(object.ReferenceEquals(r2.SyntaxTree.Text, nonNullTrailing.Location.Text))
        Assert.Equal(expectedBangPos, nonNullTrailing.Location.Span.Start)
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BbsuI):
    /// For an unbound successor of a bound fork (`f1.ReplaceSyntaxTree(tree1, tree2)`), reverting a
    /// closed method back to the origin compilation's body must pair `originScope`/`originOldTree` with
    /// the origin compilation's `BoundProgram`, never retaining `f1`'s intermediate body or diagnostics.
    @Fact
    func ChainedForkReplaceRevertingClosedMethod_RootBindPrefix_UsesOriginBodyNotIntermediateFork() {
        let baseSrc = "package ChainedRev6442\n\n" +
            "public class Target {\n" +
            "    public func Closed() int32 {\n" +
            "        return 1\n" +
            "    }\n\n" +
            "    public func Open(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        return a\n" +
            "    }\n" +
            "}\n"
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSrc, "target.gs"))
        let baseComp = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        let baseDiags = baseComp.GetDiagnostics()
        Assert.Empty(baseDiags)

        // Intermediate bound fork changes Closed() to an invalid return ("wrong") -> reports GS0155.
        let midSrc = baseSrc.Replace("return 1", "return \"wrong\"")
        let tree1 = SyntaxTree.Parse(SourceText.From(midSrc, "target.gs"))
        let f1 = baseComp.Fork(baseTree, tree1)
        let f1Diags = f1.GetDiagnostics()
        Assert.Contains(f1Diags, (d Diagnostic) -> d.Id == "GS0155")

        // Chained ReplaceSyntaxTree reverts Closed() back to `return 1` and leaves f2 unbound.
        let revertedSrc = baseSrc.Replace("let a = x + 1", "let a = x + 2")
        let tree2 = SyntaxTree.Parse(SourceText.From(revertedSrc, "target.gs"))
        let f2 = f1.ReplaceSyntaxTree(tree1, tree2)
        Assert.Null(f2.PublishedBoundProgram)

        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let cut = revertedSrc.IndexOf("let a = x + 2", StringComparison.Ordinal) + "let a = x + 2".Length
        let r2 = f2.BindPrefix(tree2, cut, options)
        let fresh = Compilation(tree2){IsLibrary = true}.BindPrefix(tree2, cut, options)

        Assert.Equal(DescribeResult(fresh), DescribeResult(r2))
        Assert.DoesNotContain(r2.Diagnostics, (cd ClassifiedDiagnostic) -> cd.Diagnostic.Id == "GS0155")

        // Also verify a valid value change (`return 1` -> `return 2` -> `return 1`) keeps the origin body (`1`, not `2`).
        let midValSrc = baseSrc.Replace("return 1", "return 2")
        let treeVal1 = SyntaxTree.Parse(SourceText.From(midValSrc, "target.gs"))
        let fVal1 = baseComp.Fork(baseTree, treeVal1)
        Assert.Empty(fVal1.GetDiagnostics())
        let treeVal2 = SyntaxTree.Parse(SourceText.From(revertedSrc, "target.gs"))
        let fVal2 = fVal1.ReplaceSyntaxTree(treeVal1, treeVal2)
        let rVal2 = fVal2.BindPrefix(treeVal2, cut, options)
        let programVal2 = Assert.IsType[BoundProgram](rVal2.Compilation.PublishedBoundProgram)
        let closedEntry = programVal2.Functions.First(
            (kv KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> kv.Key.Name == "Closed"
        )
        let retStmt = closedEntry.Value.Statements.OfType[BoundReturnStatement]().First()
        let retLit = Assert.IsType[BoundLiteralExpression](retStmt.Expression)
        Assert.Equal(1, retLit.Value)
    }

    @Fact
    func LetReceiverWarning_FollowsForkedBodyAndItsPosition() {
        let source = `struct Counter {
    var N int32
    func Change() {
        N++
    }
}
func Use() {
    let c = Counter{}
    c.Change()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "receiver.gs"))
        let compilation = Compilation(tree){IsLibrary = true}
        Assert.Equal("GS0707", Assert.Single(compilation.GetDiagnostics()).Id)
        let shiftedSource = source.Replace("N++", "let step = 1\n        N += step")
        let shifted = SyntaxTree.Parse(SourceText.From(shiftedSource, "receiver.gs"))
        let fork = compilation.Fork(tree, shifted)
        let diagnostic = Assert.Single(fork.GetDiagnostics())
        Assert.Equal("GS0707", diagnostic.Id)
        Assert.Same(shifted.Text, diagnostic.Location.Text)
        Assert.Equal(shiftedSource.IndexOf("c.Change()", StringComparison.Ordinal) + 2, diagnostic.Location.Span.Start)
        let pure = SyntaxTree.Parse(SourceText.From(source.Replace("N++", "let _ = N"), "receiver.gs"))
        Assert.Empty(compilation.Fork(tree, pure).GetDiagnostics())
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87Bbsuy):
    /// Ordinary `Fork` calls that reuse unchanged sibling bodies and `shared { init { ... } }` blocks
    /// anchored to the base syntax tree must register them for on-demand rebinding in `SemanticModel`
    /// so `GetDeclaredSymbol` and `GetTypeInfo` resolve locals queried through the new syntax tree.
    @Fact
    func OrdinaryFork_ReusedSiblingAndStaticInit_SemanticModelResolvesLocalsOnDemand() {
        let baseSrc = "package ForkSem6442\n\n" +
            "public class Host {\n" +
            "    shared {\n" +
            "        private var Seed int32 = 0\n" +
            "        init {\n" +
            "            let initLocal = 42\n" +
            "            Seed = initLocal\n" +
            "        }\n" +
            "    }\n\n" +
            "    public func Edited(x int32) int32 {\n" +
            "        return x + 1\n" +
            "    }\n\n" +
            "    public func Sibling(y int32) int32 {\n" +
            "        let sibLocal = y + 2\n" +
            "        return sibLocal\n" +
            "    }\n" +
            "}\n"
        let editedSrc = baseSrc.Replace("return x + 1", "let delta = 10\n        return x + delta")
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSrc, "host.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSrc, "host.gs"))

        let baseComp = Compilation(baseTree){IsLibrary = true, IncrementalBodyReuse = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Empty(fork.GetDiagnostics())
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(1, report.ReboundBodyCount)
        Assert.Equal(1, report.ReusedBodyCount)

        let model = fork.GetSemanticModel(editedTree)

        // Query local inside the reused unchanged sibling method through editedTree's syntax node.
        let sibMethod = editedTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Sibling")
        let sibLocalDecl = sibMethod.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        let sibLocalSym = model.GetDeclaredSymbol(sibLocalDecl)
        Assert.NotNull(sibLocalSym)
        Assert.Equal("sibLocal", sibLocalSym!!.Name)
        Assert.Equal("int32", model.GetTypeInfo(sibLocalDecl.Initializer!!).Type?.Name)

        // Query local inside the reused unchanged `shared { init { ... } }` block through editedTree's syntax node.
        let initBlock = editedTree.Root.DescendantNodes().OfType[StaticInitializerBlockSyntax]().First()
        let initLocalDecl = initBlock.DescendantNodes().OfType[VariableDeclarationSyntax]().First()
        let initLocalSym = model.GetDeclaredSymbol(initLocalDecl)
        Assert.NotNull(initLocalSym)
        Assert.Equal("initLocal", initLocalSym!!.Name)
        Assert.Equal("int32", model.GetTypeInfo(initLocalDecl.Initializer!!).Type?.Name)
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BclEy):
    /// Inserting lines in `Add` before an unchanged `Mul` (and `shared { init { ... } }`) in an
    /// ordinary `Fork` must emit Portable PDB sequence points and document checksums identical to a
    /// fresh compilation, while leaving the base compilation's own PDB unmutated.
    @Fact
    func OrdinaryFork_PortablePdbEmit_MatchesFreshSequencePointsAndDocumentChecksum() {
        let baseSrcA = "package PdbFork6442\n\n" +
            "public class MathOps {\n" +
            "    public func Add(x int32, y int32) int32 {\n" +
            "        return x + y\n" +
            "    }\n\n" +
            "    public func Mul(x int32, y int32) int32 {\n" +
            "        let prod = x * y\n" +
            "        return prod\n" +
            "    }\n\n" +
            "    shared {\n" +
            "        private var Seed int32 = 0\n" +
            "        init {\n" +
            "            let initVal = 7\n" +
            "            Seed = initVal\n" +
            "        }\n" +
            "    }\n" +
            "}\n"
        let srcB = "package PdbFork6442\n\n" +
            "public class Other {\n" +
            "    public func Constant() int32 {\n" +
            "        return 42\n" +
            "    }\n" +
            "}\n"
        let editedSrcA = baseSrcA.Replace(
            "        return x + y",
            "        let line1 = x + 1\n        let line2 = line1 + 2\n        let line3 = line2 + y\n        return line3"
        )

        let baseTreeA = SyntaxTree.Parse(SourceText.From(baseSrcA, "A.gs"))
        let editedTreeA = SyntaxTree.Parse(SourceText.From(editedSrcA, "A.gs"))
        let treeB = SyntaxTree.Parse(SourceText.From(srcB, "B.gs"))

        let baseComp = Compilation(baseTreeA, treeB){
            AssemblyName = "PdbFork6442",
            IsLibrary = true,
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        Assert.Empty(baseComp.GetDiagnostics())
        let basePdbBefore = DescribePortablePdb(EmitPdbBytes(baseComp))

        let fork = baseComp.Fork(baseTreeA, editedTreeA)
        fork.DebugInformation = DebugInformationOptions(){
            Format = DebugInformationFormat.Portable,
            Deterministic = true
        }
        Assert.Empty(fork.GetDiagnostics())
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(1, report.ReboundBodyCount)
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(Binder.HasStaleTreeBodiesForEmit(fork.PublishedBoundProgram!!))
        forkOverlay.Dispose()

        let fresh = Compilation(editedTreeA, treeB){
            AssemblyName = "PdbFork6442",
            IsLibrary = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }

        let forkPdb = DescribePortablePdb(EmitPdbBytes(fork))
        let freshPdb = DescribePortablePdb(EmitPdbBytes(fresh))
        let basePdbAfter = DescribePortablePdb(EmitPdbBytes(baseComp))

        // Fork PDB must match fresh PDB identically (single A.gs document with updated SHA-256 checksum
        // and shifted sequence-point line numbers for unchanged Mul and .cctor).
        Assert.Equal(freshPdb, forkPdb)
        Assert.NotEqual(basePdbBefore, forkPdb)
        // Base compilation must remain completely unmutated.
        Assert.Equal(basePdbBefore, basePdbAfter)
    }

    private func EmitPdbBytes(compilation Compilation) []uint8 {
        using let pe = MemoryStream()
        using let pdb = MemoryStream()
        let result = compilation.Emit(pe, pdb, refStream: nil, assemblyName: "PdbFork6442")
        Assert.True(result.Success)
        Assert.True(pdb.Length > 0)
        return pdb.ToArray()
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
                    let docName = if docNames.TryGetValue(sp.Document, out var n) { n } else { "" }
                    sb.Append(
                        "  SP|${sp.Offset}|${docName}|${sp.StartLine}:${sp.StartColumn}-${sp.EndLine}:${sp.EndColumn}\n"
                    )
                }
            }
        }
        return sb.ToString()
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BclFd):
    /// Mutating `Nullability` from `PlatformTypes` to `Oblivious` on an already-bound host compilation
    /// must not allow root `BindPrefix` to reuse the stale `PlatformTypes` bound program and retain a
    /// trailing `GS0536` diagnostic that a fresh `Oblivious` bind omits.
    @Fact
    func BoundHostOptionChange_NullabilityPlatformTypesToOblivious_RootBindPrefixMatchesFreshBind() {
        let src = "package OptChange6442\n\n" +
            "public class Host {\n" +
            "    public func Open(x int32) int32 {\n" +
            "        let a = x + 1\n" +
            "        return a\n" +
            "    }\n\n" +
            "    public func Trailing(s string) int32 {\n" +
            "        let forced = s!!\n" +
            "        return forced.Length\n" +
            "    }\n" +
            "}\n"
        let tree = SyntaxTree.Parse(SourceText.From(src, "host.gs"))
        let comp = Compilation(tree){IsLibrary = true, Nullability = NullabilityMode.PlatformTypes}
        let initialDiags = comp.GetDiagnostics()
        Assert.Contains(initialDiags, (d Diagnostic) -> d.Id == "GS0536")

        // Mutate host Nullability without invalidating its cached bound state, then run root BindPrefix.
        comp.Nullability = NullabilityMode.Oblivious
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let cut = src.IndexOf("let a = x + 1", StringComparison.Ordinal) + "let a = x + 1".Length

        let reusedResult = comp.BindPrefix(tree, cut, options)
        let freshResult = Compilation(tree){IsLibrary = true, Nullability = NullabilityMode.Oblivious}.BindPrefix(
            tree,
            cut,
            options
        )

        Assert.Equal(DescribeResult(freshResult), DescribeResult(reusedResult))
        Assert.DoesNotContain(reusedResult.Diagnostics, (cd ClassifiedDiagnostic) -> cd.Diagnostic.Id == "GS0536")
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BeT3Z):
    /// Debug/PDB emission of an ordinary `Fork` when the channel runtime is available and another file
    /// contains a suspending function must preserve hidden suspension Context rewrites on unchanged callers
    /// and match a fresh compilation's emitted PE and Portable PDB identically.
    @Fact
    func OrdinaryFork_PortablePdbEmit_SuspendingCrossFileCaller_MatchesFreshEmitAndPdb() {
        let channelsDll = Path.Combine(AppContext.BaseDirectory, "Gsharp.Runtime.Channels.dll")
        Assert.True(File.Exists(channelsDll), "Expected Gsharp.Runtime.Channels.dll in test output directory.")
        let refs = ReferenceResolver.WithRuntimeReferences([]string{channelsDll})

        let chanSrc = "package SuspPdb6442\n\n" +
            "public func Pause(ch chan[int32]) int32 {\n" +
            "    return <-ch\n" +
            "}\n"
        let baseCallersSrc = "package SuspPdb6442\n\n" +
            "public func Edited(x int32) int32 {\n" +
            "    return x + 1\n" +
            "}\n\n" +
            "public func Caller(ch chan[int32]) int32 {\n" +
            "    let v = Pause(ch)\n" +
            "    return v + 1\n" +
            "}\n"
        let editedCallersSrc = baseCallersSrc.Replace(
            "    return x + 1",
            "    let a = x + 1\n    let b = a + 2\n    return b"
        )

        let chanTree = SyntaxTree.Parse(SourceText.From(chanSrc, "chan.gs"))
        let baseTree = SyntaxTree.Parse(SourceText.From(baseCallersSrc, "callers.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedCallersSrc, "callers.gs"))

        let baseComp = Compilation(refs, chanTree, baseTree){
            AssemblyName = "SuspPdb6442",
            IsLibrary = true,
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(baseTree, editedTree)
        fork.DebugInformation = DebugInformationOptions(){
            Format = DebugInformationFormat.Portable,
            Deterministic = true
        }
        Assert.Empty(fork.GetDiagnostics())
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(Binder.HasStaleTreeBodiesForEmit(fork.PublishedBoundProgram!!))
        forkOverlay.Dispose()

        let fresh = Compilation(refs, chanTree, editedTree){
            AssemblyName = "SuspPdb6442",
            IsLibrary = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }

        let (forkPe, forkPdb) = EmitPeAndPdbBytes(fork, "SuspPdb6442")
        let (freshPe, freshPdb) = EmitPeAndPdbBytes(fresh, "SuspPdb6442")
        Assert.Equal(freshPe, forkPe)
        Assert.Equal(DescribePortablePdb(freshPdb), DescribePortablePdb(forkPdb))
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BeT4K):
    /// Debug/PDB emission of an ordinary `Fork` when an unchanged sibling contains `adapt[I](source)`
    /// must emit valid adapter types/metadata and match a fresh compilation's PE and Portable PDB.
    @Fact
    func OrdinaryFork_PortablePdbEmit_UnchangedSiblingWithStructuralAdapter_MatchesFreshEmitAndPdb() {
        let baseSrc = "package AdaptPdb6442\n\n" +
            "public interface IGreeter {\n" +
            "    func Greet() int32;\n" +
            "}\n\n" +
            "public class Source {\n" +
            "    public func Greet() int32 {\n" +
            "        return 7\n" +
            "    }\n" +
            "}\n\n" +
            "public class Host {\n" +
            "    public func Edited(x int32) int32 {\n" +
            "        return x + 1\n" +
            "    }\n\n" +
            "    public func UseAdapter(s Source) int32 {\n" +
            "        let g = adapt[IGreeter](s)\n" +
            "        return g.Greet()\n" +
            "    }\n" +
            "}\n"
        let editedSrc = baseSrc.Replace(
            "        return x + 1",
            "        let p = x + 1\n        let q = p + 2\n        return q"
        )
        let baseTree = SyntaxTree.Parse(SourceText.From(baseSrc, "adapter.gs"))
        let editedTree = SyntaxTree.Parse(SourceText.From(editedSrc, "adapter.gs"))

        let baseComp = Compilation(baseTree){
            AssemblyName = "AdaptPdb6442",
            IsLibrary = true,
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(baseTree, editedTree)
        fork.DebugInformation = DebugInformationOptions(){
            Format = DebugInformationFormat.Portable,
            Deterministic = true
        }
        Assert.Empty(fork.GetDiagnostics())
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(1, report.ReboundBodyCount)
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(Binder.HasStaleTreeBodiesForEmit(fork.PublishedBoundProgram!!))
        forkOverlay.Dispose()

        let fresh = Compilation(editedTree){
            AssemblyName = "AdaptPdb6442",
            IsLibrary = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.Portable, Deterministic = true}
        }

        let (forkPe, forkPdb) = EmitPeAndPdbBytes(fork, "AdaptPdb6442")
        let (freshPe, freshPdb) = EmitPeAndPdbBytes(fresh, "AdaptPdb6442")
        Assert.Equal(freshPe, forkPe)
        Assert.Equal(DescribePortablePdb(freshPdb), DescribePortablePdb(forkPdb))
    }

    private func EmitPeAndPdbBytes(compilation Compilation, assemblyName string)(Pe[]uint8, Pdb[]uint8) {
        using let pe = MemoryStream()
        using let pdb = MemoryStream()
        let result = compilation.Emit(pe, pdb, refStream: nil, assemblyName: assemblyName)
        Assert.True(result.Success, string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.ToString())))
        Assert.True(pe.Length > 0)
        Assert.True(pdb.Length > 0)
        return (pe.ToArray(), pdb.ToArray())
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BeT45):
    /// Cutting immediately before `func` inside an unterminated `///` documentation comment must not set
    /// `RemovedIsSealOnly`, so the commented-out method's `GS0536` is classified as `FutureDependent`
    /// (`rest-of-body`) rather than `Final`.
    @Fact
    func CutInsideDocumentationCommentBeforeKeptMethod_ClassifiesKeptDiagnosticAsRestOfBody() {
        let src = "package DocCut6442\n/// func Bad(s string) string -> s!!\n"
        let tree = SyntaxTree.Parse(SourceText.From(src, "doccut.gs"))
        let cut = src.IndexOf("func", StringComparison.Ordinal)
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let comp = Compilation(tree){IsLibrary = true}
        let result = comp.BindPrefix(tree, cut, options)

        let gs0536 = result.Diagnostics.FirstOrDefault((cd ClassifiedDiagnostic) -> cd.Diagnostic.Id == "GS0536")
        Assert.NotNull(gs0536)
        let nonNull = gs0536!!
        Assert.Equal(DiagnosticFinality.FutureDependent, nonNull.Finality)
        Assert.Equal("rest-of-body", nonNull.Reason)
    }

    /// Regression guards for PR #6445 review finding (thread PRRT_kwDOCzQNb87BhZRT):
    /// Cutting between the characters of a comment opener (`//` or `/*`) must not set
    /// `RemovedIsSealOnly`, so re-lexing the kept suffix cannot misclassify exposed diagnostics as `Final`.
    @Fact
    func CutSplittingLineCommentOpener_ClassifiesKeptDiagnosticAsRestOfBody() {
        let src = "package LineCommentSplit6442\n// ; func Bad(s string) string -> s!!\n"
        let tree = SyntaxTree.Parse(SourceText.From(src, "linesplit.gs"))
        let cut = src.IndexOf("//", StringComparison.Ordinal) + 1
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let comp = Compilation(tree){IsLibrary = true}
        let result = comp.BindPrefix(tree, cut, options)

        let gs0536 = result.Diagnostics.FirstOrDefault((cd ClassifiedDiagnostic) -> cd.Diagnostic.Id == "GS0536")
        Assert.NotNull(gs0536)
        let nonNull = gs0536!!
        Assert.Equal(DiagnosticFinality.FutureDependent, nonNull.Finality)
        Assert.Equal("rest-of-body", nonNull.Reason)
    }

    @Fact
    func CutSplittingBlockCommentOpener_ClassifiesKeptDiagnosticAsRestOfBody() {
        let src = "package BlockCommentSplit6442\n/* ; func Bad(s string) string -> s!! */"
        let tree = SyntaxTree.Parse(SourceText.From(src, "blocksplit.gs"))
        let cut = src.IndexOf("/*", StringComparison.Ordinal) + 1
        let options = PrefixBindOptions(PrefixRemainder.KeepDeclarations, false)
        let comp = Compilation(tree){IsLibrary = true}
        let result = comp.BindPrefix(tree, cut, options)

        let gs0536 = result.Diagnostics.FirstOrDefault((cd ClassifiedDiagnostic) -> cd.Diagnostic.Id == "GS0536")
        Assert.NotNull(gs0536)
        let nonNull = gs0536!!
        Assert.Equal(DiagnosticFinality.FutureDependent, nonNull.Finality)
        Assert.Equal("rest-of-body", nonNull.Reason)
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87Bh1GP):
    /// After binding under `PlatformTypes`, changing `Nullability` to `Oblivious` and calling ordinary
    /// `Fork` on an edit to another method must not reuse `Closed`'s cached `GS0155` diagnostic.
    @Fact
    func OrdinaryForkAfterNullabilityOptionChange_PlatformTypesToOblivious_MatchesFreshBind() {
        let original = "package ForkOpt6442\n\n" +
            "class Holder {\n" +
            "    func Closed() {\n" +
            "        var value string = nil\n" +
            "    }\n\n" +
            "    func Other() int32 {\n" +
            "        return 1\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "forkopt.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "forkopt.gs"))

        let baseComp = Compilation(oldTree){IsLibrary = true, Nullability = NullabilityMode.PlatformTypes}
        let baseDiags = baseComp.GetDiagnostics()
        Assert.Contains(baseDiags, (d Diagnostic) -> d.Id == "GS0155")

        baseComp.Nullability = NullabilityMode.Oblivious
        let fork = baseComp.Fork(oldTree, newTree)
        let forkDiags = fork.GetDiagnostics()

        let fresh = Compilation(newTree){IsLibrary = true, Nullability = NullabilityMode.Oblivious}
        let freshDiags = fresh.GetDiagnostics()

        Assert.DoesNotContain(forkDiags, (d Diagnostic) -> d.Id == "GS0155")
        Assert.Equal(
            freshDiags
                .Select((d Diagnostic) -> "${d.Id}|${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Message}")
                .ToArray(),
            forkDiags
                .Select((d Diagnostic) -> "${d.Id}|${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Message}")
                .ToArray()
        )
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BkrrY):
    /// Inserting a line before an unchanged `@Oblivious` sibling shifts its `PlatformCheckMessage`
    /// line number; even with `DebugInformationFormat.None`, fork emission must match a fresh
    /// compilation byte-for-byte.
    @Fact
    func OrdinaryFork_NonDebugEmit_ShiftedObliviousPlatformCheckMessage_MatchesFreshEmit() {
        let original = "package NonDebugOblivious6442\n\n" +
            "public class Holder {\n" +
            "    public func Edited(x int32) int32 {\n" +
            "        return x + 1\n" +
            "    }\n\n" +
            "    @Oblivious\n" +
            "    public func Sibling(s string) int32 {\n" +
            "        return s.Length\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("        return x + 1\n", "        let y = x + 1\n        return y\n")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "oblivious.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "oblivious.gs"))

        let baseComp = Compilation(oldTree){
            AssemblyName = "NonDebugOblivious6442",
            IsLibrary = true,
            PlatformNilChecks = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.None, Deterministic = true}
        }
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(oldTree, newTree)
        fork.DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.None, Deterministic = true}
        Assert.Empty(fork.GetDiagnostics())
        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(1, report.ReboundBodyCount)
        using let forkOverlay = fork.EnterSymbolOverlay()
        Assert.True(Binder.HasStaleTreeBodiesForEmit(fork.PublishedBoundProgram!!))
        forkOverlay.Dispose()

        let fresh = Compilation(newTree){
            AssemblyName = "NonDebugOblivious6442",
            IsLibrary = true,
            PlatformNilChecks = true,
            DebugInformation = DebugInformationOptions(){Format = DebugInformationFormat.None, Deterministic = true}
        }

        let forkPe = EmitPeOnlyBytes(fork, "NonDebugOblivious6442")
        let freshPe = EmitPeOnlyBytes(fresh, "NonDebugOblivious6442")
        Assert.Equal(freshPe, forkPe)
    }

    private func EmitPeOnlyBytes(compilation Compilation, assemblyName string) []uint8 {
        using let pe = MemoryStream()
        let result = compilation.Emit(pe, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
        Assert.True(result.Success, string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.ToString())))
        Assert.True(pe.Length > 0)
        return pe.ToArray()
    }

    /// Regression guard for fork/BindPrefix `SemanticModel.GetBoundNode` symbol/type materialization
    /// (caught by `Issue6231ConditionalCompilationTests`): `GetBoundNode` must return materialized
    /// fork-view symbols and types matching `GetDeclaredSymbol`, `GetSymbolInfo`, and `GetTypeInfo`,
    /// with stable reference identity across repeated queries.
    @Fact
    func ForkAndPrefix_GetBoundNode_MaterializesSymbolsMatchingSemanticModel() {
        let original = "package ForkBoundNode6442\n\n" +
            "class Item { }\n" +
            "func Make() Item? -> Item()\n" +
            "func Use(item Item?) int32 {\n" +
            "    let a = Make()\n" +
            "    let b = item\n" +
            "    return 1\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "boundnode.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "boundnode.gs"))

        let baseComp = Compilation(oldTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(oldTree, newTree)
        Assert.Empty(fork.GetDiagnostics())
        let forkModel = fork.GetSemanticModel(newTree)
        let makeDecl = newTree
            .Root
            .Members
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Make")
        let useDecl = newTree
            .Root
            .Members
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Use")
        let makeSym = Assert.IsAssignableFrom[FunctionSymbol](forkModel.GetDeclaredSymbol(makeDecl))
        let makeCall = useDecl.DescendantNodesAndSelf().OfType[CallExpressionSyntax]().Single()
        let boundCall = Assert.IsAssignableFrom[BoundCallOperationExpression](forkModel.GetBoundNode(makeCall))
        Assert.Same(makeSym, boundCall.CalledFunction)
        Assert.Same(boundCall, forkModel.GetBoundNode(makeCall))

        let itemParam = useDecl.Parameters.Single()
        let itemParamSym = Assert.IsAssignableFrom[VariableSymbol](forkModel.GetDeclaredSymbol(itemParam))
        let itemRef = useDecl
            .DescendantNodesAndSelf()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.Text == "item")
        let boundItem = Assert.IsAssignableFrom[BoundExpression](forkModel.GetBoundNode(itemRef))
        Assert.Equal(itemParamSym.Type, boundItem.Type)
        Assert.Same(itemParamSym, forkModel.GetSymbolInfo(itemRef).Symbol)
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BmIIg):
    /// An in-place `ReplaceSyntaxTree` successor preserves `ReusedGlobalScope`'s options snapshot;
    /// mutating `Nullability` from `PlatformTypes` to `Oblivious` before the successor's first bind
    /// must discard stale `PlatformTypes` signatures (`func Closed() string -> nil`) and match a fresh bind.
    @Fact
    func ReplaceSyntaxTreeSuccessorOptionChange_PlatformTypesToOblivious_MatchesFreshBind() {
        let original = "package ReplaceOpt6442\n\n" +
            "class Holder {\n" +
            "    func Closed() string -> nil\n\n" +
            "    func Other() int32 {\n" +
            "        return 1\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "replaceopt.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "replaceopt.gs"))

        let baseComp = Compilation(oldTree){IsLibrary = true, Nullability = NullabilityMode.PlatformTypes}
        Assert.Contains(baseComp.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")

        let successor = baseComp.ReplaceSyntaxTree(oldTree, newTree)
        successor.Nullability = NullabilityMode.Oblivious
        let succDiags = successor.GetDiagnostics()

        let fresh = Compilation(newTree){IsLibrary = true, Nullability = NullabilityMode.Oblivious}
        let freshDiags = fresh.GetDiagnostics()

        Assert.DoesNotContain(succDiags, (d Diagnostic) -> d.Id == "GS0155")
        Assert.Equal(
            freshDiags
                .Select((d Diagnostic) -> "${d.Id}|${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Message}")
                .ToArray(),
            succDiags
                .Select((d Diagnostic) -> "${d.Id}|${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Message}")
                .ToArray()
        )
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87BmIJN):
    /// `SemanticModel.GetBoundNode` on a forked compilation must materialize CLR generic creations
    /// (`List[Item]()`), unary operator types (`item!!`), field-assignment symbols (`this.Current = ...`),
    /// and loop declarations (`for elem in list`) so they agree with `GetTypeInfo`, `GetSymbolInfo`,
    /// and `GetDeclaredSymbol`.
    @Fact
    func Fork_GetBoundNode_MaterializesGenericClrCtorUnaryFieldAssignAndLoopDecl() {
        let original = "package ForkBoundAll6442\n\n" +
            "import System.Collections.Generic\n\n" +
            "class Item { }\n" +
            "class Holder {\n" +
            "    public var Current Item? = nil\n" +
            "    public func Edited() int32 {\n" +
            "        return 1\n" +
            "    }\n" +
            "    public func Run(item Item?) int32 {\n" +
            "        let list = List[Item]()\n" +
            "        let forced = item!!\n" +
            "        this.Current = forced\n" +
            "        list.Add(forced)\n" +
            "        let items = slice[Item]{forced}\n" +
            "        for elem in items {\n" +
            "            let _ = elem\n" +
            "        }\n" +
            "        return list.Count\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "boundall.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "boundall.gs"))

        let baseComp = Compilation(oldTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics())

        let fork = baseComp.Fork(oldTree, newTree)
        Assert.Empty(fork.GetDiagnostics())
        let model = fork.GetSemanticModel(newTree)

        let holderDecl = newTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Holder")
        let currentFieldDecl = holderDecl.Fields.Single()
        let currentFieldSym = Assert.IsAssignableFrom[FieldSymbol](model.GetDeclaredSymbol(currentFieldDecl.Identifier))

        let runDecl = holderDecl.Methods.Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Run")

        // 1. Generic CLR constructor creation `List[Item]()`
        let listInit = runDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "list")
            .Initializer!!
        let boundListCtor = Assert.IsAssignableFrom[BoundExpression](model.GetBoundNode(listInit))
        Assert.Equal(model.GetTypeInfo(listInit).Type, boundListCtor.Type)

        // 2. Unary operator `item!!`
        let forcedInit = runDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "forced")
            .Initializer!!
        let boundUnary = Assert.IsAssignableFrom[BoundUnaryExpression](model.GetBoundNode(forcedInit))
        Assert.Equal(model.GetTypeInfo(forcedInit).Type, boundUnary.Type)
        Assert.Equal(model.GetTypeInfo(forcedInit).Type, boundUnary.Op.Type)

        // 3. Field assignment `this.Current = forced`
        let assignSyntax = runDecl.DescendantNodesAndSelf().OfType[FieldAssignmentExpressionSyntax]().Single()
        let boundFieldAssign = Assert.IsAssignableFrom[BoundFieldAssignmentExpression](model.GetBoundNode(assignSyntax))
        Assert.Same(currentFieldSym, boundFieldAssign.Field)
        Assert.Equal(model.GetTypeInfo(assignSyntax).Type, boundFieldAssign.Type)

        // 4. Loop declaration `for elem in items` (both the anchored enumerator declaration and loop variable)
        let itemDecl = newTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Item")
        let itemSym = Assert.IsAssignableFrom[StructSymbol](model.GetDeclaredSymbol(itemDecl))
        let forRangeSyntax = runDecl.DescendantNodesAndSelf().OfType[ForRangeStatementSyntax]().Single()
        let elemDeclSym = Assert.IsAssignableFrom[VariableSymbol](
            model.GetDeclaredSymbol(forRangeSyntax.FirstIdentifier)
        )
        let boundForRange = Assert.IsAssignableFrom[BoundVariableDeclaration](model.GetBoundNode(forRangeSyntax))
        let enumType = Assert.IsType[ImportedTypeSymbol](boundForRange.Variable.Type)
        Assert.Same(itemSym, enumType.TypeArguments[0])
        let elemUse = forRangeSyntax
            .DescendantNodesAndSelf()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.Text == "elem")
        let boundElemUse = Assert.IsAssignableFrom[BoundVariableExpression](model.GetBoundNode(elemUse))
        Assert.Same(elemDeclSym, boundElemUse.Variable)
        Assert.Equal(elemDeclSym.Type, boundElemUse.Type)
        Assert.Same(itemSym, boundElemUse.Type)
    }

    /// Regression guards for PR #6445 review findings (threads PRRT_kwDOCzQNb87BoGih,
    /// PRRT_kwDOCzQNb87BoGjN, and PRRT_kwDOCzQNb87BoGjw):
    /// 1. Forked `Enumerable.Empty[Item]()` must not mutate the base compilation's shared
    ///    `ImportedFunctionSymbol` and must expose the materialized return type matching `GetTypeInfo`.
    /// 2. Forked generic CLR constructor with `ref` argument (`Span[Item](ref item)`) must preserve
    ///    `ArgumentRefKinds` and `ConstructorGroup` on the materialized `BoundClrConstructorCallExpression`.
    /// 3. Forked function literal `(x Item) -> x` must materialize `literal.Body` through the same cache
    ///    so `literal.Function.Parameters[0]` is `ReferenceEquals` to the variable read inside `literal.Body`.
    @Fact
    func Fork_GetBoundNode_ImportedGenericCallClrRefCtorAndLambdaBody_StayIsolatedAndConsistent() {
        let original = "package ForkBoundIso6442\n\n" +
            "import System\n" +
            "import System.Linq\n\n" +
            "class Item { }\n" +
            "class Holder {\n" +
            "    public func Edited() int32 {\n" +
            "        return 1\n" +
            "    }\n" +
            "    public func Run(item Item) int32 {\n" +
            "        var local = item\n" +
            "        let empty = Enumerable.Empty[Item]()\n" +
            "        let sp = Span[Item](ref local)\n" +
            "        let fn = (x Item) -> x\n" +
            "        let _ = fn(item)\n" +
            "        return sp.Length + empty.Count()\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "boundiso.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "boundiso.gs"))

        let baseComp = Compilation(oldTree){IsLibrary = true, RecordMemberGroups = true}
        Assert.Empty(baseComp.GetDiagnostics())
        let baseModel = baseComp.GetSemanticModel(oldTree)
        let baseItemDecl = oldTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Item")
        let baseItemSym = Assert.IsAssignableFrom[StructSymbol](baseModel.GetDeclaredSymbol(baseItemDecl))
        let baseRunDecl = oldTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Holder")
            .Methods
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Run")
        let baseEmptyInit = baseRunDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "empty")
            .Initializer!!
        let baseEmptyBound = Assert.IsAssignableFrom[BoundImportedCallExpression](baseModel.GetBoundNode(baseEmptyInit))
        let baseSpanInit = baseRunDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "sp")
            .Initializer!!
        let baseSpanBound = Assert.IsAssignableFrom[BoundClrConstructorCallExpression](
            baseModel.GetBoundNode(baseSpanInit)
        )

        let fork = baseComp.Fork(oldTree, newTree)
        Assert.Empty(fork.GetDiagnostics())
        let forkModel = fork.GetSemanticModel(newTree)
        let forkItemDecl = newTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Item")
        let forkItemSym = Assert.IsAssignableFrom[StructSymbol](forkModel.GetDeclaredSymbol(forkItemDecl))
        Assert.NotSame(baseItemSym, forkItemSym)

        let forkRunDecl = newTree
            .Root
            .Members
            .OfType[StructDeclarationSyntax]()
            .Single((c StructDeclarationSyntax) -> c.Identifier.Text == "Holder")
            .Methods
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Run")

        // 1. Imported generic call `Enumerable.Empty[Item]()`: materialized return type + base unmutated
        let forkEmptyInit = forkRunDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "empty")
            .Initializer!!
        let forkEmptyBound = Assert.IsAssignableFrom[BoundImportedCallExpression](forkModel.GetBoundNode(forkEmptyInit))
        Assert.Equal(forkModel.GetTypeInfo(forkEmptyInit).Type, forkEmptyBound.Type)
        Assert.NotSame(baseEmptyBound.Function, forkEmptyBound.Function)
        Assert.Same(baseItemSym, baseEmptyBound.Function.SignatureMethodTypeArguments[0])
        Assert.Same(forkItemSym, forkEmptyBound.Function.SignatureMethodTypeArguments[0])
        Assert.Same(forkEmptyBound.Function, forkModel.GetSymbolInfo(forkEmptyInit).Symbol)

        // 2. CLR ref constructor `Span[Item](ref local)`: ArgumentRefKinds + ConstructorGroup preserved
        let forkSpanInit = forkRunDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "sp")
            .Initializer!!
        let forkSpanBound = Assert.IsAssignableFrom[BoundClrConstructorCallExpression](
            forkModel.GetBoundNode(forkSpanInit)
        )
        Assert.Equal(forkModel.GetTypeInfo(forkSpanInit).Type, forkSpanBound.Type)
        Assert.Equal(baseSpanBound.ArgumentRefKinds.ToArray(), forkSpanBound.ArgumentRefKinds.ToArray())
        Assert.Contains(RefKind.Ref, forkSpanBound.ArgumentRefKinds)
        Assert.Equal(baseSpanBound.ConstructorGroup.Length, forkSpanBound.ConstructorGroup.Length)

        // 3. Function literal `(x Item) -> x`: materialized body references the materialized parameter
        let forkFnInit = forkRunDecl
            .DescendantNodesAndSelf()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "fn")
            .Initializer!!
        let forkLambdaBound = Assert.IsAssignableFrom[BoundFunctionLiteralExpression](
            forkModel.GetBoundNode(forkFnInit)
        )
        let lambdaParam = forkLambdaBound.Function.Parameters[0]
        Assert.Same(forkItemSym, lambdaParam.Type)
        let returnStmt = Assert.IsType[BoundReturnStatement](forkLambdaBound.Body.Statements.Single())
        let bodyVarRead = Assert.IsType[BoundVariableExpression](returnStmt.Expression)
        Assert.Same(lambdaParam, bodyVarRead.Variable)
        let bodyXSyntax = forkFnInit
            .DescendantNodesAndSelf()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.Text == "x")
        Assert.Same(bodyVarRead, forkModel.GetBoundNode(bodyXSyntax))
    }

    /// Regression guard for PR #6445 review finding (thread PRRT_kwDOCzQNb87Bo6j2):
    /// Materializing an `ImportedClassSymbol` in a fork must preserve `FamilyAccessBase` so
    /// protected static lookup through the cloned `ImportedClass` still succeeds.
    @Fact
    func Fork_MaterializedImportedClass_PreservesFamilyAccessBaseForProtectedStaticLookup() {
        let original = "package ForkFamily6442\n\n" +
            "import GSharp.Core.Tests.CodeAnalysis\n\n" +
            "class Item { }\n" +
            "class Derived : Issue6442ProtectedStaticBase[Item] {\n" +
            "    public func Edited() int32 {\n" +
            "        return 1\n" +
            "    }\n" +
            "    public func CallSecret(x Item) Item {\n" +
            "        return Issue6442ProtectedStaticBase[Item].Secret(x)\n" +
            "    }\n" +
            "}\n"
        let edited = original.Replace("return 1", "return 2")
        let oldTree = SyntaxTree.Parse(SourceText.From(original, "family6442.gs"))
        let newTree = SyntaxTree.Parse(SourceText.From(edited, "family6442.gs"))

        using let resolver = ReferenceResolver.WithReferences(
            []string{typeof(Issue6442ProtectedStaticBase[object]).Assembly.Location}
        )
        let baseComp = Compilation(resolver, oldTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics())
        let baseModel = baseComp.GetSemanticModel(oldTree)
        let baseCallSyntax = oldTree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((c CallExpressionSyntax) -> c.Identifier.Text == "Secret")
        let baseBoundCall = Assert.IsAssignableFrom[BoundImportedCallExpression](baseModel.GetBoundNode(baseCallSyntax))
        Assert.NotNull(baseBoundCall.Function.ImportedClass.FamilyAccessBase)
        Assert.True(baseBoundCall.Function.ImportedClass.HasVisibleStaticMethod("Secret"))

        let fork = baseComp.Fork(oldTree, newTree)
        Assert.Empty(fork.GetDiagnostics())
        let forkModel = fork.GetSemanticModel(newTree)
        let forkCallSyntax = newTree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((c CallExpressionSyntax) -> c.Identifier.Text == "Secret")
        let forkBoundCall = Assert.IsAssignableFrom[BoundImportedCallExpression](forkModel.GetBoundNode(forkCallSyntax))
        Assert.NotSame(baseBoundCall.Function.ImportedClass, forkBoundCall.Function.ImportedClass)
        Assert.Equal(
            baseBoundCall.Function.ImportedClass.FamilyAccessBase,
            forkBoundCall.Function.ImportedClass.FamilyAccessBase
        )
        Assert.True(forkBoundCall.Function.ImportedClass.HasVisibleStaticMethod("Secret"))
    }
}

public open class Issue6442ProtectedStaticBase[T] {
    shared {
        protected func Secret(value T) T -> value
    }
}
