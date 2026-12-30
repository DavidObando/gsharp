// <copyright file="MapEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Emit coverage for map.
open class MapEmitTests {
    @Fact
    func MapLiteral_AndIndexRead() {
        let source = `package P
import System

var m = map[string,int32]{"a": 1, "b": 2}
Console.WriteLine(m["a"])
Console.WriteLine(m["b"])`
        let output = CompileAndRun(source)
        Assert.Equal("1${Environment.NewLine}2${Environment.NewLine}", output)
    }

    @Fact
    func MapIndex_MissingKey_ReturnsZeroValue() {
        let source = `package P
import System

var m = map[string,int32]{"a": 1}
Console.WriteLine(m["missing"])`
        let output = CompileAndRun(source)
        Assert.Equal("0${Environment.NewLine}", output)
    }

    @Fact
    func MapIndexAssignment_AddAndUpdate() {
        let source = `package P
import System

var m = map[string,int32]{}
m["a"] = 1
m["b"] = 2
m["a"] = 99
Console.WriteLine(m["a"])
Console.WriteLine(m["b"])`
        let output = CompileAndRun(source)
        Assert.Equal("99${Environment.NewLine}2${Environment.NewLine}", output)
    }

    @Fact
    func Len_OnMap_ReturnsCount() {
        let source = `package P
import System

var m = map[string,int32]{"a": 1, "b": 2, "c": 3}
Console.WriteLine(m.Count)`
        let output = CompileAndRun(source)
        Assert.Equal("3${Environment.NewLine}", output)
    }

    @Fact
    func Delete_RemovesKey_AndDecreasesLen() {
        let source = `package P
import System

var m = map[string,int32]{"a": 1, "b": 2}
m.Remove("a")
Console.WriteLine(m.Count)
Console.WriteLine(m["a"])
Console.WriteLine(m["b"])`
        let output = CompileAndRun(source)
        Assert.Equal("1${Environment.NewLine}0${Environment.NewLine}2${Environment.NewLine}", output)
    }

    @Fact
    func EmptyMapLiteral_LenIsZero() {
        let source = `package P
import System

var m = map[int32,string]{}
Console.WriteLine(m.Count)`
        let output = CompileAndRun(source)
        Assert.Equal("0${Environment.NewLine}", output)
    }

    @Fact
    func Map_IntKey_StringValue_RoundTrip() {
        let source = `package P
import System

var m = map[int32,string]{1: "one", 2: "two"}
Console.WriteLine(m[1])
Console.WriteLine(m[2])
Console.WriteLine(m[42])`
        let output = CompileAndRun(source)
        Assert.Equal("one${Environment.NewLine}two${Environment.NewLine}${Environment.NewLine}", output)
    }

    @Fact
    func ConstructedKeysAndValuesKeepSourceTypes() {
        let source = `package P
import System
import System.Collections.Generic

class A {}
enum K { One }

func roundTrip(m map[List[A], List[K]]) map[List[A], List[K]] -> m

let key = List[A]{A()}
let value = List[K]{K.One}
var m = roundTrip(map[List[A], List[K]]{key: value})
Console.WriteLine(cast[object](m).GetType() == typeof(Dictionary[List[A], List[K]]))
Console.WriteLine(typeof(map[List[A], List[K]]) == typeof(Dictionary[List[A], List[K]]))
m[key] = value
Console.WriteLine(object.ReferenceEquals(m[key], value))
let other = List[A]{}
m.Add(other, value)
Console.WriteLine(m.TryGetValue(other, out var found) && object.ReferenceEquals(found, value))
Console.WriteLine(m.Count == 2)
var seen = 0
for _, v in m {
    if object.ReferenceEquals(v, value) { seen += 1 }
}
Console.WriteLine(seen == 2)
Console.WriteLine(m.Remove(other) && m.Count == 1)`
        Assert.Equal(
            ("True\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n").ReplaceLineEndings(Environment.NewLine),
            CompileAndRun(source)
        )
    }

    @Fact
    func SymbolicMapsUseReferenceEqualityAndBclConstraints() {
        let output = CompileAndRun(`package P
import System
import System.Collections.Generic

class A {}

func CountClass[T Dictionary[string, List[A]]](value T) int32 -> value.Count
func HasEntriesView[T IEnumerable[KeyValuePair[string, List[A]]]](value T) bool -> value is object
func CountNonGeneric[T System.Collections.IDictionary](value T) int32 -> value.Count
func Pick(value object) string -> "object"
func Pick(value IReadOnlyDictionary[string, List[A]]) string -> "dictionary"

@Oblivious
func ComparePlatformValues() bool {
    let m map[string, List[A]] = map[string, List[A]]{}
    let c chan[List[A]] = chan[List[A]](1)
    return m == m && c == c
}

let m = map[string, List[A]]{"key": List[A]{}}
let d Dictionary[string, List[A]] = m
let serializable System.Runtime.Serialization.ISerializable = m
let n map[string, List[A]]? = m
let direct = map[string, A]{}
Console.WriteLine(m == d && n == m && m != map[string, List[A]]{} && (m, direct) == (d, direct) && object.ReferenceEquals(serializable, m) && ComparePlatformValues())
Console.WriteLine(CountClass(m) == 1 && HasEntriesView(m) && CountNonGeneric(m) == 1)
Console.WriteLine(Pick(m))`)
        Assert.Equal("True\nTrue\ndictionary\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    @Fact
    func MapConstraintsAndConversionsRejectErasedArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (exit, diagnostics) = fixture.TryCompile(`package P
import System.Collections.Generic
class A {}
func Check[T IDictionary[string, List[object]]](value T) {}
func RejectConstraint(m map[string, List[A]]) { Check(m) }
func RejectConversion(m map[string, List[A]]) { let d Dictionary[string, List[object]] = m }
`, "map-invalid-arguments", executable: false)
        Assert.NotEqual(0, exit)
        Assert.Matches(`map-invalid-arguments\.gs\(5,\d+,\d+,\d+\): error GS0152:`, diagnostics)
        Assert.Matches(`map-invalid-arguments\.gs\(6,\d+,\d+,\d+\): error GS0155:`, diagnostics)
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_map_emit_").FullName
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
                using let proc Process? = Process.Start(psi)
                let stdout = proc!!.StandardOutput.ReadToEnd()
                let stderr = proc!!.StandardError.ReadToEnd()
                Assert.True(proc!!.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc!!.ExitCode == 0, (`exited ` + "${proc!!.ExitCode}" + `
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
