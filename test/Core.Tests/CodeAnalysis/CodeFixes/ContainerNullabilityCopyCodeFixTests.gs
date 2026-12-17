// <copyright file="ContainerNullabilityCopyCodeFixTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.CodeFixes

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6264: GS0155 copying-adapter CodeFix for inner container/slice element-nullability
/// covariance mismatches (explicitly copies rather than aliasing).
class ContainerNullabilityCopyCodeFixTests {
    const ProviderId string = "GSharp.CodeFixes.ContainerNullabilityCopy"
    const ExpectedTitle string = "Copy elements to match nullable element type (does not alias)"

    @Fact
    func SliceToNullableElementSlice_OffersCopyingAdapter_CompilesCleanlyAndDoesNotAlias() {
        const source = `package P

func Run() string {
    let arr = []string{"a", "b"}
    let copy []string? = arr
    copy[0] = nil
    return arr[0] + ":" + (copy[0] ?? "nil") + ":" + (copy[1] ?? "nil")
}

Run()
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: true)
        Assert.Contains("import System.Linq", fixedText, StringComparison.Ordinal)
        Assert.Contains(
            "arr.Select((item string) -> cast[string?](item)).ToArray()",
            fixedText,
            StringComparison.Ordinal
        )
        let result = GSharp.Tests.EmittedOracle.Evaluate(fixedText)
        Assert.Null(result.UnhandledException)
        Assert.Equal("a:nil:b", result.ValueText)
    }

    @Fact
    func ListToNullableElementList_OffersListCopyConstructor_WithoutAddingLinqImport() {
        const source = `package P

import System.Collections.Generic

func Run() string {
    let items = List[string]{"a", "b"}
    let copy List[string?] = items
    copy[0] = nil
    return items[0] + ":" + (copy[0] ?? "nil") + ":" + (copy[1] ?? "nil")
}

Run()
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: false)
        Assert.DoesNotContain("import System.Linq", fixedText, StringComparison.Ordinal)
        Assert.Contains("List[string?](items)", fixedText, StringComparison.Ordinal)
        let result = GSharp.Tests.EmittedOracle.Evaluate(fixedText)
        Assert.Null(result.UnhandledException)
        Assert.Equal("a:nil:b", result.ValueText)
    }

    @Fact
    func ListOfSlicesToIEnumerableOfNullableElementSlices_OffersMaterializedDetachedCopy_AndExecutes() {
        const source = `package P

import System.Collections.Generic

func Run() string {
    let rows = List[[]string]{ []string{"a", "b"} }
    let view IEnumerable[[]string?] = rows
    rows.Clear()
    for row in view {
        row[0] = nil
    }
    var second = ""
    for row in view {
        second += (row[0] ?? "nil") + ":" + (row[1] ?? "nil")
    }
    return rows.Count.ToString() + "|" + second
}

Run()
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: true)
        Assert.Contains("import System.Linq", fixedText, StringComparison.Ordinal)
        Assert.Contains(".Select(", fixedText, StringComparison.Ordinal)
        Assert.Contains(".ToArray()).ToArray()", fixedText, StringComparison.Ordinal)
        let result = GSharp.Tests.EmittedOracle.Evaluate(fixedText)
        Assert.Null(result.UnhandledException)
        Assert.Equal("0|nil:b", result.ValueText)
    }

    @Fact
    func KeywordNamedElementType_EscapesIdentifiersAndCompilesCleanly() {
        const source = `package P

class $defer {
    let Value string

    init(value string) {
        Value = value
    }
}

func Run() string {
    let arr = []$defer{ $defer("ok") }
    let copy []$defer? = arr
    copy[0] = nil
    return arr[0].Value + ":" + (copy[0]?.Value ?? "nil")
}

Run()
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: true)
        Assert.Contains("import System.Linq", fixedText, StringComparison.Ordinal)
        Assert.Contains(`(item $defer) -> cast[$defer?](item)`, fixedText, StringComparison.Ordinal)
        let result = GSharp.Tests.EmittedOracle.Evaluate(fixedText)
        Assert.Null(result.UnhandledException)
        Assert.Equal("ok:nil", result.ValueText)
    }

    @Fact
    func ChannelAndAsyncSequenceElementTypes_PreserveBuiltInSpellingsAndCompileCleanly() {
        const chanSource = `package P

func F(arr []chan[int32]) []chan[int32]? {
    return arr
}
`
        let chanFixed = ApplyAndVerifyClean(chanSource, expectLinqImport: true)
        Assert.Contains("(item chan[int32]) -> cast[chan[int32]?](item)", chanFixed, StringComparison.Ordinal)

        const asyncSeqSource = `package P

func F(arr []async sequence[string]) []async sequence[string]? {
    return arr
}
`
        let asyncSeqFixed = ApplyAndVerifyClean(asyncSeqSource, expectLinqImport: true)
        Assert.Contains(
            "func(item async sequence[string]) async sequence[string]? { return item }",
            asyncSeqFixed,
            StringComparison.Ordinal
        )
    }

    @Fact
    func NestedNullableAndInterfaceElementTargets_CastRecursiveMapperToExactDestinationElementType() {
        const nullableRowSource = `package P

import System.Collections.Generic

func Run() string {
    let rows = List[[]string]{ []string{"a", "b"} }
    let copy List[[]?string?] = rows
    copy[0] = nil
    return rows[0][0] + ":" + (if copy[0] == nil { "nil" } else { "non-nil" })
}

Run()
`
        let nullableRowFixed = ApplyAndVerifyClean(nullableRowSource, expectLinqImport: true)
        Assert.Contains("cast[[]?string?]", nullableRowFixed, StringComparison.Ordinal)
        let nullableRowResult = GSharp.Tests.EmittedOracle.Evaluate(nullableRowFixed)
        Assert.Null(nullableRowResult.UnhandledException)
        Assert.Equal("a:nil", nullableRowResult.ValueText)

        const interfaceElemSource = `package P

import System.Collections.Generic

func Run() string {
    let rows = List[IEnumerable[[]string]]{ [][]string{ []string{"x", "y"} } }
    let copy List[IEnumerable[[]string?]] = rows
    var outText = ""
    for seq in copy {
        for row in seq {
            outText += (row[0] ?? "nil") + (row[1] ?? "nil")
        }
    }
    return outText
}

Run()
`
        let interfaceElemFixed = ApplyAndVerifyClean(interfaceElemSource, expectLinqImport: true)
        Assert.Contains(
            "cast[System.Collections.Generic.IEnumerable[[]string?]]",
            interfaceElemFixed,
            StringComparison.Ordinal
        )
        let interfaceElemResult = GSharp.Tests.EmittedOracle.Evaluate(interfaceElemFixed)
        Assert.Null(interfaceElemResult.UnhandledException)
        Assert.Equal("xy", interfaceElemResult.ValueText)
    }

    @Fact
    func HashSetAndISetTargets_OfferNoCopyFix() {
        const source = `package P

import System.Collections.Generic

func F(set HashSet[string], iset ISet[string], nested HashSet[[]string]) {
    let a HashSet[string?] = set
    let b ISet[string?] = iset
    let c HashSet[[]string?] = nested
    let _ = a
    let _ = b
    let _ = c
}
`
        VerifyNoCopyFixOffered(source)
    }

    @Fact
    func FixedArrayTargetDeclined_AndFixedArrayElementPreservesLength() {
        const declinedTargetSource = `package P

func F(arr [2]string) [2]string? {
    return arr
}
`
        VerifyNoCopyFixOffered(declinedTargetSource)

        const listOfFixedSource = `package P

import System.Collections.Generic

func Run() string {
    let items = List[[2]string]{ [2]string{"a", "b"} }
    let copy List[[2]?string] = items
    copy[0] = nil
    return items[0][0] + ":" + (if copy[0] == nil { "nil" } else { "non-nil" })
}

Run()
`
        let listOfFixed = ApplyAndVerifyClean(listOfFixedSource, expectLinqImport: false)
        Assert.Contains("List[[2]?string](items)", listOfFixed, StringComparison.Ordinal)
        let listOfFixedResult = GSharp.Tests.EmittedOracle.Evaluate(listOfFixed)
        Assert.Null(listOfFixedResult.UnhandledException)
        Assert.Equal("a:nil", listOfFixedResult.ValueText)
    }

    @Fact
    func NestedGenericSourceAndClrElementTypes_DistributeTypeArgumentsCorrectly() {
        const sourceNested = `package P

class Outer[T] {
    class Inner {
        let Tag string

        init(tag string) {
            Tag = tag
        }
    }
}

func F(arr []Outer[int32].Inner) []Outer[int32].Inner? {
    return arr
}
`
        let sourceNestedFixed = ApplyAndVerifyClean(sourceNested, expectLinqImport: true)
        Assert.Contains(
            "(item Outer[int32].Inner) -> cast[Outer[int32].Inner?](item)",
            sourceNestedFixed,
            StringComparison.Ordinal
        )

        const clrNested = `package P

import System.Collections.Generic

func F(arr []Dictionary[string, int32].KeyCollection) []Dictionary[string, int32].KeyCollection? {
    return arr
}
`
        let clrNestedFixed = ApplyAndVerifyClean(clrNested, expectLinqImport: true)
        Assert.Contains(
            "(item System.Collections.Generic.Dictionary[string, int32].KeyCollection) -> cast[System.Collections.Generic.Dictionary[string, int32].KeyCollection?](item)",
            clrNestedFixed,
            StringComparison.Ordinal
        )
    }

    @Fact
    func CrossPackageShadowedType_PreservesDeclaringPackageQualification() {
        let treeA = SyntaxTree.Parse(SourceText.From("package A\n\nclass C {\n    let Tag string = \"a\"\n}\n", "a.gs"))
        let treeB = SyntaxTree.Parse(
            SourceText.From(
                "package B\n\nimport A\n\nclass C {\n    let Other int32 = 1\n}\n\nfunc F(arr []A.C) []A.C? {\n    return arr\n}\n",
                "b.gs"
            )
        )
        let compilation = Compilation(treeA, treeB)
        let target = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let fix = Assert.Single(service.GetFixes(compilation, target).Where((f CodeFix) -> f.ProviderId == ProviderId))
        let updatedTrees = service.Apply(fix)
        let newTreeB = Assert.Single(updatedTrees)
        let fixedText = newTreeB.Text.ToString()
        Assert.Contains("(item A.C) -> cast[A.C?](item)", fixedText, StringComparison.Ordinal)
        let delta = service.ComputeDelta(compilation, fix)
        Assert.True(delta.TargetRemoved)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(delta))
        Assert.Empty(Compilation(treeA, newTreeB).GetDiagnostics())
    }

    @Fact
    func CrossPackageShadowedDelegate_AndSamePackageTypeParameterShadow_PreserveQualification() {
        let treeA = SyntaxTree.Parse(SourceText.From("package A\n\ndelegate D(x int32) string;\n", "a_del.gs"))
        let treeB = SyntaxTree.Parse(
            SourceText.From(
                "package B\n\nimport A\n\ndelegate D() int32;\n\nfunc F(arr []A.D) []A.D? {\n    return arr\n}\n",
                "b_del.gs"
            )
        )
        let delComp = Compilation(treeA, treeB)
        let delTarget = Assert.Single(delComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let delFix = Assert.Single(
            service.GetFixes(delComp, delTarget).Where((f CodeFix) -> f.ProviderId == ProviderId)
        )
        let newTreeB = Assert.Single(service.Apply(delFix))
        Assert.Contains(
            "System.Collections.Generic.List[A.D?](arr).ToArray()",
            newTreeB.Text.ToString(),
            StringComparison.Ordinal
        )
        Assert.Empty(Compilation(treeA, newTreeB).GetDiagnostics())

        const shadowedByTp = `package P

class C {
    let Tag string = "p"
}

func F[C](arr []P.C) []P.C? -> arr
`
        let shadowedFixed = ApplyAndVerifyClean(shadowedByTp, expectLinqImport: true)
        Assert.Contains("(item P.C) -> cast[P.C?](item)", shadowedFixed, StringComparison.Ordinal)
    }

    @Fact
    func IListToNullableElementIList_OffersCopyingAdapter_AndCompilesCleanly() {
        const source = `package P

import System.Collections.Generic

func Take(items IList[string]) IList[string?] {
    return items
}
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: false)
        Assert.Contains("return List[string?](items)", fixedText, StringComparison.Ordinal)
    }

    @Fact
    func JaggedSliceAndFixedArrayAndExpressionBody_OfferCleanCopyingAdapters() {
        const jaggedSource = `package P

func Run() string {
    let rows = [][]string{ []string{"a"} }
    let copy [][]string? = rows
    copy[0][0] = nil
    return rows[0][0] + ":" + (copy[0][0] ?? "nil")
}

Run()
`
        let jaggedFixed = ApplyAndVerifyClean(jaggedSource, expectLinqImport: true)
        let jaggedResult = GSharp.Tests.EmittedOracle.Evaluate(jaggedFixed)
        Assert.Null(jaggedResult.UnhandledException)
        Assert.Equal("a:nil", jaggedResult.ValueText)

        const fixedArraySource = `package P

func Run() string {
    let fixedArr = [2]string{"x", "y"}
    let copy []string? = fixedArr
    copy[0] = nil
    return fixedArr[0] + ":" + (copy[0] ?? "nil") + ":" + (copy[1] ?? "nil")
}

Run()
`
        let fixedArrayFixed = ApplyAndVerifyClean(fixedArraySource, expectLinqImport: true)
        let fixedArrayResult = GSharp.Tests.EmittedOracle.Evaluate(fixedArrayFixed)
        Assert.Null(fixedArrayResult.UnhandledException)
        Assert.Equal("x:nil:y", fixedArrayResult.ValueText)

        const arrowSource = `package P

func F(arr []string) []string? -> arr
`
        let arrowFixed = ApplyAndVerifyClean(arrowSource, expectLinqImport: true)
        Assert.Contains(
            "arr.Select((item string) -> cast[string?](item)).ToArray()",
            arrowFixed,
            StringComparison.Ordinal
        )
    }

    @Fact
    func AlreadyImportedLinq_DoesNotDuplicateImport() {
        const source = `package P

import System.Linq

func F(arr []string) []string? {
    return arr
}
`
        let fixedText = ApplyAndVerifyClean(source, expectLinqImport: true)
        let firstIdx = fixedText.IndexOf("import System.Linq", StringComparison.Ordinal)
        let lastIdx = fixedText.LastIndexOf("import System.Linq", StringComparison.Ordinal)
        Assert.True(firstIdx >= 0 && firstIdx == lastIdx)
    }

    @Fact
    func Narrowing_NullableElementToNonNullElement_OffersNoCopyFix() {
        const source = `package P

import System.Collections.Generic

func F(arr []string?, list List[string?], rows List[[]string?]) {
    let a []string = arr
    let b List[string] = list
    let c IEnumerable[[]string] = rows
    let _ = a
    let _ = b
    let _ = c
}
`
        VerifyNoCopyFixOffered(source)
    }

    @Fact
    func UnrelatedTypesAndValueTypeNullable_OffersNoCopyFix() {
        const source = `package P

func F(n int32, nums []int32) {
    let s string = n
    let ns []int32? = nums
    let ss []string? = nums
    let _ = s
    let _ = ns
    let _ = ss
}
`
        VerifyNoCopyFixOffered(source)
    }

    @Fact
    func OuterNullableSource_OffersNoCopyFix() {
        const source = `package P

func F(arr []?string) []?string? {
    return arr
}
`
        VerifyNoCopyFixOffered(source)
    }

    @Fact
    func RefAndOutPositions_OfferNoCopyFix() {
        const source = `package P

func TakeRef(ref items []string?) { }
func TakeOut(out items []string?) { items = []string?{} }

func F() {
    var arr = []string{"a"}
    TakeRef(ref arr)
    TakeOut(out arr)
    ref let r []string? = ref arr
    let _ = r
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "ref_out.gs"))
        let compilation = Compilation(tree)
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToList()
        Assert.NotEmpty(diagnostics)
        for diag in diagnostics {
            Assert.Empty(service.GetFixes(compilation, diag).Where((f CodeFix) -> f.ProviderId == ProviderId))
        }
    }

    private func ApplyAndVerifyClean(source string, expectLinqImport bool) string {
        let tree = SyntaxTree.Parse(SourceText.From(source, "a.gs"))
        let compilation = Compilation(tree)
        let target = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let fix = Assert.Single(service.GetFixes(compilation, target).Where((f CodeFix) -> f.ProviderId == ProviderId))
        Assert.Equal(ExpectedTitle, fix.Title)
        Assert.Equal(Applicability.MaybeIncorrect, fix.Applicability)
        let newTree = Assert.Single(service.Apply(fix))
        let fixedText = newTree.Text.ToString()
        let delta = service.ComputeDelta(compilation, fix)
        Assert.True(delta.TargetRemoved)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(delta))
        let postDiagnostics = Compilation(newTree).GetDiagnostics()
        Assert.Empty(postDiagnostics)
        if expectLinqImport {
            Assert.Contains("import System.Linq", fixedText, StringComparison.Ordinal)
        }
        return fixedText
    }

    private func VerifyNoCopyFixOffered(source string) {
        let tree = SyntaxTree.Parse(SourceText.From(source, "neg.gs"))
        let compilation = Compilation(tree)
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let targets = compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155").ToList()
        Assert.NotEmpty(targets)
        for target in targets {
            Assert.Empty(service.GetFixes(compilation, target).Where((f CodeFix) -> f.ProviderId == ProviderId))
        }
    }
}
