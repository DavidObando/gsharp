// <copyright file="OverloadAndOptionalParameterTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// ADR-0063: tests for user-defined method overloading and optional parameters
/// with compile-time-constant defaults. Covers free-function overload sets,
/// duplicate-signature rejection (GS0264), invalid-default diagnostics (GS0265),
/// ambiguous-resolution (GS0160), no-applicable-overload (GS0267), and the
/// happy-path "omit trailing optional" + "omit middle optional via named arg"
/// patterns from §3 / §6 of the ADR.
open class OverloadAndOptionalParameterTests {
    @Fact
    func TopLevelFunctions_DistinctArity_BothBindOK() {
        let source = `
func choose(x int32) int32 { return x }
func choose(x int32, y int32) int32 { return x + y }

let a = choose(7)
let b = choose(3, 4)
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func TopLevelFunctions_DuplicateSignature_DiagnosesGS0264() {
        let source = `
func dup(x int32) int32 { return x }
func dup(x int32) int32 { return x + 1 }
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0264")
    }

    @Fact
    func OptionalParameter_TrailingOmitted_UsesDefault() {
        let source = `
func greet(prefix string, count int32 = 2) int32 {
    return count
}

let n = greet("hi")
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(2, result.Value)
    }

    @Fact
    func OptionalParameter_NamedOmission_MiddleSlotUsesDefault() {
        let source = `
func three(a int32, b int32 = 10, c int32 = 100) int32 {
    return a + b + c
}

let n = three(1, c: 1000)
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(1011, result.Value)
    }

    @Fact
    func OptionalParameter_OnRefKind_DiagnosesGS0265() {
        let source = `
func f(ref x int32 = 0) int32 { return x }
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0265")
    }

    @Fact
    func OptionalParameter_OnVariadic_DiagnosesGS0265() {
        let source = `
func f(xs ...int32 = 0) int32 { return 0 }
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0265")
    }

    @Fact
    func OptionalParameter_NonConstantDefault_DiagnosesGS0265() {
        let source = `
func nonConst() int32 { return 3 }
func f(x int32 = nonConst()) int32 { return x }
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0265")
    }

    @Fact
    func ClassMethods_DistinctSignatures_BothBindOK() {
        let source = `
class Calc {
    func add(x int32) int32 { return x }
    func add(x int32, y int32) int32 { return x + y }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func ClassMethods_DuplicateSignature_DiagnosesGS0264() {
        let source = `
class Calc {
    func sum(x int32) int32 { return x }
    func sum(x int32) int32 { return x + 1 }
}
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0264")
    }

    @Fact
    func InterfaceMethods_DistinctSignatures_BothBindOK() {
        let source = `
interface IOps {
    func op(x int32) int32;
    func op(x int32, y int32) int32;
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func InstanceMethod_OverloadResolution_PicksByArity() {
        // ADR-0063 §9: instance-method overload resolution at call sites now
        // chooses by arity/type rather than first-by-name.
        let source = `
class Calc(seed int32) {
    func add(x int32) int32 { return x + seed }
    func add(x int32, y int32) int32 { return x + y + seed }
}
let c = Calc(1)
c.add(10)
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(11, result.Value)
    }

    @Fact
    func InstanceMethod_OverloadResolution_PicksTwoArg() {
        let source = `
class Calc(seed int32) {
    func add(x int32) int32 { return x + seed }
    func add(x int32, y int32) int32 { return x + y + seed }
}
let c = Calc(0)
c.add(7, 8)
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(15, result.Value)
    }

    @Fact
    func PrimaryConstructor_OptionalParameter_OmitsTrailing() {
        // ADR-0063 §5: primary constructors honor optional parameters.
        let source = `
class P(X int32, Y int32 = 5) {}
let p = P(1)
p.Y
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(5, result.Value)
    }

    @Fact
    func MultipleInitConstructors_SelectsByArgCount() {
        // ADR-0063 §9: multiple init(...) overloads, overload-resolved at call site.
        let source = `
class Box {
    var X int32
    init(a int32) { X = a }
    init(a int32, b int32) { X = a * b }
}
let b = Box(3, 4)
b.X
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(12, result.Value)
    }

    @Fact
    func MultipleInitConstructors_DuplicateSignature_Diagnoses() {
        let source = `
class Box {
    var X int32
    init(a int32) { X = a }
    init(a int32) { X = a + 1 }
}
`
        let result = Evaluate(source)
        AssertHasDiagnosticId(result.Diagnostics, "GS0264")
    }

    @Fact
    func MethodGroup_OverloadResolution_PicksByDelegateSignature() {
        // ADR-0063 §9: a method-group reference whose name has multiple
        // overloads resolves against the target delegate signature.
        let source = `
func op(x int32) int32 { return x + 1 }
func op(x int32, y int32) int32 { return x + y }

let f (int32) -> int32 = op
f(10)
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(11, result.Value)
    }

    @Fact
    func DecimalOptionalParameter_SupportsLiteralsConstantsAndWidening() {
        let source = `
import System

delegate PickDelegate(value decimal = 4.50m) decimal;

class Bag(seed decimal = 1.50m, bonus decimal? = 0.25m) {
    public const BaseRate decimal = 2.25m

    func Total(extra decimal = BaseRate, scaled decimal? = -3.75m, widened decimal = 5, ch decimal? = 'A', zero decimal = default(decimal), missing decimal? = nil) string {
        let pick PickDelegate = (value decimal) -> value
        let local = (value decimal = 1.50m, negZero decimal = -0.00m) -> "${value}|${decimal.GetBits(value)[3]}|${decimal.GetBits(negZero)[3]}"
        return "${seed + (bonus ?? 0m) + extra + (scaled ?? 0m) + widened + (ch ?? 0m) + zero}|${missing == nil}|${pick()}|${local()}"
    }
}

func Bounds(low decimal = decimal.MinValue, high decimal = decimal.MaxValue) bool ->
    low == decimal.MinValue && high == decimal.MaxValue

"${Bag().Total()}|${Bounds()}"
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("70.25|True|4.50|1.50|131072|-2147352576|True", result.Value)
    }

    @Fact
    func DecimalOptionalParameter_RejectsMismatchedFunctionContractScaleOrSign() {
        let scaleMismatch = Evaluate(`
var f = (x decimal = 1.00m) -> x
f = (x decimal = 1.0m) -> x
f()
`)
        AssertHasDiagnosticId(scaleMismatch.Diagnostics, "GS0155")
        let signMismatch = Evaluate(`
var f = (x decimal = 0.00m) -> x
f = (x decimal = -0.00m) -> x
f()
`)
        AssertHasDiagnosticId(signMismatch.Diagnostics, "GS0155")
    }

    @Fact
    func Issue4971_OriginalRepro_RejectsDeclarationWithGS0264AndNoLateGS0160() {
        const source = `import System
func pickS(x string) string -> "string"
func pickS(x string?) string -> "string?"
func direct(v string) string -> pickS(v)
func coalesce(s string?) string -> pickS(s ?? "x")
func nullable(v string?) string -> pickS(v)
Console.WriteLine(nullable("a"))
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "repro4971.gs"))
        let compilation = Compilation(tree)
        using let stream = MemoryStream()
        let emitResult = compilation.Emit(stream)
        Assert.False(emitResult.Success)
        Assert.Equal(0, stream.Length)
        let dup = Assert.Single(emitResult.Diagnostics, (d Diagnostic) -> d.Id == "GS0264")
        Assert.Equal(2, dup.Location.StartLine)
        Assert.Equal(5, dup.Location.StartCharacter)
        Assert.Equal(2, dup.Location.EndLine)
        Assert.Equal(10, dup.Location.EndCharacter)
        Assert.DoesNotContain(emitResult.Diagnostics, (d Diagnostic) -> d.Id == "GS0160")
    }

    @Fact
    func Issue4971_DeclarationOnlyReferenceNullabilityDuplicates_ReportExactSpansAndEmitNoImage() {
        const source = `package P
import System.Collections.Generic

func freeDup(x string) string -> x
func freeDup(x string?) string -> x ?? ""

func obliviousDup(x string) string -> x
@Oblivious func obliviousDup(x string) string -> x

func listDup(xs List[string]) int32 -> xs.Count
func listDup(xs List[string?]) int32 -> xs.Count

func sliceDup(xs []string) int32 -> xs.Length
func sliceDup(xs []string?) int32 -> xs.Length
func sliceDup(xs []?string) int32 -> xs?.Length ?? 0

func tupleDup(pair (string, int32)) int32 -> pair.Item2
func tupleDup(pair (string?, int32)) int32 -> pair.Item2

func genericDup[T class](x T) int32 -> 1
func genericDup[U class](x U?) int32 -> 2

func (s string) extDup() int32 -> s.Length
func (s string?) extDup() int32 -> s?.Length ?? 0

class Host(seed string) {
    init(seed string?) { }
    init(a string, b int32) { }
    init(a string?, b int32) { }
    func inst(x string) int32 -> 1
    func inst(x string?) int32 -> 2
    shared {
        func stat(x string) int32 -> 1
        func stat(x string?) int32 -> 2
    }
}

interface IContract {
    func iface(x string) int32;
    func iface(x string?) int32;
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "decls4971.gs"))
        let compilation = Compilation(tree){IsLibrary = true}
        using let stream = MemoryStream()
        let emitResult = compilation.Emit(stream)
        Assert.False(emitResult.Success)
        Assert.Equal(0, stream.Length)

        let dupPrimary = Assert.Single(emitResult.Diagnostics, (d Diagnostic) -> d.Id == "GS0284")
        Assert.Equal(26, dupPrimary.Location.StartLine)
        Assert.Equal(4, dupPrimary.Location.StartCharacter)
        Assert.Equal(26, dupPrimary.Location.EndLine)
        Assert.Equal(8, dupPrimary.Location.EndCharacter)

        let actualLines = emitResult
            .Diagnostics
            .Where((d Diagnostic) -> d.Id == "GS0264")
            .Select(
                (d Diagnostic) -> (
                    d.Location.StartLine + 1,
                    d.Location.StartCharacter + 1,
                    d.Location.EndLine + 1,
                    d.Location.EndCharacter + 1
                )
            )
            .OrderBy((span(int32, int32, int32, int32)) -> span)
            .ToArray()
        Assert.Equal(
            [](int32, int32, int32, int32){
                (5, 6, 5, 13),
                (8, 17, 8, 29),
                (11, 6, 11, 13),
                (14, 6, 14, 14),
                (15, 6, 15, 14),
                (18, 6, 18, 14),
                (21, 6, 21, 16),
                (24, 18, 24, 24),
                (29, 5, 29, 9),
                (31, 10, 31, 14),
                (34, 14, 34, 18),
                (40, 10, 40, 15)
            },
            actualLines
        )
    }

    @Fact
    func Issue4971_InvalidCodeRecovery_UnknownParameterType_RejectsWithoutFalseGS0264OrImage() {
        const source = `package P
func broken(x MissingType) int32 -> 1
func broken(x string?) int32 -> 2
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "recovery4971.gs"))
        let compilation = Compilation(tree){IsLibrary = true}
        using let stream = MemoryStream()
        let emitResult = compilation.Emit(stream)
        Assert.False(emitResult.Success)
        Assert.Equal(0, stream.Length)
        Assert.Contains(emitResult.Diagnostics, (d Diagnostic) -> d.IsError)
        Assert.DoesNotContain(emitResult.Diagnostics, (d Diagnostic) -> d.Id == "GS0264")
    }

    @Fact
    func Issue4971_ValueNullableAndStructuralOverloads_RemainDistinctAndExecutable() {
        const source = `import System
import System.Collections.Generic

struct Tag { var Value int32 }
enum Kind { A = 1, B = 2 }

func pickV(x int32) string -> "v"
func pickV(x int32?) string -> "v?"
func pickS(x Tag) string -> "s"
func pickS(x Tag?) string -> "s?"
func pickE(x Kind) string -> "e"
func pickE(x Kind?) string -> "e?"
func pickT(x (string, int32)) string -> "t"
func pickT(x (string, int32)?) string -> "t?"
func pickL(xs List[int32]) string -> "l"
func pickL(xs List[int32?]) string -> "l?"
func pickArr(xs []int32) string -> "a"
func pickArr(xs []int32?) string -> "a?"
func pickGen[T struct](x T) string -> "g"
func pickGen[U struct](x U?) string -> "g?"
func pickRef(x string) string -> "val"
func pickRef(ref x string) string -> "ref"
func pickRank(xs [,]string) string -> "r2"
func pickRank(xs [,,]string) string -> "r3"
func pickArity(x string) string -> "a0"
func pickArity[T](x string) string -> "a1"

var i int32 = 1
var inil int32? = nil
var t Tag = Tag{ Value: 1 }
var tnil Tag? = nil
var e Kind = Kind.A
var enil Kind? = nil
var tup (string, int32) = ("x", 1)
var tupNil (string, int32)? = nil
var s = "ok"
"${pickV(i)}|${pickV(inil)}|${pickS(t)}|${pickS(tnil)}|${pickE(e)}|${pickE(enil)}|${pickT(tup)}|${pickT(tupNil)}|${pickL(List[int32]())}|${pickL(List[int32?]())}|${pickArr([]int32{})}|${pickArr([]int32?{})}|${pickGen(i)}|${pickGen(inil)}|${pickRef(s)}|${pickRef(&s)}|${pickRank([1, 1]string)}|${pickRank([1, 1, 1]string)}|${pickArity(s)}|${pickArity[int32](s)}"
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("v|v?|s|s?|e|e?|t|t?|l|l?|a|a?|g|g?|val|ref|r2|r3|a0|a1", result.Value)
    }

    shared {
        private func AssertHasDiagnosticId(diagnostics ImmutableArray[Diagnostic], id string) {
            Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == id)
        }

        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}
