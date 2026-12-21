// <copyright file="Issue4378FixedBufferPinEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #4378 / ADR-0125 amendment: a `fixed` statement accepts a
/// fixed-size buffer field (ADR-0122 §10, `fixed Name [32]int8`) reached
/// through a movable variable as its pinning source, mirroring C#
/// `fixed (sbyte* p = Name) { … }`. The pointer binds to the buffer's
/// first element and the containing storage stays pinned for the whole block
/// through a `int8& pinned` local loaded from
/// `ldflda Name; ldflda FixedElementField` — the IL csc emits. Each
/// runtime test compiles with `gsc`, ilverifies (tolerating the inherent
/// unmanaged-pointer codes), and executes under `dotnet exec`.
/// Also covers issue #4377: a bare (implicit-`this`) buffer name inside
/// the declaring struct decays exactly like the explicit `this.Name`.
open class Issue4378FixedBufferPinEmitTests {
    @Fact
    func MovableBufferAssignments_UseManagedByRefLocalsAcrossSynchronousGC() {
        let source = BoneInfoPrelude + `unsafe class MovableClassBuffer {
    fixed Data [8]int8

    func WriteBare(indexFn () -> int32, valueFn () -> int8) {
        Data[indexFn()] = valueFn()
    }

    func ReadBare(index int32) int32 -> int32(Data[index])
}

func CompactHeap(holes []object?) {
    for var i = 1; i < holes.Length; i += 2 {
        holes[i] = nil
    }
    GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
    GC.WaitForPendingFinalizers()
    GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
}

func CollectIndex(holes []object?, index int32) int32 {
    CompactHeap(holes)
    return index
}

func CollectByte(holes []object?, value int8) int8 {
    CompactHeap(holes)
    return value
}

unsafe func ExerciseAssignments(holes []object?, h Holder, c MovableClassBuffer) {
    h.B.Name[CollectIndex(holes, 0)] = CollectByte(holes, int8(11))
    h.B.Name[CollectIndex(holes, 1)] = int8(20)
    h.B.Name[CollectIndex(holes, 1)] += CollectByte(holes, int8(2))
    c.WriteBare(() -> CollectIndex(holes, 2), () -> CollectByte(holes, int8(33)))
    var sink = int8(0)
    h.B.Name[CollectIndex(holes, 3)], sink = CollectByte(holes, int8(44)), CollectByte(holes, int8(55))
    let flag = false
    h.B.Name[{ if flag { return } CollectIndex(holes, 4) }] = { if flag { return } CollectByte(holes, int8(66)) }
    let read4 = h.B.Name[{ if flag { return } CollectIndex(holes, 4) }]
    Console.WriteLine(int32(h.B.Name[0]))
    Console.WriteLine(int32(h.B.Name[1]))
    Console.WriteLine(c.ReadBare(2))
    Console.WriteLine(int32(h.B.Name[3]))
    Console.WriteLine(int32(sink))
    Console.WriteLine(int32(read4))
}

unsafe func run() {
    var holes = [256]object?
    for var i = 0; i < holes.Length; i++ {
        holes[i] = [1024]byte
    }
    let holder = Holder()
    let classBuf = MovableClassBuffer()
    for var i = 0; i < holes.Length; i += 2 {
        holes[i] = nil
    }
    ExerciseAssignments(holes, holder, classBuf)
}
run()`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue4378_assign_gc_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            Compile(srcPath, outPath, "exe")
            using let pe = PEReader(File.OpenRead(outPath))
            let md = pe.GetMetadataReader()
            for methodName in[]string{"ExerciseAssignments", "WriteBare"} {
                let method = md
                    .MethodDefinitions
                    .Select(md.GetMethodDefinition)
                    .Single((m MethodDefinition) -> md.GetString(m.Name) == methodName)
                let body = pe.GetMethodBody(method.RelativeVirtualAddress)
                Assert.False(body.LocalSignature.IsNil, "expected a local signature for $methodName")
                let localSig = md.GetBlobBytes(md.GetStandaloneSignature(body.LocalSignature).Signature)
                Assert.True(
                    ContainsSequence(localSig, []uint8{0x10, 0x04}),
                    "expected managed 'int8&' local in $methodName; signature was ${BitConverter.ToString(localSig)}"
                )
                Assert.False(
                    ContainsSequence(localSig, []uint8{0x0F, 0x04}),
                    "unexpected unmanaged 'int8*' local in $methodName; signature was ${BitConverter.ToString(localSig)}"
                )
            }
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                // ignored

            }
        }
        Assert.Equal(Lines("11", "22", "33", "44", "55", "66"), CompileAndRun(source))
    }

    @Theory
    @InlineData("return int32((h.B.Name)[await NextIndex()])")
    @InlineData("return int32(h.B.Name[await NextIndex()])")
    @InlineData("return int32((b.Name)[await NextIndex()])")
    @InlineData("return int32((MakeBone().Name)[await NextIndex()])")
    @InlineData("return int32(((b, 0).Item1.Name)[await NextIndex()])")
    @InlineData("let p *int8 = MakeBone().Name\n    await System.Threading.Tasks.Task.Yield()\n    return int32(p[0])")
    @InlineData("h.B.Name[await NextIndex()] = int8(1)\n    return 0")
    @InlineData("h.B.Name[0] = await NextByte()\n    return 0")
    @InlineData("var sink = int8(0)\n    h.B.Name[0], sink = await NextByte(), int8(2)\n    return int32(sink)")
    @InlineData("var sink = int8(0)\n    sink, h.B.Name[0] = await NextByte(), int8(2)\n    return int32(sink)")
    @InlineData("var sink = int8(0)\n    b.Name[0], sink = await NextByte(), int8(2)\n    return int32(sink)")
    func AwaitingIndexBufferPointer_DriverRejectsUnpinnedDecay(statement string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = BoneInfoPrelude + `func MakeBone() BoneInfo -> BoneInfo{}
async func NextIndex() int32 {
    await System.Threading.Tasks.Task.Yield()
    return 0
}
async func NextByte() int8 {
    await System.Threading.Tasks.Task.Yield()
    return int8(1)
}
unsafe async func bad(h Holder, b BoneInfo) int32 {
    ` + statement + `
}`
        let (code, output) = fixture.TryCompile(source, "awaiting-index-buffer", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0638:", output)
        let line = source
            .Substring(0, source.LastIndexOf("Name", StringComparison.Ordinal))
            .Count((c char) -> c == '\n') +
            1
        Assert.Contains("awaiting-index-buffer.gs($line,", output)
        Assert.DoesNotContain("error GS9998:", output)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func InlineAwaitBufferPointer_DriverRejectsUnpinnedDecay(parameter bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = BoneInfoPrelude + `unsafe async func bad(PARAMETER) int32 {
    LOCAL
    let p *int8 = ({ await System.Threading.Tasks.Task.Yield()
        b }).Name
    return int32(p[0])
}`.Replace(
                "PARAMETER",
                if parameter {
                    "b BoneInfo"
                } else {
                    string.Empty
                }
            ).Replace(
                "LOCAL",
                if parameter {
                    string.Empty
                } else {
                    "var b = BoneInfo{}"
                }
            )
        let (code, output) = fixture.TryCompile(source, "inline-await-buffer", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0638:", output)
        let line = source
            .Substring(0, source.LastIndexOf("Name", StringComparison.Ordinal))
            .Count((c char) -> c == '\n') +
            1
        Assert.Contains("inline-await-buffer.gs($line,", output)
        Assert.DoesNotContain("error GS9998:", output)
    }

    @Theory
    @InlineData(`unsafe func bad() {
    var b = BoneInfo{}
    let p *int8 = b.Name
    let read = func() int32 { return b.Parent }
    Console.WriteLine(int32(p[0]) + read())
}`)
    @InlineData(`unsafe func bad() sequence[int32] {
    var b = BoneInfo{}
    yield 0
    let p *int8 = b.Name
    yield int32(p[0])
}`)
    func HeapPromotedBufferPointer_DriverRejectsUnpinnedDecay(function string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = BoneInfoPrelude + function
        let (code, output) = fixture.TryCompile(source, "heap-promoted-buffer", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0638:", output)
        let line = source
            .Substring(0, source.IndexOf("b.Name", StringComparison.Ordinal))
            .Count((c char) -> c == '\n') +
            1
        Assert.Contains("heap-promoted-buffer.gs($line,", output)
        Assert.DoesNotContain("error GS9998:", output)
    }

    @Fact
    func LocalBlockAndTupleBuffers_ExecuteWithoutPinning() {
        let source = BoneInfoPrelude + `unsafe func run() {
    var b = BoneInfo{}
    b.Name[0] = int8(17)
    var pair = (b, (b, 0))
    let block *int8 = ({ let marker = 0
        b }).Name
    let tuple *int8 = pair.Item1.Name
    let nested *int8 = pair.Item2.Item1.Name
    let temporary *int8 = (b, 0).Item1.Name
    Console.WriteLine(int32(block[0]))
    Console.WriteLine(int32(tuple[0]))
    Console.WriteLine(int32(nested[0]))
    Console.WriteLine(int32(temporary[0]))
}
run()`
        Assert.Equal(Lines("17", "17", "17", "17"), CompileAndRun(source))
    }

    @Theory
    @InlineData("pair.Item1")
    @InlineData("pair.Item2.Item1")
    func BlockWrappedTupleBufferDecay_PreservesLocalStorage(element string) {
        let source = BoneInfoPrelude + `unsafe func run() {
    var b = BoneInfo{}
    b.Name[0] = int8(17)
    var pair = (b, (b, 0))
    var evaluations = 0
    let p *int8 = ({ evaluations += 1
        ELEMENT }).Name
    p[0] = int8(41)
    Console.WriteLine(int32(p[0]))
    Console.WriteLine(int32(ELEMENT.Name[0]))
    Console.WriteLine(evaluations)
}
run()`.Replace("ELEMENT", element, StringComparison.Ordinal)
        Assert.Equal(Lines("41", "41", "1"), CompileAndRun(source))
    }

    @Fact
    func CapturedBufferPins_PreserveStorageAcrossCollections() {
        let source = BoneInfoPrelude + `unsafe func run() {
    var b = BoneInfo{}
    let read = func() int32 { return int32(b.Name[0]) }
    fixed p *int8 = b.Name {
        GC.Collect()
        p[0] = int8(29)
        GC.Collect()
        Console.WriteLine(read())
    }
    let write = func() int32 {
        fixed p *int8 = b.Name {
            GC.Collect()
            p[0] += int8(1)
            return int32(p[0])
        }
    }
    Console.WriteLine(write())
    Console.WriteLine(read())
}
run()`
        Assert.Equal(Lines("29", "30", "30"), CompileAndRun(source))
    }

    @Fact
    func ClassFieldReceiver_PinsAndReadsThroughPointer() {
        let source = BoneInfoPrelude + `unsafe func run() {
    var h = Holder()
    h.B.Name[0] = int8(71)
    h.B.Name[1] = int8(35)
    fixed p *int8 = h.B.Name {
        Console.WriteLine(int32(p[0]))
        Console.WriteLine(int32(p[1]))
        p[2] = int8(33)
    }
    Console.WriteLine(int32(h.B.Name[2]))
}

run()`
        let output = CompileAndRun(source)
        Assert.Equal(Lines("71", "35", "33"), output)
    }

    @Fact
    func BareBufferNameInsideDeclaringStruct_PinsIndexesAndWrites() {
        // The C# source shape `fixed (sbyte* p = Name) return p[0];` inside the
        // struct (receiver `this`, a movable ref) plus bare `Name[i]` reads and
        // writes (issue #4377).
        let source = BoneInfoPrelude + `unsafe func run() {
    var h = Holder()
    h.B.SetAt(0, int8(66))
    h.B.SetAt(5, int8(-3))
    Console.WriteLine(int32(h.B.First()))
    Console.WriteLine(int32(h.B.GetAt(5)))
    Console.WriteLine(int32(h.B.Name[5]))
}

run()`
        let output = CompileAndRun(source)
        Assert.Equal(Lines("66", "-3", "-3"), output)
    }

    @Fact
    func ArrayElementAndRefParameterReceivers_Pin() {
        let source = BoneInfoPrelude + `unsafe func sum4(ref b BoneInfo) int32 {
    var total = 0
    fixed p *int8 = b.Name {
        for var i = 0; i < 4; i++ {
            total = total + int32(p[i])
        }
    }
    return total
}

unsafe func run() {
    var bones = []BoneInfo{BoneInfo{}, BoneInfo{}}
    fixed q *int8 = bones[1].Name {
        q[0] = int8(1)
        q[1] = int8(2)
        q[2] = int8(3)
        q[3] = int8(4)
    }
    Console.WriteLine(int32(bones[1].Name[3]))
    Console.WriteLine(int32(bones[0].Name[3]))
    Console.WriteLine(sum4(ref bones[1]))
}

run()`
        let output = CompileAndRun(source)
        Assert.Equal(Lines("4", "0", "10"), output)
    }

    @Fact
    func GenericStructBuffer_PinsInMethodAndInsideLambda() {
        // A buffer on a generic struct addresses its field through the
        // constructed TypeSpec; inside a lambda the holder is a captured
        // variable, so the pin is rooted at a closure field.
        let source = `package Probe
import System

unsafe struct GBuf[T] {
    fixed Data [4]int32
    var Tag T

    func Sum() int32 {
        var t = 0
        fixed p *int32 = Data {
            for var i = 0; i < 4; i++ {
                t = t + p[i]
            }
        }
        return t
    }
}

unsafe class Box {
    var G GBuf[string]
}

unsafe func run() {
    var b = Box()
    b.G.Data[0] = 5
    b.G.Data[3] = 7
    Console.WriteLine(b.G.Sum())
    var f = func() int32 {
        fixed q *int32 = b.G.Data {
            q[1] = 30
            return q[3]
        }
    }
    Console.WriteLine(f())
    Console.WriteLine(b.G.Sum())
}

run()`
        let output = CompileAndRun(source)
        Assert.Equal(Lines("12", "7", "42"), output)
    }

    @Fact
    func PinnedBuffer_SurvivesCollectionsInsideTheBlock() {
        // The pin must hold the heap object in place while the body allocates
        // and forces full compacting collections; the raw pointer taken before
        // the collections must still address the object's live buffer.
        let source = BoneInfoPrelude + `unsafe func churn() {
    var junk = []Object{}
    for var i = 0; i < 20000; i++ {
        junk = []Object{Object()}
    }
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
}

unsafe func run() {
    var h = Holder()
    fixed p *int8 = h.B.Name {
        churn()
        p[7] = int8(99)
        churn()
        Console.WriteLine(int32(p[7]))
    }
    Console.WriteLine(int32(h.B.Name[7]))
}

run()`
        let output = CompileAndRun(source)
        Assert.Equal(Lines("99", "99"), output)
    }

    @Fact
    func MovableBufferPointerOutsideFixed_DriverReportsGS0638_WhileIndexAndLocalBufferSucceed() {
        let tempDir = Directory.CreateTempSubdirectory("gs_issue4383_").FullName
        try {
            let badPath = Path.Combine(tempDir, "bad.gs")
            let badOut = Path.Combine(tempDir, "bad.dll")
            File.WriteAllText(badPath, BoneInfoPrelude + `unsafe func bad(h Holder, flag bool, maybe int32?) *int8 {
    let p *int8 = &{
        let marker = 0
        flag ? h.B.Name[0] : h.B.Name[1]
    }
    let q *int8 = &(if let n = maybe { h.B.Name[0] } else { h.B.Name[1] })
    let _ = &(flag ? ref h.B.Name[0] : ref h.B.Name[1])
    return h.B.Name
}
`)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var badExit int32
            try {
                badExit = Program.Main(
                    []string{"/out:" + badOut, "/target:library", "/targetframework:net10.0", badPath}
                )
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            let combined = compileOut.ToString() + compileErr.ToString()
            Assert.NotEqual(0, badExit)
            Assert.False(File.Exists(badOut))
            Assert.Equal(7, combined.Split("error GS0638:").Length - 1)
            Assert.Contains("'Name'", combined)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                // ignored

            }
        }
        let validSource = BoneInfoPrelude + `unsafe func run() {
    var h = Holder()
    h.B.Name[0] = int8(42)
    var local = h.B
    var localPtr *int8 = local.Name
    Console.WriteLine(int32(h.B.Name[0]))
    Console.WriteLine(int32(localPtr[0]))
}

run()`
        Assert.Equal(Lines("42", "42"), CompileAndRun(validSource))
    }

    @Fact
    func BareBufferPin_EmitsPinnedByRefToFixedElementField() {
        // C# emits, for `fixed (sbyte* p = Name)` in a struct method:
        //   ldarg.0
        //   ldflda  valuetype BoneInfo/'<Name>e__FixedBuffer' BoneInfo::Name
        //   ldflda  int8 BoneInfo/'<Name>e__FixedBuffer'::FixedElementField
        //   stloc   [int8& pinned]
        // gsc must produce the same pin: an `int8& pinned` local loaded from
        // the element-field address, released (nulled) in a finally.
        let tempDir = Directory.CreateTempSubdirectory("gs_issue4378_il_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, BoneInfoPrelude)
            Compile(srcPath, outPath, "library")
            using let pe = PEReader(File.OpenRead(outPath))
            let md = pe.GetMetadataReader()
            let first = md
                .MethodDefinitions
                .Select(md.GetMethodDefinition)
                .Single((m MethodDefinition) -> md.GetString(m.Name) == "First")
            let body = pe.GetMethodBody(first.RelativeVirtualAddress)
            // The local signature carries ELEMENT_TYPE_PINNED ELEMENT_TYPE_BYREF ELEMENT_TYPE_I1.
            Assert.False(body.LocalSignature.IsNil, "expected a local signature")
            let localSig = md.GetBlobBytes(md.GetStandaloneSignature(body.LocalSignature).Signature)
            Assert.True(
                ContainsSequence(localSig, []uint8{0x45, 0x10, 0x04}),
                "expected an 'int8& pinned' local; signature was ${BitConverter.ToString(localSig)}"
            )
            // The pin is loaded from `ldflda Name; ldflda FixedElementField; stloc`.
            // (IlInstructionReader records operand tokens for calls only; `ldflda`
            // is a one-byte opcode followed by its 4-byte field token.)
            let ilBytes = body.GetILBytes() ?? Array.Empty[uint8]()
            let il = IlInstructionReader.Read(ilBytes)
            let LdfldaField = func(i IlInstruction) string {
                return FieldName(md, BitConverter.ToInt32(ilBytes, i.Offset + 1))
            }
            let ldfldaFields = il.Where((i IlInstruction) -> i.OpCode == OpCodes.Ldflda).Select(LdfldaField).ToList()
            Assert.Equal([]string{"Name", "FixedElementField"}, ldfldaFields)
            let elementIndex = Array.FindIndex(
                il,
                (i IlInstruction) -> i.OpCode == OpCodes.Ldflda && LdfldaField(i) == "FixedElementField"
            )
            Assert.True(
                IsStloc(il[elementIndex + 1].OpCode),
                "expected stloc after ldflda FixedElementField, got ${il[elementIndex + 1].OpCode}"
            )
            // The pin is released in a finally region.
            Assert.Contains(body.ExceptionRegions, (r ExceptionRegion) -> r.Kind == ExceptionRegionKind.Finally)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                // ignored

            }
        }
    }

    shared {
        private let FixedIlVerifyIgnored []string = []string{
            "Unverifiable",
            "UnmanagedPointer",
            "StackUnexpected",
            "StackByRef",
            "ExpectedPtr",
            "StackUnexpectedArrayType",
            "ExpectedNumericType"
        }

        // The Raylib-cs `BoneInfo` shape: a 32-byte name buffer next to a parent index.
        private const BoneInfoPrelude string = `package Probe
import System

unsafe struct BoneInfo {
    fixed Name [32]int8
    var Parent int32

    func First() int8 {
        fixed p *int8 = Name {
            return p[0]
        }
    }

    func SetAt(i int32, v int8) {
        Name[i] = v
    }

    func GetAt(i int32) int8 {
        return Name[i]
    }
}

unsafe class Holder {
    var B BoneInfo
}
`

        private func Lines(lines ...string) string -> string.Concat(lines.Select((l string) -> l + Environment.NewLine))

        private func IsStloc(opCode OpCode) bool -> opCode == OpCodes.Stloc ||
            opCode == OpCodes.Stloc_S ||
            opCode == OpCodes.Stloc_0 ||
            opCode == OpCodes.Stloc_1 ||
            opCode == OpCodes.Stloc_2 ||
            opCode == OpCodes.Stloc_3

        private func FieldName(md MetadataReader, token int32) string {
            let handle = MetadataTokens.EntityHandle(token)
            return switch handle.Kind {
                case HandleKind.FieldDefinition: md.GetString(md.GetFieldDefinition(FieldDefinitionHandle(handle)).Name)
                case HandleKind.MemberReference: md.GetString(md.GetMemberReference(MemberReferenceHandle(handle)).Name)
                default: string.Empty
            }
        }

        private func ContainsSequence(haystack []uint8, needle []uint8) bool {
            for var i = 0; i + needle.Length <= haystack.Length; i++ {
                if haystack.AsSpan(i, needle.Length).SequenceEqual(needle) {
                    return true
                }
            }
            return false
        }

        private func Compile(srcPath string, outPath string, target string) {
            let args = []string{"/out:" + outPath, "/target:" + target, "/targetframework:net10.0", srcPath}
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
        }

        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue4378_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                Compile(srcPath, outPath, "exe")
                IlVerifier.Verify(outPath, nil, FixedIlVerifyIgnored)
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
                let stdoutTask = proc.StandardOutput.ReadToEndAsync()
                let stderrTask = proc.StandardError.ReadToEndAsync()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                let stdout = stdoutTask.GetAwaiter().GetResult()
                let stderr = stderrTask.GetAwaiter().GetResult()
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
                    // ignored

                }
            }
        }
    }
}
