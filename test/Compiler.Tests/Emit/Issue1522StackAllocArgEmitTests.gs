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
/// Issue #6711: lowering now spills each such stackalloc, with the operands
/// evaluated before it, into a statement-root temp, so the allocation also
/// runs after an enclosing block's prefix statements and earlier arguments,
/// and only on the taken arm of a conditional.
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
    func ArgumentCount_IsReadAfterEarlierArguments() {
        // Issue #6711: an earlier argument's side effect is visible to the count.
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

func Take(a int32, s Span[int32]) int32 -> a + s.Length + 40

func Use() int32 { return Take(SetSize(), stackalloc [Size6711.Value]int32) }

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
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
    func CheckedBinaryWithSpilledOperand_StillThrows() {
        const source = `package i6740checkedbinary
import System

func Count() int32 -> 1

func Use(n int32) int32 -> checked(n + (stackalloc [Count()]int32).Length)

func Main() {
    try {
        Console.WriteLine(Use(int32.MaxValue))
    } catch (OverflowException) {
        Console.WriteLine("overflow")
    }
}`
        Assert.Equal("overflow${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func MutatingCallWithSpilledArgument_UpdatesTheReceiverStorage() {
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
    func MapEntryWithSpilledValue_RunsAfterEarlierEntriesAreInserted() {
        // PR #6740 review: inserting the first key (its GetHashCode) happens
        // before the second entry's allocation count is evaluated.
        const source = `package i6740map
import System

class Key6740 {
    let Id int32
    init(id int32) { Id = id }
    override func GetHashCode() int32 {
        Console.Write("hash${Id};")
        return Id
    }
    override func Equals(other object?) bool -> other is Key6740 k && k.Id == Id
}

func Size(n int32) int32 {
    Console.Write("size${n};")
    return n
}

func Use() int32 {
    let m = map[Key6740, int32]{ Key6740(1): 1, Key6740(2): (stackalloc [Size(2)]int32).Length }
    return m.Count
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("hash1;size2;hash2;2${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func AwaitSpills_KeepCheckedReceiverStorageAndMapOrder() {
        // The shared spiller fixes above also apply to `await`, which had the
        // same three defects: a wrapping `checked` sum, a mutated receiver
        // copy, and map entries evaluated before earlier insertions.
        const source = `package i6740await
import System
import System.Threading.Tasks

struct Counter6740A {
    var N int32
    func Bump(v int32) { N += v }
}

class Holder6740A {
    var C Counter6740A = Counter6740A{}
}

class Key6740A {
    let Id int32
    init(id int32) { Id = id }
    override func GetHashCode() int32 {
        Console.Write("hash${Id};")
        return Id
    }
    override func Equals(other object?) bool -> other is Key6740A k && k.Id == Id
}

async func Get(n int32) Task[int32] {
    await Task.Yield()
    Console.Write("get${n};")
    return n
}

async func Run() Task {
    let m = map[Key6740A, int32]{ Key6740A(1): 1, Key6740A(2): await Get(2) }
    Console.WriteLine(m.Count)
    let n = int32.MaxValue
    try {
        Console.WriteLine(checked(n + await Get(1)))
    } catch (OverflowException) {
        Console.WriteLine("overflow")
    }
    var c = Counter6740A{}
    c.Bump(await Get(2))
    let h = Holder6740A()
    h.C.Bump(await Get(3))
    let items = [1]Counter6740A{}
    items[0].Bump(await Get(4))
    Console.WriteLine("${c.N} ${h.C.N} ${items[0].N}")
}

func Main() { Run().Wait() }`
        let nl = Environment.NewLine
        Assert.Equal(
            "hash1;get2;hash2;2${nl}get1;overflow${nl}get2;get3;get4;2 3 4${nl}",
            CompileAndRun(source, LocallocIlVerifyIgnored)
        )
    }

    @Fact
    func OutArgumentBesideSpilledStackAlloc_IsDefinitelyAssigned() {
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
    func HandlerHoleStackAlloc_RunsInsideTheGuardedAppendOrder() {
        // PR #6740 review: a hole's allocation spills after handler lowering,
        // so `shouldAppend = false` skips it and holes keep their order.
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`using System.Runtime.CompilerServices;
namespace HandlerLibrary6740;
public static class Trace {
    public static string Log = "";
    public static int Size(int n) { Log += "S" + n + ";"; return n; }
}
[InterpolatedStringHandler]
public struct Handler {
    public Handler(int literalLength, int formattedCount, bool enabled, out bool shouldAppend) {
        shouldAppend = enabled;
        Trace.Log += "C" + enabled + ";";
    }
    public void AppendLiteral(string value) { Trace.Log += "L" + value + ";"; }
    public void AppendFormatted<T>(T value) { Trace.Log += "F" + value + ";"; }
}
public static class Api {
    public static void Write(bool enabled, [InterpolatedStringHandlerArgument("enabled")] Handler handler) {
        Trace.Log += "W;";
    }
}`, "HandlerLibrary6740")
        let program = fixture.Compile(`import System
import HandlerLibrary6740

func Use() {
    Api.Write(false, "a${(stackalloc [Trace.Size(1)]int32).Length}")
    Api.Write(true, "a${Trace.Size(5)}b${(stackalloc [Trace.Size(2)]int32).Length}")
}

Use()
Console.Write(Trace.Log)`, "HandlerConsumer6740", executable: true, "/r:" + library)
        Assert.Equal("CFalse;W;CTrue;La;S5;F5;Lb;S2;F2;W;", fixture.Run(program))
        IlVerifier.Verify(
            program,
            []string{library},
            ignoredErrorCodes: LocallocIlVerifyIgnored,
            ignoredErrorScope: "<Program>\\.Use$$"
        )
    }

    shared {
        // Only the inherent `localloc` Unverifiable is tolerated. LocallocStackNotEmpty
        // is deliberately NOT ignored so this gate still catches the original bug.
        private let LocallocIlVerifyIgnored []string = []string{"Unverifiable"}

        // The raw-pointer form also reads and writes through the unmanaged pointer.
        private let PointerIlVerifyIgnored []string = []string{"Unverifiable", "UnmanagedPointer", "StackByRef"}

        private func CompileAndRun(source string, ilVerifyIgnored []string) string {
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
                IlVerifier.Verify(dllPath, ignoredErrorCodes: ilVerifyIgnored, ignoredErrorScope: "<Program>\\.Use$$")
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
                } catch { }
            }
        }
    }
}
