// <copyright file="Issue6269IncrementalForkAndMemberReuseTests.gs" company="GSharp">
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
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Threading.Tasks
import Xunit

/// Behavioral tests for non-retiring incremental forks (#6269) and member-level incremental reuse (#6270).
open class Issue6269IncrementalForkAndMemberReuseTests {
    @Theory
    @InlineData("@UnmanagedCallersOnly func Callback(x int32) void {}")
    @InlineData("class Host { shared { @UnmanagedCallersOnly func Callback(x int32) void {} } }")
    func Fork_UnmanagedCallbackSignatureChange_MatchesFreshDiagnostics(declaration string) {
        let source = "package P\nimport System.Runtime.InteropServices\n" + declaration
        let before = Parse("Callback.gs", source)
        let after = Parse("Callback.gs", source.Replace("x int32", "x string"))
        let other = Parse("Other.gs", "package P\nclass Other {}")
        let original = Compilation(before, other){IsLibrary = true}
        Assert.DoesNotContain(original.GetDiagnostics(), (d Diagnostic) -> d.IsError)
        let fork = original.Fork(before, after)
        let actual = fork.GetDiagnostics()
        let expected = Compilation(after, other){IsLibrary = true}.GetDiagnostics()
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Contains(expected, (d Diagnostic) -> d.Id == "GS0648")
        Assert.Equal(FormatDiagnostics(expected), FormatDiagnostics(actual))
    }

    @Fact
    func Fork_BodyOnlyEdits_SequentialAndConcurrent_KeepBaseUnmutatedAndByteIdentical() {
        let aSource = `package P
class MathOps {
    func Add(x int32, y int32) int32 {
        return x + y
    }

    func Mul(x int32, y int32) int32 {
        return x * y
    }
}
`
        let bSource = `package P
class Consumer {
    func Compute(m MathOps) int32 {
        return m.Add(2, 3) + m.Mul(4, 5)
    }
}
`
        let cSource = `package P
class Unrelated {
    func Constant() int32 {
        return 42
    }
}
`
        let treeA = Parse("A.gs", aSource)
        let treeB = Parse("B.gs", bSource)
        let treeC = Parse("C.gs", cSource)
        let baseComp = Compilation(treeA, treeB, treeC){IsLibrary = true}

        let baseDiagBefore = FormatDiagnostics(baseComp.GetDiagnostics())
        let basePeBefore = EmitBytes(baseComp)
        let baseAddDecl = treeA
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Add")
        let baseAddSymbolBefore = baseComp.GetSemanticModel(treeA).GetDeclaredSymbol(baseAddDecl)
        Assert.NotNull(baseAddSymbolBefore)

        // Sequential forks from the same base (valid and error-introducing candidates).
        for var i = 1; i <= 5; i++ {
            let editedSource = if i % 2 == 0 {
                aSource.Replace("return x + y", "return \"wrong\"")
            } else {
                aSource.Replace("return x + y", "let delta = ${i}\n        return x + y + delta")
            }
            let editedA = Parse("A.gs", editedSource)
            let fork = baseComp.Fork(treeA, editedA)
            let forkDiags = fork.GetDiagnostics()
            let fresh = Compilation(editedA, treeB, treeC){IsLibrary = true}
            let freshDiags = fresh.GetDiagnostics()

            let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
            Assert.True(report.Reused)
            Assert.Equal(IncrementalReuseMissReason.None, report.MissReason)
            Assert.Equal(1, report.ChangedTreeCount)
            Assert.True(report.ReusedBodyCount >= 3)
            Assert.Equal(1, report.ReboundBodyCount)
            Assert.Equal(FormatDiagnostics(freshDiags), FormatDiagnostics(forkDiags))
            if i % 2 != 0 {
                Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
            }
            let forkAddDecl = editedA
                .Root
                .DescendantNodes()
                .OfType[FunctionDeclarationSyntax]()
                .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Add")
            let forkAddSymbol = fork.GetSemanticModel(editedA).GetDeclaredSymbol(forkAddDecl)
            Assert.NotNull(forkAddSymbol)
            Assert.Equal("Add", forkAddSymbol!!.Name)
        }

        // Concurrent forks from the same base across 8 parallel tasks.
        let tasks = Enumerable
            .Range(10, 8)
            .Select(
                (n int32) -> Task.Run(
                    () -> {
                        let editedA = Parse("A.gs", aSource.Replace("return x * y", "return x * y + ${n}"))
                        let fork = baseComp.Fork(treeA, editedA)
                        let forkDiags = FormatDiagnostics(fork.GetDiagnostics())
                        let forkPe = EmitBytes(fork)
                        let fresh = Compilation(editedA, treeB, treeC){IsLibrary = true}
                        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
                        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), forkDiags)
                        Assert.Equal(EmitBytes(fresh), forkPe)
                        return true
                    }
                )
            )
            .ToArray()
        Task.WaitAll(tasks.Cast[Task]().ToArray())
        Assert.All(tasks, (t Task[bool]) -> Assert.True(t.Result))

        // Base must remain unretired, unmutated, and byte-identical.
        Assert.Equal(baseDiagBefore, FormatDiagnostics(baseComp.GetDiagnostics()))
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
        let baseAddSymbolAfter = baseComp.GetSemanticModel(treeA).GetDeclaredSymbol(baseAddDecl)
        Assert.Same(baseAddSymbolBefore, baseAddSymbolAfter)
        let baseFn = Assert.IsType[FunctionSymbol](baseAddSymbolAfter)
        Assert.Same(treeA, baseFn.Declaration!!.SyntaxTree)
    }

    @Fact
    func Fork_MultiFileBodyOnlyEdit_ReusesUntouchedFilesAndMatchesFreshBind() {
        let a = Parse("A.gs", "package P\nfunc A() int32 {\n    return 1\n}\n")
        let b = Parse("B.gs", "package P\nfunc B() int32 {\n    return 2\n}\n")
        let c = Parse("C.gs", "package P\nfunc C() int32 {\n    return A() + B()\n}\n")
        let d = Parse("D.gs", "package P\nfunc D() int32 {\n    return 4\n}\n")
        let baseComp = Compilation(a, b, c, d){IsLibrary = true}
        let basePe = EmitBytes(baseComp)

        let a2 = Parse("A.gs", "package P\nfunc A() int32 {\n    return 10\n}\n")
        let b2 = Parse("B.gs", "package P\nfunc B() int32 {\n    return 20\n}\n")
        let fork = baseComp.Fork(ImmutableArray.Create(a, b), ImmutableArray.Create(a2, b2))
        let forkDiags = fork.GetDiagnostics()
        let fresh = Compilation(a2, b2, c, d){IsLibrary = true}

        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(2, report.ChangedTreeCount)
        Assert.Equal(2, report.ReusedBodyCount)
        Assert.Equal(2, report.ReboundBodyCount)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(forkDiags))
        Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
        Assert.Equal(basePe, EmitBytes(baseComp))
    }

    @Fact
    func Fork_PartialClass_BodyOnlyEdit_ReusesAcrossPartialFiles() {
        let part1 = Parse("Engine.Part1.gs", `package P
partial class Engine : IMark {
    func First() int32 {
        return 1
    }
}
`)
        let part2 = Parse("Engine.Part2.gs", `package P
partial class Engine : Machine {
    func Second() int32 {
        return First() + 2
    }
}
`)
        let other = Parse("Other.gs", `package P
interface IMark { }
open class Machine { }
class Other {
    func Use(e Engine) int32 {
        return e.Second()
    }
}
`)
        let baseComp = Compilation(part1, part2, other){IsLibrary = true}
        let basePe = EmitBytes(baseComp)

        let editedPart2 = Parse("Engine.Part2.gs", `package P
partial class Engine : Machine {
    func Second() int32 {
        let bonus = 100
        return First() + bonus
    }
}
`)
        let fork = baseComp.Fork(part2, editedPart2)
        let forkDiags = fork.GetDiagnostics()
        let fresh = Compilation(part1, editedPart2, other){IsLibrary = true}

        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, report.Kind)
        Assert.Equal(2, report.ReusedBodyCount)
        Assert.Equal(1, report.ReboundBodyCount)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(forkDiags))
        Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
        Assert.Equal(basePe, EmitBytes(baseComp))

        let partStructNode = editedPart2.Root.DescendantNodes().OfType[StructDeclarationSyntax]().Single()
        let partSymbol = fork.GetSemanticModel(editedPart2).GetDeclaredSymbol(partStructNode)
        Assert.NotNull(partSymbol)
        Assert.Equal("Engine", partSymbol!!.Name)
    }

    @Fact
    func Fork_DeclarationLevelWarning_DoesNotDisqualifyBodyOnlyOrMemberReuse() {
        let sourceA = `package P
import System

@Obsolete("Use NewWidget")
class OldWidget {
}

class Holder {
    func First() int32 {
        return 1
    }

    func Make() OldWidget {
        return OldWidget()
    }
}
`
        let sourceB = `package P
class Unrelated {
    func Value() int32 {
        return 7
    }
}
`
        let treeA = Parse("Warn.gs", sourceA)
        let treeB = Parse("Other.gs", sourceB)
        let baseComp = Compilation(treeA, treeB){IsLibrary = true}
        let baseDeclWarnings = baseComp
            .GlobalScope
            .Diagnostics
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Warning)
            .ToArray()
        Assert.NotEmpty(baseDeclWarnings)
        Assert.DoesNotContain(baseComp.GlobalScope.Diagnostics, (d Diagnostic) -> d.IsError)
        let baseDiagsBefore = FormatDiagnostics(baseComp.GetDiagnostics())

        // 1. Body-only edit that shifts the declaration warning downward.
        let bodyEditedA = Parse(
            "Warn.gs",
            sourceA.Replace("return 1", "let a = 10\n        let b = 20\n        return a + b")
        )
        let bodyFork = baseComp.Fork(treeA, bodyEditedA)
        let bodyForkDiags = bodyFork.GetDiagnostics()
        let bodyFreshDiags = Compilation(bodyEditedA, treeB){IsLibrary = true}.GetDiagnostics()
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, bodyFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(bodyFreshDiags), FormatDiagnostics(bodyForkDiags))

        // 2. Member-level edit adding a private helper above the warned declaration.
        let memberEditedA = Parse(
            "Warn.gs",
            sourceA.Replace(
                "    func First() int32 {",
                "    private func Helper(n int32) int32 {\n        return n + 1\n    }\n\n    func First() int32 {"
            )
        )
        let memberFork = baseComp.Fork(treeA, memberEditedA)
        let memberForkDiags = memberFork.GetDiagnostics()
        let memberFreshDiags = Compilation(memberEditedA, treeB){IsLibrary = true}.GetDiagnostics()
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, memberFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(memberFreshDiags), FormatDiagnostics(memberForkDiags))

        // 3. ReplaceSyntaxTree on a file carrying a declaration warning also reuses instead of full rebind.
        let replaced = baseComp.ReplaceSyntaxTree(treeA, bodyEditedA)
        let replacedDiags = replaced.GetDiagnostics()
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, replaced.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(bodyFreshDiags), FormatDiagnostics(replacedDiags))

        // Base stays untouched.
        Assert.Equal(baseDiagsBefore, FormatDiagnostics(baseComp.GetDiagnostics()))
    }

    @Fact
    func Fork_MissedFastPath_ReportsExactMissReasonAndMatchesFreshDiagnostics() {
        let aSource = `package P
import System

struct Point {
    var X int32

    func Read() int32 {
        return X
    }
}
`
        let bSource = `package P
func Use(p Point) int32 {
    return p.Read()
}
`
        let treeA = Parse("A.gs", aSource)
        let treeB = Parse("B.gs", bSource)
        let baseComp = Compilation(treeA, treeB){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        // Package change.
        let pkgChanged = Parse("A.gs", aSource.Replace("package P", "package Q"))
        let pkgFork = baseComp.Fork(treeA, pkgChanged)
        Assert.Equal(IncrementalReuseKind.FullRebind, pkgFork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.PackageOrImportChanged, pkgFork.IncrementalReuse!!.MissReason)
        Assert.False(string.IsNullOrWhiteSpace(pkgFork.IncrementalReuse!!.MissDetail))
        Assert.Equal(
            FormatDiagnostics(Compilation(pkgChanged, treeB){IsLibrary = true}.GetDiagnostics()),
            FormatDiagnostics(pkgFork.GetDiagnostics())
        )

        // Import change.
        let importChanged = Parse("A.gs", aSource.Replace("import System", "import System\nimport System.Text"))
        let importFork = baseComp.Fork(treeA, importChanged)
        Assert.Equal(IncrementalReuseKind.FullRebind, importFork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.PackageOrImportChanged, importFork.IncrementalReuse!!.MissReason)

        // Added top-level type.
        let typeAdded = Parse("A.gs", aSource + "\nclass Extra {}\n")
        let typeFork = baseComp.Fork(treeA, typeAdded)
        Assert.Equal(IncrementalReuseKind.FullRebind, typeFork.IncrementalReuse!!.Kind)
        Assert.Equal(
            IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged,
            typeFork.IncrementalReuse!!.MissReason
        )

        // Added struct field (layout/ABI change).
        let fieldAdded = Parse("A.gs", aSource.Replace("var X int32", "var X int32\n    var Y int32"))
        let fieldFork = baseComp.Fork(treeA, fieldAdded)
        Assert.Equal(IncrementalReuseKind.FullRebind, fieldFork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.MemberChangeRequiresFullRebind, fieldFork.IncrementalReuse!!.MissReason)
        Assert.Equal(
            FormatDiagnostics(Compilation(fieldAdded, treeB){IsLibrary = true}.GetDiagnostics()),
            FormatDiagnostics(fieldFork.GetDiagnostics())
        )

        // Declaration error in base tree.
        let errorTree = Parse("Bad.gs", "package P\nfunc Bad() UnknownType {\n    return nil\n}\n")
        let errorBase = Compilation(errorTree){IsLibrary = true}
        let _ = errorBase.GetDiagnostics()
        let errorEdited = Parse("Bad.gs", "package P\nfunc Bad() UnknownType {\n    let x = 1\n    return nil\n}\n")
        let errorFork = errorBase.Fork(errorTree, errorEdited)
        Assert.Equal(IncrementalReuseKind.FullRebind, errorFork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.DeclarationErrorInEditedTree, errorFork.IncrementalReuse!!.MissReason)
        Assert.Equal(
            FormatDiagnostics(Compilation(errorEdited){IsLibrary = true}.GetDiagnostics()),
            FormatDiagnostics(errorFork.GetDiagnostics())
        )
    }

    @Fact
    func Fork_MemberLevelReuse_AddPrivateHelperMethod_ValidInvalidShadowingAndStatic() {
        let aSource = `package P
class Service {
    func Run(x int32) int32 {
        return x + 1
    }

    shared {
        func StaticRun(x int32) int32 {
            return x + 2
        }
    }
}
`
        let outerSource = `package P
func Helper() string {
    return "outer"
}
`
        let otherSource = `package P
class Unrelated {
    func Keep() int32 {
        return 99
    }
}
`
        let treeA = Parse("Service.gs", aSource)
        let treeOuter = Parse("Outer.gs", outerSource)
        let treeOther = Parse("Unrelated.gs", otherSource)
        let baseComp = Compilation(treeA, treeOuter, treeOther){IsLibrary = true}
        let baseDiagsBefore = FormatDiagnostics(baseComp.GetDiagnostics())
        let basePeBefore = EmitBytes(baseComp)

        // 1. Add private instance helper and call it from existing method.
        let addedValid = Parse(
            "Service.gs",
            aSource
                .Replace("return x + 1", "return Double(x) + 1")
                .Replace(
                    "    shared {",
                    "    private func Double(v int32) int32 {\n        return v * 2\n    }\n\n    shared {"
                )
        )
        let validFork = baseComp.Fork(treeA, addedValid)
        let validDiags = validFork.GetDiagnostics()
        let validFresh = Compilation(addedValid, treeOuter, treeOther){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, validFork.IncrementalReuse!!.Kind)
        Assert.Equal(1, validFork.IncrementalReuse!!.ChangedMemberCount)
        Assert.Equal(0, validFork.IncrementalReuse!!.DependentBodyCount)
        Assert.Equal(2, validFork.IncrementalReuse!!.ReusedBodyCount)
        Assert.Equal(FormatDiagnostics(validFresh.GetDiagnostics()), FormatDiagnostics(validDiags))
        Assert.Equal(EmitBytes(validFresh), EmitBytes(validFork))

        let newDecl = addedValid
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .First((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Double")
        let declared = validFork.GetSemanticModel(addedValid).GetDeclaredSymbol(newDecl)
        Assert.NotNull(declared)
        Assert.Equal("Double", declared!!.Name)

        // 2. Add private helper with a body error.
        let addedError = Parse(
            "Service.gs",
            aSource.Replace(
                "    shared {",
                "    private func Broken() int32 {\n        return \"not-an-int\"\n    }\n\n    shared {"
            )
        )
        let errFork = baseComp.Fork(treeA, addedError)
        let errDiags = errFork.GetDiagnostics()
        let errFresh = Compilation(addedError, treeOuter, treeOther){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, errFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(errFresh.GetDiagnostics()), FormatDiagnostics(errDiags))
        Assert.Contains(errDiags, (d Diagnostic) -> d.Id == "GS0155")

        // 3. Add private helper that shadows an outer package function of the same name.
        let shadowBaseTree = Parse(
            "Service.gs",
            aSource.Replace("return x + 1", "let s = Helper()\n        return s.Length + x")
        )
        let shadowBase = Compilation(shadowBaseTree, treeOuter, treeOther){IsLibrary = true}
        Assert.Empty(shadowBase.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let shadowAdded = Parse(
            "Service.gs",
            shadowBaseTree
                .Text
                .ToString()
                .Replace("    shared {", "    private func Helper() int32 {\n        return 5\n    }\n\n    shared {")
        )
        let shadowFork = shadowBase.Fork(shadowBaseTree, shadowAdded)
        let shadowFresh = Compilation(shadowAdded, treeOuter, treeOther){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, shadowFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(shadowFresh.GetDiagnostics()), FormatDiagnostics(shadowFork.GetDiagnostics()))
        Assert.NotEmpty(shadowFork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // 4. Add private static helper inside `shared { ... }`.
        let staticAdded = Parse(
            "Service.gs",
            aSource
                .Replace("return x + 2", "return StaticHelper(x) + 2")
                .Replace(
                    "        func StaticRun",
                    "        private func StaticHelper(v int32) int32 {\n            return v * 3\n        }\n\n        func StaticRun"
                )
        )
        let staticFork = baseComp.Fork(treeA, staticAdded)
        let staticFresh = Compilation(staticAdded, treeOuter, treeOther){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, staticFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(staticFresh.GetDiagnostics()), FormatDiagnostics(staticFork.GetDiagnostics()))
        Assert.Equal(EmitBytes(staticFresh), EmitBytes(staticFork))

        // Base stays untouched and byte-identical.
        Assert.Equal(baseDiagsBefore, FormatDiagnostics(baseComp.GetDiagnostics()))
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
    }

    @Fact
    func Fork_MemberLevelReuse_PartialClassPrivateHelper_InvalidatesSiblingPartCallingIt() {
        let part1 = Parse("Worker.Part1.gs", `package P
partial class Worker {
    private func Step(x int32) int32 {
        return x + 1
    }
}
`)
        let part2 = Parse("Worker.Part2.gs", `package P
partial class Worker {
    func Run(x int32) int32 {
        return Step(x)
    }
}
`)
        let unrelated = Parse("Unrelated.gs", `package P
class Unrelated {
    func Value() int32 {
        return 10
    }
}
`)
        let baseComp = Compilation(part1, part2, unrelated){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        // Change signature of private Step in Part1 -> Part2 calls Step(x) so Part2 must be invalidated and report GS0154.
        let editedPart1 = Parse("Worker.Part1.gs", `package P
partial class Worker {
    private func Step(x string) int32 {
        return x.Length
    }
}
`)
        let fork = baseComp.Fork(part1, editedPart1)
        let forkDiags = fork.GetDiagnostics()
        let fresh = Compilation(editedPart1, part2, unrelated){IsLibrary = true}

        let report = Assert.IsType[IncrementalReuseReport](fork.IncrementalReuse)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, report.Kind)
        Assert.Equal(1, report.DependentBodyCount)
        Assert.Equal(1, report.ReusedBodyCount)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(forkDiags))
        Assert.Contains(forkDiags, (d Diagnostic) -> d.Id == "GS0154")

        // Base still has zero errors.
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Fork_MemberLevelReuse_RemoveAndChangePrivateMethodSignature_ReportsCallerErrors() {
        let source = `package P
class Calc {
    private func Helper(x int32) int32 {
        return x + 1
    }

    func Use(n int32) int32 {
        return Helper(n)
    }
}
`
        let other = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 5\n}\n")
        let tree = Parse("Calc.gs", source)
        let baseComp = Compilation(tree, other){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Remove Helper -> Use(n) reports GS0130.
        let removedTree = Parse("Calc.gs", `package P
class Calc {
    func Use(n int32) int32 {
        return Helper(n)
    }
}
`)
        let removedFork = baseComp.Fork(tree, removedTree)
        let removedFresh = Compilation(removedTree, other){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, removedFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(removedFresh.GetDiagnostics()), FormatDiagnostics(removedFork.GetDiagnostics()))
        Assert.Contains(removedFork.GetDiagnostics(), (d Diagnostic) -> d.IsError)

        // Change parameter type -> Use(n) reports GS0154.
        let paramChanged = Parse(
            "Calc.gs",
            source.Replace("Helper(x int32) int32", "Helper(x string) int32").Replace("return x + 1", "return x.Length")
        )
        let paramFork = baseComp.Fork(tree, paramChanged)
        let paramFresh = Compilation(paramChanged, other){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, paramFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(paramFresh.GetDiagnostics()), FormatDiagnostics(paramFork.GetDiagnostics()))
        Assert.Contains(paramFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0154")

        // Change return type -> Use(n) reports GS0155.
        let retChanged = Parse(
            "Calc.gs",
            source.Replace("Helper(x int32) int32", "Helper(x int32) string").Replace("return x + 1", "return \"ok\"")
        )
        let retFork = baseComp.Fork(tree, retChanged)
        let retFresh = Compilation(retChanged, other){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, retFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(retFresh.GetDiagnostics()), FormatDiagnostics(retFork.GetDiagnostics()))
        Assert.Contains(retFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")

        // Base still clean.
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Fork_MemberLevelReuse_NonPrivateMethodAndTopLevelFunction_InvalidatesDependentFilesOnly() {
        let provider = Parse("Provider.gs", `package P
class Provider {
    public func Calc(x int32) int32 {
        return x * 2
    }
}
func TopCalc(x int32) int32 {
    return x + 1
}
`)
        let consumer = Parse("Consumer.gs", `package P
class Consumer {
    func UseMethod(p Provider) int32 {
        return p.Calc(5)
    }
    func UseTop() int32 {
        return TopCalc(5)
    }
}
`)
        let unrelated = Parse("Unrelated.gs", `package P
class Unrelated {
    func Constant() int32 {
        return 123
    }
}
`)
        let baseComp = Compilation(provider, consumer, unrelated){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Change public method Calc(x int32) -> Calc(x string): invalidates UseMethod, reuses UseTop and Constant.
        let editedMethod = Parse(
            "Provider.gs",
            provider
                .Text
                .ToString()
                .Replace(
                    "public func Calc(x int32) int32 {\n        return x * 2",
                    "public func Calc(x string) int32 {\n        return x.Length"
                )
        )
        let methodFork = baseComp.Fork(provider, editedMethod)
        let methodDiags = methodFork.GetDiagnostics()
        let methodFresh = Compilation(editedMethod, consumer, unrelated){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, methodFork.IncrementalReuse!!.Kind)
        Assert.Equal(1, methodFork.IncrementalReuse!!.DependentBodyCount)
        Assert.Equal(2, methodFork.IncrementalReuse!!.ReusedBodyCount)
        Assert.Equal(FormatDiagnostics(methodFresh.GetDiagnostics()), FormatDiagnostics(methodDiags))
        Assert.Contains(methodDiags, (d Diagnostic) -> d.Id == "GS0154")

        // Change top-level function TopCalc(x int32) -> TopCalc(x string): invalidates UseTop, reuses UseMethod and Constant.
        let editedTop = Parse(
            "Provider.gs",
            provider
                .Text
                .ToString()
                .Replace(
                    "func TopCalc(x int32) int32 {\n    return x + 1",
                    "func TopCalc(x string) int32 {\n    return x.Length"
                )
        )
        let topFork = baseComp.Fork(provider, editedTop)
        let topDiags = topFork.GetDiagnostics()
        let topFresh = Compilation(editedTop, consumer, unrelated){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, topFork.IncrementalReuse!!.Kind)
        Assert.Equal(1, topFork.IncrementalReuse!!.DependentBodyCount)
        Assert.Equal(2, topFork.IncrementalReuse!!.ReusedBodyCount)
        Assert.Equal(FormatDiagnostics(topFresh.GetDiagnostics()), FormatDiagnostics(topDiags))
        Assert.Contains(topDiags, (d Diagnostic) -> d.Id == "GS0154")

        // Base remains clean.
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Fork_MemberLevelReuse_DeclarationDiagnosticsAndSoundnessGuards_MatchFreshBind() {
        let aSource = `package P
class Host {
    public func Value() int32 {
        return 1
    }
}
`
        let bSource = `package P
class FieldInitConsumer {
    var cached int32 = Host().Value()
}
`
        let treeA = Parse("Host.gs", aSource)
        let treeB = Parse("FieldInitConsumer.gs", bSource)
        let baseComp = Compilation(treeA, treeB){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Changing a non-private method referenced in another file's field initializer falls back cleanly.
        let changedValue = Parse(
            "Host.gs",
            aSource.Replace("Value() int32", "Value() string").Replace("return 1", "return \"x\"")
        )
        let fieldInitFork = baseComp.Fork(treeA, changedValue)
        Assert.Equal(IncrementalReuseKind.FullRebind, fieldInitFork.IncrementalReuse!!.Kind)
        Assert.Equal(
            IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
            fieldInitFork.IncrementalReuse!!.MissReason
        )
        Assert.Equal(
            FormatDiagnostics(Compilation(changedValue, treeB){IsLibrary = true}.GetDiagnostics()),
            FormatDiagnostics(fieldInitFork.GetDiagnostics())
        )

        // Adding a duplicate overload signature reports GS0124 identically to a fresh bind.
        let dupTree = Parse(
            "Host.gs",
            aSource.Replace(
                "    public func Value() int32 {",
                "    public func Value() int32 {\n        return 2\n    }\n    public func Value() int32 {"
            )
        )
        let dupFork = baseComp.Fork(treeA, dupTree)
        let dupFresh = Compilation(dupTree, treeB){IsLibrary = true}
        Assert.Equal(FormatDiagnostics(dupFresh.GetDiagnostics()), FormatDiagnostics(dupFork.GetDiagnostics()))

        // Adding a private method with an unknown parameter type reports GS0113 identically to a fresh bind.
        let unknownTypeTree = Parse(
            "Host.gs",
            aSource.Replace(
                "    public func Value() int32 {",
                "    private func Bad(x NoSuchType) int32 {\n        return 0\n    }\n    public func Value() int32 {"
            )
        )
        let unknownFork = baseComp.Fork(treeA, unknownTypeTree)
        let unknownFresh = Compilation(unknownTypeTree, treeB){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, unknownFork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(unknownFresh.GetDiagnostics()), FormatDiagnostics(unknownFork.GetDiagnostics()))
        Assert.Contains(unknownFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0113")
    }

    @Fact
    func ReplaceSyntaxTree_AddPrivateHelper_TakesMemberLevelReuse() {
        let a = Parse("A.gs", `package P
class Worker {
    func Run() int32 {
        return 1
    }
}
`)
        let b = Parse("B.gs", `package P
class Other {
    func Keep() int32 {
        return 2
    }
}
`)
        let baseComp = Compilation(a, b){IsLibrary = true, IncrementalBodyReuse = true}
        let _ = baseComp.GetDiagnostics()
        let editedA = Parse("A.gs", `package P
class Worker {
    private func Helper() int32 {
        return 41
    }
    func Run() int32 {
        return Helper() + 1
    }
}
`)
        let successor = baseComp.ReplaceSyntaxTree(a, editedA)
        let successorDiags = successor.GetDiagnostics()
        let fresh = Compilation(editedA, b){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, successor.IncrementalReuse!!.Kind)
        Assert.Equal(1, successor.IncrementalReuse!!.ReusedBodyCount)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(successorDiags))
        Assert.Equal(EmitBytes(fresh), EmitBytes(successor))
    }

    @Fact
    func Fork_Dispose_DoesNotBreakBaseOrSharedReferenceResolver() {
        using let refs = ReferenceResolver.Default()
        let a = Parse("A.gs", "package P\nfunc A() int32 {\n    return 1\n}\n")
        let b = Parse("B.gs", "package P\nfunc B() int32 {\n    return A() + 1\n}\n")
        let baseComp = Compilation(refs, a, b){IsLibrary = true}
        let basePeBefore = EmitBytes(baseComp)

        for var i = 0; i < 4; i++ {
            let editedA = Parse("A.gs", "package P\nfunc A() int32 {\n    return ${i + 10}\n}\n")
            let fork = baseComp.Fork(a, editedA)
            Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
            Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
            fork.Dispose()
            Assert.Throws[ObjectDisposedException](
                () -> {
                    let _ = fork.GetDiagnostics()
                }
            )
        }

        // Base and shared ReferenceResolver stay completely usable.
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
        let freshAfter = Compilation(refs, a, b){IsLibrary = true}
        Assert.Equal(basePeBefore, EmitBytes(freshAfter))
    }

    @Fact
    func Fork_UntouchedBodyWithStructuralAdapt_RebindsAdapterAndEmitsCleanly() {
        let adaptedFile = Parse("Adapted.gs", `package P
interface IGreet {
    func Greet() string;
}

class Speaker {
    func Greet() string {
        return "hi"
    }
}

func AdaptSpeaker(s Speaker) IGreet {
    return adapt[IGreet](s)
}
`)
        let editedFile = Parse("Helper.gs", `package P
func Count() int32 {
    return 1
}
`)
        let baseComp = Compilation(adaptedFile, editedFile){IsLibrary = true}
        let basePeBefore = EmitBytes(baseComp)

        let editedUpdated = Parse("Helper.gs", `package P
func Count() int32 {
    return 2
}
`)
        let fork = baseComp.Fork(editedFile, editedUpdated)
        let fresh = Compilation(adaptedFile, editedUpdated){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))
        Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
    }

    @Fact
    func Fork_MemberLevelReuse_DeclarationInitializerInSameFileAndPartialPart_FallsBackAndDiagnoses() {
        // Case 1: field initializer in the SAME edited file calls the signature-changed method.
        let sameFile = Parse("Host.gs", `package P
class Host {
    public func Value() int32 {
        return 1
    }
}

class SameFileConsumer {
    var cached int32 = Host().Value()
}
`)
        let baseSame = Compilation(sameFile){IsLibrary = true}
        Assert.Empty(baseSame.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let editedSame = Parse("Host.gs", `package P
class Host {
    public func Value() string {
        return "oops"
    }
}

class SameFileConsumer {
    var cached int32 = Host().Value()
}
`)
        let sameFork = baseSame.Fork(sameFile, editedSame)
        let sameFresh = Compilation(editedSame){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.FullRebind, sameFork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.MemberChangeRequiresFullRebind, sameFork.IncrementalReuse!!.MissReason)
        Assert.Equal(FormatDiagnostics(sameFresh.GetDiagnostics()), FormatDiagnostics(sameFork.GetDiagnostics()))
        Assert.Contains(sameFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")

        // Case 2: field initializer in a sibling partial part calls a private helper whose signature changed.
        let part1 = Parse("Holder.Part1.gs", `package P
partial class Holder {
    shared {
        private func Seed() int32 {
            return 1
        }
    }
}
`)
        let part2 = Parse("Holder.Part2.gs", `package P
partial class Holder {
    var value int32 = Seed()
}
`)
        let basePartial = Compilation(part1, part2){IsLibrary = true}
        Assert.Empty(basePartial.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let editedPart1 = Parse("Holder.Part1.gs", `package P
partial class Holder {
    shared {
        private func Seed() string {
            return "bad"
        }
    }
}
`)
        let partialFork = basePartial.Fork(part1, editedPart1)
        let partialFresh = Compilation(editedPart1, part2){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.FullRebind, partialFork.IncrementalReuse!!.Kind)
        Assert.Equal(
            IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
            partialFork.IncrementalReuse!!.MissReason
        )
        Assert.Equal(FormatDiagnostics(partialFresh.GetDiagnostics()), FormatDiagnostics(partialFork.GetDiagnostics()))
        Assert.Contains(partialFork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")
    }

    @Fact
    func Fork_ThenBaseReplaceSyntaxTreeBeforeBaseBinds_DoesNotCorruptFork() {
        let treeA = Parse("A.gs", "package P\nfunc A() int32 {\n    return 1\n}\n")
        let treeB = Parse("B.gs", "package P\nfunc B() int32 {\n    return 2\n}\n")
        // Do NOT bind baseComp.BoundProgram before Fork + ReplaceSyntaxTree.
        let baseComp = Compilation(treeA, treeB){IsLibrary = true}

        let editedA = Parse("A.gs", "package P\nfunc A() int32 {\n    return 10\n}\n")
        let fork = baseComp.Fork(treeA, editedA)

        // Now call ReplaceSyntaxTree on baseComp with a broken B before fork binds its bodies.
        let brokenB = Parse("B.gs", "package P\nfunc B() int32 {\n    return \"broken\"\n}\n")
        let replaced = baseComp.ReplaceSyntaxTree(treeB, brokenB)

        // Fork still owns original treeB, so it must NOT see brokenB's error.
        let forkFresh = Compilation(editedA, treeB){IsLibrary = true}
        Assert.Equal(FormatDiagnostics(forkFresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        Assert.Equal(EmitBytes(forkFresh), EmitBytes(fork))

        // Replaced compilation sees brokenB's error; base still sees original A and B cleanly.
        Assert.Contains(replaced.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Fork_ReturnedSymbols_KeepForkDeclarationsAndMembersAfterQueryReturns() {
        let baseSource = `package P
class Service {
    func Existing(x int32) int32 {
        return x + 1
    }

    private func ToRemove() int32 {
        return 0
    }
}
`
        let baseTree = Parse("Service.gs", baseSource)
        let otherTree = Parse(
            "Other.gs",
            "package P\nclass Other {\n    func Keep() int32 {\n        return 1\n    }\n}\n"
        )
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        let editedSource = `package P
class Service {
    func Existing(x int32) int32 {
        let doubled = Added(x)
        return doubled + 1
    }

    private func Added(v int32) int32 {
        return v * 2
    }
}
`
        let editedTree = Parse("Service.gs", editedSource)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)

        // Query GetDeclaredSymbol and inspect AFTER the call returns (overlay scope is disposed).
        let forkModel = fork.GetSemanticModel(editedTree)
        let existingDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
        let forkExisting = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(existingDecl))
        Assert.Same(editedTree, forkExisting.Declaration!!.SyntaxTree)
        Assert.Same(editedTree, forkExisting.DeclaringSyntaxNodes.Single().SyntaxTree)
        Assert.Same(editedTree.Text, forkExisting.Location.Text)
        Assert.Same(editedTree, forkExisting.Parameters[0].DeclaringSyntax!!.SyntaxTree)

        // Query GetTypeByMetadataName and inspect Methods / GetMethods AFTER the call returns.
        let forkType = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Service"))
        Assert.Same(editedTree, forkType.Declaration!!.SyntaxTree)
        Assert.Contains(forkType.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(forkType.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
        Assert.Single(forkType.GetMethods("Added"))
        Assert.Empty(forkType.GetMethods("ToRemove"))
        Assert.Contains(forkType.GetMembers(), (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(forkType.GetMembers(), (m Symbol) -> m.Name == "ToRemove")

        // Round-trip the materialized type back into SemanticModel.LookupMembers.
        let posInsideExisting = editedSource.IndexOf("let doubled", StringComparison.Ordinal)
        let lookedUp = forkModel.LookupMembers(posInsideExisting, forkType)
        Assert.Contains(lookedUp, (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(lookedUp, (m Symbol) -> m.Name == "ToRemove")

        // Base type and symbols remain completely untouched.
        let baseType = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Service"))
        Assert.Same(baseTree, baseType.Declaration!!.SyntaxTree)
        Assert.Contains(baseType.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
        Assert.DoesNotContain(baseType.Methods, (m FunctionSymbol) -> m.Name == "Added")
        let baseExistingDecl = baseTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
        let baseExisting = Assert.IsType[FunctionSymbol](
            baseComp.GetSemanticModel(baseTree).GetDeclaredSymbol(baseExistingDecl)
        )
        Assert.Same(baseTree, baseExisting.Declaration!!.SyntaxTree)
    }

    @Fact
    func Fork_ChangedStaticInitializerBlock_DoesNotMutateBaseOrEmitOutput() {
        let baseTree = Parse("StaticInit.gs", `package P
class Config {
    shared {
        var Value int32 = 1
        var Label string = "base-${1 + 2}"
        init {
            Value = int32(10.0)
            Label = "init-${Value}"
        }
    }
}
`)
        let baseComp = Compilation(baseTree){IsLibrary = true}
        let basePeBefore = EmitBytes(baseComp)
        let baseStaticInitBefore = Assert
            .IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Config"))
            .StaticInitializerStatements

        let editedTree = Parse("StaticInit.gs", `package P
class Config {
    shared {
        var Value int32 = 1
        var Label string = "base-${1 + 2}"
        init {
            Value = int32(999.0)
            Label = "fork-${Value}"
        }
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        let fresh = Compilation(editedTree){IsLibrary = true}
        let forkPe = EmitBytes(fork)
        let freshPe = EmitBytes(fresh)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Equal(freshPe, forkPe)
        Assert.NotEqual(basePeBefore, forkPe)

        // Base static initializer statements and emitted bytes must remain unchanged.
        let baseStaticInitAfter = Assert
            .IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Config"))
            .StaticInitializerStatements
        Assert.Equal(baseStaticInitBefore.Length, baseStaticInitAfter.Length)
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
    }

    @Fact
    func Fork_MemberLevelReuse_DataStructInvalidToString_ReportsGS0487() {
        let baseTree = Parse("Model.gs", `package P
data struct Point {
    var X int32
    var Y int32
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTree = Parse("Model.gs", `package P
data struct Point {
    var X int32
    var Y int32

    private func ToString() int32 {
        return 1
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        let fresh = Compilation(editedTree, otherTree){IsLibrary = true}
        let forkDiags = fork.GetDiagnostics()
        let freshDiags = fresh.GetDiagnostics()
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(freshDiags), FormatDiagnostics(forkDiags))
        Assert.Contains(forkDiags, (d Diagnostic) -> d.Id == "GS0487")
    }

    @Fact
    func Fork_MemberLevelReuse_UntouchedTopLevelStatementCallsChangedFunction_FallsBackAndDiagnoses() {
        let libTree = Parse("Lib.gs", `package P
func F(x int32) int32 {
    return x + 1
}
`)
        let mainTree = Parse("Main.gs", `package P
let topResult = F(1)
`)
        let baseComp = Compilation(libTree, mainTree)
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedLib = Parse("Lib.gs", `package P
func F(x string) int32 {
    return x.Length
}
`)
        let fork = baseComp.Fork(libTree, editedLib)
        let fresh = Compilation(editedLib, mainTree)
        Assert.Equal(IncrementalReuseKind.FullRebind, fork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.MemberChangeRequiresFullRebind, fork.IncrementalReuse!!.MissReason)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))
        Assert.Contains(fork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0154")
    }

    @Fact
    func Fork_MemberLevelReuse_UntouchedInterfaceStaticFieldInitializerCallsChangedFunction_FallsBackAndDiagnoses() {
        let providerTree = Parse("Provider.gs", `package P
func GetValue() int32 {
    return 42
}
`)
        let ifaceTree = Parse("Iface.gs", `package P
interface IConfig {
    shared {
        var DefaultValue int32 = GetValue()
    }
    func Read() int32;
}
`)
        let baseComp = Compilation(providerTree, ifaceTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedProvider = Parse("Provider.gs", `package P
func GetValue() string {
    return "wrong"
}
`)
        let fork = baseComp.Fork(providerTree, editedProvider)
        let fresh = Compilation(editedProvider, ifaceTree){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.FullRebind, fork.IncrementalReuse!!.Kind)
        Assert.Equal(IncrementalReuseMissReason.MemberChangeRequiresFullRebind, fork.IncrementalReuse!!.MissReason)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))
        Assert.Contains(fork.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0155")
    }

    @Fact
    func Fork_InterfaceBodyOnlyEdit_ReturnedInterfaceMethodsKeepForkTreeOutsideQuery() {
        let baseTree = Parse("Greeter.gs", `package P
interface IGreeter {
    func Hello() string {
        return "hi"
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTree = Parse("Greeter.gs", `package P
interface IGreeter {
    func Hello() string {
        let greeting = "hello"
        return greeting
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Inspect returned interface and its Methods AFTER the queries return (overlay disposed).
        let forkIface = Assert.IsType[InterfaceSymbol](fork.GetTypeByMetadataName("P.IGreeter"))
        Assert.Same(forkIface, forkIface.Definition)
        Assert.Same(editedTree, forkIface.Declaration.SyntaxTree)
        let forkHello = Assert.Single(forkIface.Methods)
        Assert.Same(editedTree, forkHello.Declaration!!.SyntaxTree)
        Assert.Same(editedTree, forkHello.DeclaringSyntaxNodes.Single().SyntaxTree)

        let ifaceDecl = editedTree.Root.DescendantNodes().OfType[InterfaceDeclarationSyntax]().Single()
        let declaredIface = Assert.IsType[InterfaceSymbol](
            fork.GetSemanticModel(editedTree).GetDeclaredSymbol(ifaceDecl)
        )
        Assert.Same(forkIface, declaredIface)
        Assert.Same(editedTree, Assert.Single(declaredIface.Methods).Declaration!!.SyntaxTree)

        // Base interface remains unmutated.
        let baseIface = Assert.IsType[InterfaceSymbol](baseComp.GetTypeByMetadataName("P.IGreeter"))
        Assert.Same(baseTree, baseIface.Declaration.SyntaxTree)
        Assert.Same(baseTree, Assert.Single(baseIface.Methods).Declaration!!.SyntaxTree)
    }

    @Fact
    func Fork_ConcurrentSymbolMaterialization_AlwaysObservesFullyInitializedForkViews() {
        let baseTree = Parse("Service.gs", `package P
class Service {
    func Existing(x int32) int32 {
        return x + 1
    }
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        let editedTree = Parse("Service.gs", `package P
class Service {
    func Existing(x int32) int32 {
        return Added(x) + 1
    }
    private func Added(v int32) int32 {
        return v * 2
    }
}
`)
        for var iter = 0; iter < 8; iter++ {
            let fork = baseComp.Fork(baseTree, editedTree)
            let _ = fork.GetDiagnostics()
            let forkModel = fork.GetSemanticModel(editedTree)
            let existingDecl = editedTree
                .Root
                .DescendantNodes()
                .OfType[FunctionDeclarationSyntax]()
                .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
            using let gate = System.Threading.ManualResetEventSlim(false)
            let tasks = Enumerable
                .Range(0, 12)
                .Select(
                    (i int32) -> Task.Run(
                        () -> {
                            gate.Wait()
                            let structView = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Service"))
                            Assert.Same(editedTree, structView.Declaration!!.SyntaxTree)
                            Assert.Contains(structView.Methods, (m FunctionSymbol) -> m.Name == "Added")
                            Assert.DoesNotContain(structView.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
                            let fnView = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(existingDecl))
                            Assert.Same(editedTree, fnView.Declaration!!.SyntaxTree)
                            Assert.Same(editedTree, fnView.Parameters[0].DeclaringSyntax!!.SyntaxTree)
                            return structView
                        }
                    )
                )
                .ToArray()
            gate.Set()
            Task.WaitAll(tasks.Cast[Task]().ToArray())
            let first = tasks[0].Result
            Assert.All(tasks, (t Task[StructSymbol]) -> Assert.Same(first, t.Result))
        }
    }

    @Fact
    func Fork_AnonymousObjectShapeChange_EmitsIdenticalFreshOrdinalsAndNoObsoleteType() {
        let baseTree = Parse("Anon.gs", `package P
class Producer {
    func Make() int32 {
        let a = object { let X int32 = 1 }
        return a.X
    }
}
`)
        let otherTree = Parse("Other.gs", `package P
func Keep() int32 {
    let b = object { let U int32 = 2 }
    return b.U
}
`)
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let basePeBefore = EmitBytes(baseComp)

        let editedTree = Parse("Anon.gs", `package P
class Producer {
    func Make() int32 {
        let a = object { let Y int32 = 1 }
        return a.Y
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        let fresh = Compilation(editedTree, otherTree){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        let forkAnonNames = fork
            .BoundProgram
            .Structs
            .Where((s StructSymbol) -> s.Name.StartsWith("<>AnonymousType", StringComparison.Ordinal))
            .Select((s StructSymbol) -> "${s.Name}:${string.Join(",", s.Fields.Select((f FieldSymbol) -> f.Name))}")
            .ToArray()
        let freshAnonNames = fresh
            .BoundProgram
            .Structs
            .Where((s StructSymbol) -> s.Name.StartsWith("<>AnonymousType", StringComparison.Ordinal))
            .Select((s StructSymbol) -> "${s.Name}:${string.Join(",", s.Fields.Select((f FieldSymbol) -> f.Name))}")
            .ToArray()
        Assert.Equal(2, forkAnonNames.Length)
        Assert.Equal(freshAnonNames, forkAnonNames)
        Assert.DoesNotContain(forkAnonNames, (name string) -> name.Contains(":X", StringComparison.Ordinal))
        Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
    }

    @Fact
    func Fork_MemberLevelReuse_AddMethodWithRefFunctionParameter_EmitsSynthesizedDelegateCleanly() {
        let baseTree = Parse("Runner.gs", `package P
class Runner {
    func Run() int32 {
        return 1
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 2\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let basePeBefore = EmitBytes(baseComp)

        let editedTree = Parse("Runner.gs", `package P
class Runner {
    func Run() int32 {
        return 1
    }

    private func Apply(f (ref int32) -> void) {
        var v = 1
        f(ref v)
    }
}

func TopApply(f (ref int32) -> void) {
    var n = 2
    f(ref n)
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        let fresh = Compilation(editedTree, otherTree){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))
        Assert.Equal(EmitBytes(fresh), EmitBytes(fork))
        Assert.Equal(basePeBefore, EmitBytes(baseComp))
    }

    @Fact
    func Fork_RecordMemberGroups_RemovingMethodDoesNotRetainStaleFailedCallInReboundConsumer() {
        let providerTree = Parse("Provider.gs", `package P
func F(x int32) {
}
`)
        let consumerTree = Parse("Consumer.gs", `package P
func Use() {
    F("x")
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(providerTree, consumerTree, otherTree){IsLibrary = true, RecordMemberGroups = true}
        let callNode = consumerTree.Root.DescendantNodes().OfType[CallExpressionSyntax]().Single()
        let baseGroup = baseComp.GetSemanticModel(consumerTree).GetMemberGroup(callNode)
        Assert.Equal("F", Assert.Single(baseGroup).Name)

        // Remove F(x int32): Consumer.gs is rebound as a dependent body and must not retain stale F(int32).
        let editedProvider = Parse("Provider.gs", "package P\n")
        let fork = baseComp.Fork(providerTree, editedProvider)
        let fresh = Compilation(editedProvider, consumerTree, otherTree){IsLibrary = true, RecordMemberGroups = true}
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Equal(FormatDiagnostics(fresh.GetDiagnostics()), FormatDiagnostics(fork.GetDiagnostics()))

        let forkGroup = fork.GetSemanticModel(consumerTree).GetMemberGroup(callNode)
        let freshGroup = fresh.GetSemanticModel(consumerTree).GetMemberGroup(callNode)
        Assert.Empty(freshGroup)
        Assert.Empty(forkGroup)

        // Base member group stays intact.
        Assert.Equal("F", Assert.Single(baseComp.GetSemanticModel(consumerTree).GetMemberGroup(callNode)).Name)
    }

    @Fact
    func Fork_ReturnedMember_ContainingTypeExposesForkMembersNotBaseMembers() {
        let baseTree = Parse("Service.gs", `package P
class Service {
    var Tag int32 = 1
    prop Count int32 {
        get { return Tag }
    }
    func Existing() int32 {
        return Tag
    }
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        let editedTree = Parse("Service.gs", `package P
class Service {
    var Tag int32 = 1
    prop Count int32 {
        get { return Tag }
    }
    func Existing() int32 {
        return Added() + Tag
    }
    private func Added() int32 {
        return 2
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkModel = fork.GetSemanticModel(editedTree)
        let existingDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
        let forkExisting = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(existingDecl))
        let ownerFromMethod = Assert.IsType[StructSymbol](forkExisting.ContainingType)
        Assert.Same(editedTree, ownerFromMethod.Declaration!!.SyntaxTree)
        Assert.Contains(ownerFromMethod.GetMembers(), (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(ownerFromMethod.GetMembers(), (m Symbol) -> m.Name == "ToRemove")

        let fieldDecl = editedTree.Root.DescendantNodes().OfType[FieldDeclarationSyntax]().Single()
        let forkField = Assert.IsType[FieldSymbol](forkModel.GetDeclaredSymbol(fieldDecl.Identifier))
        let ownerFromField = Assert.IsType[StructSymbol](forkField.ContainingType)
        Assert.Contains(ownerFromField.GetMembers(), (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(ownerFromField.GetMembers(), (m Symbol) -> m.Name == "ToRemove")

        let propDecl = editedTree.Root.DescendantNodes().OfType[PropertyDeclarationSyntax]().Single()
        let forkProp = Assert.IsType[PropertySymbol](forkModel.GetDeclaredSymbol(propDecl.Identifier))
        let ownerFromProp = Assert.IsType[StructSymbol](forkProp.ContainingType)
        Assert.Contains(ownerFromProp.GetMembers(), (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(ownerFromProp.GetMembers(), (m Symbol) -> m.Name == "ToRemove")
    }

    @Fact
    func Fork_CompositeTypes_NullableAndSliceExposeMaterializedForkTypeAndRoundTripIntoLookupMembers() {
        let baseTree = Parse("Service.gs", `package P
class Service {
    func Existing() int32 {
        var opt Service? = nil
        var items []Service = []Service{}
        return items.Length
    }
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        let editedSource = `package P
class Service {
    func Existing() int32 {
        var opt Service? = nil
        var items []Service = []Service{}
        let probe = opt
        let list = items
        return list.Length + Added()
    }
    private func Added() int32 {
        return 1
    }
}
`
        let editedTree = Parse("Service.gs", editedSource)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkModel = fork.GetSemanticModel(editedTree)
        let optExpr = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "opt")
        let optType = Assert.IsType[NullableTypeSymbol](forkModel.GetTypeInfo(optExpr).Type)
        let underlyingService = Assert.IsType[StructSymbol](optType.UnderlyingType)
        Assert.Same(editedTree, underlyingService.Declaration!!.SyntaxTree)
        Assert.Contains(underlyingService.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(underlyingService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        let itemsExpr = editedTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "items")
        let sliceType = Assert.IsType[SliceTypeSymbol](forkModel.GetTypeInfo(itemsExpr).Type)
        let elementService = Assert.IsType[StructSymbol](sliceType.ElementType)
        Assert.Same(editedTree, elementService.Declaration!!.SyntaxTree)
        Assert.Contains(elementService.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(elementService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        // Round-trip materialized composite type `Service?` back into LookupMembers.
        let pos = editedSource.IndexOf("let probe", StringComparison.Ordinal)
        let members = forkModel.LookupMembers(pos, optType)
        Assert.Contains(members, (m Symbol) -> m.Name == "Added")
        Assert.DoesNotContain(members, (m Symbol) -> m.Name == "ToRemove")
    }

    @Fact
    func Fork_BodyOnlyEdit_NamedDelegateSignatureInspectionDoesNotStackOverflow() {
        let baseTree = Parse("Del.gs", `package P
delegate Mapper(x int32) string;

func Run() int32 {
    return 1
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 2\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTree = Parse("Del.gs", `package P
delegate Mapper(x int32) string;

func Run() int32 {
    return 42
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkDelegate = Assert.IsType[DelegateTypeSymbol](fork.GetTypeByMetadataName("P.Mapper"))
        Assert.Null(forkDelegate.Definition)
        Assert.Same(editedTree, forkDelegate.Declaration!!.SyntaxTree)
        let param = Assert.Single(forkDelegate.Parameters)
        Assert.Equal("x", param.Name)
        Assert.Same(editedTree, param.DeclaringSyntax!!.SyntaxTree)
        Assert.Equal(TypeSymbol.String, forkDelegate.ReturnType)
        Assert.NotNull(forkDelegate.EquivalentFunctionType)
    }

    @Fact
    func Fork_ConcurrentMethodFirstAndTypeFirstQueries_AlwaysObserveCompleteContainingTypeMembers() {
        let extraMethods = string.Join(
            "\n",
            Enumerable
                .Range(0, 24)
                .Select((n int32) -> "    func M${n}(v int32) int32 {\n        return v + ${n}\n    }")
        )
        let baseTree = Parse(
            "Service.gs",
            "package P\nclass Service {\n    func Existing(x int32) int32 {\n        return x + 1\n    }\n" +
                extraMethods +
                "\n    private func ToRemove() int32 {\n        return 0\n    }\n}\n"
        )
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTree = Parse(
            "Service.gs",
            "package P\nclass Service {\n    func Existing(x int32) int32 {\n        return Added(x) + 1\n    }\n" +
                extraMethods +
                "\n    private func Added(v int32) int32 {\n        return v * 2\n    }\n}\n"
        )
        for var iter = 0; iter < 30; iter++ {
            let fork = baseComp.Fork(baseTree, editedTree)
            let _ = fork.GetDiagnostics()
            let forkModel = fork.GetSemanticModel(editedTree)
            let _ = forkModel.GetBoundNode(editedTree.Root)
            let existingDecl = editedTree
                .Root
                .DescendantNodes()
                .OfType[FunctionDeclarationSyntax]()
                .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
            using let gate = System.Threading.ManualResetEventSlim(false)
            let tasks = Enumerable
                .Range(0, 16)
                .Select(
                    (i int32) -> Task.Run(
                        () -> {
                            gate.Wait()
                            if i % 2 == 0 {
                                let fnView = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(existingDecl))
                                let owner = Assert.IsType[StructSymbol](fnView.ContainingType)
                                Assert.Same(editedTree, owner.Declaration!!.SyntaxTree)
                                Assert.Contains(owner.Methods, (m FunctionSymbol) -> m.Name == "Added")
                                Assert.DoesNotContain(owner.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
                                return owner
                            } else {
                                let structView = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Service"))
                                Assert.Same(editedTree, structView.Declaration!!.SyntaxTree)
                                Assert.Contains(structView.Methods, (m FunctionSymbol) -> m.Name == "Added")
                                Assert.DoesNotContain(structView.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
                                return structView
                            }
                        }
                    )
                )
                .ToArray()
            gate.Set()
            Task.WaitAll(tasks.Cast[Task]().ToArray())
            let first = tasks[0].Result
            Assert.All(tasks, (t Task[StructSymbol]) -> Assert.Same(first, t.Result))
        }
    }

    @Fact
    func Fork_AfterReplaceSyntaxTreeBodyCacheHit_PreservesMemberGroupFailedCalls() {
        let aTree = Parse("A.gs", "package P\nfunc A() int32 {\n    return 1\n}\n")
        let bTree = Parse("B.gs", "package P\nfunc F(x int32) {\n}\n")
        let consumerTree = Parse("Consumer.gs", "package P\nfunc Use() {\n    F(\"x\")\n}\n")

        let base0 = Compilation(aTree, bTree, consumerTree){
            IsLibrary = true,
            IncrementalBodyReuse = true,
            RecordMemberGroups = true
        }
        let callNode = consumerTree.Root.DescendantNodes().OfType[CallExpressionSyntax]().Single()
        Assert.Equal("F", Assert.Single(base0.GetSemanticModel(consumerTree).GetMemberGroup(callNode)).Name)

        // ReplaceSyntaxTree on A.gs: Consumer.gs hits BoundBodyCache.TryReuse on base1.
        let editedA1 = Parse("A.gs", "package P\nfunc A() int32 {\n    return 2\n}\n")
        let base1 = base0.ReplaceSyntaxTree(aTree, editedA1)
        Assert.Equal("F", Assert.Single(base1.GetSemanticModel(consumerTree).GetMemberGroup(callNode)).Name)
        let useSym = base1.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "Use")
        Assert.True(base1.BoundProgram.BodyFailedCalls!!.ContainsKey(useSym))

        // Now Fork from base1: Consumer.gs reuses from base1.BoundProgram and must replay F(int32) into FailedCalls.
        let editedA2 = Parse("A.gs", "package P\nfunc A() int32 {\n    return 3\n}\n")
        let fork = base1.Fork(editedA1, editedA2)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        let forkGroup = fork.GetSemanticModel(consumerTree).GetMemberGroup(callNode)
        Assert.Equal("F", Assert.Single(forkGroup).Name)
        Assert.True(fork.FailedCalls.ContainsKey(callNode))
    }

    @Fact
    func Fork_UntouchedConsumerAndDerivedClass_ExposeMaterializedEditedTypes() {
        let serviceTree = Parse("Service.gs", `package P
open class Service {
    func Ping() int32 {
        return 1
    }
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let consumerTree = Parse("Consumer.gs", `package P
class Consumer {
    func Make() Service {
        return Service()
    }
}

class Derived : Service {
    func Extra() int32 {
        return Ping()
    }
}
`)
        let baseComp = Compilation(serviceTree, consumerTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedService = Parse("Service.gs", `package P
open class Service {
    func Ping() int32 {
        return Added()
    }
    private func Added() int32 {
        return 2
    }
}
`)
        let fork = baseComp.Fork(serviceTree, editedService)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)

        // Query BEFORE GetDiagnostics() so untouched types have no body-pass overlay side-effects.
        let forkConsumer = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Consumer"))
        let makeMethod = Assert.Single(forkConsumer.GetMethods("Make"))
        let returnedService = Assert.IsType[StructSymbol](makeMethod.Type)
        Assert.Same(editedService, returnedService.Declaration!!.SyntaxTree)
        Assert.Contains(returnedService.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(returnedService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        // Untouched Derived's BaseClass exposes the fork's Service view.
        let forkDerived = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Derived"))
        let baseService = Assert.IsType[StructSymbol](forkDerived.BaseClass)
        Assert.Same(editedService, baseService.Declaration!!.SyntaxTree)
        Assert.Contains(baseService.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(baseService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        // Base compilation's Consumer and Derived remain untouched.
        let baseConsumer = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Consumer"))
        let origService = Assert.IsType[StructSymbol](Assert.Single(baseConsumer.GetMethods("Make")).Type)
        Assert.Same(serviceTree, origService.Declaration!!.SyntaxTree)
        Assert.Contains(origService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
        Assert.DoesNotContain(origService.Methods, (m FunctionSymbol) -> m.Name == "Added")
    }

    @Fact
    func Fork_BodyOnlyEdit_RefDelegateLiteralShapeChange_MatchesFreshBindOrdinals() {
        let baseTree = Parse("RefLit.gs", `package P
class Host {
    func Run() int64 {
        let f = func(ref n int32) {
            n = n + 1
        }
        var v int32 = 1
        f(ref v)
        return int64(v)
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let _ = EmitBytes(baseComp)

        let editedTree = Parse("RefLit.gs", `package P
class Host {
    func Run() int64 {
        let f = func(ref n int64) {
            n = n + 1
        }
        var v int64 = 1
        f(ref v)
        return v
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        let fresh = Compilation(editedTree, otherTree){IsLibrary = true}
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkSynth = fork
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .ToArray()
        let freshSynth = fresh
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .ToArray()
        Assert.Equal(freshSynth.Length, forkSynth.Length)
        let onlyForkDel = Assert.Single(forkSynth)
        Assert.Equal("<>RefFunc0", onlyForkDel.Name)
        Assert.Equal(TypeSymbol.Int64, Assert.Single(onlyForkDel.Parameters).Type)
        Assert.Equal(ReadSynthesizedDelegateNames(EmitBytes(fresh)), ReadSynthesizedDelegateNames(EmitBytes(fork)))
    }

    @Fact
    func Fork_InsertingRefDelegateMemberBeforeExisting_MatchesFreshBindDelegateOrdinals() {
        let baseMethodTree = Parse("Host.gs", `package P
class Host {
    func Second(f (ref string) -> void) {
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseMethodTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedMethodTree = Parse("Host.gs", `package P
class Host {
    private func First(f (ref int32) -> void) {
    }
    func Second(f (ref string) -> void) {
    }
}
`)
        let methodFork = baseComp.Fork(baseMethodTree, editedMethodTree)
        let methodFresh = Compilation(editedMethodTree, otherTree){IsLibrary = true}
        Assert.Empty(methodFork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let forkMethodOrder = methodFork
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .Select((d DelegateTypeSymbol) -> "${d.Name}:${Assert.Single(d.Parameters).Type.Name}")
            .ToArray()
        let freshMethodOrder = methodFresh
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .Select((d DelegateTypeSymbol) -> "${d.Name}:${Assert.Single(d.Parameters).Type.Name}")
            .ToArray()
        Assert.Equal(freshMethodOrder, forkMethodOrder)
        Assert.Equal(
            ReadSynthesizedDelegateNames(EmitBytes(methodFresh)),
            ReadSynthesizedDelegateNames(EmitBytes(methodFork))
        )

        // Same guard for top-level functions.
        let baseTopTree = Parse("Top.gs", `package P
func TopSecond(f (ref string) -> void) {
}
`)
        let baseTopComp = Compilation(baseTopTree, otherTree){IsLibrary = true}
        Assert.Empty(baseTopComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTopTree = Parse("Top.gs", `package P
func TopFirst(f (ref int32) -> void) {
}
func TopSecond(f (ref string) -> void) {
}
`)
        let topFork = baseTopComp.Fork(baseTopTree, editedTopTree)
        let topFresh = Compilation(editedTopTree, otherTree){IsLibrary = true}
        Assert.Empty(topFork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let forkTopOrder = topFork
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .Select((d DelegateTypeSymbol) -> "${d.Name}:${Assert.Single(d.Parameters).Type.Name}")
            .ToArray()
        let freshTopOrder = topFresh
            .BoundProgram
            .Delegates
            .Where((d DelegateTypeSymbol) -> d.Name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .Select((d DelegateTypeSymbol) -> "${d.Name}:${Assert.Single(d.Parameters).Type.Name}")
            .ToArray()
        Assert.Equal(freshTopOrder, forkTopOrder)
    }

    @Fact
    func Fork_ConcurrentNestedGenericEmissions_DoNotCorruptSharedTypeParameters() {
        let nestedTree = Parse("Nested.gs", `package P
class Outer[T] {
    class Middle[U] {
        var First T
        var Second U
        init(first T, second U) {
            First = first
            Second = second
        }
    }

    interface IInner[V] {
        func Echo(x T, y V) T;
    }

    enum Tag {
        Alpha,
        Beta
    }
}
`)
        let helperTree = Parse("Helper.gs", `package P
class Helper {
    func Run() int32 {
        return 1
    }
}
`)
        let baseComp = Compilation(nestedTree, helperTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forks = Enumerable
            .Range(0, 4)
            .Select(
                (i int32) -> {
                    let edited = Parse(
                        "Helper.gs",
                        "package P\nclass Helper {\n    func Run() int32 {\n        return ${i + 10}\n    }\n}\n"
                    )
                    let f = baseComp.Fork(helperTree, edited)
                    Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, f.IncrementalReuse!!.Kind)
                    return f
                }
            )
            .ToArray()

        for var round = 0; round < 15; round++ {
            using let gate = System.Threading.ManualResetEventSlim(false)
            let targets = Enumerable.Repeat(baseComp, 1).Concat(forks).ToArray()
            let tasks = targets
                .Select(
                    (comp Compilation) -> Task.Run(
                        () -> {
                            gate.Wait()
                            using let pe = MemoryStream()
                            using let refPe = MemoryStream()
                            let res = comp.Emit(pe, pdbStream: nil, refStream: refPe)
                            Assert.True(
                                res.Success,
                                string.Join("\n", res.Diagnostics.Select((d Diagnostic) -> d.ToString()))
                            )
                            let arities = ReadTypeDefGenericArities(pe.ToArray())
                            Assert.Equal(1, arities["Outer`1"])
                            Assert.Equal(2, arities["Middle`1"])
                            Assert.Equal(2, arities["IInner`1"])
                            Assert.Equal(1, arities["Tag"])
                        }
                    )
                )
                .ToArray()
            gate.Set()
            Task.WaitAll(tasks)
        }

        let outer = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Outer`1"))
        let middle = baseComp.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "Middle")
        let innerIface = baseComp.BoundProgram.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IInner")
        let tagEnum = baseComp.BoundProgram.Enums.Single((e EnumSymbol) -> e.Name == "Tag")
        Assert.Single(outer.TypeParameters)
        Assert.Single(middle.TypeParameters)
        Assert.Single(innerIface.TypeParameters)
        Assert.Empty(tagEnum.TypeParameters)
    }

    @Fact
    func Fork_BodyOnlyEdit_EnumMembersAndSemanticQueriesExposeForkEnumType() {
        let baseTree = Parse("Colors.gs", `package P
enum Color {
    Red,
    Green
}

func Pick() Color {
    return Color.Red
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true, RecordMemberGroups = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTree = Parse("Colors.gs", `package P
enum Color {
    Red,
    Green
}

func Pick() Color {
    return Color.Green
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkEnum = Assert.IsType[EnumSymbol](fork.GetTypeByMetadataName("P.Color"))
        Assert.Same(editedTree, forkEnum.Declaration.SyntaxTree)
        Assert.Equal(2, forkEnum.Members.Length)
        Assert.Same(forkEnum, forkEnum.Members[0].EnumType)
        Assert.Same(editedTree, forkEnum.Members[0].EnumType.Declaration.SyntaxTree)
        Assert.Same(forkEnum, forkEnum.Members[1].EnumType)

        let forkModel = fork.GetSemanticModel(editedTree)
        let memberAccess = editedTree.Root.DescendantNodes().OfType[AccessorExpressionSyntax]().Single()
        let queriedMember = Assert.IsType[EnumMemberSymbol](forkModel.GetSymbolInfo(memberAccess).Symbol)
        Assert.Same(forkEnum.Members[1], queriedMember)
        Assert.Same(forkEnum, queriedMember.EnumType)
        Assert.Same(editedTree, queriedMember.EnumType.Declaration.SyntaxTree)
        let rightName = Assert.IsType[NameExpressionSyntax](memberAccess.RightPart)
        let memberGroup = forkModel.GetMemberGroup(rightName.IdentifierToken)
        let memberFromGroup = Assert.IsType[EnumMemberSymbol](Assert.Single(memberGroup))
        Assert.Same(forkEnum.Members[1], memberFromGroup)
        Assert.Same(editedTree, memberFromGroup.EnumType.Declaration.SyntaxTree)

        // Base enum and members keep pointing to baseTree.
        let baseEnum = Assert.IsType[EnumSymbol](baseComp.GetTypeByMetadataName("P.Color"))
        Assert.Same(baseTree, baseEnum.Declaration.SyntaxTree)
        Assert.Same(baseTree, baseEnum.Members[0].EnumType.Declaration.SyntaxTree)
    }

    @Fact
    func Fork_ReturnedInstanceMethod_ThisParameterExposesForkMembersAndMatchesLookupThis() {
        let baseTree = Parse("Service.gs", `package P
class Service {
    var Val int32 = 1
    func Existing() int32 {
        return this.Val
    }
    private func ToRemove() int32 {
        return 0
    }
}

func (s Service) op_AdditionAssignment(delta int32) {
    s.Val = s.Val + delta
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedSource = `package P
class Service {
    var Val int32 = 1
    func Existing() int32 {
        let local = this.Val
        return local + Added()
    }
    private func Added() int32 {
        return 2
    }
}

func (s Service) op_AdditionAssignment(delta int32) {
    s.Val = s.Val + delta
}
`
        let editedTree = Parse("Service.gs", editedSource)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkModel = fork.GetSemanticModel(editedTree)
        let existingDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "Existing")
        let forkExisting = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(existingDecl))
        Assert.NotNull(forkExisting.ThisParameter)
        let thisParam = forkExisting.ThisParameter!!
        Assert.Same(forkExisting.ReceiverType, thisParam.Type)
        let thisOwner = Assert.IsType[StructSymbol](thisParam.Type)
        Assert.Contains(thisOwner.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(thisOwner.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        let posInsideExisting = editedSource.IndexOf("let local", StringComparison.Ordinal)
        let lookedUpThis = Assert.IsType[ParameterSymbol](
            Assert.Single(forkModel.LookupSymbols(posInsideExisting, name: "this"))
        )
        Assert.Same(thisParam, lookedUpThis)

        let opDecl = editedTree
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.ValueText == "op_AdditionAssignment")
        let forkOp = Assert.IsType[FunctionSymbol](forkModel.GetDeclaredSymbol(opDecl))
        Assert.NotNull(forkOp.ExplicitReceiverParameter)
        let explicitRecv = forkOp.ExplicitReceiverParameter!!
        Assert.Same(explicitRecv, forkOp.ThisParameter)
        Assert.Same(forkOp.Parameters[0], explicitRecv)
        let recvOwner = Assert.IsType[StructSymbol](explicitRecv.Type)
        Assert.Contains(recvOwner.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(recvOwner.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
    }

    @Fact
    func Fork_GetTypeByMetadataNameBeforeDiagnostics_SynchronizesStaticInitializerStatements() {
        let baseTree = Parse("Config.gs", `package P
class Config {
    shared {
        var Value int32 = 0
        init {
            Value = 1
        }
    }
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(baseTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let baseConfig = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Config"))
        Assert.Single(baseConfig.StaticInitializerStatements)

        let editedTree = Parse("Config.gs", `package P
class Config {
    shared {
        var Value int32 = 0
        init {
            Value = 1
            Value = 2
        }
    }
}
`)
        let fork = baseComp.Fork(baseTree, editedTree)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)

        // Query BEFORE GetDiagnostics() so the fork view is cached prior to body binding.
        let cachedForkConfig = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Config"))
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        Assert.Equal(2, cachedForkConfig.StaticInitializerStatements.Length)
        let laterForkConfig = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Config"))
        Assert.Same(cachedForkConfig, laterForkConfig)
        Assert.Equal(2, laterForkConfig.StaticInitializerStatements.Length)

        // Base compilation still retains its single static initializer statement.
        Assert.Single(baseConfig.StaticInitializerStatements)
    }

    @Fact
    func Fork_ConstructedGenericType_ClearsSubstitutionMapAndExposesMaterializedTypeArgument() {
        let boxTree = Parse("Box.gs", `package P
class Box[T] {
    var Item T
    init(item T) {
        Item = item
    }
}
`)
        let serviceTree = Parse("Service.gs", `package P
class Service {
    var X int32 = 1
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let holderTree = Parse("Holder.gs", `package P
class Holder {
    var Wrapped Box[Service] = Box[Service](Service())
}
`)
        let baseComp = Compilation(boxTree, serviceTree, holderTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Eagerly evaluate Box[Service].Fields on base so substitutionMap & substitutedFields are cached.
        let baseHolder = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Holder"))
        let baseBoxOfService = Assert.IsType[StructSymbol](Assert.Single(baseHolder.Fields).Type)
        let baseItemField = Assert.Single(baseBoxOfService.Fields)
        let baseItemService = Assert.IsType[StructSymbol](baseItemField.Type)
        Assert.Same(serviceTree, baseItemService.Declaration!!.SyntaxTree)
        Assert.Contains(baseItemService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        let editedService = Parse("Service.gs", `package P
class Service {
    var X int32 = 1
    private func Added() int32 {
        return 2
    }
}
`)
        let fork = baseComp.Fork(serviceTree, editedService)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkHolder = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Holder"))
        let forkBoxOfService = Assert.IsType[StructSymbol](Assert.Single(forkHolder.Fields).Type)
        let forkItemField = Assert.Single(forkBoxOfService.Fields)
        let forkItemService = Assert.IsType[StructSymbol](forkItemField.Type)
        Assert.Same(editedService, forkItemService.Declaration!!.SyntaxTree)
        Assert.Contains(forkItemService.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(forkItemService.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        // Base Box[Service].Fields remains untouched.
        let baseItemAfter = Assert.IsType[StructSymbol](Assert.Single(baseBoxOfService.Fields).Type)
        Assert.Same(serviceTree, baseItemAfter.Declaration!!.SyntaxTree)
        Assert.Contains(baseItemAfter.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")
        Assert.DoesNotContain(baseItemAfter.Methods, (m FunctionSymbol) -> m.Name == "Added")
    }

    @Fact
    func Fork_EnablingRecordMemberGroupsWhenBaseDisabled_RebindsBodiesAndReturnsCompleteMemberGroups() {
        let aTree = Parse("A.gs", "package P\nfunc A() int32 {\n    return 1\n}\n")
        let overloadsTree = Parse("Overloads.gs", `package P
func F(x int32) {
}

func F(s string) {
}
`)
        let consumerTree = Parse("Consumer.gs", `package P
func Use() {
    F(1)
    F(true)
}
`)
        // Base is bound with RecordMemberGroups = false (the default).
        let baseComp = Compilation(aTree, overloadsTree, consumerTree){IsLibrary = true}
        let _ = baseComp.GetDiagnostics()

        let editedA = Parse("A.gs", "package P\nfunc A() int32 {\n    return 2\n}\n")
        let fork = baseComp.Fork(aTree, editedA)
        fork.RecordMemberGroups = true
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)

        let fresh = Compilation(editedA, overloadsTree, consumerTree){IsLibrary = true, RecordMemberGroups = true}
        let calls = consumerTree.Root.DescendantNodes().OfType[CallExpressionSyntax]().ToArray()
        Assert.Equal(2, calls.Length)

        let forkModel = fork.GetSemanticModel(consumerTree)
        let freshModel = fresh.GetSemanticModel(consumerTree)

        let forkValidGroup = forkModel.GetMemberGroup(calls[0])
        let freshValidGroup = freshModel.GetMemberGroup(calls[0])
        Assert.Equal(2, freshValidGroup.Length)
        Assert.Equal(2, forkValidGroup.Length)

        let forkFailedGroup = forkModel.GetMemberGroup(calls[1])
        let freshFailedGroup = freshModel.GetMemberGroup(calls[1])
        Assert.Equal(2, freshFailedGroup.Length)
        Assert.Equal(2, forkFailedGroup.Length)
    }

    @Fact
    func Fork_BodyOnlyEdit_OverrideAndExplicitInterfaceLinksExposeForkTree() {
        let baseTree = Parse("Base.gs", `package P
open class Base {
    open func M() int32 {
        return 1
    }
    open prop P int32 {
        get {
            return 1
        }
    }
    open event E () -> void
}

interface I {
    func IM() int32;
    prop IP int32 {
        get;
    }
    event IE () -> void
}
`)
        let derivedTree = Parse("Derived.gs", `package P
class Derived : Base {
    override func M() int32 {
        return 2
    }
    override prop P int32 {
        get {
            return 2
        }
    }
    override event E () -> void
}

class Impl : I {
    private func (I) IM() int32 {
        return 3
    }
    private prop (I) IP int32 {
        get {
            return 3
        }
    }
    private event (I) IE () -> void {
        add {
        }
        remove {
        }
    }
}
`)
        let baseComp = Compilation(baseTree, derivedTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedBase = Parse("Base.gs", `package P
open class Base {
    open func M() int32 {
        return 10
    }
    open prop P int32 {
        get {
            return 10
        }
    }
    open event E () -> void
}

interface I {
    func IM() int32;
    prop IP int32 {
        get;
    }
    event IE () -> void
}
`)
        let fork = baseComp.Fork(baseTree, editedBase)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkDerived = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Derived"))
        let derivedMethod = Assert.Single(forkDerived.GetMethods("M"))
        Assert.NotNull(derivedMethod.OverriddenMethod)
        Assert.Same(editedBase, derivedMethod.OverriddenMethod!!.Declaration!!.SyntaxTree)

        let derivedProp = Assert.Single(forkDerived.Properties)
        Assert.NotNull(derivedProp.OverriddenProperty)
        Assert.Same(editedBase, derivedProp.OverriddenProperty!!.Declaration!!.SyntaxTree)

        let derivedEvent = Assert.Single(forkDerived.Events)
        Assert.NotNull(derivedEvent.OverriddenEvent)
        Assert.Same(editedBase, derivedEvent.OverriddenEvent!!.Declaration!!.SyntaxTree)

        let forkImpl = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Impl"))
        let implMethod = forkImpl.Methods.Single((m FunctionSymbol) -> m.ExplicitInterfaceMember != nil)
        Assert.Same(editedBase, implMethod.ExplicitInterfaceMember!!.Declaration!!.SyntaxTree)
        let methodClauseTarget = Assert.IsType[InterfaceSymbol](implMethod.ExplicitInterfaceClauseTarget)
        Assert.Same(editedBase, methodClauseTarget.Declaration.SyntaxTree)

        let implProp = Assert.Single(forkImpl.Properties)
        Assert.NotNull(implProp.ExplicitInterfaceMember)
        Assert.Same(editedBase, implProp.ExplicitInterfaceMember!!.Declaration!!.SyntaxTree)
        let propClauseTarget = Assert.IsType[InterfaceSymbol](implProp.ExplicitInterfaceClauseTarget)
        Assert.Same(editedBase, propClauseTarget.Declaration.SyntaxTree)

        let implEvent = Assert.Single(forkImpl.Events)
        Assert.NotNull(implEvent.ExplicitInterfaceMember)
        Assert.Same(editedBase, implEvent.ExplicitInterfaceMember!!.Declaration!!.SyntaxTree)
        let eventClauseTarget = Assert.IsType[InterfaceSymbol](implEvent.ExplicitInterfaceClauseTarget)
        Assert.Same(editedBase, eventClauseTarget.Declaration.SyntaxTree)
    }

    @Fact
    func Fork_FieldInitializerMaps_KeyedByForkViewFieldsBeforeAndAfterBinding() {
        let typesTree = Parse("Types.gs", `package P
class Widget {
    var Inst int32 = 1
    shared {
        var Stat int32 = 2
    }
    func Ping() int32 {
        return Inst + Stat
    }
}

interface IWidget {
    shared {
        var IStat int32 = 3
    }
    func Tag() int32;
}
`)
        let otherTree = Parse("Other.gs", "package P\nfunc Keep() int32 {\n    return 1\n}\n")
        let baseComp = Compilation(typesTree, otherTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedTypes = Parse("Types.gs", `package P
class Widget {
    var Inst int32 = 1
    shared {
        var Stat int32 = 2
    }
    func Ping() int32 {
        return Inst + Stat + 10
    }
}

interface IWidget {
    shared {
        var IStat int32 = 3
    }
    func Tag() int32;
}
`)
        let fork = baseComp.Fork(typesTree, editedTypes)
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, fork.IncrementalReuse!!.Kind)

        // Query BEFORE GetDiagnostics() so view caches are inspected prior to body binding.
        let forkWidget = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Widget"))
        let forkIWidget = Assert.IsType[InterfaceSymbol](fork.GetTypeByMetadataName("P.IWidget"))
        let instField = Assert.Single(forkWidget.Fields)
        let statField = Assert.Single(forkWidget.StaticFields)
        let ifaceStatField = Assert.Single(forkIWidget.StaticFields)
        Assert.True(forkWidget.InstanceFieldInitializers.ContainsKey(instField))
        Assert.True(forkWidget.StaticFieldInitializers.ContainsKey(statField))
        Assert.True(forkIWidget.StaticFieldInitializers.ContainsKey(ifaceStatField))

        // Trigger body binding which publishes updated overlay initializer maps.
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        Assert.True(forkWidget.InstanceFieldInitializers.ContainsKey(instField))
        Assert.True(forkWidget.StaticFieldInitializers.ContainsKey(statField))
        Assert.True(forkIWidget.StaticFieldInitializers.ContainsKey(ifaceStatField))

        // Base field initializer maps remain keyed by base fields.
        let baseWidget = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Widget"))
        Assert.True(baseWidget.InstanceFieldInitializers.ContainsKey(Assert.Single(baseWidget.Fields)))
        Assert.True(baseWidget.StaticFieldInitializers.ContainsKey(Assert.Single(baseWidget.StaticFields)))
    }

    @Fact
    func Fork_ImportedGenericAndFunctionPointerTypes_ExposeMaterializedForkTypeAndUnwrap() {
        let serviceTree = Parse("Service.gs", `package P
class Service {
    func Existing() int32 {
        return 1
    }
    private func ToRemove() int32 {
        return 0
    }
}
`)
        let consumerSource = `package P
import System.Collections.Generic

class Consumer {
    var Items List[Service] = List[Service]()
    unsafe func Ptr() *func() Service {
        let probe = Items
        return nil
    }
}
`
        let consumerTree = Parse("Consumer.gs", consumerSource)
        let baseComp = Compilation(serviceTree, consumerTree){IsLibrary = true}
        Assert.Empty(baseComp.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let editedService = Parse("Service.gs", `package P
class Service {
    func Existing() int32 {
        return Added()
    }
    private func Added() int32 {
        return 2
    }
}
`)
        let fork = baseComp.Fork(serviceTree, editedService)
        Assert.Equal(IncrementalReuseKind.MemberLevelReuse, fork.IncrementalReuse!!.Kind)
        Assert.Empty(fork.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let forkConsumer = Assert.IsType[StructSymbol](fork.GetTypeByMetadataName("P.Consumer"))
        let itemsField = Assert.Single(forkConsumer.Fields)
        let listType = Assert.IsType[ImportedTypeSymbol](itemsField.Type)
        Assert.NotNull(listType.OpenDefinition)
        let listArg = Assert.IsType[StructSymbol](Assert.Single(listType.TypeArguments))
        Assert.Same(editedService, listArg.Declaration!!.SyntaxTree)
        Assert.Contains(listArg.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(listArg.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        let ptrMethod = Assert.Single(forkConsumer.GetMethods("Ptr"))
        let fnPtrType = Assert.IsType[FunctionPointerTypeSymbol](ptrMethod.Type)
        Assert.True(fnPtrType.IsManaged)
        let fnPtrRet = Assert.IsType[StructSymbol](fnPtrType.ReturnType)
        Assert.Same(editedService, fnPtrRet.Declaration!!.SyntaxTree)
        Assert.Contains(fnPtrRet.Methods, (m FunctionSymbol) -> m.Name == "Added")
        Assert.DoesNotContain(fnPtrRet.Methods, (m FunctionSymbol) -> m.Name == "ToRemove")

        // Round-trip materialized List[Service] back into LookupMembers.
        let pos = consumerSource.IndexOf("let probe", StringComparison.Ordinal)
        let listMembers = fork.GetSemanticModel(consumerTree).LookupMembers(pos, listType)
        Assert.Contains(listMembers, (m Symbol) -> m.Name == "Add")

        // Base Consumer still exposes base Service in both List[Service] and *func() Service.
        let baseConsumer = Assert.IsType[StructSymbol](baseComp.GetTypeByMetadataName("P.Consumer"))
        let baseListArg = Assert.IsType[StructSymbol](
            Assert.Single(Assert.IsType[ImportedTypeSymbol](Assert.Single(baseConsumer.Fields).Type).TypeArguments)
        )
        Assert.Same(serviceTree, baseListArg.Declaration!!.SyntaxTree)
        let baseFnPtrRet = Assert.IsType[StructSymbol](
            Assert.IsType[FunctionPointerTypeSymbol](Assert.Single(baseConsumer.GetMethods("Ptr")).Type).ReturnType
        )
        Assert.Same(serviceTree, baseFnPtrRet.Declaration!!.SyntaxTree)
    }

    private func ReadSynthesizedDelegateNames(peBytes []uint8) []string {
        return ReadAllTypeDefNames(peBytes)
            .Where((name string) -> name.StartsWith("<>RefFunc", StringComparison.Ordinal))
            .ToArray()
    }

    private func ReadTypeDefGenericArities(peBytes []uint8) Dictionary[string, int32] {
        using let stream = MemoryStream(peBytes)
        using let peReader = PEReader(stream)
        let reader = peReader.GetMetadataReader()
        let result = Dictionary[string, int32](StringComparer.Ordinal)
        for handle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(handle)
            result[reader.GetString(td.Name)] = td.GetGenericParameters().Count
        }
        return result
    }

    private func ReadAllTypeDefNames(peBytes []uint8) []string {
        using let stream = MemoryStream(peBytes)
        using let peReader = PEReader(stream)
        let reader = peReader.GetMetadataReader()
        let names = List[string]()
        for handle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(handle)
            names.Add(reader.GetString(td.Name))
        }
        return names.ToArray()
    }

    private func Parse(name string, text string) SyntaxTree -> SyntaxTree.Parse(SourceText.From(text, name))

    private func FormatDiagnostics(diagnostics ImmutableArray[Diagnostic]) []string -> diagnostics
        .OrderBy((d Diagnostic) -> d.Location.FileName ?? string.Empty, StringComparer.Ordinal)
        .ThenBy((d Diagnostic) -> d.Location.Span.Start)
        .ThenBy((d Diagnostic) -> d.Location.Span.Length)
        .ThenBy((d Diagnostic) -> d.Id, StringComparer.Ordinal)
        .ThenBy((d Diagnostic) -> d.Message, StringComparer.Ordinal)
        .Select(
            (
                d Diagnostic
            ) -> "${d.Location.FileName ?? ""}:${d.Location.Span.Start}:${d.Location.Span.Length}:${d.Severity}:${d.Id}:${d.Message}"
        )
        .ToArray()

    private func EmitBytes(compilation Compilation) []uint8 {
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString())))
        return stream.ToArray()
    }
}
