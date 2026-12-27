// <copyright file="Issue6479ArrayNullabilityInvarianceDiagnosticTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6479: inner reference-nullability invariance diagnostics for arrays and
/// invariant generic containers (GS0154 / GS0155) and parameter quick fixes.
class Issue6479ArrayNullabilityInvarianceDiagnosticTests {
    @Fact
    func Repro6479_SliceToNullableElementSlice_ReportsInvarianceExplanationAndRemediesCompile() {
        const source = `package Repro

import System

class R {
    shared {
        func Count(items []string?) int32 {
            return items.Length
        }
    }
}

func Main() {
    let arr = []string{"a", "b"}
    Console.WriteLine("param -> " + R.Count(arr).ToString())
    let local []string? = arr
    Console.WriteLine("local -> " + local.Length.ToString())
}
`
        let (errors, text) = CompileErrors(source, "repro6479.gs")
        Assert.Equal(2, errors.Length)

        let argDiag = errors[0]
        Assert.Equal("GS0154", argDiag.Id)
        Assert.Equal("arr", text.ToString(argDiag.Location.Span))
        Assert.StartsWith(
            "Parameter 'items' requires a value of type '[]string?' but was given a value of type '[]string'.",
            argDiag.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", argDiag.Message, StringComparison.Ordinal)
        Assert.Contains("unlike C#", argDiag.Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", argDiag.Message, StringComparison.Ordinal)
        Assert.Contains("IEnumerable[string?]", argDiag.Message, StringComparison.Ordinal)
        Assert.Contains("declare the source as '[]string?'", argDiag.Message, StringComparison.Ordinal)

        let assignDiag = errors[1]
        Assert.Equal("GS0155", assignDiag.Id)
        Assert.Equal("arr", text.ToString(assignDiag.Location.Span))
        Assert.StartsWith(
            "Cannot convert type '[]string' to '[]string?'.",
            assignDiag.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", assignDiag.Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", assignDiag.Message, StringComparison.Ordinal)
        Assert.Contains("IEnumerable[string?]", assignDiag.Message, StringComparison.Ordinal)

        // ADR-0154: verify every remedy recommended by the diagnostic actually compiles cleanly.
        const remediesSource = `package ReproRemedies

import System
import System.Collections.Generic

class R {
    shared {
        func CountRo(items IReadOnlyList[string?]) int32 -> items.Count
        func CountEnum(items IEnumerable[string?]) int32 {
            var n = 0
            for _ in items {
                n++
            }
            return n
        }
        func CountArr(items []string?) int32 -> items.Length
    }
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = R.CountRo(arr)
    let _ = R.CountEnum(arr)
    let ro IReadOnlyList[string?] = arr
    let en IEnumerable[string?] = arr
    let nullableArr = []string?{"a", "b"}
    let _ = R.CountArr(nullableArr)
    let local []string? = nullableArr
    let _ = ro.Count + local.Length
    for _ in en { /* The loop header is under test. */ }
}
`
        let (remedyErrors, _) = CompileErrors(remediesSource, "repro6479_remedies.gs")
        Assert.Empty(remedyErrors)
    }

    @Fact
    func SliceNarrowing_NullableElementToNonNullElement_ExplainsNilElementsWithoutFalseReadOnlyView() {
        const source = `func Take(items []string) int32 -> items.Length

func Check(src []string?) int32 {
    let local []string = src
    return Take(src) + local.Length
}
`
        let (errors, text) = CompileErrors(source, "narrowing6479.gs")
        Assert.Equal(2, errors.Length)

        let assignDiag = errors[0]
        Assert.Equal("GS0155", assignDiag.Id)
        Assert.Equal("src", text.ToString(assignDiag.Location.Span))
        Assert.StartsWith(
            "Cannot convert type '[]string?' to '[]string'.",
            assignDiag.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", assignDiag.Message, StringComparison.Ordinal)
        Assert.Contains("may be 'nil'", assignDiag.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", assignDiag.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IEnumerable", assignDiag.Message, StringComparison.Ordinal)

        let argDiag = errors[1]
        Assert.Equal("GS0154", argDiag.Id)
        Assert.Equal("src", text.ToString(argDiag.Location.Span))
        Assert.StartsWith(
            "Parameter 'items' requires a value of type '[]string' but was given a value of type '[]string?'.",
            argDiag.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("may be 'nil'", argDiag.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", argDiag.Message, StringComparison.Ordinal)
    }

    @Fact
    func FixedRectangularNestedReturnAndOuterNullableArrays_ReportAccurateInvarianceGuidance() {
        const source = `func ReturnSlice(a []string) []string? {
    return a
}

func Check(
    fixedArr [2]string,
    rectArr [,]string,
    nested [][]string,
    outerNullable []?string,
    nonNull []string
) {
    let f [2]string? = fixedArr
    let r [,]string? = rectArr
    let n [][]string? = nested
    let o1 []?string? = outerNullable
    let o2 []?string? = nonNull
}
`
        let (errors, _) = CompileErrors(source, "array_shapes6479.gs")
        Assert.Equal(6, errors.Length)

        // return []string -> []string?
        Assert.Equal("GS0155", errors[0].Id)
        Assert.StartsWith("Cannot convert type '[]string' to '[]string?'.", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", errors[0].Message, StringComparison.Ordinal)

        // [2]string -> [2]string?
        Assert.Equal("GS0155", errors[1].Id)
        Assert.StartsWith(
            "Cannot convert type '[2]string' to '[2]string?'.",
            errors[1].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[1].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", errors[1].Message, StringComparison.Ordinal)

        // [,]string -> [,]string?: multi-dimensional arrays do not implement IReadOnlyList[T].
        Assert.Equal("GS0155", errors[2].Id)
        Assert.StartsWith(
            "Cannot convert type '[,]string' to '[,]string?'.",
            errors[2].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[2].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", errors[2].Message, StringComparison.Ordinal)

        // [][]string -> [][]string?: IReadOnlyList[[]string?] is NOT valid, so it must not be suggested.
        Assert.Equal("GS0155", errors[3].Id)
        Assert.StartsWith(
            "Cannot convert type '[][]string' to '[][]string?'.",
            errors[3].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[3].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", errors[3].Message, StringComparison.Ordinal)

        // []?string -> []?string?
        Assert.Equal("GS0155", errors[4].Id)
        Assert.StartsWith(
            "Cannot convert type '[]?string' to '[]?string?'.",
            errors[4].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[4].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]?", errors[4].Message, StringComparison.Ordinal)

        // []string -> []?string?
        Assert.Equal("GS0155", errors[5].Id)
        Assert.StartsWith(
            "Cannot convert type '[]string' to '[]?string?'.",
            errors[5].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[5].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]?", errors[5].Message, StringComparison.Ordinal)

        // ADR-0154: verify [2]string -> IReadOnlyList[string?] and []?string -> IReadOnlyList[string?]? compile.
        const remediesSource = `import System.Collections.Generic

func Check(fixedArr [2]string, outerNullable []?string, nonNull []string) int32 {
    let r1 IReadOnlyList[string?] = fixedArr
    let r2 IReadOnlyList[string?]? = outerNullable
    let r3 IReadOnlyList[string?]? = nonNull
    return r1.Count + (r2?.Count ?? 0) + (r3?.Count ?? 0)
}
`
        let (remedyErrors, _) = CompileErrors(remediesSource, "array_shapes6479_remedies.gs")
        Assert.Empty(remedyErrors)
    }

    @Fact
    func GenericContainers_ListIListICollectionMapDictionaryAndUserBox_ReportAccurateInvarianceGuidance() {
        const source = `import System.Collections.Generic

class Box[T] {
    func Hold(v T) { }
}

func Check(
    xs List[string],
    ys List[string?],
    arr []string,
    col ICollection[string],
    m map[string, string],
    d Dictionary[string, string],
    b Box[string]
) {
    let l1 List[string?] = xs
    let l2 List[string] = ys
    let il IList[string?] = arr
    let ic ICollection[string?] = col
    let m2 map[string, string?] = m
    let d2 Dictionary[string, string?] = d
    let b2 Box[string?] = b
}
`
        let (errors, _) = CompileErrors(source, "containers6479.gs")
        Assert.Equal(7, errors.Length)

        // List[string] -> List[string?]
        Assert.Equal("GS0155", errors[0].Id)
        Assert.Contains(
            "'List' is invariant in its type argument's nullability",
            errors[0].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("IReadOnlyList[string?]", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("IEnumerable[string?]", errors[0].Message, StringComparison.Ordinal)

        // List[string?] -> List[string]
        Assert.Equal("GS0155", errors[1].Id)
        Assert.Contains(
            "'List' is invariant in its type argument's nullability",
            errors[1].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("may be 'nil'", errors[1].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", errors[1].Message, StringComparison.Ordinal)

        // []string -> IList[string?]
        Assert.Equal("GS0155", errors[2].Id)
        Assert.Contains(
            "'IList' is invariant in its type argument's nullability",
            errors[2].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("IReadOnlyList[string?]", errors[2].Message, StringComparison.Ordinal)

        // ICollection[string] -> ICollection[string?]: ICollection<T> does not inherit IReadOnlyCollection<T> in .NET,
        // so only IEnumerable[string?] should be suggested.
        Assert.Equal("GS0155", errors[3].Id)
        Assert.Contains(
            "'ICollection' is invariant in its type argument's nullability",
            errors[3].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("IEnumerable[string?]", errors[3].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyCollection", errors[3].Message, StringComparison.Ordinal)

        // map[string]string -> map[string]string? (IReadOnlyDictionary is invariant in .NET; must NOT suggest it!)
        Assert.Equal("GS0155", errors[4].Id)
        Assert.Contains(
            "'map' is invariant in its type argument's nullability",
            errors[4].Message,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("IReadOnlyDictionary", errors[4].Message, StringComparison.Ordinal)

        // Dictionary[string, string] -> Dictionary[string, string?]
        Assert.Equal("GS0155", errors[5].Id)
        Assert.Contains(
            "'Dictionary' is invariant in its type argument's nullability",
            errors[5].Message,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("IReadOnlyDictionary", errors[5].Message, StringComparison.Ordinal)

        // Box[string] -> Box[string?]
        Assert.Equal("GS0155", errors[6].Id)
        Assert.Contains(
            "'Box' is invariant in its type argument's nullability",
            errors[6].Message,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("IReadOnlyList", errors[6].Message, StringComparison.Ordinal)

        // ADR-0154: verify suggested covariant views compile cleanly.
        const remediesSource = `import System.Collections.Generic

func Check(xs List[string], arr []string, col ICollection[string], set HashSet[string]) int32 {
    let r1 IReadOnlyList[string?] = xs
    let r2 IReadOnlyList[string?] = arr
    let r3 IEnumerable[string?] = col
    let r4 IReadOnlyCollection[string?] = set
    var n = r1.Count + r2.Count + r4.Count
    for _ in r3 {
        n++
    }
    return n
}
`
        let (remedyErrors, _) = CompileErrors(remediesSource, "containers6479_remedies.gs")
        Assert.Empty(remedyErrors)
    }

    @Fact
    func NonInvarianceMismatches_DoNotAppendInvarianceExplanation() {
        const source = `import System.Collections.Generic

func Check(
    s string?,
    n int32,
    ints []int32,
    strs []string,
    nullableOuter []?string?,
    covEnum IEnumerable[string?],
    covRo IReadOnlyList[string?],
    cmp IComparer[string]
) {
    let a string = s
    let b string = n
    let c []string? = ints
    let d []int32? = strs
    let e []int32? = ints
    let f []string = nullableOuter
    let g IEnumerable[string] = covEnum
    let h IReadOnlyList[string] = covRo
    let i IComparer[string?] = cmp
}
`
        let (errors, _) = CompileErrors(source, "negatives6479.gs")
        Assert.Equal(9, errors.Length)
        Assert.NotEmpty(errors)
        for error in errors {
            Assert.Equal("GS0155", error.Id)
            Assert.DoesNotContain("invariant", error.Message, StringComparison.OrdinalIgnoreCase)
        }
    }

    @Fact
    func CodeFix_Repro6479ParameterSlice_RewritesToReadOnlyListAndCountAndClearsError() {
        const source = `package Repro

import System

class R {
    shared {
        func Count(items []string?) int32 {
            return items.Length
        }
    }
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = R.Count(arr)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "fix6479.gs"))
        let compilation = Compilation(tree)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let fixes = service.GetFixes(compilation, diagnostic)
        let fix = Assert.Single(
            fixes,
            (f CodeFix) -> f.Title.Contains("IReadOnlyList[string?]", StringComparison.Ordinal)
        )
        Assert.Equal(Applicability.MaybeIncorrect, fix.Applicability)
        let delta = service.ComputeDelta(compilation, fix)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(delta))
        Assert.Contains(delta.Removed, (d Diagnostic) -> d.Id == "GS0154")
        let updatedText = Assert.Single(service.Apply(fix)).Text.ToString()
        Assert.Contains(
            "func Count(items System.Collections.Generic.IReadOnlyList[string?]) int32",
            updatedText,
            StringComparison.Ordinal
        )
        Assert.Contains("return items.Count", updatedText, StringComparison.Ordinal)
    }

    @Fact
    func CodeFix_ListParameterWithImport_RewritesToShortReadOnlyListName() {
        const source = `package P

import System.Collections.Generic

func Count(items List[string?]) int32 {
    return items.Count
}

func Main() {
    let xs = List[string]{"a"}
    let _ = Count(xs)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "fix_list6479.gs"))
        let compilation = Compilation(tree)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let fix = Assert.Single(
            service.GetFixes(compilation, diagnostic),
            (f CodeFix) -> f.Title == "Change parameter 'items' to 'IReadOnlyList[string?]'"
        )
        let delta = service.ComputeDelta(compilation, fix)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(delta))
        Assert.Contains(delta.Removed, (d Diagnostic) -> d.Id == "GS0154")
        let updatedText = Assert.Single(service.Apply(fix)).Text.ToString()
        Assert.Contains("func Count(items IReadOnlyList[string?]) int32", updatedText, StringComparison.Ordinal)
    }

    @Fact
    func CodeFix_MutatedParameterOrNarrowingSlice_DoesNotOfferUnsoundFix() {
        const mutatedSource = `package Mut

func WriteNil(items []string?) {
    items[0] = nil
}

func Main() {
    let arr = []string{"a"}
    WriteNil(arr)
}
`
        let mutatedTree = SyntaxTree.Parse(SourceText.From(mutatedSource, "mut6479.gs"))
        let mutatedComp = Compilation(mutatedTree)
        let mutatedDiag = Assert.Single(mutatedComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        Assert.Empty(service.GetFixes(mutatedComp, mutatedDiag))

        const mutatedListSource = `package MutList

import System.Collections.Generic

func AddNil(items List[string?]) {
    items.Add(nil)
}

func Main() {
    let xs = List[string]{"a"}
    AddNil(xs)
}
`
        let mutatedListTree = SyntaxTree.Parse(SourceText.From(mutatedListSource, "mutlist6479.gs"))
        let mutatedListComp = Compilation(mutatedListTree)
        let mutatedListDiag = Assert.Single(mutatedListComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(mutatedListComp, mutatedListDiag))

        // Narrowing []string? -> []string must NOT trigger NullableValueCodeFixProvider (`??` / `!!`)
        // because `[]string?` is a non-null array of nullable elements, not a nullable array.
        const narrowingSource = `package Nar

func Main(src []string?) {
    let dst []string = src
}
`
        let narrowingTree = SyntaxTree.Parse(SourceText.From(narrowingSource, "nar6479.gs"))
        let narrowingComp = Compilation(narrowingTree)
        let narrowingDiag = Assert.Single(narrowingComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155"))
        Assert.Empty(service.GetFixes(narrowingComp, narrowingDiag))
    }

    @Fact
    func FixedArrayToSlice_WideningAndNarrowing_ReportsInvarianceExplanationOnBothGs0154AndGs0155() {
        const source = `func TakeNullable(items []string?) int32 -> items.Length
func TakeNonNull(items []string) int32 -> items.Length

func Check(fixedNonNull [2]string, fixedNullable [2]string?, sliceNonNull []string) int32 {
    let a []string? = fixedNonNull
    let b = TakeNullable(fixedNonNull)
    let c []string = fixedNullable
    let d = TakeNonNull(fixedNullable)
    let e [2]string? = sliceNonNull
    return a.Length + b + c.Length + d + e.Length
}
`
        let (errors, text) = CompileErrors(source, "fixed_to_slice6479.gs")
        Assert.Equal(5, errors.Length)

        // [2]string -> []string? (GS0155)
        Assert.Equal("GS0155", errors[0].Id)
        Assert.Equal("fixedNonNull", text.ToString(errors[0].Location.Span))
        Assert.StartsWith(
            "Cannot convert type '[2]string' to '[]string?'.",
            errors[0].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("IEnumerable[string?]", errors[0].Message, StringComparison.Ordinal)

        // [2]string -> []string? (GS0154)
        Assert.Equal("GS0154", errors[1].Id)
        Assert.Equal("fixedNonNull", text.ToString(errors[1].Location.Span))
        Assert.StartsWith(
            "Parameter 'items' requires a value of type '[]string?' but was given a value of type '[2]string'.",
            errors[1].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[1].Message, StringComparison.Ordinal)
        Assert.Contains("IReadOnlyList[string?]", errors[1].Message, StringComparison.Ordinal)

        // [2]string? -> []string (GS0155)
        Assert.Equal("GS0155", errors[2].Id)
        Assert.Equal("fixedNullable", text.ToString(errors[2].Location.Span))
        Assert.StartsWith(
            "Cannot convert type '[2]string?' to '[]string'.",
            errors[2].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("Arrays are invariant in element nullability", errors[2].Message, StringComparison.Ordinal)
        Assert.Contains("may be 'nil'", errors[2].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", errors[2].Message, StringComparison.Ordinal)

        // [2]string? -> []string (GS0154)
        Assert.Equal("GS0154", errors[3].Id)
        Assert.Equal("fixedNullable", text.ToString(errors[3].Location.Span))
        Assert.StartsWith(
            "Parameter 'items' requires a value of type '[]string' but was given a value of type '[2]string?'.",
            errors[3].Message,
            StringComparison.Ordinal
        )
        Assert.Contains("may be 'nil'", errors[3].Message, StringComparison.Ordinal)
        Assert.DoesNotContain("IReadOnlyList", errors[3].Message, StringComparison.Ordinal)

        // Negative control: []string -> [2]string? is NOT strictly an invariance mismatch (slice does not decay to fixed array).
        Assert.Equal("GS0155", errors[4].Id)
        Assert.DoesNotContain("invariant", errors[4].Message, StringComparison.OrdinalIgnoreCase)
    }

    @Fact
    func CodeFix_ImplicitInterfaceImplementation_DoesNotOfferUnsoundFix() {
        let service = CodeFixService(CodeFixRegistry.CreateDefault())

        // Direct source interface implementation.
        const directSource = `package DirectIface

interface ICounter {
    func Count(items []string?) int32
}

class Counter : ICounter {
    func Count(items []string?) int32 {
        return items.Length
    }
}

func Main() {
    let arr = []string{"a"}
    let c = Counter()
    let _ = c.Count(arr)
}
`
        let directComp = Compilation(SyntaxTree.Parse(SourceText.From(directSource, "direct_iface6479.gs")))
        let directDiag = Assert.Single(directComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(directComp, directDiag))

        // Inherited source interface implementation.
        const inheritedSource = `package InheritedIface

interface IBaseCounter {
    func Count(items []string?) int32
}

interface IDerivedCounter : IBaseCounter { }

class Counter : IDerivedCounter {
    func Count(items []string?) int32 {
        return items.Length
    }
}

func Main() {
    let arr = []string{"a"}
    let c = Counter()
    let _ = c.Count(arr)
}
`
        let inheritedComp = Compilation(SyntaxTree.Parse(SourceText.From(inheritedSource, "inherited_iface6479.gs")))
        let inheritedDiag = Assert.Single(inheritedComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(inheritedComp, inheritedDiag))

        // Imported CLR interface implementation.
        const clrSource = `package ClrIface

import System

class SliceComparer : IComparable[[]string?] {
    func CompareTo(other []string?) int32 {
        return if other == nil { 1 } else { other.Length }
    }
}

func Main() {
    let arr = []string{"a"}
    let c = SliceComparer()
    let _ = c.CompareTo(arr)
}
`
        let clrComp = Compilation(SyntaxTree.Parse(SourceText.From(clrSource, "clr_iface6479.gs")))
        let clrDiag = Assert.Single(clrComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(clrComp, clrDiag))
    }

    @Fact
    func CodeFix_PropertyWriteOnParameter_DoesNotOfferUnsoundFix() {
        const source = `package PropWrite

import System.Collections.Generic

func Reserve(items List[string?]) int32 {
    items.Capacity = 4
    return items.Count
}

func Main() {
    let xs = List[string]{"a"}
    let _ = Reserve(xs)
}
`
        let comp = Compilation(SyntaxTree.Parse(SourceText.From(source, "prop_write6479.gs")))
        let diag = Assert.Single(comp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        Assert.Empty(service.GetFixes(comp, diag))
    }

    @Fact
    func CodeFix_RangeSliceOnParameter_DoesNotOfferUnsoundFix_AndFromEndIndexVerifies() {
        let service = CodeFixService(CodeFixRegistry.CreateDefault())

        // Direct range expression `items[1..]`.
        const directRangeSource = `package DirectRange

func Tail(items []string?) []string? {
    return items[1..]
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = Tail(arr)
}
`
        let directRangeComp = Compilation(SyntaxTree.Parse(SourceText.From(directRangeSource, "direct_range6479.gs")))
        let directRangeDiag = Assert.Single(directRangeComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(directRangeComp, directRangeDiag))

        // Saved `System.Range` variable `items[r]`.
        const savedRangeSource = `package SavedRange

import System

func Tail(items []string?) []string? {
    let r Range = 1..
    return items[r]
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = Tail(arr)
}
`
        let savedRangeComp = Compilation(SyntaxTree.Parse(SourceText.From(savedRangeSource, "saved_range6479.gs")))
        let savedRangeDiag = Assert.Single(savedRangeComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(savedRangeComp, savedRangeDiag))

        // From-end `^1` and saved `System.Index`: verify IReadOnlyList[string?] handles them cleanly via delta gate.
        const fromEndSource = `package FromEndIdx

import System
import System.Collections.Generic

func Last(items []string?) string? {
    let idx Index = ^1
    let a = items[^1]
    let b = items[idx]
    return a ?? b
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = Last(arr)
}
`
        let fromEndComp = Compilation(SyntaxTree.Parse(SourceText.From(fromEndSource, "from_end6479.gs")))
        let fromEndDiag = Assert.Single(fromEndComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let fromEndFix = Assert.Single(
            service.GetFixes(fromEndComp, fromEndDiag),
            (f CodeFix) -> f.Title == "Change parameter 'items' to 'IReadOnlyList[string?]'"
        )
        let fromEndDelta = service.ComputeDelta(fromEndComp, fromEndFix)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(fromEndDelta))
        Assert.Contains(fromEndDelta.Removed, (d Diagnostic) -> d.Id == "GS0154")
    }

    @Fact
    func CodeFix_ShadowedReadOnlyListName_QualifiesSystemCollectionsGeneric() {
        const source = `package Shadowed

import System.Collections.Generic

interface IReadOnlyList[T] { }

func Count(items []string?) int32 {
    return items.Length
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = Count(arr)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "shadowed6479.gs"))
        let comp = Compilation(tree)
        let diag = Assert.Single(comp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        let fix = Assert.Single(
            service.GetFixes(comp, diag),
            (f CodeFix) -> f.Title == "Change parameter 'items' to 'IReadOnlyList[string?]'"
        )
        let delta = service.ComputeDelta(comp, fix)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(delta))
        Assert.Contains(delta.Removed, (d Diagnostic) -> d.Id == "GS0154")
        let updatedText = Assert.Single(service.Apply(fix)).Text.ToString()
        Assert.Contains(
            "func Count(items System.Collections.Generic.IReadOnlyList[string?]) int32",
            updatedText,
            StringComparison.Ordinal
        )
        Assert.Contains("return items.Count", updatedText, StringComparison.Ordinal)
    }

    @Fact
    func CodeFix_DerivedClassImplementsInterfaceViaBaseMethod_DoesNotOfferUnsoundFix() {
        const source = `package DerivedIface

interface ICounter {
    func Count(items []string?) int32
}

open class Base {
    func Count(items []string?) int32 {
        return items.Length
    }
}

class Derived : Base, ICounter { }

func Main() {
    let arr = []string{"a"}
    let b = Base()
    let _ = b.Count(arr)
}
`
        let comp = Compilation(SyntaxTree.Parse(SourceText.From(source, "derived_iface6479.gs")))
        let diag = Assert.Single(comp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let service = CodeFixService(CodeFixRegistry.CreateDefault())
        Assert.Empty(service.GetFixes(comp, diag))
    }

    @Fact
    func CodeFix_EscapedIdentifiers_HandlesReadsWritesAndLengthRewrite() {
        let service = CodeFixService(CodeFixRegistry.CreateDefault())

        // Read-only escaped parameter `$items` and escaped `$Length` -> offers fix and rewrites cleanly.
        const escapedReadSource = `package EscapedRead

func Count($items []string?) int32 {
    return $items.$Length
}

func Main() {
    let arr = []string{"a", "b"}
    let _ = Count(arr)
}
`
        let readComp = Compilation(SyntaxTree.Parse(SourceText.From(escapedReadSource, "escaped_read6479.gs")))
        let readDiag = Assert.Single(readComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        let readFix = Assert.Single(
            service.GetFixes(readComp, readDiag),
            (f CodeFix) -> f.Title == "Change parameter 'items' to 'IReadOnlyList[string?]'"
        )
        let readDelta = service.ComputeDelta(readComp, readFix)
        Assert.True(DeltaPolicy.NoNewDiagnostics.Accepts(readDelta))
        Assert.Contains(readDelta.Removed, (d Diagnostic) -> d.Id == "GS0154")
        let updatedText = Assert.Single(service.Apply(readFix)).Text.ToString()
        Assert.Contains(`return $items.Count`, updatedText, StringComparison.Ordinal)

        // Mutated escaped parameter `$items[0] = nil` -> must NOT offer fix.
        const escapedIndexWriteSource = `package EscapedIndexWrite

func WriteNil($items []string?) {
    $items[0] = nil
}

func Main() {
    let arr = []string{"a"}
    WriteNil(arr)
}
`
        let idxWriteComp = Compilation(
            SyntaxTree.Parse(SourceText.From(escapedIndexWriteSource, "escaped_idxwrite6479.gs"))
        )
        let idxWriteDiag = Assert.Single(idxWriteComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(idxWriteComp, idxWriteDiag))

        // Mutated escaped parameter `$items.Add(nil)` -> must NOT offer fix.
        const escapedAddSource = `package EscapedAdd

import System.Collections.Generic

func AddNil($items List[string?]) {
    $items.Add(nil)
}

func Main() {
    let xs = List[string]{"a"}
    AddNil(xs)
}
`
        let addComp = Compilation(SyntaxTree.Parse(SourceText.From(escapedAddSource, "escaped_add6479.gs")))
        let addDiag = Assert.Single(addComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(addComp, addDiag))
    }

    @Fact
    func CodeFix_RefLocalAndRefReturnOfElement_DoesNotOfferUnsoundFix() {
        let service = CodeFixService(CodeFixRegistry.CreateDefault())

        // Ref-aliasing local `let ref slot = items[0]`.
        const refLocalSource = `package RefLocal

func Alias(items []string?) string? {
    let ref slot = items[0]
    return slot
}

func Main() {
    let arr = []string{"a"}
    let _ = Alias(arr)
}
`
        let refLocalComp = Compilation(SyntaxTree.Parse(SourceText.From(refLocalSource, "ref_local6479.gs")))
        let refLocalDiag = Assert.Single(refLocalComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(refLocalComp, refLocalDiag))

        // Ref-returning function `return ref items[0]`.
        const refReturnSource = `package RefReturn

func First(items []string?) ref string? {
    return ref items[0]
}

func Main() {
    let arr = []string{"a"}
    let _ = First(arr)
}
`
        let refReturnComp = Compilation(SyntaxTree.Parse(SourceText.From(refReturnSource, "ref_return6479.gs")))
        let refReturnDiag = Assert.Single(refReturnComp.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Empty(service.GetFixes(refReturnComp, refReturnDiag))
    }

    private func CompileErrors(source string, fileName string)([]Diagnostic, SourceText) {
        let text = SourceText.From(source, fileName)
        let tree = SyntaxTree.Parse(text)
        let compilation = Compilation(tree){IsLibrary = true}
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        return (errors, text)
    }
}
