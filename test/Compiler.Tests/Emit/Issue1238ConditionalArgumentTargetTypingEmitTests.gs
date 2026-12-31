// <copyright file="Issue1238ConditionalArgumentTargetTypingEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// Issue #1238: end-to-end CLR emit coverage for target-typed conditional /
/// switch-expression CALL ARGUMENTS. An `if`/`else`, ternary, or
/// switch-expression passed directly as an argument must be target-typed to the
/// corresponding parameter type so a `nil` (or narrower) branch widens to
/// the parameter's nullable type — matching the behavior already present in
/// `return` / typed-`let` positions. The emitted program must run and
/// produce the expected values for both the nil and non-nil branches, and
/// ilverify must accept the assembly.
open class Issue1238ConditionalArgumentTargetTypingEmitTests {
    @Fact
    func EndToEnd_IfExpressionArgument_NilBranch_RunsCorrectly() {
        let source = `package Probe
import System

class C {
    func Describe(data string?) string {
        if data == nil {
            return "none"
        }
        return data!!
    }
    func Run(s string?) string {
        return Describe(if s == nil { nil } else { s!! })
    }
}

func Main() {
    var c = C()
    Console.WriteLine(c.Run(nil))
    Console.WriteLine(c.Run("hi"))
}`
        let output = CompileAndRun(source)
        Assert.Equal("none${Environment.NewLine}hi${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_SwitchExpressionArgument_NilArm_RunsCorrectly() {
        let source = `package Probe
import System

class C {
    func Describe(data string?) string {
        if data == nil {
            return "none"
        }
        return data!!
    }
    func Run(n int32) string {
        return Describe(switch n { case 0: nil default: "val" })
    }
}

func Main() {
    var c = C()
    Console.WriteLine(c.Run(0))
    Console.WriteLine(c.Run(7))
}`
        let output = CompileAndRun(source)
        Assert.Equal("none${Environment.NewLine}val${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_ConstructorArgument_IfExpressionNilBranch_RunsCorrectly() {
        let source = `package Probe
import System

class Holder {
    let value string?
    init(v string?) {
        this.value = v
    }
    func Text() string {
        if this.value == nil {
            return "empty"
        }
        return this.value!!
    }
}

class C {
    func Make(s string?) Holder {
        return Holder(if s == nil { nil } else { s!! })
    }
}

func Main() {
    var c = C()
    Console.WriteLine(c.Make(nil).Text())
    Console.WriteLine(c.Make("ok").Text())
}`
        let output = CompileAndRun(source)
        Assert.Equal("empty${Environment.NewLine}ok${Environment.NewLine}", output)
    }

    /// Issue #6933: an imported constructor gives an argument without a common
    /// branch type the type of its parameter, as an imported method does.
    /// @param statements The statements of the program, in which `c` is `true`.
    /// @param expected The line that the program prints.
    @Theory
    @InlineData(`Console.WriteLine(Tuple[object](c ? "a" : 1).Item1)`, "a")
    @InlineData(`Console.WriteLine(Tuple[object](if c { "a" } else { 1 }).Item1)`, "a")
    @InlineData(`Console.WriteLine(Tuple[object](switch c { case true: "a" default: 1 }).Item1)`, "a")
    @InlineData(`Console.WriteLine(Tuple[object, int32](item2: 2, item1: c ? "a" : 1).Item1)`, "a")
    @InlineData(`Console.WriteLine(System.Tuple[object](c ? "a" : 1).Item1)`, "a")
    @InlineData(`Console.WriteLine(System.Collections.DictionaryEntry(c ? "a" : 1, 2).Key)`, "a")
    @InlineData(`Console.WriteLine(Tuple[object](Tuple[object](c ? "a" : 1)).Item1)`, "(a)")
    @InlineData(`func Make[T](x T, c bool) Tuple[T, object] { return Tuple[T, object](x, c ? "a" : 1) }
Console.WriteLine(Make(5, c).Item2)`, "a")
    @InlineData(`let s string? = nil
Console.WriteLine(Tuple[object](s ?? 1).Item1)`, "1")
    @InlineData(`Console.WriteLine(WeakReference(c ? "a" : 1).Target)`, "a")
    @InlineData(`func Make[T](x T, c bool) Tuple[System.Collections.Generic.IEnumerable[T]] {
    return Tuple[System.Collections.Generic.IEnumerable[T]](c ? []T{x} : System.Collections.Generic.List[T]())
}
for x in Make("a", c).Item1 { Console.WriteLine(x) }`, "a")
    @InlineData(`Console.WriteLine(ReadOnlySpan[object](c ? "a" : 1).Length)`, "1")
    @InlineData(`class A(Value object)
class B(Value object)
Console.WriteLine(StrongBox[object](c ? A(1) : B(2)).Value is A)`, "True")
    // A reference type calls its constructor, as with an ordinary argument, also when each branch converts to the type.
    @InlineData(`open class ListA : System.Collections.Generic.List[object] { }
open class ListB : System.Collections.Generic.List[object] { }
let a ListA? = ListA()
let copy = System.Collections.Generic.List[object](a ?? ListB())
copy.Add(1)
Console.WriteLine(a!!.Count)`, "0")
    @InlineData(`class A(Value object)
class B(Value object)
func operator implicit(a A) StrongBox[object] -> StrongBox[object]("operator")
func operator implicit(b B) StrongBox[object] -> StrongBox[object]("operator")
Console.WriteLine(StrongBox[object](c ? A(1) : B(2)).Value is A)`, "True")
    // The constructor for float32 would lose digits that the constructors for the two integers keep.
    @InlineData(`let i = 123456789
let u = 5UL
Console.WriteLine(Decimal(c ? i : u))`, "123456789")
    @InlineData(`let i = 123456789
let u = 5UL
Console.WriteLine(Decimal(value: c ? i : u))`, "123456789")
    // Its constructors for float32 and for decimal fit equally well.
    @InlineData(`let i = 123456789
let u = 5UL
Console.WriteLine(System.Numerics.BigInteger(c ? i : u))`, "123456789")
    // A value type calls its constructor too, also with a type parameter of the caller.
    @InlineData(`func Make[T](x T, c bool) ValueTuple[System.Collections.Generic.IEnumerable[T]] {
    return ValueTuple[System.Collections.Generic.IEnumerable[T]](c ? []T{x} : System.Collections.Generic.List[T]())
}
for x in Make("a", c).Item1 { Console.WriteLine(x) }`, "a")
    // A call that no constructor accepts is a conversion, also a structural projection.
    @InlineData(`Console.WriteLine(System.Object(c ? "a" : 1))`, "a")
    @InlineData(`class A(Capacity int32, Length int32)
class B(Capacity int32, Length int32)
Console.WriteLine(System.Text.StringBuilder(c ? A(20, 0) : B(30, 0)).Capacity)`, "20")
    func EndToEnd_ImportedConstructorArgument_WithoutCommonType_RunsCorrectly(statements string, expected string) {
        Assert.Equal(expected + Environment.NewLine, CompileAndRun(ImportedConstructorProgram(statements)))
    }

    /// Issue #6933: a waiting argument follows the constructors of a library as an ordinary argument does.
    /// @param statements The statements of the program, which can use `A`, `B` and `ConstructorLibrary`.
    /// @param expected The line that the program prints.
    @Theory
    @InlineData(`Console.WriteLine(Expanded("r", c ? "a" : 1, 2).Text)`, "2")
    @InlineData(`Console.WriteLine(Optional(c ? "a" : 1).Text)`, "a7")
    @InlineData(`Console.WriteLine(ByReference(c ? "a" : 1).Text)`, "a")
    @InlineData(`Console.WriteLine(Output(c ? "a" : 1, "b", out var n).Text + n.ToString())`, "a7")
    @InlineData(`Console.WriteLine(Several(c ? "a" : 1).Text)`, "comparable")
    @InlineData(`class CopyA : Copied { }
class CopyB : Copied { }
let a CopyA? = nil
Console.WriteLine(Copied(a ?? CopyB()).N)`, "100")
    // A constructor goes before a structural projection to the type, also to a value type.
    @InlineData(`Console.WriteLine(Settable(c ? A(1) : B(2)).Value)`, "constructor")
    @InlineData(`Console.WriteLine(Boxed(c ? A(1) : B(2)).Text)`, "constructor")
    // A constructor goes before a conversion operator, also of a value type and for a named argument.
    @InlineData(`func operator implicit(a A) Boxed -> Boxed("operator")
func operator implicit(b B) Boxed -> Boxed("operator")
Console.WriteLine(Boxed(c ? A(1) : B(2)).Value is A)`, "True")
    @InlineData(`func operator implicit(a A) Boxed -> Boxed("operator")
func operator implicit(b B) Boxed -> Boxed("operator")
Console.WriteLine(Boxed(value: c ? A(1) : B(2)).Value is A)`, "True")
    // A constructor that rounds goes after the conversion, unless the argument names its parameter.
    @InlineData(`let i = 3
let u = 5UL
Console.WriteLine(Measure(c ? i : u).Text)`, "integer")
    @InlineData(`let i = 3
let u = 5UL
Console.WriteLine(Measure(ratio: c ? i : u).Text)`, "ratio")
    // A type parameter of the caller is a type like any other: neither branch is a List[T].
    @InlineData(`func Make[T](x T, c bool) string { return Choice[T](c ? "a" : 1).Text }
Console.WriteLine(Make(5, c))`, "object")
    @InlineData(`func Make[T](x T, c bool) string {
    return Choice[T](c ? []T{x} : System.Collections.Generic.List[T]()).Text
}
Console.WriteLine(Make(5, c))`, "items")
    // An imported method prefers a conversion operator to a projection, as with an ordinary argument.
    @InlineData(`func operator implicit(a A) Tagged -> Tagged("operator")
func operator implicit(b B) Tagged -> Tagged("operator")
Console.WriteLine(Methods.Take(c ? A(1) : B(2)))`, "operator")
    func EndToEnd_LibraryArgument_WithoutCommonType_RunsAsOrdinaryArgument(statements string, expected string) {
        let source = ImportedConstructorProgram(`class A(Value object)
class B(Value object)
` + statements, "import ConstructorLibrary\n")
        Assert.Equal(expected + Environment.NewLine, CompileAndRun(source, ConstructorLibrary))
    }

    /// A `default` without a type converts to a library type that no constructor makes from an argument.
    /// @param expression The call.
    /// @param expected The printed text.
    @Theory
    @InlineData("ConstructorLibrary.Color(default)", "Red")
    @InlineData("ConstructorLibrary.Outer.Inner(default)", "First")
    @InlineData("(ConstructorLibrary.Outer(default) == nil)", "True")
    func EndToEnd_LibraryConversionOfBareDefault_RunsCorrectly(expression string, expected string) {
        let source = ImportedConstructorProgram("Console.WriteLine($expression)", "import ConstructorLibrary\n")
        Assert.Equal(expected + "\n", ProgramOutput.Text(CompileAndRun(source, ConstructorLibrary)))
    }

    /// A struct has its primary constructor not in its metadata, so too few arguments stay an error. A conversion to an
    /// obsolete type warns, by both names; the row with `missing` makes the program fail.
    /// @param expression The call, which starts at column 9 of line 6.
    /// @param expected The position and the ID of each diagnostic.
    @Theory
    @InlineData("ConstructorLibrary.Entry(default)", "6,28 GS0267")
    @InlineData("[]object{Old(default), missing}", "6,18 GS0204; 6,32 GS0125")
    @InlineData("[]object{Old(1), missing}", "6,18 GS0204; 6,26 GS0125")
    @InlineData("[]object{ConstructorLibrary.Old(default), missing}", "6,37 GS0204; 6,51 GS0125")
    func LibraryConversionCall_ReportsTheType(expression string, expected string) {
        let source = ImportedConstructorProgram("let x = " + expression, "import ConstructorLibrary\n")
        Assert.Equal(expected, DiagnosticsOf(source, ConstructorLibrary))
    }

    /// Issue #6933: only a constructor that can take the other arguments says what the waiting one has to be.
    /// @param expression The rejected call, which starts at column 9 of line 6.
    /// @param expected The position and the ID of each diagnostic.
    @Theory
    @InlineData(`Rejecting(c ? "a" : 1, "b", out var n)`, "6,29 GS0155")
    @InlineData(`ConstructorLibrary.Pair(c ? "a" : 1, true)`, "6,43 GS0155")
    @InlineData(`ConstructorLibrary.Pair(c ? "a" : 1, "wrong")`, "6,28 GS0267")
    // Overload resolution decides what fits, so an interpolated string fits FormattableString.
    @InlineData(`ConstructorLibrary.Formatted(c ? "a" : 1, "n${c}")`, "6,48 GS0155")
    // A lambda gets its type from the parameter, so it does not rule out a constructor.
    @InlineData(`Made[DayOfWeek](c ? "a" : 1, () -> DayOfWeek.Friday)`, "6,35 GS0155")
    func LibraryConstructor_ThatFitsNoCall_ReportsTheArgumentThatDoesNotFit(expression string, expected string) {
        let source = ImportedConstructorProgram("let x = " + expression, "import ConstructorLibrary\n")
        Assert.Equal(expected, DiagnosticsOf(source, ConstructorLibrary))
    }

    /// Issue #6933: a generic or qualified call that no imported constructor accepts reports what is wrong
    /// with the branches, or else GS0267. It ended in the internal error GS9998, or in GS0157 for a
    /// qualified name.
    /// @param expression The rejected call, which starts at column 9 of line 5.
    /// @param expected The position and the ID of each diagnostic.
    @Theory
    @InlineData(`Tuple[string](c ? "a" : 1)`, "5,33 GS0155")
    @InlineData(`Tuple[object, int32](c ? "a" : 1, "x")`, "5,9 GS0267")
    @InlineData(`Tuple[object](c ? "a" : 1, 2)`, "5,9 GS0267")
    @InlineData(`System.ArgumentException(c ? "a" : 1, "p")`, "5,44 GS0155")
    @InlineData(`Tuple[object](nope: c ? "a" : 1)`, "5,23 GS0246")
    @InlineData(`System.Threading.Mutex(c ? true : "x", "n", out var created)`, "5,43 GS0155")
    @InlineData(`System.Text.StringBuilder(c ? "a" : 5)`, "5,35 GS0263")
    @InlineData(`Tuple[string](c ? 2 : System.DateTime.Now)`, "5,27 GS0155; 5,31 GS0155")
    @InlineData(`Tuple[string, string](c ? "a" : 1, default(string?))`, "5,41 GS0155")
    // No constructor takes two arguments, so nothing says that the span has to be an object.
    @InlineData(`Tuple[object](c ? "a".AsSpan() : 1, "x")`, "5,9 GS0267")
    @InlineData(`Tuple[object](c ? (c ? "a".AsSpan() : 1) : "b", "x")`, "5,9 GS0267")
    // An error inside a branch is reported, also when another argument makes the call fail.
    @InlineData(`Tuple[object, int32](if c { let y int32 = "s"
"a" } else { 1 }, "x")`, "5,51 GS0155")
    @InlineData(`Tuple[object](if c { let y int32 = "s"
"a" } else { 1 }, "x")`, "5,44 GS0155")
    // An error in the guard of a switch is reported once, although the argument is bound twice.
    @InlineData(`Tuple[object](switch c { case true when missing: "a" default: 1 })`, "5,49 GS0125")
    @InlineData(`Tuple.Create[object](switch c { case true when missing: "a" default: 1 })`, "5,56 GS0125")
    // An error inside an argument stays the only one.
    @InlineData(`Tuple[object](c ? missing : 1)`, "5,27 GS0125")
    @InlineData(`Tuple[object, int32](c ? "a" : 1, missing)`, "5,43 GS0125")
    func ImportedConstructorArgument_ThatFitsNoConstructor_HasOrdinaryErrors(expression string, expected string) {
        Assert.Equal(expected, DiagnosticsOf(ImportedConstructorProgram("let x = " + expression)))
    }

    /// A `default` without a type takes it from the parameter. When no imported constructor accepts the call, the
    /// other argument is reported as it is beside an ordinary value. The call ended in the internal error GS9998.
    /// @param expression The rejected call, which starts at column 9 of line 5.
    /// @param expected The position and the ID of each diagnostic.
    @Theory
    @InlineData(`Tuple[string, string?](1, default)`, "5,9 GS0267")
    @InlineData(`Tuple[string, string?](item2: default, item1: 1)`, "5,9 GS0267")
    @InlineData(`System.Tuple[string, string?](1, default)`, "5,16 GS0267")
    @InlineData(`Tuple[string, string](default)`, "5,9 GS0267")
    @InlineData(`Tuple[string, string?](1, (default))`, "5,9 GS0267")
    @InlineData(`Tuple[string, string?](item1: 1, nope: default)`, "5,42 GS0246")
    @InlineData(`Tuple[string, string](c ? "a" : 1, default)`, "5,41 GS0155")
    @InlineData(`System.Threading.Mutex("a", default, out var created)`, "5,32 GS0154")
    // An error inside an argument stays the only one, also in the type of a `default`.
    @InlineData(`Tuple[string, string?](missing, default)`, "5,32 GS0125")
    @InlineData(`Tuple[string, string?](1, default(Missing))`, "5,43 GS0113")
    func ImportedConstructorArgument_BesideBareDefault_HasOrdinaryErrors(expression string, expected string) {
        Assert.Equal(expected, DiagnosticsOf(ImportedConstructorProgram("let x = " + expression)))
    }

    shared {
        /// The library of the tests that need constructors which the framework does not have.
        private const ConstructorLibrary string = `package ConstructorLibrary
import System
public enum Color { Red, Green }
public class Outer { public enum Inner { First, Second } }
public struct Entry(Count int32, Size int32)
@Obsolete("use Color")
public enum Old { Red, Green }
public class Expanded {
    public let Text string
    public init(first string, rest ...object) { Text = rest.Length.ToString() }
}
public class Optional {
    public let Text string
    public init(value object, number int32 = 7) { Text = value.ToString() + number.ToString() }
}
public class ByReference {
    public let Text string
    public init(in value object) { Text = value.ToString() ?? "" }
}
public class Output {
    public let Text string
    public init(value object, second string, out number int32) {
        number = 7
        Text = value.ToString() ?? ""
    }
}
public class Rejecting {
    public init(value string, second string, out number int32) { number = 7 }
    public init(value bool, second string, third string) { }
}
public class Several {
    public let Text string
    public init(value object) { Text = "object" }
    public init(value IComparable) { Text = "comparable" }
}
public open class Copied {
    public var N int32 = 0
    public init() { }
    public init(other Copied) { N = other.N + 100 }
}
public class Settable {
    public var Value object = "none"
    public init() { }
    public init(value object) { Value = "constructor" }
}
public struct Boxed {
    public var Value object
    public let Text string
    public init(value object) {
        Value = value
        Text = "constructor"
    }
}
public struct Measure {
    public let Text string
    public init(count int32) { Text = "integer" }
    public init(ratio float64) { Text = "ratio" }
}
public func operator implicit(value int32) Measure -> Measure(count: value)
public func operator implicit(value uint64) Measure -> Measure(count: 0)
public class Choice[T] {
    public let Text string
    public init(value System.Collections.Generic.List[T]?) { Text = "list" }
    public init(value System.Collections.Generic.IEnumerable[T]) { Text = "items" }
    public init(value object) { Text = "object" }
}
public class Formatted {
    public init(value string, text FormattableString) { }
}
public class Made[T] {
    public init(text string, value Func[T]) { }
    public init(flag bool) { }
}
public class Pair {
    public init(value object, number int32) { }
    public init(value string, flag bool) { }
}
public data class Projected(Value object)
public class Tagged(Tag string) { }
public class Methods {
    shared {
        public func Take(value Projected) string -> "projection"
        public func Take(value Tagged) string -> value.Tag
    }
}
`

        /// The position and the ID of each diagnostic of a program that does not compile.
        private func DiagnosticsOf(source string, library string = "") string {
            let tempDir = Directory.CreateTempSubdirectory("gs_cond1238_err_").FullName
            try {
                let (exit, output) = Compile(tempDir, source, library)
                Assert.NotEqual(0, exit)
                let diagnostics = Regex
                    .Matches(output, `\((\d+,\d+)[^)]*\): \w+ (GS\d{4})`)
                    .Select((match Match) -> match.Groups[1].Value + " " + match.Groups[2].Value)
                return string.Join("; ", diagnostics)
            } finally {
                Directory.Delete(tempDir, recursive: true)
            }
        }

        private func ImportedConstructorProgram(statements string, imports string = "") string -> "package Probe\n" +
            imports +
            `import System
import System.Runtime.CompilerServices
let c = true
` +
            statements

        /// Compiles the source to `test.dll` in the folder, and returns the exit code and all output of gsc.
        /// @param library The source of a library that the program refers to, or "" for none.
        private func Compile(tempDir string, source string, library string = "")(Exit int32, Output string) {
            if library == "" {
                return CompileFile(tempDir, "test", source, "/target:exe")
            }
            let (exit, output) = CompileFile(tempDir, "ConstructorLibrary", library, "/target:library")
            Assert.True(exit == 0, "gsc failed for the library:\n" + output)
            return CompileFile(
                tempDir,
                "test",
                source,
                "/target:exe",
                "/r:" + Path.Combine(tempDir, "ConstructorLibrary.dll")
            )
        }

        private func CompileFile(tempDir string, name string, source string, options ...string)(
            Exit int32,
            Output string
        ) {
            let srcPath = Path.Combine(tempDir, name + ".gs")
            File.WriteAllText(srcPath, source)
            let args = []string{"/out:" + Path.Combine(tempDir, name + ".dll"), "/targetframework:net10.0", srcPath}
                .Concat(options)
                .ToArray()
            using let writer = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(writer)
            Console.SetError(writer)
            try {
                return (Program.Main(args), writer.ToString())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
        }

        private func CompileAndRun(source string, library string = "") string {
            let tempDir = Directory.CreateTempSubdirectory("gs_cond1238_exe_").FullName
            try {
                let dllPath = Path.Combine(tempDir, "test.dll")
                let (compileExit, compileOutput) = Compile(tempDir, source, library)
                Assert.True(compileExit == 0, "gsc failed:\n" + compileOutput)
                IlVerifier.Verify(dllPath, additionalReferences: Directory.GetFiles(tempDir, "ConstructorLibrary.dll"))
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
