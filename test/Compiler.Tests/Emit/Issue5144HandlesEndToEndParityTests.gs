// <copyright file="Issue5144HandlesEndToEndParityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Gsharp.Values
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import Xunit
import Xunit.Sdk

/// End-to-end driver parity tests for ADR-0209 (#5144).
///
/// Compiles multi-feature programs through `gsc` under both `mlc` and `handles`
/// and asserts exact PE SHA-256 identity, IL verification, and identical stdout.
open class Issue5144HandlesEndToEndParityTests {
    @Fact
    func AsyncAwait_Iterators_Generics_Closures_And_Delegates_ByteAndRuntimeParity() {
        const source = `package ParityAsync
import System
import System.Collections.Generic
import System.Threading.Tasks

delegate IntTransform(value int32) int32;

interface IScorable {
    func Score() int32;
}

class Box[T IScorable](item T) {
    private let stored T = item

    func Weighted(factor int32, transform IntTransform) int32 -> transform(this.stored.Score() * factor)
}

class Item(points int32) : IScorable {
    private let value int32 = points

    func Score() int32 -> this.value
}

func YieldScaled[T](items []T, selector func(T) int32) IEnumerable[int32] {
    try {
        for item in items {
            yield selector(item)
        }
    } finally {
        Console.WriteLine("iter-finally")
    }
}

async func AddAsync(seed int32) Task[int32] {
    await Task.Yield()
    let extra = await AddValueAsync(seed)
    return seed + extra
}

async func AddValueAsync(seed int32) ValueTask[int32] {
    await Task.Yield()
    return seed * 2
}

func MakeCounter(start int32) func(int32) int32 {
    var acc = start
    return func(delta int32) int32 {
        acc = acc + delta
        return acc
    }
}

func Main() {
    let box = Box[Item](Item(7))
    let nonCapturing IntTransform = (v int32) -> v + 1
    let weighted = box.Weighted(3, nonCapturing)
    let counter = MakeCounter(10)
    var total = 0
    for n in YieldScaled[int32]([]int32{1, 2, 3}, (x int32) -> x * 10) {
        total = total + counter(n)
    }
    let asyncSum = AddAsync(5).GetAwaiter().GetResult()
    Console.WriteLine("w=$weighted t=$total a=$asyncSum")
}`
        let witnessSource = source.Replace("AddAsync(5)", "AddAsync(6)", StringComparison.Ordinal)
        let expected = "iter-finally${Environment.NewLine}w=22 t=130 a=15${Environment.NewLine}"
        AssertDriverExeByteAndRuntimeParity(source, witnessSource, expected, extraRefs: []string{})
    }

    @Fact
    func ExplicitInterfaceImpls_Attributes_Nullability_And_RefStructs_ByteAndRuntimeParity() {
        const source = `package ParitySurface
import System
import System.Reflection

enum Mode {
    Alpha = 1,
    Beta = 2
}

@AttributeUsage(AttributeTargets.Class, AllowMultiple: false)
class ParityTagAttribute(target Type, mode Mode, scores []int32) : Attribute {
    private let targetType Type = target
    private let modeVal Mode = mode
    private let scoreValues []int32 = scores
    public var Label string = ""

    prop Target Type -> this.targetType
    prop ModeValue Mode -> this.modeVal
    prop Scores []int32 -> this.scoreValues
}

interface ILeft {
    func Tag() string;
}

interface IRight {
    func Tag() string;
}

interface IMapper[T] {
    func Map(value T) string;
}

@ParityTag(typeof(string), Mode.Beta, []int32{4, 8}, Label: "ok")
class Dual : ILeft, IRight, IMapper[int32] {
    func (ILeft) Tag() string -> "left"
    func (IRight) Tag() string -> "right"
    func (IMapper[int32]) Map(value int32) string -> "m:${value}"
}

ref struct ByteWindow(data readonly span[byte]) {
    private let slice readonly span[byte] = data

    func Sum() int32 {
        var total = 0
        for var i = 0; i < this.slice.Length; i++ {
            total = total + cast[int32](this.slice[i])
        }
        return total
    }
}

func Describe(text string?, fallback int32?) string {
    let len = text?.Length ?? -1
    let resolved = fallback ?? 99
    return "$len:$resolved"
}

func Main() {
    let dual = Dual()
    let left ILeft = dual
    let right IRight = dual
    let mapper IMapper[int32] = dual
    let attr = cast[ParityTagAttribute](typeof(Dual).GetCustomAttribute(typeof(ParityTagAttribute))!!)
    let window = ByteWindow(u8"ABC")
    Console.WriteLine(
        "${left.Tag()}|${right.Tag()}|${mapper.Map(7)}|${attr.Target.Name}|${attr.ModeValue}|${attr.Scores.Length}|${attr.Label}|${Describe(nil, 12)}|${Describe("hi", nil)}|${window.Sum()}"
    )
}`
        let witnessSource = source.Replace(`Label: "ok"`, `Label: "mut"`, StringComparison.Ordinal)
        let expected = "left|right|m:7|String|Beta|2|ok|-1:12|2:99|198${Environment.NewLine}"
        AssertDriverExeByteAndRuntimeParity(source, witnessSource, expected, extraRefs: []string{})
    }

    @Fact
    func Utf8Literals_ByteStrings_And_FixedArrays_ByteAndRuntimeParity() {
        const source = `package ParityValues
import System
import System.Collections.Generic
import Gsharp.Values

struct Packet {
    public var Lanes [4]int32
}

func SumFixed(values [4]int32) int32 -> values[0] + values[1] + values[2] + values[3]

func Main() {
    let utf8 readonly span[byte] = u8"G#"
    let bs bytestring = b"hello"
    let list = List[[4]int32]()
    let first = [4]int32{2, 4, 6, 8}
    list.Add(first)
    var packet = Packet{Lanes: [4]int32{1, 3, 5, 7}}
    Console.WriteLine("${utf8.Length}|${utf8[0]}|${bs.Length}|${SumFixed(list[0])}|${SumFixed(packet.Lanes)}")
}`
        let witnessSource = source.Replace("{1, 3, 5, 7}", "{1, 3, 5, 9}", StringComparison.Ordinal)
        let expected = "2|71|5|20|16${Environment.NewLine}"
        let valuesDll = typeof(ByteString).Assembly.Location
        AssertDriverExeByteAndRuntimeParity(source, witnessSource, expected, extraRefs: []string{valuesDll})
    }

    @Fact
    func PInvoke_Declaration_ByteIdentical_Between_Mlc_And_Handles() {
        const source = `package ParityPInvoke
import System
import System.Runtime.InteropServices

@DllImport("libc", EntryPoint: "strlen", CharSet: CharSet.Ansi, SetLastError: true)
func NativeStrLen(@MarshalAs(UnmanagedType.LPStr) text string) nint;

public func MeasureLength(text string) nint -> NativeStrLen(text)`
        let witnessSource = source.Replace("SetLastError: true", "SetLastError: false", StringComparison.Ordinal)

        let tempDir = Directory.CreateTempSubdirectory("gs_i5144_pinvoke_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "pinvoke.gs")
            let outPath = Path.Combine(tempDir, "pinvoke.dll")
            File.WriteAllText(srcPath, source)

            let mlcBytes = CompileWithDriver(MetadataModelMode.Mlc, srcPath, outPath, "library", []string{})
            let handlesBytes = CompileWithDriver(MetadataModelMode.Handles, srcPath, outPath, "library", []string{})

            File.WriteAllText(srcPath, witnessSource)
            let witnessBytes = CompileWithDriver(MetadataModelMode.Handles, srcPath, outPath, "library", []string{})

            let mlcHash = Convert.ToHexString(SHA256.HashData(mlcBytes))
            let handlesHash = Convert.ToHexString(SHA256.HashData(handlesBytes))
            let witnessHash = Convert.ToHexString(SHA256.HashData(witnessBytes))

            Assert.Equal(mlcHash, handlesHash)
            Assert.True(mlcBytes.AsSpan().SequenceEqual(handlesBytes))
            Assert.NotEqual(handlesHash, witnessHash)

            using let pe = PEReader(MemoryStream(handlesBytes))
            let reader = pe.GetMetadataReader()
            var sawModuleRef = false
            for handle in reader.MethodDefinitions {
                let method = reader.GetMethodDefinition(handle)
                if reader.GetString(method.Name) == "NativeStrLen" {
                    let importRow = method.GetImport()
                    Assert.Equal("strlen", reader.GetString(importRow.Name))
                    let moduleRef = reader.GetModuleReference(importRow.Module)
                    Assert.Equal("libc", reader.GetString(moduleRef.Name))
                    sawModuleRef = true
                }
            }
            Assert.True(sawModuleRef, "expected ImplMap row for NativeStrLen")
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    shared {
        private func AssertDriverExeByteAndRuntimeParity(
            source string,
            witnessSource string,
            expectedStdout string,
            extraRefs []string
        ) {
            let tempDir = Directory.CreateTempSubdirectory("gs_i5144_e2e_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "program.gs")
                let outPath = Path.Combine(tempDir, "program.dll")
                for refPath in extraRefs {
                    File.Copy(refPath, Path.Combine(tempDir, Path.GetFileName(refPath)), overwrite: true)
                }

                File.WriteAllText(srcPath, source)
                let mlcBytes = CompileWithDriver(MetadataModelMode.Mlc, srcPath, outPath, "exe", extraRefs)
                let mlcStdout = RunEmittedExe(outPath)

                let handlesBytes = CompileWithDriver(MetadataModelMode.Handles, srcPath, outPath, "exe", extraRefs)
                let handlesStdout = RunEmittedExe(outPath)

                File.WriteAllText(srcPath, witnessSource)
                let witnessBytes = CompileWithDriver(MetadataModelMode.Handles, srcPath, outPath, "exe", extraRefs)
                let witnessStdout = RunEmittedExe(outPath)

                let mlcHash = Convert.ToHexString(SHA256.HashData(mlcBytes))
                let handlesHash = Convert.ToHexString(SHA256.HashData(handlesBytes))
                let witnessHash = Convert.ToHexString(SHA256.HashData(witnessBytes))

                Assert.Equal(mlcHash, handlesHash)
                Assert.True(mlcBytes.AsSpan().SequenceEqual(handlesBytes))
                Assert.Equal(expectedStdout, mlcStdout)
                Assert.Equal(mlcStdout, handlesStdout)
                Assert.NotEqual(handlesHash, witnessHash)
                Assert.NotEqual(handlesStdout, witnessStdout)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func CompileWithDriver(
            mode MetadataModelMode,
            srcPath string,
            outPath string,
            target string,
            extraRefs []string
        ) []uint8 {
            using let override_ = MetadataModel.Override(mode)
            let args = List[string]{
                "/out:" + outPath,
                "/target:" + target,
                "/targetframework:net10.0",
                "/deterministic+"
            }
            for refPath in extraRefs {
                args.Add("/r:" + refPath)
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
            Assert.True(compileExit == 0, "compile failed in $mode ($compileExit): $compileOut$compileErr")
            IlVerifier.Verify(outPath)
            return File.ReadAllBytes(outPath)
        }

        private func RunEmittedExe(outPath string) string {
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
                UseShellExecute = false,
                CreateNoWindow = true
            }
            using let proc = Process.Start(psi)!!
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            if !proc.WaitForExit(30_000) {
                try {
                    proc.Kill(entireProcessTree: true)
                } catch {
                    /* The timed-out child may exit before cleanup can terminate it. */
                }
                proc.WaitForExit()
                let timedOutStdout = stdoutTask.GetAwaiter().GetResult()
                let timedOutStderr = stderrTask.GetAwaiter().GetResult()
                throw XunitException("dotnet child timed out after 30s" + `
stdout:
` + timedOutStdout + `
stderr:
` + timedOutStderr)
            }
            let stdout = stdoutTask.GetAwaiter().GetResult()
            let stderr = stderrTask.GetAwaiter().GetResult()
            if proc.ExitCode != 0 {
                throw XunitException("exited " + proc.ExitCode.ToString() + `
stdout:
` + stdout + `
stderr:
` + stderr)
            }
            return stdout.ReplaceLineEndings(Environment.NewLine)
        }
    }
}
