// <copyright file="Issue1631UserOverloadBetterMemberTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #1631: user-declared (non-imported) overload resolution now follows
/// the C#-faithful "better function member" pairwise domination rules
/// (§7.5.3.2), reusing the same `ImplicitConversionKind` ranking and
/// numeric "better conversion target" tie-break the CLR-reflection resolver
/// (`ClrOverloadResolution`) applies to imported-method overloads — instead
/// of the previous ad-hoc linear score under which two candidates that both
/// needed an implicit conversion tied at score 0 regardless of which
/// conversion C# actually prefers.
open class Issue1631UserOverloadBetterMemberTests {
    @Fact
    func NumericWidening_PrefersLongOverFloat_FromIntArgument() {
        // Repro from the issue: F(int64) / F(float64) called with an int32
        // constant. int32 -> int64 and int32 -> float64 are both implicit
        // widenings, but int64 is the "smaller"/closer numeric target
        // (int64 -> float64 is implicit, float64 -> int64 is not), so C#
        // picks F(int64). The previous ad-hoc score tied both at 0 and
        // reported a spurious GS0160.
        const source = `
package p
func Issue1631NwF(x int64) int32 -> 1
func Issue1631NwF(x float64) int32 -> 2
func Issue1631NwUse() int32 -> Issue1631NwF(5)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631NwF")
        Assert.NotNull(selected)
        Assert.Equal(TypeSymbol.Int64, selected!!.Parameters[0].Type)
    }

    @Fact
    func NumericWidening_PrefersIntOverDouble_WideningChain() {
        // From an int16 argument: int16 -> int32 and int32 -> float64 are
        // both implicit, so int32 is the better ("closer") target than
        // float64.
        const source = `
package p
func Issue1631ChF(x int32) int32 -> 1
func Issue1631ChF(x float64) int32 -> 2
func Issue1631ChUse(n int16) int32 -> Issue1631ChF(n)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631ChF")
        Assert.NotNull(selected)
        Assert.Equal(TypeSymbol.Int32, selected!!.Parameters[0].Type)
    }

    @Fact
    func GenuineAmbiguity_NeitherNumericTargetDominates_ReportsGS0160() {
        // From an int32 argument, neither float32 -> decimal nor
        // decimal -> float32 is implicit, and neither appears in the signed-
        // vs-unsigned table, so the two widenings genuinely tie and a real
        // GS0160 must still be reported (not silently resolved).
        const source = `
package p
func Issue1631AmbF(x float32) int32 -> 1
func Issue1631AmbF(x decimal) int32 -> 2
func Issue1631AmbUse(n int32) int32 -> Issue1631AmbF(n)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
    }

    @Fact
    func NonGenericOverGeneric_TieBreak() {
        // A non-generic overload beats a generic one when both apply
        // identically (C# §7.5.3.2: "If MP is a non-generic method and MQ is
        // a generic method, then MP is better than MQ.").
        const source = `
package p
func Issue1631GenF[T](x T) int32 -> 1
func Issue1631GenF(x string) int32 -> 2
func Issue1631GenUse(s string) int32 -> Issue1631GenF(s)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631GenF")
        Assert.NotNull(selected)
        Assert.False(selected!!.IsGeneric)
    }

    @Fact
    func ParamsExpanded_PrefersNormalFormOverVariadic() {
        // A non-variadic (normal-form) overload beats a variadic (expanded
        // params) overload when both apply to the same call, matching C#'s
        // preference for the normal form over the expanded form.
        const source = `
package p
func Issue1631VarF(x int32, y int32) int32 -> 1
func Issue1631VarF(x int32, rest ...int32) int32 -> 2
func Issue1631VarUse() int32 -> Issue1631VarF(1, 2)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631VarF")
        Assert.NotNull(selected)
        Assert.Equal(2, selected!!.Parameters.Length)
        Assert.False(selected!!.Parameters[selected!!.Parameters.Length - 1].IsVariadic)
    }

    @Fact
    func VariadicElementIdentity_BeatsNormalFormWidening() {
        // B1' regression: per C# §7.5.3.2, "prefer non-expanded form" is a
        // LATE tie-break applied only when per-arg betterness is otherwise
        // tied — it must not override a genuine per-arg conversion-kind
        // difference. Here arg2 (int32) widens to int64 on the normal-form
        // overload but matches the params element type (int32) exactly on
        // the variadic overload, so per-arg betterness picks the variadic
        // form (matching Roslyn: F(1, 2) with F(int,long) and
        // F(int, params int[]) binds the params overload).
        const source = `
package p
func Issue1631VarWF(x int32, y int64) int32 -> 1
func Issue1631VarWF(x int32, rest ...int32) int32 -> 2
func Issue1631VarWUse() int32 -> Issue1631VarWF(1, 2)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631VarWF")
        Assert.NotNull(selected)
        Assert.Equal(2, selected!!.Parameters.Length)
        Assert.True(selected!!.Parameters[1].IsVariadic)
    }

    @Fact
    func BothFormsIdenticalPerArg_PrefersNormalFormAsTieBreak() {
        // Locks in the true §7.5.3.2 tie-break: when every argument is
        // Identity on BOTH the normal-form and variadic candidates (no
        // widening anywhere to decide the arg comparisons), Phase 2c's
        // "prefer non-variadic" rule is what picks the normal form.
        const source = `
package p
func Issue1631VarTieF(x int32, y int32) int32 -> 1
func Issue1631VarTieF(x int32, rest ...int32) int32 -> 2
func Issue1631VarTieUse() int32 -> Issue1631VarTieF(1, 2)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631VarTieF")
        Assert.NotNull(selected)
        Assert.Equal(2, selected!!.Parameters.Length)
        Assert.False(selected!!.Parameters[1].IsVariadic)
    }

    @Fact
    func Variadic_SelectedWhenSoleApplicable() {
        // A variadic overload must still win when it is the only candidate
        // whose arity accepts the call (a sibling with fewer fixed params
        // that cannot take 3 arguments is not applicable at all).
        const source = `
package p
func Issue1631VarSoleF(x int32, y int32) int32 -> 1
func Issue1631VarSoleF(x int32, rest ...int32) int32 -> 2
func Issue1631VarSoleUse() int32 -> Issue1631VarSoleF(1, 2, 3)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631VarSoleF")
        Assert.NotNull(selected)
        Assert.True(selected!!.Parameters[selected!!.Parameters.Length - 1].IsVariadic)
    }

    @Fact
    func TwoVariadic_ElementTypeBettemessStillDecides() {
        // Between two variadic candidates (both expanded form), the params
        // element-type conversion kind must still decide genuine betterness.
        const source = `
package p
func Issue1631VarVsVarF(x int32, rest ...int32) int32 -> 1
func Issue1631VarVsVarF(x int32, rest ...int64) int32 -> 2
func Issue1631VarVsVarUse() int32 -> Issue1631VarVsVarF(1, 2)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631VarVsVarF")
        Assert.NotNull(selected)
        let tail = selected!!.Parameters[selected!!.Parameters.Length - 1]
        Assert.True(tail.IsVariadic)
        Assert.Equal(TypeSymbol.Int32, (cast[SliceTypeSymbol](tail.Type)).ElementType)
    }

    @Fact
    func NamedArgument_DominationUsesMappedSlot() {
        // S1: named arguments reorder the source-order -> parameter-slot
        // mapping (#1628). Domination must rank each argument against its
        // REAL slot, not its source position: here `b` (an int32 constant)
        // binds against an int32 parameter on overload 1 (identity) and an
        // int64 parameter on overload 2 (widening), while `a` ties on both —
        // overload 1 must win even though it is named second at the call site.
        const source = `
package p
func Issue1631NamedF(a int32, b int32) int32 -> 1
func Issue1631NamedF(a int32, b int64) int32 -> 2
func Issue1631NamedUse() int32 -> Issue1631NamedF(b: 2, a: 1)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631NamedF")
        Assert.NotNull(selected)
        Assert.Equal(TypeSymbol.Int32, selected!!.Parameters[1].Type)
    }

    @Fact
    func PerArgumentPairwiseTie_ReportsAmbiguity() {
        // S2: each candidate is strictly better on a DIFFERENT argument, so
        // neither dominates the other under §7.5.3.2 pairwise comparison —
        // a genuine GS0160 must be reported.
        const source = `
package p
func Issue1631PairF(a int32, b int64) int32 -> 1
func Issue1631PairF(a int64, b int32) int32 -> 2
func Issue1631PairUse(x int32, y int32) int32 -> Issue1631PairF(x, y)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
    }

    @Fact
    func IdentityStillBeatsWidening() {
        // Control: an exact-type match still wins over any widening
        // candidate, exactly as before this fix.
        const source = `
package p
func Issue1631IdF(x int32) int32 -> 1
func Issue1631IdF(x int64) int32 -> 2
func Issue1631IdUse(n int32) int32 -> Issue1631IdF(n)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected FunctionSymbol? = FindCall(compilation, "Issue1631IdF")
        Assert.NotNull(selected)
        Assert.Equal(TypeSymbol.Int32, selected!!.Parameters[0].Type)
    }

    @Fact
    func ImportedOmittedInArgument_PrefersByValueCandidateWhenConversionsCrossTie() {
        let b1In = typeof(Issue1631ImportedInProbe)
            .GetMethods()
            .Single((m System.Reflection.MethodInfo) -> m.Name == "B1" && m.GetParameters()[0].IsIn)
        let b1Val = typeof(Issue1631ImportedInProbe)
            .GetMethods()
            .Single((m System.Reflection.MethodInfo) -> m.Name == "B1" && !m.GetParameters()[0].IsIn)
        let b1Res = GSharp
            .Core
            .CodeAnalysis
            .Binding
            .OverloadResolution
            .ClrOverloadResolution
            .Resolve([]System.Reflection.MethodInfo{b1In, b1Val}, []System.Type? {typeof(int32), typeof(int32)})
        Assert.Equal(
            GSharp.Core.CodeAnalysis.Binding.OverloadResolution.ClrOverloadResolution.ResolutionOutcome.Resolved,
            b1Res.Outcome
        )
        Assert.Same(b1Val, b1Res.Best)

        let split1 = typeof(Issue1631ImportedInProbe)
            .GetMethods()
            .Single((m System.Reflection.MethodInfo) -> m.Name == "Split" && m.GetParameters()[0].IsIn)
        let split2 = typeof(Issue1631ImportedInProbe)
            .GetMethods()
            .Single((m System.Reflection.MethodInfo) -> m.Name == "Split" && !m.GetParameters()[0].IsIn)
        let splitRes = GSharp
            .Core
            .CodeAnalysis
            .Binding
            .OverloadResolution
            .ClrOverloadResolution
            .Resolve([]System.Reflection.MethodInfo{split1, split2}, []System.Type? {typeof(int32), typeof(int32)})
        Assert.Equal(
            GSharp.Core.CodeAnalysis.Binding.OverloadResolution.ClrOverloadResolution.ResolutionOutcome.Ambiguous,
            splitRes.Outcome
        )
    }

    @Fact
    func SourceEnumSpan_SelectsMatchingReadOnlySpanOverObjectOverload() {
        const source = `
package p
import System
enum Code { A = 1 }
func Kind(value System.ReadOnlySpan[Code]) string -> "Code"
func Kind(value System.ReadOnlySpan[object]) string -> "Object"
func Use() string {
    let view System.Span[Code] = []Code{Code.A}
    let aliasView span[Code] = []Code{Code.A}
    let idx = MemoryExtensions.IndexOf(view, Code.A) + MemoryExtensions.IndexOf(aliasView, Code.A)
    return Kind(view) + idx.ToString()
}
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let selected = FindCall(compilation, "Kind")
        Assert.NotNull(selected)
        Assert.Equal("System.ReadOnlySpan`1[Code]", selected!!.Parameters[0].Type.Name)
    }

    @Fact
    func Issue6466_OmittedInWithDefaultAndGeneric_IncomparableConversions_ReportsGS0160AtCallSpan() {
        const source = `package p
func F(a string, in b object, c int32 = 0) int32 -> 1
func F[T](a object, b T) int32 -> 2
func Use() int32 -> F("a", "b")
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        let ambiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.Equal(3, ambiguous.Location.StartLine)
        Assert.Equal(20, ambiguous.Location.StartCharacter)
        Assert.Equal(3, ambiguous.Location.EndLine)
        Assert.Equal(21, ambiguous.Location.EndCharacter)
    }

    @Fact
    func Issue6466_OmittedInWithoutDefaultsOrGenerics_IncomparableConversions_ReportsGS0160AtCallSpan() {
        const source = `package p
func G(a string, in b object) int32 -> 1
func G(a object, b string) int32 -> 2
func Use() int32 -> G("a", "b")
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        let ambiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.Equal(3, ambiguous.Location.StartLine)
        Assert.Equal(20, ambiguous.Location.StartCharacter)
        Assert.Equal(3, ambiguous.Location.EndLine)
        Assert.Equal(21, ambiguous.Location.EndCharacter)
    }

    @Fact
    func Issue6466_OmittedInThreeWayPool_TiedPairEliminatesInButRemainsAmbiguousWithIncomparable() {
        // A and B tie on conversions (B beats A via omitted-in), while C is
        // incomparable with both; B must not dominate C, leaving B and C
        // ambiguous (GS0160).
        const source = `package p
func M(a string, in b object) int32 -> 1
func M(a string, b object) int32 -> 2
func M(a object, in b string) int32 -> 3
func Use() int32 -> M("a", "b")
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        let ambiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.Equal(4, ambiguous.Location.StartLine)
        Assert.Equal(20, ambiguous.Location.StartCharacter)
        Assert.Equal(4, ambiguous.Location.EndLine)
        Assert.Equal(21, ambiguous.Location.EndCharacter)
    }

    @Fact
    func Issue6466_OmittedInPositiveControl_TiedConversionsStillPreferByValueAndExplicitInSelectsIn() {
        const source = `package p
func H(a string, in b string) int32 -> 1
func H(a string, b string) int32 -> 2
func UseOmitted() int32 -> H("a", "b")
func UseExplicit(s string) int32 -> H("a", in s)
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let omitted = FindCallInFunction(compilation, "UseOmitted", "H")
        Assert.NotNull(omitted)
        Assert.Equal(RefKind.None, omitted!!.Parameters[1].RefKind)
        let explicitIn = FindCallInFunction(compilation, "UseExplicit", "H")
        Assert.NotNull(explicitIn)
        Assert.Equal(RefKind.In, explicitIn!!.Parameters[1].RefKind)
    }

    @Fact
    func Issue6466_TaskLambdaTieBreak_IncomparableConversions_ReportsGS0160AtCallSpan() {
        const source = `package p
import System.Threading.Tasks
func Run[T](f () -> T, a string, b object) int32 -> 1
func Run[T](f () -> Task[T], a object, b string) int32 -> 2
func Use() int32 -> Run(async () -> 1, "a", "b")
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        let ambiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160")
        Assert.Equal(4, ambiguous.Location.StartLine)
        Assert.Equal(20, ambiguous.Location.StartCharacter)
        Assert.Equal(4, ambiguous.Location.EndLine)
        Assert.Equal(23, ambiguous.Location.EndCharacter)
    }

    @Fact
    func Issue6466_ConstructorAndIndexerOmittedIn_IncomparableConversions_ReportGS0160() {
        const source = `package p
class CtorBox {
    init(a string, in b object) { }
    init(a object, b string) { }
}
class IdxBox {
    prop this[a string, in b object] int32 { get { return 1 } }
    prop this[a object, b string] int32 { get { return 2 } }
}
func UseCtor() CtorBox -> CtorBox("a", "b")
func UseIdx(box IdxBox) int32 -> box["a", "b"]
`
        let compilation = Compile(source)
        let diagnostics = EmittedOracle.CompileDiagnostics(compilation)
        let ctorAmbiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160" && d.Location.StartLine == 9)
        Assert.Equal(26, ctorAmbiguous.Location.StartCharacter)
        Assert.Equal(9, ctorAmbiguous.Location.EndLine)
        Assert.Equal(33, ctorAmbiguous.Location.EndCharacter)
        let idxAmbiguous = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0160" && d.Location.StartLine == 10)
        Assert.Equal(33, idxAmbiguous.Location.StartCharacter)
        Assert.Equal(10, idxAmbiguous.Location.EndLine)
        Assert.Equal(36, idxAmbiguous.Location.EndCharacter)
    }

    private class CallCollector : BoundTreeWalker {
        private let callName string

        init(callName string) {
            Collected = List[FunctionSymbol]()
            this.callName = callName
        }

        prop Collected List[FunctionSymbol] {
            get;
        }

        override func VisitExpression(node BoundExpression) {
            switch node {
                case call is BoundCallExpression when call.Function.Name == callName {
                    Collected.Add(call.Function)
                }
                case instanceCall is BoundUserInstanceCallExpression when instanceCall.Method.Name == callName {
                    Collected.Add(instanceCall.Method)
                }
            }
            base.VisitExpression(node)
        }
    }

    shared {
        private func Compile(source string) Compilation {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Compilation(tree){IsLibrary = true}
        }

        private func FindCall(compilation Compilation, callName string) FunctionSymbol? {
            let collector = Issue1631UserOverloadBetterMemberTests.CallCollector(callName)
            for body in compilation.BoundProgram.Functions.Values {
                collector.Visit(body)
            }
            return collector.Collected.FirstOrDefault()
        }

        private func FindCallInFunction(
            compilation Compilation,
            enclosingFunctionName string,
            callName string
        ) FunctionSymbol? {
            let collector = Issue1631UserOverloadBetterMemberTests.CallCollector(callName)
            for kv in compilation.BoundProgram.Functions {
                if kv.Key.Name == enclosingFunctionName {
                    collector.Visit(kv.Value)
                }
            }
            return collector.Collected.FirstOrDefault()
        }
    }

    private shared class Issue1631ImportedInProbe {
        func B1(in f int64, x int32) string -> "F"

        func B1(o int32, x int64) string -> "O"

        func Split(in a int64, b int32) string -> "F"

        func Split(a int32, in b int64) string -> "O"
    }
}
