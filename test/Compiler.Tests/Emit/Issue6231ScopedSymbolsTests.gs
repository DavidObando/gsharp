package GSharp.Compiler.Tests.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Text
import Xunit

class Issue6231ScopedSymbolsTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func Driver_ConditionalFunctionPointerCaptures_ReportTheActiveSourceSpan(enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Diagnostics\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `class Sink { @Conditional("A") unsafe func Log(pointer *func(int32) int32) {} }
unsafe func Run(sink Sink) {
    var outer = 41
    let first = func(n int32) int32 { return n == 0 ? outer : second(n - 1) }
    let second = func(n int32) int32 { return first(n) }
    sink.Log(&first)
}`
        let (code, output) = fixture.TryCompile(source, "ConditionalFunctionPointer6231", false)
        Assert.NotEqual(0, code)
        let error = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains("error GS0405:", error)
        let before = source.Substring(0, source.IndexOf("&first", StringComparison.Ordinal)).Split('\n')
        let line = before.Length
        let column = before.Last().Length + 1
        Assert.Contains("(${line},${column},${line},${column + 1})", error)
    }

    @Theory
    @InlineData("argument", false)
    @InlineData("argument", true)
    @InlineData("nullable", false)
    @InlineData("nullable", true)
    @InlineData("slice", false)
    @InlineData("slice", true)
    func Driver_ConditionalNoncapturingPointers_PreserveEffectsAndLayouts(shape string, enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System\nimport System.Diagnostics\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `class Sink {
    @Conditional("A") unsafe func Log(pointer *func(int32) int32) {
        Console.Write("l")
        if pointer != nil { Console.Write(pointer != nil) }
    }
}
unsafe func Make(pointer *func(int32) int32) Sink? {
    Console.Write("r")
    Console.Write(pointer != nil)
    return Sink()
}
unsafe func Build(pointer *func(int32) int32) slice[int32] {
    Console.Write("r")
    Console.Write(pointer != nil)
    return slice[int32]{1}
}
@Conditional("A") func (self slice[int32]) LogSlice() { Console.Write("l") }
class Consumer { shared {
    unsafe func Run() {
        let first = func(n int32) int32 { return n == 0 ? 40 : second(n - 1) }
        let second = func(n int32) int32 { return first(n) }
        let pointer = &first
        var sink = Sink()
        // CALL
        Console.Write("z")
    }
} }
Consumer.Run()`
        let baseline = fixture.Compile(
            source.Replace("// CALL", "", StringComparison.Ordinal),
            "NoncapturingPointer6231",
            true
        )
        IlVerifier.Verify(baseline)
        let expected = CaptureLayout(baseline)
        Assert.Equal(Encoding.UTF8.GetBytes("z"), fixture.RunBytes(baseline))
        let call = if shape == "argument" {
            "sink.Log(&first)"
        } else if shape == "nullable" {
            "Make(&first)?.Log(nil)"
        } else {
            "Build(&first).LogSlice()"
        }
        let program = fixture.Compile(
            source.Replace("// CALL", call, StringComparison.Ordinal),
            "NoncapturingPointer6231",
            true
        )
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                if enabled {
                    if shape == "argument" {
                        "lTruez"
                    } else {
                        "rTruelz"
                    }
                } else {
                    "z"
                }
            ),
            fixture.RunBytes(program)
        )
        if !enabled {
            let actual = CaptureLayout(program)
            Assert.Equal(expected.Types, actual.Types)
            Assert.Equal(expected.Locals, actual.Locals)
        }
    }

    @Theory
    @InlineData(`Omit(other.Read())`, "Read", false)
    @InlineData(`Omit(other.Read())`, "Read", true)
    @InlineData(`other.Next().Keep(1)`, "Next", false)
    @InlineData(`other.Next().Keep(1)`, "Next", true)
    @InlineData(`other.Next()?.Keep(1)`, "Next", false)
    @InlineData(`other.Next()?.Keep(1)`, "Next", true)
    @InlineData(`other.Read().KeepExtension(1)`, "Read", false)
    @InlineData(`other.Read().KeepExtension(1)`, "Read", true)
    @InlineData(`(1).KeepExtension(other.Read())`, "Read", false)
    @InlineData(`(1).KeepExtension(other.Read())`, "Read", true)
    @InlineData(`Calls.Keep[int32](other.Read())`, "Read", false)
    @InlineData(`Calls.Keep[int32](other.Read())`, "Read", true)
    @InlineData(`GenericCalls[int32].Keep(other.Read())`, "Read", false)
    @InlineData(`GenericCalls[int32].Keep(other.Read())`, "Read", true)
    @InlineData(`Calls.KeepPlain(other.Read())`, "Read", false)
    @InlineData(`Calls.KeepPlain(other.Read())`, "Read", true)
    @InlineData(`KeepFree(other.Read())`, "Read", false)
    @InlineData(`KeepFree(other.Read())`, "Read", true)
    func Driver_ImportedOmittedCallOperands_ValidateNestedProtectedReceivers(call string, member string, enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileProtectedParent(fixture)
        let frozen = File.ReadAllBytes(library)
        let source = "import System.Diagnostics\nimport Protected6231\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `@Conditional("A") func (self int32) KeepExtension(value int32) {}
@Conditional("A") func KeepFree(value int32) {}
class Calls { shared {
    @Conditional("A") func Keep[T](value T) {}
    @Conditional("A") func KeepPlain(value int32) {}
} }
class GenericCalls[T] { shared { @Conditional("A") func Keep(value T) {} } }
class Child : Parent {
    @Conditional("A") func Omit(value int32) {}
    func Bad(other Parent) { ` +
            call +
            ` }
}`
        let (code, output) = fixture.TryCompile(source, "NestedProtected6231", false, "/r:" + library)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0379", output)
        let prefix = source.Substring(0, source.LastIndexOf(member + "(", StringComparison.Ordinal)).Split('\n')
        let line = prefix.Length
        let column = prefix.Last().Length + 1
        Assert.Contains("(${line},${column},${line},${column + member.Length})", output)
        Assert.Equal(frozen, File.ReadAllBytes(library))
    }

    @Theory
    @InlineData(`Omit(other.Read())`, "Read", false)
    @InlineData(`Omit(other.Read())`, "Read", true)
    @InlineData(`other.Next().Keep(1)`, "Next", false)
    @InlineData(`other.Next().Keep(1)`, "Next", true)
    @InlineData(`other.Next()?.Keep(1)`, "Next", false)
    @InlineData(`other.Next()?.Keep(1)`, "Next", true)
    @InlineData(`other.Read().KeepExtension(1)`, "Read", false)
    @InlineData(`other.Read().KeepExtension(1)`, "Read", true)
    @InlineData(`(1).KeepExtension(other.Read())`, "Read", false)
    @InlineData(`(1).KeepExtension(other.Read())`, "Read", true)
    @InlineData(`Calls.Keep<int>(other.Read())`, "Read", false)
    @InlineData(`Calls.Keep<int>(other.Read())`, "Read", true)
    @InlineData(`GenericCalls<int>.Keep(other.Read())`, "Read", false)
    @InlineData(`GenericCalls<int>.Keep(other.Read())`, "Read", true)
    @InlineData(`Calls.KeepPlain(other.Read())`, "Read", false)
    @InlineData(`Calls.KeepPlain(other.Read())`, "Read", true)
    @InlineData(`KeepFree(other.Read())`, "Read", false)
    @InlineData(`KeepFree(other.Read())`, "Read", true)
    func NativeCSharp_OmittedCallOperands_StillRequireAccessibleProtectedReceivers(
        call string,
        member string,
        enabled bool
    ) {
        let source = `using System.Diagnostics;
public class Parent {
    protected int Read() => 1;
    protected Parent Next() => this;
    [Conditional("A")] public void Keep(int value) {}
}
public class Child : Parent {
    [Conditional("A")] void Omit(int value) {}
    [Conditional("A")] static void KeepFree(int value) {}
    void Bad(Parent other) { ` + call + `; }
}
public static class Extensions {
    [Conditional("A")] public static void KeepExtension(this int self, int value) {}
}
public static class Calls {
    [Conditional("A")] public static void Keep<T>(T value) {}
    [Conditional("A")] public static void KeepPlain(int value) {}
}
public class GenericCalls<T> {
    [Conditional("A")] public static void Keep(T value) {}
}`
        let parseOptions = Microsoft
            .CodeAnalysis
            .CSharp
            .CSharpParseOptions
            .Default
            .WithPreprocessorSymbols(
                if enabled {
                    []string{"A"}
                } else {
                    []string{}
                }
            )
        let tree = Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree.ParseText(source, parseOptions)
        let references = cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!)
            .Split(Path.PathSeparator)
            .Select((path string) -> Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(path))
            .ToArray()
        let compilation = Microsoft
            .CodeAnalysis
            .CSharp
            .CSharpCompilation
            .Create(
                "ProtectedBaseline6231",
                []Microsoft.CodeAnalysis.SyntaxTree{tree},
                references,
                Microsoft
                    .CodeAnalysis
                    .CSharp
                    .CSharpCompilationOptions(Microsoft.CodeAnalysis.OutputKind.DynamicallyLinkedLibrary)
            )
        let diagnostic = Assert.Single(
            compilation
                .GetDiagnostics()
                .Where(
                    (d Microsoft.CodeAnalysis.Diagnostic) -> d.Severity == Microsoft
                        .CodeAnalysis
                        .DiagnosticSeverity
                        .Error
                )
        )
        Assert.Equal("CS1540", diagnostic.Id)
        Assert.Equal(source.LastIndexOf(member + "(", StringComparison.Ordinal), diagnostic.Location.SourceSpan.Start)
        Assert.Equal(member.Length, diagnostic.Location.SourceSpan.Length)
    }

    @Theory
    @InlineData("plain", false)
    @InlineData("plain", true)
    @InlineData("nullable", false)
    @InlineData("nullable", true)
    @InlineData("slice", false)
    @InlineData("slice", true)
    @InlineData("nullable-slice", false)
    @InlineData("nullable-slice", true)
    func Driver_RetainedSourceOperands_StillElideEffectsAndCaptures(shape string, enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System\nimport System.Diagnostics\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `@Conditional("A") func (self int32) KeepCapture(action () -> void) { action() }
@Conditional("A") func (self slice[int32]) KeepSlice(action () -> void) { action() }
class C { @Conditional("A") func Keep(action () -> void) { action() } }
class Calls { shared {
    @Conditional("A") func Keep[T](value T, action () -> void) { action() }
} }
func Receiver() int32 { Console.Write("r") return 1 }
func Argument() int32 { Console.Write("a") return 1 }
func NullableReceiver() C? { Console.Write("r") return C() }
func SliceReceiver() slice[int32] { Console.Write("r") return slice[int32]{1} }
func NullableSliceReceiver() slice[int32]? { Console.Write("r") return slice[int32]{1} }
class Consumer { shared {
    func Run() {
        var value = 7
        // CALLS
        Console.Write(value)
    }
} }
Consumer.Run()`
        let baseline = fixture.Compile(
            source.Replace("// CALLS", "", StringComparison.Ordinal),
            "CaptureRetention6231",
            true
        )
        let expected = CaptureLayout(baseline)
        IlVerifier.Verify(baseline)
        Assert.Equal(Encoding.UTF8.GetBytes("7"), fixture.RunBytes(baseline))
        let calls = if shape == "plain" {
            `Receiver().KeepCapture(func () { value++ })
        Calls.Keep[int32](Argument(), func () { value++ })`
        } else if shape == "nullable" {
            `NullableReceiver()?.Keep(func () { Console.Write("a") value++ })`
        } else if shape == "slice" {
            `SliceReceiver().KeepSlice(func () { Console.Write("a") value++ })`
        } else {
            `NullableSliceReceiver()?.KeepSlice(func () { Console.Write("a") value++ })`
        }
        let program = fixture.Compile(
            source.Replace("// CALLS", calls, StringComparison.Ordinal),
            "CaptureRetention6231",
            true
        )
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                if enabled {
                    if shape == "plain" {
                        "ra9"
                    } else {
                        "ra8"
                    }
                } else {
                    "7"
                }
            ),
            fixture.RunBytes(program)
        )
        let actual = CaptureLayout(program)
        if enabled {
            Assert.True(!actual.Types.SequenceEqual(expected.Types) || !actual.Locals.SequenceEqual(expected.Locals))
        } else {
            Assert.Equal(expected.Types, actual.Types)
            Assert.Equal(expected.Locals, actual.Locals)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Driver_ConditionalNativeReceivers_PreserveMutableStorage(enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System\nimport System.Diagnostics\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `struct Cell {
    var Value int32
    @Conditional("A") func Increment() { this.Value++ }
}
@Conditional("A") func (self slice[int32]) Increment() { self[0]++ }
var cells = slice[Cell]{Cell{Value: 7}}
cells[0].Increment()
let data = slice[int32]{3}
data.Increment()
Console.Write(cells[0].Value)
Console.Write(data[0])`
        let program = fixture.Compile(source, "ConditionalNativeStorage6231", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                if enabled {
                    "84"
                } else {
                    "73"
                }
            ),
            fixture.RunBytes(program)
        )
    }

    private func CaptureLayout(program string)(Types[]string, Locals[]string) {
        let assembly = Assembly.Load(File.ReadAllBytes(program))
        let types = assembly
            .GetTypes()
            .Select((type Type) -> type.FullName ?? "")
            .OrderBy((name string) -> name, StringComparer.Ordinal)
            .ToArray()
        let locals = assembly
            .GetTypes()
            .Single((type Type) -> type.Name == "Consumer")
            .GetMethod("Run", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)!!.GetMethodBody()!!
            .LocalVariables
            .Select((local LocalVariableInfo) -> local.LocalType.FullName ?? "")
            .ToArray()
        return (types, locals)
    }

    @Fact
    func Driver_ProtocolShape_IgnoresInactivePropertiesEventsAndStaticFields() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
protocol P {
    @If(false) prop Value Missing { get; }
    @If(false) event Changed Missing
    shared {
        @If(false) public var Saved Missing
        @If(false) func Forbidden(value Missing);
        @If(false) prop Other Missing { get; }
    }
    func Read() int32;
}
interface State { shared {
    @Obsolete("field") public var Count int32
    @Obsolete("constant") public const Limit int32 = 3
} }
struct Payload { public func Read() int32 -> 7 }
func Observe(value P) int32 -> value.Read()
Console.Write(Observe(Payload{}))
Console.Write(typeof(State).GetField("Count")!!.IsDefined(typeof(ObsoleteAttribute), false))
Console.Write(typeof(State).GetField("Limit")!!.IsDefined(typeof(ObsoleteAttribute), false))
`, "ProtocolShape6231", true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("7TrueTrue"), fixture.RunBytes(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Driver_ImportedConditionalProtectedCalls_ValidateReceiverAndMemberSpan(enabled bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = CompileProtectedParent(fixture)
        let source = "import Protected6231\n" +
            (
                if enabled {
                    "@file:DefineSymbol(\"A\")\n"
                } else {
                    ""
                }
            ) +
            `class Child : Parent {
    func Bad(other Parent) { other.Ping(1) }
}`
        let (code, output) = fixture.TryCompile(source, "ProtectedReceiver6231", false, "/r:" + library)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0379", output)
        let prefix = source.Substring(0, source.IndexOf("Ping(1)", StringComparison.Ordinal)).Split('\n')
        let line = prefix.Length
        let column = prefix.Last().Length + 1
        Assert.Contains("(${line},${column},${line},${column + 4})", output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Driver_ConditionalProtectedCalls_PreserveElisionOfReceiverAndArguments(imported bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = if imported {
            CompileProtectedParent(fixture)
        } else {
            nil
        }
        let frozen = if library != nil {
            File.ReadAllBytes(library)
        } else {
            nil
        }
        let source = "import System\n" +
            (
                if imported {
                    "import Protected6231\n"
                } else {
                    `import System.Diagnostics
open class Parent {
    @Conditional("A") protected func Ping(value int32) { Console.Write("m") }
}
`
                }
            ) +
            `class Child : Parent {
    func Run() {
        Receiver().Ping(Argument())
        @DefineSymbol("A") { Receiver().Ping(Argument()) }
        Receiver().Ping(Argument())
    }
}
func Receiver() Child { Console.Write("r") return Child() }
func Argument() int32 { Console.Write("a") return 1 }
Child().Run()`
        let program = if library != nil {
            fixture.Compile(source, "ProtectedEffects6231", true, "/r:" + library)
        } else {
            fixture.Compile(source, "ProtectedEffects6231", true)
        }
        IlVerifier.Verify(
            program,
            if library != nil {
                []string{library}
            } else {
                []string{}
            }
        )
        Assert.Equal(Encoding.UTF8.GetBytes("ram"), fixture.RunBytes(program))
        if library != nil {
            Assert.Equal(frozen, File.ReadAllBytes(library))
        }
    }

    private func CompileProtectedParent(fixture NativeSliceLanguageTests.Fixture) string ->
    fixture.CompileCSharp(`using System;
using System.Diagnostics;
namespace Protected6231 {
    public class Parent {
        [Conditional("A")] protected void Ping(int value) { Console.Write("m"); }
        protected int Read() => 1;
        protected Parent Next() => this;
        [Conditional("A")] public void Keep(int value) {}
    }
}`, "ProtectedParent6231")

    @Fact
    func Driver_AllExplicitConstructorsInactive_StillResolvesImportedOptionalBaseConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`namespace OptionalBase6231 {
    public class Parent {
        public int Value { get; }
        public Parent(int value = 7) { Value = value; }
    }
}`, "OptionalBase6231")
        let frozen = File.ReadAllBytes(library)
        let program = fixture.Compile(`import System
import OptionalBase6231
class Derived : Parent { @If(false) init() { Missing() } }
Console.Write(Derived().Value)`, "OptionalBaseConsumer6231", true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("7"), fixture.RunBytes(program))
        Assert.Equal(frozen, File.ReadAllBytes(library))
    }

    @Fact
    func Driver_InactiveRequiredBodies_PreserveActiveConditionsAndHeaders() {
        AssertOutput(`import System
var conditions = 0
func Next() bool { conditions++ return false }
func Gate() object { Console.Write("L") return Object() }
if true @If(false) { Missing() }
if false {} else @If(false) { Missing() }
for Next() @If(false) { Missing() }
for var i = 0; i < 2; i++ @If(false) { Missing() }
for item in []int32{1, 2} @If(false) { Missing() }
lock Gate() @If(false) { Missing() }
Console.Write(conditions)`, "L1")
    }

    @Fact
    func Driver_IntrinsicLedStatements_EvaluateArgumentsAtBothEntryPoints() {
        AssertOutput(`import System
@file:DefineSymbol("A")
func Next() bool { Console.Write("x") return true }
func Local() { @defined("A").Equals(Next()) }
@defined("A")
@defined("A").Equals(Next())
Local()`, "xx")
    }

    @Fact
    func Driver_AllLocalDeclarationForms_PreserveAnnotationsAndOwnOnlyTheirInitializers() {
        AssertOutput(`import System
data struct Flag { var Value bool }
func Read() {
    @DefineSymbol("A") let (a, b) = (@defined("A"), @defined("A"))
    @DefineSymbol("A") let { Value = c } = Flag{Value: @defined("A")}
    @DefineSymbol("A") let d, let e = @defined("A"), @defined("A")
    @MissingAttribute @If(false) let (missingA, missingB) = Unavailable()
    @If(false) let { Missing = missingC } = Unavailable()
    @If(false) let missingD, let missingE = Unavailable(), Unavailable()
    @If(false) async let missingAsync = Unavailable()
    Console.Write(a)
    Console.Write(b)
    Console.Write(c)
    Console.Write(d)
    Console.Write(e)
    Console.Write(@defined("A"))
}
Read()`, "TrueTrueTrueTrueTrueFalse")
    }

    @Fact
    func Driver_DeclarationAndAccessorEnvironments_CoverOnlyTheirOwnedSyntax() {
        AssertOutput(`import System
@DefineSymbol("TYPE")
class Owner {
    @DefineSymbol("FIELD") var Field bool = @defined("FIELD")
    var Other bool = @defined("FIELD")
    @DefineSymbol("CTOR") init() {
        Console.Write(@defined("CTOR"))
        Console.Write(@defined("FIELD"))
    }
    @DefineSymbol("PROPERTY") prop Value bool {
        @UndefineSymbol("PROPERTY") get { return @defined("PROPERTY") }
    }
    @DefineSymbol("METHOD") func Read() bool {
        return @defined("METHOD") && @defined("TYPE") && !@defined("CTOR")
    }
}
let owner = Owner()
Console.Write(owner.Field)
Console.Write(owner.Other)
Console.Write(owner.Value)
Console.Write(owner.Read())`, "TrueFalseTrueFalseFalseTrue")
    }

    @Fact
    func Driver_DefinedAttributeArgument_EmitsBooleanConstant() {
        AssertOutput(`import System
import System.ComponentModel
@DefineSymbol("A")
@DefaultValue(@defined("A"))
class Marked {}
Console.Write(typeof(Marked).GetCustomAttributesData()[0].ConstructorArguments[0].Value)`, "True")
    }

    @Fact
    func Driver_InactiveTopLevelReturnAndAwait_DoNotChangeEntryPointShape() {
        AssertOutput(`import System
if true {
    @If(false) {
        let missing = await Unavailable()
        return 17
    }
}
Console.Write("x")
return`, "x")
    }

    @Fact
    func Driver_LocalFunctionsAndInitializers_KeepOnlyTheirOwnEnvironment() {
        AssertOutput(`import System
func Read() {
    @DefineSymbol("A") let first = @defined("A")
    let second = @defined("A")
    @DefineSymbolAttribute("A") let Local = func() bool { return @defined("A") }
    @If(false) let MissingLocal = func() Missing { return Missing() }
    @If(true) let Selected = func() int32 { return 3 }
    Console.Write(first)
    Console.Write(second)
    Console.Write(Local())
    Console.Write(Selected())
    Console.Write(@defined("A"))
}
Read()`, "TrueFalseTrue3False")
    }

    @Fact
    func Driver_ScopedCalls_PreserveArgumentsAndMutableStructStorage() {
        AssertOutput(`import System
import System.Diagnostics
var arguments = 0
func Next() int32 {
    arguments++
    return 2
}
struct Counter {
    var Value int32
    @Conditional("A")
    func Add(value int32) { Value += value }
}
var counter = default(Counter)
counter.Add(Next())
@DefineSymbol("A") { counter.Add(Next()) }
counter.Add(Next())
Console.Write(arguments)
Console.Write(counter.Value)`, "12")
    }

    @Fact
    func Driver_ImportedScopedCalls_ElideReceiverAndArgumentsWithoutChangingMetadata() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`using System.Diagnostics;
namespace ScopedImport6231 {
    public static class State {
        public static int Arguments, Receivers, Calls;
        public static int Next() { Arguments++; return 2; }
        public static Counter Receiver() { Receivers++; return default; }
    }
    public struct Counter {
        public int Value;
        [Conditional("A"), Conditional("B")]
        public void Keep(int value) { Value += value; State.Calls++; }
    }
}`, "ScopedImport6231")
        let frozen = File.ReadAllBytes(library)
        let program = fixture.Compile(`import System
import ScopedImport6231
var counter = default(Counter)
counter.Keep(State.Next())
State.Receiver().Keep(State.Next())
@DefineSymbol("A") {
    counter.Keep(State.Next())
    State.Receiver().Keep(State.Next())
    @UndefineSymbol("A") {
        counter.Keep(State.Next())
        State.Receiver().Keep(State.Next())
    }
}
Console.Write(State.Arguments)
Console.Write(State.Receivers)
Console.Write(State.Calls)
Console.Write(counter.Value)`, "ScopedImportConsumer6231", true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("2122"), fixture.RunBytes(program))
        Assert.Equal(frozen, File.ReadAllBytes(library))
    }

    @Fact
    func Driver_FileAndPartialScopes_DoNotLeak_AndInactiveFileImportsAreIgnored() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let other = Path.Combine(fixture.Directory, "other.gs")
        let hidden = Path.Combine(fixture.Directory, "hidden.gs")
        File.WriteAllText(other, `import System
@file:UndefineSymbol("A")
partial class Box {
    func Second() bool -> @defined("A")
}
@If(@defined("A")) func Forbidden() Missing -> Missing()`)
        File.WriteAllText(hidden, `import Never.Exists
@file:If(false)
@Missing
func Hidden() Missing -> Missing()`)
        let program = fixture.Compile(`import System
@file:DefineSymbol("A")
partial class Box {
    func First() bool -> @defined("A")
}
Console.Write(Box().First())
Console.Write(Box().Second())`, "ScopedFiles6231", true, other, hidden)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("TrueFalse"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_InactiveWritesAndLabels_DoNotDiscardLoopOrClosureFacts() {
        AssertOutput(`import System
func Read(s string?) int32 {
    if s == nil { return 0 }
    @If(false) let capture = func() { s = nil }
    var once = true
    while once {
        @If(false) {
            s = nil
            Hidden: goto Hidden
        }
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`, "22")
    }

    @Fact
    func Driver_NearestScopesAndLexicalLambda_DoNotLeak() {
        AssertOutput(`import System
import System.Diagnostics
@file:DefineSymbol("A")
@Conditional("A")
@Conditional("B")
func Log(value string) { Console.Write(value) }
@UndefineSymbol("A")
func Quiet() {
    Log("bad")
    @DefineSymbol("B") {
        let run = () -> Log("L")
        run()
    }
    Log("bad")
}
Quiet()
Log("A")
@UndefineSymbol("A") { Log("bad") }
Log("Z")`, "LAZ")
    }

    @Fact
    func Driver_DefinedIsConstantAndDoesNotHideOrdinaryFunction() {
        AssertOutput(`import System
@file:DefineSymbol("A", "class")
func defined(value string) bool { return value == "ordinary" }
class definedAttribute : Attribute { init(value string) {} }
@defined("ordinary") class Marked {}
const present = @defined("A")
const absent = @defined("a")
Console.Write(typeof(Marked).GetCustomAttributesData()[0].ConstructorArguments[0].Value)
Console.Write(present)
Console.Write(absent)
Console.Write(defined("ordinary"))
Console.Write(@defined("class"))
@UndefineSymbol("A") { Console.Write(@defined("A")) }
Console.Write(@defined("A"))
Console.Write(if @defined("A") { 1 } else { 2 })`, "ordinaryTrueFalseTrueTrueFalseTrue1")
    }

    @Fact
    func Driver_InactiveAlternativesAndMembers_AreNotBoundOrEmitted() {
        AssertOutput(`import System
@If(false)
@MissingAttribute
func Value() MissingType { return Missing() }
@If(true)
func Value() int32 { return 7 }
class Box {
    @If(false)
    var Bad MissingType = Missing()
    @If(false)
    func Read() MissingType { return Missing() }
    @If(true)
    func Read() int32 { return Value() }
}
Console.Write(Box().Read())`, "7")
    }

    @Fact
    func Driver_InclusionUsesStrictAncestors_AndActiveEnumOrder() {
        AssertOutput(`import System
@DefineSymbol("SELF")
@If(@defined("SELF"))
func Value() MissingType { return Missing() }
@If(!@defined("SELF"))
func Value() int32 { return 9 }
@DefineSymbol("INNER")
class Box {
    @If(@defined("INNER"))
    func Read() bool { return @defined("INNER") }
}
enum Choice {
    First,
    @If(false) Removed,
    Last
}
Console.Write(Value())
Console.Write(Box().Read())
Console.Write(int32(Choice.Last))`, "9True1")
    }

    @Fact
    func Driver_InactiveLocalsAndYield_DoNotAffectFlowOrIteratorClassification() {
        AssertOutput(`import System
func Read() int32 {
    @If(false) let missing = Unavailable()
    @If(false) { yield Unavailable() }
    @If(true) let result = 5
    return result
}
Console.Write(Read())`, "5")
    }

    @Fact
    func SameTree_DifferentCompilationBases_AreIndependent() {
        let tree = SyntaxTree.Parse(SourceText.From(`@If(@defined("A"))
func Selected() int32 { return 1 }
@If(!@defined("A"))
func Selected() int32 { return 2 }
`))
        for enabled in[]bool{false, true, false} {
            let compilation = Compilation(tree){
                IsLibrary = true,
                PreprocessorSymbols = if enabled {
                    ImmutableHashSet.Create("A")
                } else {
                    ImmutableHashSet[string].Empty
                }
            }
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
            let declarations = tree.Root.Members.OfType[FunctionDeclarationSyntax]().ToArray()
            Assert.Equal(enabled, compilation.IsActive(declarations[0]))
            Assert.Equal(!enabled, compilation.IsActive(declarations[1]))
            let model = compilation.GetSemanticModel(tree)
            Assert.NotNull(
                model.GetDeclaredSymbol(
                    declarations[
                        if enabled {
                            0
                        } else {
                            1
                        }
                    ]
                )
            )
            Assert.Null(
                model.GetDeclaredSymbol(
                    declarations[
                        if enabled {
                            1
                        } else {
                            0
                        }
                    ]
                )
            )
        }
    }

    @Theory
    @InlineData(`func Run() { if @defined("ABSENT") { Missing() } }`)
    @InlineData(`func Run() int32 { return if @defined("ABSENT") { Missing() } else { 1 } }`)
    func OrdinaryFalseIf_StillChecksBothArms(source string) {
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source))){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToArray()
        Assert.NotEmpty(diagnostics)
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Id == "GS0130" && d.Location.Span.Start == source.IndexOf(
                "Missing",
                StringComparison.Ordinal
            )
        )
    }

    private func AssertOutput(source string, expected string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(source, "ScopedSymbols6231", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes(expected), fixture.RunBytes(program))
    }
}
