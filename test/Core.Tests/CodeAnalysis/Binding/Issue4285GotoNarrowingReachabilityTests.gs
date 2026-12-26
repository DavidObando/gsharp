// <copyright file="Issue4285GotoNarrowingReachabilityTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Tests
import System
import Xunit

/// Issue #4285 (PR A of the ADR-0183 sequence): a user-written `goto`
/// that jumps PAST a nil-guard's implicit exit — landing directly at (or
/// inside) the region the guard's else-frame narrowing was lifted into —
/// bypasses the guard entirely while (cref:EndsInUnconditionalExit)
/// (a purely structural, single-statement check) still sees the then-branch
/// as "always exits" and lets the lift through. The fix is deliberately
/// conservative: `ApplyEarlyExitNarrowings` no-ops for the WHOLE
/// function whenever its body contains any user goto/label at all
/// ((cref:BinderContext.FunctionContainsUserGotoOrLabel)), rather than
/// a precise CFG-based check of which lift site a given goto can actually
/// reach.
///
/// Minimal repro from the filed issue, verbatim
/// (`this.name string?` / `this.name.ToUpper()`), does NOT exercise
/// this defect end-to-end: calling a CLR-imported instance method
/// (`System.String.ToUpper`) through a nullable receiver is never
/// null-checked by this binder at all, narrowed or not — a separate,
/// pre-existing gap, out of scope here (ADR-0183 PR A touches only the
/// narrowing-lift soundness bug), tracked as issue #4287. Verified directly:
/// the literal repro still compiles with zero diagnostics and still throws
/// at runtime after this fix, and reproduces identically with NO `goto` and
/// NO narrowing involved at all (a plain, unconditional
/// `this.name.ToUpper()` with no guard anywhere in the function already
/// throws) — confirming it is wholly unrelated to this issue's mechanism.
/// These tests instead use a call to a USER-DEFINED function through a
/// nullable field/type-tested field, which IS validated
/// (`DiagnosticBag.ReportUnableToFindFunction` / GS0159, "receiver may
/// be nil" or "Cannot find function") — the same diagnostic style
/// `Issue1180SmartCastMembersBinderTests` uses for its negative
/// (non-narrowing) cases.
open class Issue4285GotoNarrowingReachabilityTests {
    @Fact
    func Goto_BypassesNilGuard_DoesNotNarrowFieldPath() {
        // Mirrors the filed issue's shape exactly, substituting a
        // user-defined nullable field/call (which IS null-checked) for the
        // literal `string?`/`ToUpper()` repro (which is not, for the
        // unrelated reason documented on the type). Without the fix, the
        // `goto Skip` structurally "ends the then-branch in an unconditional
        // exit", so the else-frame narrowing (`b.Pet` non-nil) was
        // incorrectly lifted past `Skip:`, and this compiled with zero
        // diagnostics before throwing a NullReferenceException at runtime.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal? }
func Run(b Box) string {
    if b.Pet == nil {
        goto Skip
    }
    Skip:
    return b.Pet.Describe()
}
Run(Box{Pet: nil})
`)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Message.Contains("may be nil", StringComparison.Ordinal)
        )
    }

    @Fact
    func Goto_LandsInsideIfJoinBranch_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cond bool) string {
    var x string? = nil
    if cond {
        goto SkipAssign
    }
    if true {
        x = "hello"
    SkipAssign:
        Console.WriteLine("reached")
    } else {
        x = "world"
    }
    return x.Length.ToString()
}

Run(true)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_BypassesTypeGuard_SwitchVariant_DoesNotNarrowFieldPath() {
        // ADR-0208 section 16, row R6 (#5301): an unrelated `goto`/`Never:` pair
        // after the switch does not bypass the switch, so the post-switch
        // narrowing lift (`b.Pet -> Dog`) survives to `Never:`.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal }
func Run(b Box) string {
    switch b.Pet {
        case d is Dog {}
        default { return "" }
    }
    if false {
        goto Never
    }
    Never:
    return b.Pet.Bark()
}
Run(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("woof", result.Value)
    }

    @Fact
    func Goto_LandsInsideSwitchArmInIfBranch_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cond bool, flag bool, k int32) string {
    var x string? = nil
    if cond {
        goto InsideSwitch
    }
    if flag {
        x = "hello"
        switch k {
            case 1 {
            InsideSwitch:
                Console.WriteLine("reached")
            }
            default {
            }
        }
    } else {
        x = "world"
    }
    return x.Length.ToString()
}

Run(true, false, 1)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsAfterDeferInIfBranch_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cond bool, flag bool) string {
    var x string? = nil
    if cond {
        goto AfterDefer
    }
    if flag {
        x = "hello"
        defer Console.WriteLine("cleanup")
    AfterDefer:
        Console.WriteLine("reached")
    } else {
        x = "world"
    }
    return x.Length.ToString()
}

Run(true, false)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideEarlyExitGuardCondition_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(skip bool) int32 {
    var x string? = nil
    if skip {
        goto Inside
    }
    if x == nil || ({
    Inside:
        var marker = 0
        false
    }) {
        return 0
    }
    return x.Length
}

Run(true)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideIfJoinCondition_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(skip bool) int32 {
    var x string? = nil
    if skip {
        goto Inside
    }
    if x != nil && ({
    Inside:
        var marker = 0
        true
    }) {
        Console.WriteLine("then")
    } else {
        x = "fallback"
    }
    return x.Length
}

Run(true)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideConditionAfterCallableAliasAssignment_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cb () -> void, skip bool) int32 {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if ({
        g = cb
    Inside:
        var marker = 0
        true
    }) {
        x = "safe"
        g()
    } else {
        x = "other"
    }
    return x.Length
}

Run(func() {}, true)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideSwitchArmAfterCallableAliasAssignment_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cb () -> void, skip bool, flag bool, k int32) int32 {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if flag {
        switch k {
            case 1 {
                g = cb
            Inside:
                Console.WriteLine("in switch")
            }
            default {
                g = cb
            }
        }
        x = "safe"
        g()
    } else {
        x = "other"
    }
    return x.Length
}

Run(func() {}, true, false, 1)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideTryAfterCallableAliasAssignment_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cb () -> void, skip bool, flag bool) int32 {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if flag {
        try {
            g = cb
        Inside:
            Console.WriteLine("in try")
        } finally {
            Console.WriteLine("finally")
        }
        x = "safe"
        g()
    } else {
        x = "other"
    }
    return x.Length
}

Run(func() {}, true, false)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsOnLabeledIfAfterCallableAliasAssignment_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(cb () -> void, skip bool, flag bool) int32 {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto L
    }
    g = cb
L:
    if flag {
        x = "safe"
        g()
    } else {
        x = "other"
    }
    return x.Length
}

Run(func() {}, true, true)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func Goto_LandsInsideIfConditionAfterReturnInBranch_DoesNotLiftNarrowing() {
        let result = Evaluate(`
import System

func Run(skip bool, flag bool) int32 {
    var x string? = nil
    if skip {
        goto Inside
    }
    if flag {
        return 0
        if ({
        Inside:
            var marker = 0
            true
        }) {
            Console.WriteLine("reached")
        }
    } else {
        x = "other"
    }
    return x.Length
}

Run(true, false)
`)
        let diagnostic = Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0158")
        Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9999")
    }

    @Fact
    func DeadBlockBodiedArrowLambdaLabel_DoesNotMakeSubsequentDeadCodeReachable() {
        let result = Evaluate(`
import System

func Run() int32 {
    var x string? = nil
    x = "safe"
    goto Done
    let unused = () -> {
    Again:
        var marker = 0
        if false {
            goto Again
        }
        0
    }
    x = nil
    goto Done
Done:
    return x.Length
}

Run()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(4, result.Value)
    }

    @Fact
    func Goto_BypassesSwitchArm_DoesNotNarrowFieldPath() {
        // ADR-0208 section 16, row R6 (#5301): when the default arm jumps to
        // `Skip:` via `goto Skip` without narrowing `b.Pet` to `Dog`, the label
        // join at `Skip:` drops `b.Pet -> Dog` and rejects `b.Pet.Bark()`.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal }
func Run(b Box) string {
    switch b.Pet {
        case d is Dog {}
        default { goto Skip }
    }
    Skip:
    return b.Pet.Bark()
}
Run(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Message.Contains("Bark", StringComparison.Ordinal))
    }

    @Fact
    func Goto_UnrelatedToNarrowing_LoopUnrollingStyle_StillCompilesCleanly() {
        // Negative control: an ordinary goto/label loop with no narrowing
        // anywhere nearby. This fix must not break plain goto/label
        // compilation — it only ever suppresses a narrowing LIFT, never
        // goto/label binding itself.
        let result = Evaluate(`
func Sum() int32 {
    var total = 0
    var i = 0
Loop:
    if i >= 5 {
        goto Done
    }
    total = total + i
    i = i + 1
    goto Loop
Done:
    return total
}
Sum()
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func Goto_BypassesGuardLetElse_DoesNotNarrowBoundVariable() {
        // ADR-0071 `guard let` (issue #708) threads its narrowing directly
        // into the persistent frame in BindGuardLetStatementInBlock rather
        // than through ApplyEarlyExitNarrowings/PendingEarlyExitFrames (see
        // that method's own comment: "We *cannot* round-trip through
        // ApplyEarlyExitNarrowings..."), so it needs its own copy of the
        // same whole-function goto/label suppression. Without it, `guard let
        // p = b.Pet else { goto Skip }` followed by a reachable `Skip:`
        // would let `p.Describe()` bind as if `p` were proven non-nil, for
        // the identical reason the if-statement case does.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal? }
func Run(b Box) string {
    guard let p = b.Pet else {
        goto Skip
    }
    Skip:
    return p.Describe()
}
Run(Box{Pet: nil})
`)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Message.Contains("may be nil", StringComparison.Ordinal)
        )
    }

    @Fact
    func NoGotoOrLabel_GuardLet_StillNarrowsBoundVariable() {
        // Regression check: guard-let's normal narrowing lift is unaffected
        // for a function with no goto/label anywhere.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal? }
func Run(b Box) string {
    guard let p = b.Pet else {
        return ""
    }
    return p.Describe()
}
Run(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func NoGotoOrLabel_StillLiftsNarrowingAfterEarlyReturn() {
        // Regression check: a function with NO goto/label anywhere must keep
        // today's early-exit narrowing lift exactly as before (the fix is a
        // pure no-op for such functions). Mirrors
        // Issue1180SmartCastMembersBinderTests.If_NegatedIsTest_NarrowsStableFieldPathAfterEarlyReturn.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal }
func Run(b Box) string {
    if b.Pet !is Dog { return "" }
    return b.Pet.Bark()
}
Run(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func OuterFunctionGotoLabel_DoesNotSuppressNestedLambdaOwnNarrowing() {
        // ADR-0070's "label namespace is local to the enclosing function"
        // rule means a nested function-literal/lambda body gets its OWN
        // fresh goto/label frame (LambdaBinder.EnterNestedFrame) — and so
        // must get its own fresh FunctionContainsUserGotoOrLabel flag. The
        // OUTER function's unrelated goto/label must not suppress the
        // narrowing lift inside a lambda that itself contains no goto/label.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal }
func Outer(b Box) string {
    if false {
        goto Never
    }
    Never:
    var f = func(inner Box) string {
        if inner.Pet !is Dog { return "" }
        return inner.Pet.Bark()
    }
    return f(b)
}
Outer(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func NestedLambdaGotoLabel_DoesNotSuppressOuterFunctionOwnNarrowing() {
        // The reverse direction of the scoping nuance above: the OUTER
        // function has no goto/label of its own and must keep its normal
        // narrowing lift even though a NESTED lambda it declares has its own
        // (properly isolated) goto/label.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal }
func Outer(b Box) string {
    if b.Pet !is Dog { return "" }
    var f = func() int32 {
        if false {
            goto Never
        }
        Never:
        return 1
    }
    return b.Pet.Bark() + f().ToString()
}
Outer(Box{Pet: Dog{Name: "Rex"}})
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func Goto_BypassesPatternVariableLeakElse_DoesNotLeakUnassignedVariable() {
        // A third sibling of the same defect class: ADR-0166's pattern-
        // variable "leak" (RecordPatternVariableLeak / ApplyEarlyExitPatternVariables,
        // StatementBinder.Conditionals.cs) declares a pattern variable into
        // the ENCLOSING scope when the opposite arm unconditionally exits —
        // using the same EndsInUnconditionalExit structural check as the
        // narrowing lift. A goto that bypasses the whole if-statement (never
        // running the pattern test OR the exiting else) reaches `Skip:` with
        // `s` never assigned on that path — worse than a narrowing bug, since
        // an uninitialized read is not merely "wrongly proven non-nil", it is
        // undefined. Before the fix this compiled with ZERO diagnostics and
        // threw a NullReferenceException at runtime (verified directly:
        // EmittedOracleResult wraps it as a synthesized GS9999, "Object
        // reference not set to an instance of an object"). After the fix,
        // `s` is never declared into the enclosing scope, so it reports the
        // ordinary GS0532 pattern-variable-outside-dominated-region
        // diagnostic instead — a real compile-time error, not a disguised
        // runtime crash.
        let result = Evaluate(`
func Run(cond bool, value object) int32 {
    if cond { goto Skip }
    if value is string s { /* The matching path preserves the pattern variable. */ } else { return 0 }
    Skip:
    return s.Length
}
Console.WriteLine(Run(true, 42))
`)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Message.Contains("not definitely assigned", StringComparison.Ordinal)
        )
    }

    @Fact
    func ForwardGoto_JoinWithFallthrough_PreservesConstructedSourceBaseMember() {
        // Issue #5509: a forward-goto edge narrowed to `Parent[int32]` joined
        // with a fallthrough edge narrowed to `Child : Parent[int32]` keeps the
        // constructed base type `Parent[int32]` so `value.Read()` binds without
        // GS0159.
        let result = Evaluate(`
open class Parent[T] { func Read() int32 -> 7 }
class Child : Parent[int32] {}
func Read(value object, flag bool) int32 {
    if flag {
        if value !is Parent[int32] { return 0 }
        goto Joined
    }
    if value !is Child { return 0 }
Joined:
    return value.Read()
}
Read(Child(), true) * 10 + Read(Child(), false)
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(77, result.Value)
    }

    @Fact
    func NoGotoOrLabel_PatternVariableLeak_StillLeaksIntoEnclosingScope() {
        // Regression check: a function with NO goto/label anywhere must keep
        // today's ADR-0166 pattern-variable leak exactly as before.
        let result = Evaluate(`
func Use(value object) int32 {
    if value is string s { /* The matching path preserves the pattern variable. */ } else { return 0 }
    return s.Length
}
Console.WriteLine(Use("hi"))
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func GotoFreeLambdaDeclaredBeforeGuard_DoesNotLeakSuppressionIntoOuterFunction() {
        // Regression coverage for LambdaBinder.RestoreNestedFrame's restore
        // of FunctionContainsUserGotoOrLabel: a goto-FREE lambda declared
        // BEFORE the outer function's own goto/label narrows nothing itself,
        // but binding it must not leave the outer function's flag clobbered
        // with the lambda's own (false) value once binding returns to the
        // outer function's statements. Without the restore, the outer
        // function's later early-exit lift would incorrectly re-enable
        // itself here even though the outer function DOES contain a goto.
        let result = Evaluate(Hierarchy + `
class Box { let Pet Animal? }
func Run(b Box) string {
    var f = func() int32 { return 1 }
    if b.Pet == nil {
        goto Skip
    }
    Skip:
    return b.Pet.Describe() + f().ToString()
}
Run(Box{Pet: nil})
`)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Message.Contains("may be nil", StringComparison.Ordinal)
        )
    }

    @Fact
    func RichAnonymousObjectMethodGotoLabel_DoesNotSuppressOuterFunctionOwnNarrowing() {
        // ADR-0146 "rich" anonymous object literal methods
        // (FunctionDeclarationSyntax members) are bound as their own,
        // independent functions via a synthesized backing struct
        // (Binder.IsRichAnonymousObject / BindRichAnonymousClassExpression) —
        // but the ORIGINAL, un-desugared FunctionDeclarationSyntax is still
        // present inline in the enclosing expression's syntax tree, so
        // ContainsUserGotoOrLabel's recursive GetChildren() walk would see a
        // goto/label inside such a method unless explicitly excluded, just
        // like a lambda. Without that exclusion, the outer function here
        // would be incorrectly marked goto-bearing by the UNRELATED nested
        // method's goto, suppressing its own valid `!is Dog` narrowing and
        // making `a.Bark()` fail to resolve (`Bark` exists only on `Dog`,
        // not `Animal`) even though the outer function itself has no
        // goto/label of its own.
        let result = Evaluate(Hierarchy + `
func Run(a Animal) string {
    var helper = object {
        func Helper() int32 {
            if false {
                goto Never
            }
            Never:
            return 1
        }
    }
    if a !is Dog { return "" }
    return a.Bark() + helper.Helper().ToString()
}
Run(Dog{Name: "Rex"})
`)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func RichAnonymousObjectEventAccessorGotoLabel_DoesNotSuppressOuterFunctionOwnNarrowing() {
        // Same isolation requirement as the method case above, but for an
        // ADR-0146 rich anonymous object EVENT member
        // (EventDeclarationSyntax, whose accessor bodies are
        // EventAccessorSyntax) — excluding at the EventDeclarationSyntax
        // boundary stops the walk before it ever reaches an accessor body.
        let result = Evaluate(Hierarchy + `
func Run(a Animal) string {
    var helper = object {
        event Changed () -> void {
            add {
                if false {
                    goto Never
                }
                Never:
                return
            }
            remove { }
        }
    }
    if a !is Dog { return "" }
    return a.Bark()
}
Run(Dog{Name: "Rex"})
`)
        Assert.Empty(result.Diagnostics)
    }

    shared {
        private const Hierarchy string = `
open class Animal {
    var Name string
    open func Describe() string { return Name }
}
class Dog : Animal {
    func Bark() string { return "woof" }
}
`

        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}
