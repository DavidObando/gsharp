// <copyright file="Issue943GenericInterfaceConstraintEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit
import Xunit.Sdk

/// Issue #943 end-to-end coverage: a type-parameter constraint that names a
/// constructed generic CLR interface — e.g. `func Max[T IComparable[T]](...)`
/// — now parses, binds (so instance members of the constrained interface are
/// available on values of `T`), and emits verifiable IL with a
/// `constrained.`-prefixed `callvirt` plus a matching
/// `GenericParamConstraint` row. These tests round-trip each scenario
/// through compile → IL-verify → run, and assert the constraint is actually
/// enforced (a non-satisfying type argument is a binding error, GS0152).
open class Issue943GenericInterfaceConstraintEmitTests {
    @Fact
    func Max_With_IComparableConstraint_Roundtrips_Int32() {
        let source = `package P
import System

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

Console.WriteLine(Max[int32](3, 7))
Console.WriteLine(Max[int32](10, 2))`
        let output = CompileAndRun(source)
        Assert.Equal("7${Environment.NewLine}10${Environment.NewLine}", output)
    }

    @Fact
    func Max_With_IComparableConstraint_Roundtrips_String() {
        let source = `package P
import System

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

Console.WriteLine(Max[string]("apple", "banana"))
Console.WriteLine(Max[string]("zebra", "yak"))`
        let output = CompileAndRun(source)
        Assert.Equal("banana${Environment.NewLine}zebra${Environment.NewLine}", output)
    }

    @Fact
    func AreEqual_With_IEquatableConstraint_Roundtrips() {
        let source = `package P
import System

func AreEqual[T IEquatable[T]](a T, b T) bool {
    return a.Equals(b)
}

Console.WriteLine(AreEqual[int32](5, 5))
Console.WriteLine(AreEqual[int32](5, 6))
Console.WriteLine(AreEqual[string]("hi", "hi"))`
        let output = CompileAndRun(source)
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}True${Environment.NewLine}", output)
    }

    @Fact
    func Max_With_NonComparableTypeArgument_IsBindingError() {
        let source = `package P
import System

struct Box {
    var value int32
}

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

var x = Box{value: 1}
var y = Box{value: 2}
var z = Max[Box](x, y)`
        let diagnostics = CompileExpectingFailure(source)
        Assert.Contains("GS0152", diagnostics)
        Assert.Contains("does not satisfy", diagnostics)
    }

    @Fact
    func InheritedImportedMethodUsesTheSameSlotOnBothReceiverKinds() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package P
import System

interface IFirst[T] : IComparable[T], IFormattable {}
interface ISecond[T] : IFirst[T] {}
interface IThird[T] : ISecond[T] {
    func ToString(n int32) string;
}

struct Value : IThird[Value] {
    public func CompareTo(other Value) int32 -> 7
    public func ToString(n int32) string -> "source"
    public func ToString(format string?, provider IFormatProvider?) string -> format ?? "none"
}

func FromParameter[T IThird[T]](item T) string -> item.ToString("constraint", nil)
func FromInterface(item IThird[Value]) string -> item.ToString("interface", nil)
func Compare[T IThird[T]](item T) int32 -> item.CompareTo(item)
func FromNullable(item IThird[Value]?) string? -> item?.ToString("nullable", nil)
func Main() {
    let item = Value{}
    Console.WriteLine(FromParameter[Value](item))
    Console.WriteLine(FromInterface(item))
    Console.WriteLine(Compare[Value](item))
    Console.WriteLine(FromNullable(item))
    Console.WriteLine(FromNullable(nil) ?? "none")
    let surface IThird[Value] = item
    Console.WriteLine(surface.ToString(3))
}`
        let dll = fixture.Compile(source, "inherited-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("constraint\ninterface\n7\nnullable\nnone\nsource\n", fixture.Run(dll))
    }

    @Fact
    func ImportedConstraintApplicabilityUsesSubstitutedValueAndStorageTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let control = fixture.Compile(`package P
import System
import System.Collections.Generic

func Copy[E, T IList[E]](items T, destination []E) { items.CopyTo(destination, 0) }
func Read[T IDictionary[string, int32]](items T) int32 {
    var value int32 = 0
    items.TryGetValue("key", out value)
    return value
}
func Find[T IList[int32?]](items T) int32 -> items.IndexOf(nil)
func Main() {
    let items = List[int32]{4}
    let destination = []int32{0}
    Copy[int32, List[int32]](items, destination)
    Console.WriteLine(destination[0])
    Console.WriteLine(Read[Dictionary[string, int32]](Dictionary[string, int32]{"key": 5}))
    Console.WriteLine(Find[List[int32?]](List[int32?]{nil}))
}`, "substituted-slots", executable: true)
        IlVerifier.Verify(control)
        Assert.Equal("4\n5\n0\n", fixture.Run(control))

        let (code, output) = fixture.TryCompile(`package P
import System.Collections.Generic
func Copy[E, T IList[E]](items T, destination []object) { items.CopyTo(destination, 0) }
func Read[E, T IDictionary[string, E]](items T) {
    var value object = "wrong"
    items.TryGetValue("key", out value)
}
interface IStore[E] : ICollection[List[E]] {}
func Store[E, T IStore[E]](items T, value List[object]) { items.Add(value) }
interface IRead[E] : IDictionary[string, E] {}
func ReadInherited[E, T IRead[E]](items T) {
    var value object = "wrong"
    items.TryGetValue("key", out value)
}`, "wrong-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("wrong-slots.gs(3,65,3,87): error GS0159:", output)
        Assert.Contains("wrong-slots.gs(6,11,6,40): error GS0159:", output)
        Assert.Contains("wrong-slots.gs(9,65,9,75): error GS0159:", output)
        Assert.Contains("wrong-slots.gs(13,11,13,40): error GS0159:", output)
    }

    @Fact
    func SubstitutedInterfaceSlotAcceptsNominalSourceUpcast() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic

open class Base {}
class Derived : Base {}
func Add(values ISet[Base]) bool -> values.Add(Derived())
Console.WriteLine(Add(HashSet[Base]()))`, "nominal-source-upcast", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\n", fixture.Run(dll))
    }

    @Fact
    func InheritedEquatableChoosesTheSlotThatAcceptsTheArgument() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System

enum E { A }
interface IEquality : IEquatable[[]E] {}
class Eq : IEquality {
    private func (IEquatable[[]E]) Equals(values []?E) bool -> false
    public override func Equals(value object?) bool -> true
    public override func GetHashCode() int32 -> 0
}

func Call[T IEquality](item T, value object, expected []E) {
    Console.WriteLine(item.Equals(value))
    Console.WriteLine(item.Equals(expected))
}
func Main() { Call[Eq](Eq(), "x", []E{E.A}) }`, "equatable-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nFalse\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericMethodsAndDefaultOverloadsUseTheirDeclaringInterface() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contracts = fixture.CompileCSharp(`namespace Slots;
public interface IContract<T> {
    U Echo<U>(U value);
    string Pick(int value) => "number";
    string Pick(string value) => "text";
}`, "Slots")
        let dll = fixture.Compile(`package P
import System
import Slots

interface ILocal : IContract[int32] {}
class Local : ILocal {
    private func (IContract[int32]) Echo[U](value U) U -> value
}

func Read[T ILocal](item T) int32 -> item.Echo[int32](3)
func Pick[T ILocal](item T) string -> item.Pick(3) + item.Pick("x")
func ReadInterface(item ILocal) int32 -> item.Echo[int32](5)
func Main() {
    let item = Local()
    Console.WriteLine(Read[Local](item))
    Console.WriteLine(Pick[Local](item))
    Console.WriteLine(ReadInterface(item))
}`, "generic-slots", executable: true, "/r:" + contracts)
        IlVerifier.Verify(dll, []string{contracts})
        Assert.Equal("3\nnumbertext\n5\n", fixture.Run(dll))
    }

    @Fact
    func DiamondUsesOneConstructedEnumeratorSlot() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic

interface ILeft[E] : IEnumerable[E] {}
interface IRight[E] : IEnumerable[E] {}
interface IDiamond[E] : ILeft[E], IRight[E] {}
class Values : List[int32], IDiamond[int32] {}

func Enumerate[E, T IDiamond[E]](value T) IEnumerator[E] -> value.GetEnumerator()
func Main() {
    let values = Values()
    values.Add(6)
    let enumerator = Enumerate[int32, Values](values)
    enumerator.MoveNext()
    Console.WriteLine(enumerator.Current)
}`, "diamond-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("6\n", fixture.Run(dll))
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue943_emit_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(
                        []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                    )
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, "compile failed ($compileExit): $compileOut$compileErr")
                IlVerifier.Verify(outPath)
                let runtimeConfigPath = Path.ChangeExtension(outPath, "runtimeconfig.json")
                File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                let psi = ProcessStartInfo("dotnet", "exec \"" + outPath + "\""){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                }
                using let proc = Process.Start(psi)!!
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                proc.WaitForExit()
                if proc.ExitCode != 0 {
                    throw XunitException("exited " + proc.ExitCode.ToString() + `
stdout:
` + stdout + `
stderr:
` + stderr)
                }
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    // Best-effort cleanup; ignore.
                }
            }
        }

        private func CompileExpectingFailure(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue943_err_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(
                        []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                    )
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                let combined = compileOut.ToString() + compileErr.ToString()
                Assert.True(compileExit != 0, "expected compile to fail but it succeeded: $combined")
                return combined
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    // Best-effort cleanup; ignore.
                }
            }
        }
    }
}
