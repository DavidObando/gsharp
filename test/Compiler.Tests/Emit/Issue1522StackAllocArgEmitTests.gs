// <copyright file="Issue1522StackAllocArgEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #1522 — a `stackalloc [n]T` used as a METHOD/CONSTRUCTOR ARGUMENT
/// (or any operand evaluated with a non-empty evaluation stack) emitted its CIL
/// `localloc` INLINE while the receiver and/or previously-evaluated
/// arguments were still on the stack. ECMA-335 III.3.47 requires the stack to be
/// empty (except the size item) at `localloc`, so ilverify reported
/// `LocallocStackNotEmpty` (plus a paired `Unverifiable` at the same
/// offset). The JIT accepted it, but the IL was invalid.
///
/// The fix spills every non-statement-root `stackalloc` to a pre-allocated
/// result local: the method-body planner reserves a result-typed slot
/// (`Span<T>` for the safe form, `T*`/`void*` for the
/// pointer form) and the emitter materialises the `localloc` into that
/// local at an empty-stack point (statement start, in source order) before
/// loading it at the original operand position.
///
/// Issue #6711: an empty-stack position now carries through the parts that
/// are still evaluated in place — the trailing value of a block expression,
/// the arms of an `if`/`?:` and a `cast[T](…)` operand — so such a
/// `stackalloc` allocates after the block's prefix statements and only on the
/// taken arm, instead of being hoisted to the start of the statement. Every
/// other nested position keeps the original hoisting, which is
/// behaviour-preserving only while the count and initializer read nothing the
/// statement writes; otherwise (issues #6885 and #6886) lowering spills what
/// runs before the allocation and allocates in source order.
///
/// A residual bare `Unverifiable` on the `localloc` instruction itself
/// is by-design (localloc is valid-but-never-verifiable, see ADR-0124) and is
/// the ONLY tolerated code — `LocallocStackNotEmpty` is NOT ignored, so a
/// regression re-fails the gate. Each test uses a UNIQUE package/type name
/// because the in-process `FunctionTypeSymbol` cache is name-keyed.
open class Issue1522StackAllocArgEmitTests {
    @Fact
    func InstanceMethodArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // The repro from the issue: an instance-method call whose receiver is on
        // the stack when the stackalloc argument is evaluated.
        const source = `package i1522instance
import System

class Sink1522Inst { func Take(s Span[uint8]) int32 -> s.Length }

func Use(sink Sink1522Inst) int32 { return sink.Take(stackalloc [2]uint8) }

func Main() { Console.WriteLine(Use(Sink1522Inst())) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("2${Environment.NewLine}", output)
    }

    @Fact
    func StaticMethodSecondArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // A static method's 2nd argument: the first argument (10) is already on
        // the stack when the stackalloc is evaluated.
        const source = `package i1522static
import System

func Foo1522(a int32, s Span[uint8]) int32 -> a + s.Length

func Use() int32 { return Foo1522(10, stackalloc [2]uint8) }

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("12${Environment.NewLine}", output)
    }

    @Fact
    func ConstructorArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // A constructor argument (the newobj is pending on the eval stack).
        const source = `package i1522ctor
import System

class Thing1522 {
    var N int32 = 0
    init(s Span[uint8]) { N = s.Length }
}

func Use() int32 {
    var t = Thing1522(stackalloc [3]uint8)
    return t.N
}

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("3${Environment.NewLine}", output)
    }

    @Fact
    func StatementPositionStackAlloc_StillVerifiesAndRuns() {
        // Regression guard: a statement-root `var x = stackalloc …` is NOT
        // spilled (it already emits at an empty stack) and keeps working.
        const source = `package i1522stmt
import System

func Use() int32 {
    var buf = stackalloc [4]uint8
    buf[0] = uint8(1)
    buf[3] = uint8(9)
    return buf.Length + int32(buf[3])
}

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("13${Environment.NewLine}", output)
    }

    @Fact
    func BlockExpressionValue_AllocatesAfterPrefixStatements() {
        // Issue #6711: the count is read after the block's prefix statements run.
        const source = `package i6711block
import System

unsafe func Use() int32 {
    let p *int32 = {
        let n = 1
        stackalloc [n]int32
    }
    p[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func CastInBlockExpressionValue_AllocatesAfterPrefixStatements() {
        // Issue #6711: the cast-in-block form, which also uses #6721's
        // target-typed cast operand.
        const source = `package i6711castblock
import System

unsafe func Use() int32 {
    let p = {
        let n = 1
        cast[*int32](stackalloc [n]int32)
    }
    p[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func ConditionalArms_AllocateOnlyTheTakenArm() {
        // Issue #6711: the untaken arm's negative count must not be evaluated.
        const source = `package i6711cond
import System

unsafe func Use(flag bool, n int32) int32 {
    let p *int32 = flag ? stackalloc [1]int32 : stackalloc [n]int32
    p[0] = 42
    return p[0]
}

func Main() {
    Console.WriteLine(Use(true, -1))
    Console.WriteLine(Use(false, 1))
}`
        Assert.Equal("42${Environment.NewLine}42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func IfExpressionThenArm_AllocatesAfterItsPrefixStatements() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        // PR #6740 review: an `if` expression's THEN arm is an empty-stack
        // position too, so a count that calls user code is not rejected there.
        const source = `package i6711ifthen
import System

func Count6711() int32 -> 1

unsafe func Use(flag bool) int32 {
    let p *int32 = if flag {
        stackalloc [Count6711()]int32
    } else {
        stackalloc [2]int32
    }
    p[0] = 42
    return p[0]
}

func Main() {
    Console.WriteLine(Use(true))
    Console.WriteLine(Use(false))
}`
        Assert.Equal("42${Environment.NewLine}42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func ExplicitCast_TargetTypesContextDependentOperands() {
        // Issue #6721: the cast target reaches a stackalloc and a default-only
        // conditional; a conditional with a natural type keeps it.
        const source = `package i6721cast
import System

unsafe func Use() int32 {
    let p = cast[*int32](stackalloc [1]int32)
    p[0] = 40
    return p[0]
}

func DefaultOnly(flag bool) string? -> cast[string?](flag ? default : default)

func Natural(flag bool) int32 -> cast[int32](flag ? 2.5 : 1.5)

func Main() { Console.WriteLine(Use() + Natural(true) + (DefaultOnly(true) == nil ? 0 : 100)) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func CheckedCastOperand_KeepsItsOverflowContext() {
        // PR #6740 review: a deferred default-only conditional rebinds inside
        // the operand's own `checked` wrapper, not the cast's `unchecked`.
        const source = `package i6740checkedcast
import System

func Use(x int32) int64 -> unchecked(cast[int64](checked(x + 1 > 0 ? default : default)))

func UseBlock(x int32) int64 -> unchecked(cast[int64](checked({
    let y = x + 1
    default
})))

func Main() {
    try {
        Console.WriteLine(Use(int32.MaxValue))
    } catch (OverflowException) {
        Console.WriteLine("overflow")
    }
    try {
        Console.WriteLine(UseBlock(int32.MaxValue))
    } catch (OverflowException) {
        Console.WriteLine("overflow")
    }
}`
        Assert.Equal(
            "overflow${Environment.NewLine}overflow${Environment.NewLine}",
            CompileAndRun(source, LocallocIlVerifyIgnored)
        )
    }

    @Fact
    func CheckedParenthesizedStackAlloc_CastsToPointer() {
        const source = `package i6740checkedptr
import System

unsafe func Use() int32 {
    let p = cast[*int32](checked((stackalloc [1]int32)))
    p[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func DelegateCastOfLambdaConditional_KeepsTheLambdaTarget() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        const source = `package i6740lambdacast
import System

func Use(flag bool) Func[int32, int32] -> cast[Func[int32, int32]](flag ? ((x) -> x) : ((x) -> x + 1))

func Main() { Console.WriteLine(Use(false)(41)) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func AssignmentThroughRefLocal_AllocatesAtAnEmptyStack() {
        // PR #6740 review: a ref-local destination address is pushed before the
        // value, so the allocation is spilled ahead of the assignment.
        const source = `package i6740reflocal
import System

unsafe func Use() int32 {
    var p *int32 = nil
    let ref r *int32 = p
    r = cast[*int32](stackalloc [1]int32)
    r[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        // ilverify reports StackUnexpected for any store through a ref to a pointer,
        // with or without stackalloc; LocallocStackNotEmpty must stay reported.
        Assert.Equal(
            "42${Environment.NewLine}",
            CompileAndRun(source, []string{"Unverifiable", "UnmanagedPointer", "StackByRef", "StackUnexpected"})
        )
    }

    @Fact
    func MutatingCallWithSpilledArgument_UpdatesTheReceiverStorage() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        // PR #6740 review: a struct receiver in a local, a field or an array
        // element is not copied when a later argument is spilled.
        const source = `package i6740receiver
import System

struct Counter6740 {
    var N int32
    func Bump(a int32, s Span[int32]) { N += a + s.Length }
}

func One() int32 -> 1

class Holder6740 {
    var C Counter6740 = Counter6740{}
}

func Use() string {
    var c = Counter6740{}
    c.Bump(One(), stackalloc [1]int32)
    let h = Holder6740()
    h.C.Bump(One(), stackalloc [2]int32)
    let items = [1]Counter6740{}
    items[0].Bump(One(), stackalloc [3]int32)
    return "${c.N} ${h.C.N} ${items[0].N}"
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("2 3 4${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func OutArgumentBesideSpilledStackAlloc_IsDefinitelyAssigned() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        // PR #6740 review: flow analysis reads the unspilled body, so `Fill`
        // still assigns `n` through its `out` argument.
        const source = `package i6740out
import System

func Fill(out n int32, s Span[int32]) { n = s.Length + 41 }

func Use(out n int32) { Fill(out n, stackalloc [1]int32) }

func Main() {
    Use(out var n)
    Console.WriteLine(n)
}`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocInHandlerOrFilter_IsRejected() {
        // ECMA-335 III.3.47: no `localloc` in a filter, catch or finally block
        // (C# CS0255). A lambda declared in a handler is its own frame.
        const source = `func Use(n int32) int32 {
    try {
        throw InvalidOperationException()
    } catch (InvalidOperationException) when (stackalloc [n]int32).Length > 0 {
        let inLambda = () -> (stackalloc [1]int32).Length
        return (stackalloc [1]int32).Length + inLambda()
    } finally {
        let s = stackalloc [1]int32
    }
}`
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(source, "StackAllocHandler6740", executable: false)
        Assert.Equal(1, code)
        for location in[]string{"(4,47,", "(6,17,", "(8,17,"} {
            Assert.Contains(location, output, StringComparison.Ordinal)
        }
        Assert.Equal(3, output.Split("error GS0701:").Length - 1)
    }

    @Fact
    func StackAllocOperandsThatRunUserCode_RunInSourceOrder() {
        // Issues #6711 and #6885: an operand that reads what the statement
        // writes, or that runs user code, cannot move to the statement start.
        // Lowering spills what runs before the allocation instead, so each
        // count sees the earlier writes, as C# does.
        const source = `package i6711order
import System

class Size6711 {
    shared {
        var Value int32 = 0
    }
}

func SetSize() int32 {
    Size6711.Value = 1
    return 1
}

func Count() int32 -> 1

func Take(a int32, s Span[int32]) int32 -> a + s.Length

func Use(n int32) string {
    let argument = Take(SetSize(), stackalloc [Size6711.Value]int32)
    let binary = checked(n + (stackalloc [Count()]int32).Length)
    let initializer = Take(0, stackalloc [1]int32{Count()})
    let hole = "x${(stackalloc [Count()]int32).Length}"
    var size = 1
    let written = Take(0, stackalloc [size]int32) + (size = 2)
    return "$argument $binary $initializer $hole $written"
}

func Main() { Console.WriteLine(Use(10)) }`
        // The initializer form stores through the `localloc` pointer, which
        // ILVerify reports as StackByRef wherever it is emitted.
        Assert.Equal("2 11 1 x1 3${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func StackAllocWithHoistableOperands_StillCompilesAndRuns() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        // The counterpart of the rejection: a constant count keeps the
        // statement-start hoisting it always had. PR #6740 review: a local read
        // is only hoistable in a statement that cannot write it, and a call can,
        // so `Take(40, stackalloc [size + 1]int32)` is spilled in source order instead.
        const source = `package i6711hoistable
import System

func Take(a int32, s Span[int32]) int32 -> a + s.Length

func Use() int32 -> Take(40, stackalloc [1 + 1]int32)

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountWrittenThroughARefArgument_ReadsTheWrittenValue() {
        // PR #6740 review (thread PRRT_kwDOCzQNb87IZ49l): a write through a
        // `ref` argument runs before the allocation, so the count reads 4.
        // Hoisting the read ahead of the call would allocate 1.
        const source = `package i6740refwrite
import System

func Mutate(ref size int32) int32 {
    size = 4
    return 0
}

func Take(a int32, s Span[int32]) int32 -> a + s.Length

func Use() int32 {
    var size = 1
    return Take(Mutate(ref size), stackalloc [size]int32)
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("4${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountUsingAUserDefinedOperator_CompilesAndRuns() {
        // PR #6740 review (thread PRRT_kwDOCzQNb87IZ49r): a user-defined
        // operator can run user code, so the count is not hoisted; lowering
        // allocates it in source order instead.
        const source = `package i6740userop
import System

struct Size6740 {
    init(value int32) { this.Value = value }

    prop Value int32 {
        get;
    }
}

func (a Size6740) operator +(b Size6740) int32 -> a.Value + b.Value

unsafe func Use(one Size6740) int32 -> cast[*int32](stackalloc [one + one]int32) != nil ? 1 : 0

func Main() { Console.WriteLine(Use(Size6740(1))) }`
        Assert.Equal("1${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountUsingABuiltInOperator_IsAccepted() {
        // The discriminator for the test above: the same shape with the
        // built-in `+` on a parameter is hoistable, so it compiles and runs.
        const source = `package i6740builtin
import System

unsafe func Use(one int32) int32 -> cast[*int32](stackalloc [one + one]int32) != nil ? 1 : 0

func Main() { Console.WriteLine(Use(2)) }`
        Assert.Equal("1${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountUsingCheckedArithmetic_ThrowsInSourceOrder() {
        // PR #6740 review: checked arithmetic can throw, so hoisting it would
        // report the overflow before the division that throws first.
        const source = `package i6740checked
import System

unsafe func Use(n int32, d int32, m int32) int32 ->
    n / d + (cast[*int32](stackalloc [checked(m + 1)]int32) != nil ? 1 : 0)

func Main() {
    try {
        Console.WriteLine(Use(1, 0, int32.MaxValue))
    } catch (ex Exception) {
        Console.WriteLine(ex.GetType().Name)
    }
}`
        Assert.Equal("DivideByZeroException${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountUsingIntegerDivision_CompilesAndRuns() {
        // The same rule for `/` and `%`: a division can throw, so the counts
        // are allocated in source order rather than hoisted.
        const source = `package i6740division
import System

unsafe func Use(n int32, d int32) int32 ->
    (cast[*int32](stackalloc [n / d]int32) != nil ? 1 : 0) + (cast[*int32](stackalloc [n % d]int32) != nil ? 1 : 0)

func Main() {
    Console.WriteLine(Use(7, 2))
    try {
        Console.WriteLine(Use(1, 0))
    } catch (ex Exception) {
        Console.WriteLine(ex.GetType().Name)
    }
}`
        Assert.Equal(
            "2${Environment.NewLine}DivideByZeroException${Environment.NewLine}",
            CompileAndRun(source, PointerIlVerifyIgnored)
        )
    }

    @Fact
    func StatementOfARootBlockExpression_AllocatesInPlace() {
        // PR #6740 review: a regression guard. This shape also compiles on the
        // parent commit; it is kept so a later change to the placement rule
        // cannot silently take the accepted placement away.
        // PR #6740 review (high): the statements of a block expression that is
        // itself at an empty stack are at an empty stack too, so a `stackalloc`
        // declared there allocates in place. The collector used to walk into
        // them and report GS0702 for a program the compiler had accepted.
        const source = `package i6740rootblock
import System

func Get6740() int32 -> 3

func Use() int32 {
    let r = {
        let n = Get6740()
        let p = stackalloc [n]int32
        p.Length
    }
    return r
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("3${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StatementOfANonRootBlockExpression_AllocatesAtTheStatementStart() {
        // PR #6740 review (high, invalid IL): the block sits in a later call
        // argument, so its statements run with `1` still on the stack. Their
        // allocations must move to the start of the enclosing statement;
        // emitting them in place gave ILVerify LocallocStackNotEmpty.
        const source = `package i6740argblock
import System

func Take6740(a int32, b int32) int32 -> a + b

func Use() int32 {
    return Take6740(1, {
        let s = stackalloc [2]int32
        s.Length
    })
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("3${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func NestedOperandOfANonRootBlockStatement_AllocatesAtTheStatementStart() {
        // The second shape from the same review finding: the allocation is an
        // argument of a call inside a statement of a non-root block, which gave
        // an InvalidProgramException at run time.
        const source = `package i6740argblocknested
import System

func Sink6740(a int32, s Span[int32]) int32 -> a + s.Length

func Take6740(a int32, b int32) int32 -> a + b

func Use() int32 {
    return Take6740(1, {
        let used = Sink6740(0, stackalloc [2]int32)
        used + 3
    })
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("6${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocInALoopInsideANonRootBlock_AllocatesEachIteration() {
        // A statement of a non-root block that runs more than once cannot move
        // its allocation to the statement start, where one buffer would be
        // shared by every iteration; lowering allocates in the loop instead.
        const source = `package i6740loopblock
import System

func Sink6740(a int32, s Span[int32]) int32 -> a + s.Length

func Take6740(a int32, b int32) int32 -> a + b

func Use() int32 {
    return Take6740(1, {
        var total = 0
        var i = 0
        while i < 3 {
            total = total + Sink6740(0, stackalloc [2]int32)
            i = i + 1
        }
        total
    })
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("7${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocAfterALoopInsideANonRootBlock_CompilesAndRuns() {
        // PR #6740 review: the labels of a lowered loop that only a forward
        // goto targets do not repeat the statements after the loop, so a
        // constant allocation after the loop is not a repeated allocation.
        const source = `package i6740afterloop
import System

func Len(p Span[int32]) int32 -> p.Length

func Take(a int32, b int32) int32 -> a + b

func Use() int32 {
    return Take(1, {
        var i = 0
        while i < 3 {
            i++
        }
        Len(stackalloc [2]int32)
    })
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("3${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountCapturedByAnEarlierClosure_ReadsTheWrittenValue() {
        // Issue #6885: `bump` is declared in an earlier statement and writes
        // the captured `n`. The call runs before the allocation, so the count
        // reads 5; the old statement-local alias check hoisted the read and
        // allocated 2.
        const source = `package i6885closure
import System

func Take(a int32, p Span[int32]) int32 -> a * 100 + p.Length

func Use() int32 {
    var n = 2
    let bump = func() int32 {
        n = 5
        return 1
    }
    return Take(bump(), stackalloc [n]int32)
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("105${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocInASwitchGuard_AllocatesOnlyAfterThePatternMatches() {
        // PR #6740 review: a guard runs only when its pattern matches, so its
        // allocation and count stay behind the pattern test, in a switch
        // statement and in a switch expression that is a later argument.
        const source = `package i6740switchguard
import System

func Count() int32 {
    Console.WriteLine("count")
    return 2
}

func Take(a int32, b int32) int32 -> a + b

func Use(x int32) int32 {
    switch x {
        case 1 when (stackalloc [Count()]int32).Length == 2 {
            return 10
        }
        default {
            return 20
        }
    }
}

func UseArgument(x int32) int32 -> Take(100, switch x {
    case 1 when (stackalloc [Count()]int32).Length == 2: 1
    default: 2
})

func Main() {
    Console.WriteLine(Use(2))
    Console.WriteLine(Use(1))
    Console.WriteLine(UseArgument(2))
    Console.WriteLine(UseArgument(1))
}`
        Assert.Equal(
            "20${Environment.NewLine}count${Environment.NewLine}10${Environment.NewLine}102${Environment.NewLine}count${Environment.NewLine}101${Environment.NewLine}",
            CompileAndRun(source, LocallocIlVerifyIgnored, ilVerifyScope: "<Program>\\.Use(Argument)?$$")
        )
    }

    @Fact
    func StackAllocArgumentOfAValueTypeReceiverCall_CompilesAndRuns() {
        // Issue #6886: a value-type receiver call in a later argument, with a
        // count that calls user code, is allocated in source order instead of
        // being rejected.
        const source = `package i6886receiver
import System

struct Meter6886 {
    var Base int32
    func Len(p Span[int32]) int32 -> Base + p.Length
}

func Count() int32 -> 3

func Take(a int32, b int32) int32 -> a * 100 + b

func Use() int32 {
    var m = Meter6886{Base: 10}
    return Take(1, m.Len(stackalloc [Count()]int32))
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("113${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocAssignedInAReturnedAssignment_StaysAtTheEmptyStack() {
        // PR #6740 review (thread PRRT_kwDOCzQNb87IZ497): the binder treated the
        // right-hand side of a non-ref assignment as an empty-stack position but
        // the planner did not, so the two disagreed about the same statement.
        // Both now read the shared classification, and the side-effect log shows
        // the allocation still runs in source order.
        const source = `package i6740assign
import System

func Log(n int32) int32 {
    Console.WriteLine("log ${n}")
    return n
}

func Use() int32 {
    var s Span[int32] = default(Span[int32])
    let used = {
        Console.WriteLine("before")
        s = stackalloc [Log(2)]int32
    }
    return used.Length
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal(
            "before${Environment.NewLine}log 2${Environment.NewLine}2${Environment.NewLine}",
            CompileAndRun(source, LocallocIlVerifyIgnored)
        )
    }

    @Fact
    func StackAllocPassedToTheConsumingCall_StillCompilesAndRuns() {
        // PR #6740 review (high regression): the call that receives the buffer
        // runs AFTER its own arguments, so it cannot change what the count
        // reads. Only a write that runs before the allocation is a barrier.
        const source = `package i6740consume
import System
import System.Text

func Take(s Span[int32]) int32 -> s.Length

func Use(n int32) int32 {
    let a = Take(stackalloc [n]int32)
    return a + Encoding.UTF8.GetBytes("hi", stackalloc [n]uint8)
}

func Main() { Console.WriteLine(Use(3)) }`
        Assert.Equal("5${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocInASwitchArmAndNullCoalescingRightSide_AllocatesInPlace() {
        // PR #6740 review (high regression): a switch arm and the right-hand
        // side of `??` both start at an empty evaluation stack, so they are
        // root positions like a conditional arm. The single pass-through
        // enumeration carries the root position into them, and into the first
        // argument of a receiverless call, which is the first thing that call
        // pushes. Both allocations are emitted in place, with a count that
        // could not have been hoisted.
        const source = `package i6740roots
import System

func Count() int32 -> 3

func Take(s Span[int32]) int32 -> s.Length

func Use() int32 {
    let picked = switch Count() {
        case 3: Take(stackalloc [Count()]int32)
        default: 0
    }
    let missing int32? = nil
    return (missing ?? Take(stackalloc [Count()]int32)) + picked
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("6${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func StackAllocCountUsingADecimalConversion_ThrowsInSourceOrder() {
        // PR #6740 review (medium): a `decimal` conversion is a library call
        // that can throw, so the count is allocated in source order and the
        // earlier conversion reports its overflow first.
        const source = `package i6740decimal
import System

unsafe func Use(a decimal, m decimal) int32 ->
    cast[int32](a) + (cast[*int32](stackalloc [cast[int32](m)]int32) != nil ? 1 : 0)

func Main() {
    Console.WriteLine(Use(1m, 2m))
    try {
        Console.WriteLine(Use(1e20m, -1m))
    } catch (ex Exception) {
        Console.WriteLine(ex.GetType().Name)
    }
}`
        Assert.Equal(
            "2${Environment.NewLine}OverflowException${Environment.NewLine}",
            CompileAndRun(source, PointerIlVerifyIgnored)
        )
    }

    @Fact
    func StackAllocCountUsingAPrimitiveConversion_IsAccepted() {
        // The discriminator for the test above: a `float64` to `int32`
        // conversion is a single non-trapping instruction, so the same shape
        // keeps its statement-start hoisting.
        const source = `package i6740primconv
import System

func Take(a int32, s Span[int32]) int32 -> a + s.Length

func Use(m float64) int32 -> Take(1, stackalloc [cast[int32](m)]int32)

func Main() { Console.WriteLine(Use(2.0)) }`
        Assert.Equal("3${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    shared {
        // Only the inherent `localloc` Unverifiable is tolerated. LocallocStackNotEmpty
        // is deliberately NOT ignored so this gate still catches the original bug.
        private let LocallocIlVerifyIgnored []string = []string{"Unverifiable"}

        // The raw-pointer form also reads and writes through the unmanaged pointer.
        private let PointerIlVerifyIgnored []string = []string{"Unverifiable", "UnmanagedPointer", "StackByRef"}

        private func CompileAndRun(
            source string,
            ilVerifyIgnored []string,
            ilVerifyScope string = "<Program>\\.Use$$"
        ) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1522_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                IlVerifier.Verify(dllPath, ignoredErrorCodes: ilVerifyIgnored, ignoredErrorScope: ilVerifyScope)
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc.ExitCode == 0, (`exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
