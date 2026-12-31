// <copyright file="Issue941NullCoalescingOperatorEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issue #941: the binary null-coalescing operator `a ?? b` (replacing the
/// removed `?:` spelling). Evaluates `a`; if non-nil yields `a`,
/// otherwise evaluates and yields `b`. The right operand is evaluated
/// lazily, `??` is right-associative and binds lower than `||`, and the
/// removed `?:` spelling is now a parse error (GS0005).
///
/// Each test compiles via `gsc`, IL-verifies the produced PE, then executes
/// it under `dotnet exec` and asserts on captured stdout.
open class Issue941NullCoalescingOperatorEmitTests {
    @Fact
    func ReferenceTypeFallback_LeftNil_ReturnsRight() {
        let source = `package P

import System

func OrDefault(value string?, fallback string) string {
    return value ?? fallback
}

Console.WriteLine(OrDefault(nil, "fallback"))
Console.WriteLine(OrDefault("present", "fallback"))`
        let output = CompileAndRun(source)
        Assert.Equal("fallback${Environment.NewLine}present${Environment.NewLine}", output)
    }

    @Fact
    func NullableValueTypeFallback_LeftNil_ReturnsRightUnderlying() {
        let source = `package P

import System

let absent int32? = nil
let present int32? = 7
Console.WriteLine((absent ?? -1).ToString())
Console.WriteLine((present ?? -1).ToString())`
        let output = CompileAndRun(source)
        Assert.Equal("-1${Environment.NewLine}7${Environment.NewLine}", output)
    }

    @Fact
    func Chained_RightAssociative_FallsThroughToFirstNonNil() {
        let source = `package P

import System

let a string? = nil
let b string? = nil
let c string? = "third"
Console.WriteLine(a ?? b ?? c ?? "last")

let x string? = nil
let y string? = "second"
Console.WriteLine(x ?? y ?? "last")`
        let output = CompileAndRun(source)
        Assert.Equal("third${Environment.NewLine}second${Environment.NewLine}", output)
    }

    @Fact
    func ShortCircuit_RightSideNotEvaluated_WhenLeftNonNil() {
        // The right operand has an observable side effect (prints SIDE). When
        // the left operand is non-nil, the right operand must NOT be evaluated,
        // so SIDE must not appear in stdout.
        let source = `package P

import System

func Side() string {
    Console.WriteLine("SIDE")
    return "from-side"
}

let present string? = "present"
Console.WriteLine(present ?? Side())

let absent string? = nil
Console.WriteLine(absent ?? Side())`
        let output = CompileAndRun(source)
        // present branch: prints "present" and never calls Side().
        // absent branch: calls Side() (prints "SIDE") then yields "from-side".
        Assert.Equal("present${Environment.NewLine}SIDE${Environment.NewLine}from-side${Environment.NewLine}", output)
    }

    @Fact
    func CompoundAssignment_StillWorks() {
        // Regression guard: `??=` (ADR-0072) continues to work unchanged
        // alongside the new `??` read operator.
        let source = `package P

import System

var x string? = nil
x ??= "defaulted"
Console.WriteLine(x ?? "n/a")

var y string? = "kept"
y ??= "ignored"
Console.WriteLine(y ?? "n/a")`
        let output = CompileAndRun(source)
        Assert.Equal("defaulted${Environment.NewLine}kept${Environment.NewLine}", output)
    }

    @Theory
    @InlineData("HashSet[int32]", "List[int32]")
    @InlineData("List[int32]", "HashSet[int32]")
    func UnrelatedCollections_DoNotJoin(left string, right string) {
        let source = `package P
import System.Collections.Generic

func Join(x ` + left + `?, y ` + right + `) ` + right + ` ->
    x ?? y

let _ = Join(nil, ` + right + `())`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(5,7,5,9): error GS0129:", error)
    }

    @Theory
    @InlineData("int32", "x", "5")
    @InlineData("Token", "x", "Token{Value: 5}")
    @InlineData("int32", "nil", "5")
    func InvalidValueOperand_ReportsOperatorError(type string, left string, fallback string) {
        let source = `package P
struct Token { var Value int32 }
func Read(x ` + type + `) ` + type + ` ->
    ` + left + ` ?? ` + fallback + `
`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
        let start = 6 + left.Length
        Assert.Contains(".gs(4,$start,4,${start + 2}): error GS0129:", error)
    }

    @Fact
    func FlowNarrowedNullableValue_StillCoalesces() {
        const source = `package P
import System
func Read(x int32?) int32 {
    if x == nil { return 7 }
    return x ?? throw Exception("unexpected fallback")
}
Console.WriteLine(Read(3))
Console.WriteLine(Read(nil))`
        let output = CompileAndRun(source)
        Assert.Equal("3\n7\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func NilLiteral_CoalescesWithNullableValue() {
        const source = `package P
import System
func Read(x int32?) int32? -> nil ?? x
Console.WriteLine(Read(3))
Console.WriteLine(Read(nil) == nil)`
        let output = CompileAndRun(source)
        Assert.Equal("3\nTrue\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func VariantDelegates_CoalesceAndInvoke() {
        const source = `package P
import System
func Invoke(a Func[object, string]?, b Func[string, string]) string -> (a ?? b)("value")
let left Func[object, string] = (x object) -> "left"
let right Func[string, string] = (x string) -> "right"
Console.WriteLine(Invoke(left, right))
Console.WriteLine(Invoke(nil, right))`
        let output = CompileAndRun(source)
        Assert.Equal("left\nright\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Theory
    @InlineData("let r object = l ?? g\nConsole.WriteLine(r is Func[int32])", "True")
    @InlineData("let r Delegate = l ?? g\nConsole.WriteLine(r is Func[int32])", "True")
    @InlineData("Print(l ?? g)", "True")
    @InlineData("Print(cast[object](l ?? g))", "True")
    @InlineData("Console.WriteLine(l ?? g)", "System.Func`1[System.Int32]")
    @InlineData("Console.WriteLine((l ?? g) is Func[int32])", nil)
    func IncompatibleFunctionValues_UseAnApplicableTarget(statement string, expected string?) {
        let source = `package P
import System
func Print(value object) -> Console.WriteLine(value is Func[int32])
let l (() -> int32)? = () -> 1
let g () -> object = () -> cast[object]("text")
` + statement
        if expected != nil {
            Assert.Equal("$expected${Environment.NewLine}", CompileAndRun(source))
        } else {
            let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
            Assert.NotEqual(0, exitCode)
            let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
            Assert.Contains(".gs(6,22,6,24): error GS0129:", error)
        }
    }

    @Fact
    func CallableJoin_DoesNotReconstructAnExistingDelegate() {
        const source = `package P
import System
delegate Named() object;
let l (() -> string)? = () -> "left"
let g Named = () -> "right"
let r object = l ?? g
Console.WriteLine(r is Func[string])`
        Assert.Equal("True${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func CallableJoin_StillConvertsTheFallbackToTheLeftDelegateType() {
        const source = `package P
import System
delegate Named() object;
let l Named? = nil
let g () -> string = () -> "right"
let r = l ?? g
Console.WriteLine(r is Named)
Console.WriteLine(r())`
        Assert.Equal("True\nright\n".ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
    }

    @Fact
    func CallableJoin_StillConvertsAFreshLambda() {
        const source = `package P
import System
let l (() -> int64)? = nil
let r = l ?? (() -> 1)
Console.WriteLine(r())`
        Assert.Equal("1${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func NullableValueTarget_DoesNotMakeNilCoalesceWithABareValue() {
        const source = `package P
let r int64? = nil ?? 5`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(2,20,2,22): error GS0129:", error)
    }

    @Fact
    func NonNullableTupleOnLeftWithOwnType_ReportsOperatorError() {
        const source = `package P
open class Item {}
let t = (Item(), 1)
let _ = t ?? t`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(4,11,4,13): error GS0129:", error)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NilCoalescesWithOwnTypeTupleWithoutAnInvalidStackJoin(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let output = fixture.Compile(`import System
class C { }
class Counter { shared { var Calls int32 = 0 } }
func Make() (C, int32) {
    Counter.Calls++
    return (C(), 7)
}
let tuple = Make()
let result = nil ?? tuple
Console.WriteLine(result.Item2)
let next = nil ?? Make()
Console.WriteLine(next.Item2)
Console.WriteLine(Counter.Calls)
`, "NilCoalesceOwnTuple", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(output)
        Assert.Equal("7\n7\n2\n".ReplaceLineEndings(Environment.NewLine), fixture.Run(output))
    }

    @Fact
    func IncompatibleInferredLambdaReturns_ReportOneError() {
        const source = `package P
func Check() bool -> true
let _ = () -> {
    if Check() { return 1 }
    return "text"
}`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        let error = Assert.Single(diagnostics.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(3,12,3,14): error GS0155:", error)
    }

    @Fact
    func PresentOperand_InvokesImplicitConversionOnce() {
        const source = `package P
import System

struct Token {
    var value int32
}

func operator implicit (x Token) int32 {
    Console.WriteLine("convert")
    return x.value
}

func Read(present bool) Token? {
    Console.WriteLine("read")
    if present {
        return Token{value: 7}
    }
    return nil
}

func Fallback() int32 {
    Console.WriteLine("fallback")
    return 42
}

Console.WriteLine(Read(true) ?? Fallback())
Console.WriteLine(Read(false) ?? Fallback())`
        let output = CompileAndRun(source)
        Assert.Equal("read\nconvert\n7\nread\nfallback\n42\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func PresentOperand_ConvertsTheWholeTuple() {
        const source = `package P
import System

func Join(left (int32, int32)?, right (int64, int32)) (int64, int32) -> left ?? right

Console.WriteLine(Join((3, 4), (5000000000, 6)))
Console.WriteLine(Join(nil, (5000000000, 6)))`
        let output = CompileAndRun(source)
        Assert.Equal("(3, 4)\n(5000000000, 6)\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func PresentOperand_PopulatesTheProjectedObject() {
        const source = `package P
import System

class Src { prop Name string { get -> "retained" } }
class Dst { var Name string = "default" }
func Read(a Src?, b Dst) Dst -> a ?? b
Console.WriteLine(Read(Src(), Dst()).Name)
Console.WriteLine(Read(nil, Dst()).Name)`
        let output = CompileAndRun(source)
        Assert.Equal("retained\ndefault\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func RemovedElvisSpelling_IsParseError() {
        // Issue #941: the former `?:` null-coalescing spelling was removed.
        // `a ?: b` no longer parses — the lexer yields `?` then `:`, and the
        // parser reports GS0005.
        let source = `package P

import System

let x string? = nil
Console.WriteLine(x ?: "fallback")`
        let (exitCode, _, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exitCode)
        Assert.Contains("GS0005", diagnostics)
    }

    shared {
        private func CompileAndRun(source string) string {
            let (exitCode, stdout, stderr) = CompileAndRunRaw(source)
            Assert.True(exitCode == 0, (`exited ` + "$exitCode" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
            return stdout
        }

        private func CompileExpectingFailure(source string)(ExitCode int32, Stdout string, Diagnostics string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue941_err_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", "/nowarn:GS9100"}
                for bcl in HostRuntime.SystemAssemblies() {
                    args.Add("/r:" + bcl)
                }
                args.Add(srcPath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                return (compileExit, compileOut.ToString(), compileOut.ToString() + compileErr.ToString())
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func CompileAndRunRaw(source string)(ExitCode int32, Stdout string, Stderr string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue941_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", "/nowarn:GS9100"}
                for bcl in HostRuntime.SystemAssemblies() {
                    args.Add("/r:" + bcl)
                }
                args.Add(srcPath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
                IlVerifier.Verify(outPath)
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(Path.ChangeExtension(outPath, ".runtimeconfig.json"))
                psi.ArgumentList.Add(outPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                return (
                    proc.ExitCode,
                    stdout.ReplaceLineEndings(Environment.NewLine),
                    stderr.ReplaceLineEndings(Environment.NewLine)
                )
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
