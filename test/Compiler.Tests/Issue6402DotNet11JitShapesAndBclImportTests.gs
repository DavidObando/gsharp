// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #6402 (part of #5765 Section 6): verifies .NET 11 JIT bounds-check
/// elimination IL shapes (`i + c < len`, `span[^1]`, `!span.IsEmpty && span[0]`)
/// and ordinary import, IL verification, and execution of new .NET 11 BCL APIs.
open class Issue6402DotNet11JitShapesAndBclImportTests {
    @Fact
    func BcePatterns_EmitCanonicalIlShapes_IlVerifyAndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Bce6402

import System
import System.Runtime.CompilerServices

public class Patterns {
    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopOffsetGuard_Array(a []int32) int32 {
            var sum = 0
            for var i = 0; i < a.Length; i++ {
                if i + 1 < a.Length {
                    sum += a[i + 1]
                }
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopSub_Array(a []int32) int32 {
            var sum = 0
            for var i = 0; i < a.Length - 1; i++ {
                sum += a[i] + a[i + 1]
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopOffset_Array(a []int32) int32 {
            var sum = 0
            for var i = 0; i + 1 < a.Length; i++ {
                sum += a[i] + a[i + 1]
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopOffsetGuard_Span(s Span[int32]) int32 {
            var sum = 0
            for var i = 0; i < s.Length; i++ {
                if i + 1 < s.Length {
                    sum += s[i + 1]
                }
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopOffsetGuard_ReadOnlySpan(s ReadOnlySpan[int32]) int32 {
            var sum = 0
            for var i = 0; i < s.Length; i++ {
                if i + 1 < s.Length {
                    sum += s[i + 1]
                }
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopSub_Span(s Span[int32]) int32 {
            var sum = 0
            for var i = 0; i < s.Length - 1; i++ {
                sum += s[i] + s[i + 1]
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func LoopSub_ReadOnlySpan(s ReadOnlySpan[int32]) int32 {
            var sum = 0
            for var i = 0; i < s.Length - 1; i++ {
                sum += s[i] + s[i + 1]
            }
            return sum
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func RectArray_Length(m [,]int32) int32 -> m.Length

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_Span(s Span[int32]) int32 {
            if s.Length == 0 {
                return -1
            }
            return s[^1]
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_ReadOnlySpan(s ReadOnlySpan[int32]) int32 {
            if s.Length == 0 {
                return -1
            }
            return s[^1]
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_Array(a []int32) int32 {
            if a.Length == 0 {
                return -1
            }
            return a[^1]
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_String(s string) char {
            if s.Length == 0 {
                return '\0'
            }
            return s[^1]
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_ConstLocal_Span(s Span[int32]) int32 {
            const k = 1
            if s.Length == 0 {
                return -1
            }
            return s[^k]
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_Write_Span(s Span[int32], value int32) {
            s[^1] = value
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_Write_Array(a []int32, value int32) {
            a[^1] = value
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func PickArray(a []int32, calls []int32)[]int32 {
            calls[0] = calls[0] + 1
            return a
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_SideEffectReceiver_Span(a []int32, calls []int32) int32 -> Span[int32](
            PickArray(a, calls)
        )[^1]

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_NonConstant_Array(a []int32, k int32) int32 -> a[^k]

        @MethodImpl(MethodImplOptions.NoInlining)
        public func FromEnd_Zero_Span(s Span[int32]) int32 -> s[^0]

        @MethodImpl(MethodImplOptions.NoInlining)
        public func NotEmptyAndFirst_Span(s Span[int32]) bool -> !s.IsEmpty && s[0] == 42

        @MethodImpl(MethodImplOptions.NoInlining)
        public func NotEmptyAndFirst_ReadOnlySpan(s ReadOnlySpan[int32]) bool -> !s.IsEmpty && s[0] == 42

        @MethodImpl(MethodImplOptions.NoInlining)
        public func NotEmptyAndFirst_If_Span(s Span[int32]) int32 {
            if !s.IsEmpty {
                return s[0]
            }
            return -1
        }
    }
}

public func Main() int32 {
    let arr = []int32{42, 10, 20, 30}
    let span = Span[int32](arr)
    let roSpan = ReadOnlySpan[int32](arr)
    let emptySpan = Span[int32].Empty
    let emptyRo = ReadOnlySpan[int32].Empty
    let emptyArr = Array.Empty[int32]()
    let matrix = [2, 3]int32

    let gArr = Patterns.LoopOffsetGuard_Array(arr)
    let sArr = Patterns.LoopSub_Array(arr)
    let oArr = Patterns.LoopOffset_Array(arr)
    let gSpan = Patterns.LoopOffsetGuard_Span(span)
    let gRo = Patterns.LoopOffsetGuard_ReadOnlySpan(roSpan)
    let sSpan = Patterns.LoopSub_Span(span)
    let sRo = Patterns.LoopSub_ReadOnlySpan(roSpan)
    let mLen = Patterns.RectArray_Length(matrix)

    let feSpan = Patterns.FromEnd_Span(span)
    let feRo = Patterns.FromEnd_ReadOnlySpan(roSpan)
    let feArr = Patterns.FromEnd_Array(arr)
    let feStr = Patterns.FromEnd_String("gsharp")
    let feConst = Patterns.FromEnd_ConstLocal_Span(span)
    let feEmpty = Patterns.FromEnd_Span(emptySpan) + Patterns.FromEnd_Array(emptyArr)

    let calls = []int32{0}
    let feSide = Patterns.FromEnd_SideEffectReceiver_Span(arr, calls)

    let writeBuf = []int32{1, 2, 3}
    Patterns.FromEnd_Write_Span(Span[int32](writeBuf), 77)
    let afterSpanWrite = writeBuf[2]
    Patterns.FromEnd_Write_Array(writeBuf, 88)
    let afterArrWrite = writeBuf[2]

    var negKind = "none"
    try {
        let _ = Patterns.FromEnd_NonConstant_Array(arr, -1)
    } catch (ArgumentOutOfRangeException) {
        negKind = "arg"
    }

    var zeroKind = "none"
    try {
        let _ = Patterns.FromEnd_Zero_Span(span)
    } catch (IndexOutOfRangeException) {
        zeroKind = "idx"
    }

    let ne1 = Patterns.NotEmptyAndFirst_Span(span)
    let ne2 = Patterns.NotEmptyAndFirst_Span(emptySpan)
    let ne3 = Patterns.NotEmptyAndFirst_ReadOnlySpan(roSpan)
    let ne4 = Patterns.NotEmptyAndFirst_ReadOnlySpan(emptyRo)
    let ne5 = Patterns.NotEmptyAndFirst_If_Span(span)
    let ne6 = Patterns.NotEmptyAndFirst_If_Span(emptySpan)

    Console.WriteLine("$gArr,$sArr,$oArr,$gSpan,$gRo,$sSpan,$sRo,$mLen")
    Console.WriteLine("$feSpan,$feRo,$feArr,$feStr,$feConst,$feEmpty,$feSide,${calls[0]},$afterSpanWrite,$afterArrWrite")
    Console.WriteLine("$negKind,$zeroKind,$ne1,$ne2,$ne3,$ne4,$ne5,$ne6")
    return 0
}`
        let appPath = work.CompileApp("Probe.Bce6402.dll", "Bce6402.gs", source, extraArgs: []string{"/optimize+"})

        // Pattern (a): 1D SZ-array `.Length` must emit `ldlen; conv.i4`, not `Array::get_Length`.
        for name in[]string{"LoopOffsetGuard_Array", "LoopSub_Array", "LoopOffset_Array"} {
            let il = ReadMethodIl(appPath, "Patterns", name)
            Assert.Contains(ILOpCode.Ldlen, il.OpCodes)
            Assert.Contains(ILOpCode.Conv_i4, il.OpCodes)
            Assert.DoesNotContain("Array::get_Length", il.MemberCalls)
        }
        // Control: rectangular array `.Length` must keep `Array::get_Length` and never emit `ldlen`.
        let rectIl = ReadMethodIl(appPath, "Patterns", "RectArray_Length")
        Assert.DoesNotContain(ILOpCode.Ldlen, rectIl.OpCodes)
        Assert.Contains("Array::get_Length", rectIl.MemberCalls)

        // Pattern (b): constant non-negative `^c` lowers directly to `length - c` with no `System.Index`
        // materialization and no receiver temp spill on simple locals/parameters.
        for name in[]string{
            "FromEnd_Span",
            "FromEnd_ReadOnlySpan",
            "FromEnd_Array",
            "FromEnd_String",
            "FromEnd_ConstLocal_Span"
        } {
            let il = ReadMethodIl(appPath, "Patterns", name)
            Assert.False(il.HasLocals, "$name should not allocate synthetic locals for constant from-end indexing.")
            Assert.DoesNotContain(ILOpCode.Newobj, il.OpCodes)
            Assert.DoesNotContain("Index::.ctor", il.MemberCalls)
            Assert.DoesNotContain("Index::GetOffset", il.MemberCalls)
            Assert.Contains(ILOpCode.Sub, il.OpCodes)
        }
        let fromEndArrIl = ReadMethodIl(appPath, "Patterns", "FromEnd_Array")
        Assert.Contains(ILOpCode.Ldlen, fromEndArrIl.OpCodes)
        Assert.Contains(ILOpCode.Conv_i4, fromEndArrIl.OpCodes)
        Assert.Contains(ILOpCode.Ldelem_i4, fromEndArrIl.OpCodes)
        Assert.DoesNotContain("Array::get_Length", fromEndArrIl.MemberCalls)

        for name in[]string{"FromEnd_Write_Span", "FromEnd_Write_Array"} {
            let il = ReadMethodIl(appPath, "Patterns", name)
            Assert.DoesNotContain(ILOpCode.Newobj, il.OpCodes)
            Assert.DoesNotContain("Index::GetOffset", il.MemberCalls)
            Assert.Contains(ILOpCode.Sub, il.OpCodes)
        }
        let sideEffectIl = ReadMethodIl(appPath, "Patterns", "FromEnd_SideEffectReceiver_Span")
        Assert.DoesNotContain("Index::.ctor", sideEffectIl.MemberCalls)
        Assert.DoesNotContain("Index::GetOffset", sideEffectIl.MemberCalls)
        Assert.Contains(ILOpCode.Sub, sideEffectIl.OpCodes)

        // Control: runtime non-constant `^k` preserves `System.Index` construction for ArgumentOutOfRangeException.
        let nonConstIl = ReadMethodIl(appPath, "Patterns", "FromEnd_NonConstant_Array")
        Assert.Contains("Index::.ctor", nonConstIl.MemberCalls)
        Assert.Contains("Index::GetOffset", nonConstIl.MemberCalls)

        // Pattern (c): `!span.IsEmpty && span[0]` emits direct `get_IsEmpty`, short-circuit branch, and `get_Item`
        // with no local span copies.
        for name in[]string{"NotEmptyAndFirst_Span", "NotEmptyAndFirst_ReadOnlySpan", "NotEmptyAndFirst_If_Span"} {
            let il = ReadMethodIl(appPath, "Patterns", name)
            Assert.False(il.HasLocals, "$name should not copy the span into a local.")
            Assert.Contains(il.MemberCalls, (call string) -> call.EndsWith("::get_IsEmpty", StringComparison.Ordinal))
            Assert.Contains(il.MemberCalls, (call string) -> call.EndsWith("::get_Item", StringComparison.Ordinal))
            Assert.True(
                il.OpCodes.Contains(ILOpCode.Brfalse) || il.OpCodes.Contains(ILOpCode.Brfalse_s),
                "$name should short-circuit on IsEmpty."
            )
        }

        IlVerifier.Verify(appPath, Array.Empty[string]())

        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal(
            "60,132,132,60,60,132,132,6" +
                Environment.NewLine +
                "30,30,30,p,30,-2,30,1,77,88" +
                Environment.NewLine +
                "arg,idx,True,False,True,False,42,-1" +
                Environment.NewLine,
            stdout
        )
    }

    @Fact
    func FromStartIndex_PreservesCountGetterEvaluation_OnReadsAndWrites() {
        using let work = Workspace()
        let source = `package Probe.CountedFromStart6402

import System
import System.Collections
import System.Collections.Generic

class LoggingList : IList[int32] {
    private let items []int32 = []int32{10, 20, 30}
    public var CountReads int32 = 0

    public prop Count int32 {
        get {
            this.CountReads = this.CountReads + 1
            return this.items.Length
        }
    }

    public prop IsReadOnly bool -> false

    public prop this[index int32] int32 {
        get -> this.items[index]
        set { this.items[index] = value }
    }

    public func IndexOf(item int32) int32 -> Array.IndexOf(this.items, item)
    public func Insert(index int32, item int32) { throw NotSupportedException() }
    public func RemoveAt(index int32) { throw NotSupportedException() }
    public func Add(item int32) { throw NotSupportedException() }
    public func Clear() { throw NotSupportedException() }
    public func Contains(item int32) bool -> this.IndexOf(item) >= 0
    public func CopyTo(array []int32, arrayIndex int32) { Array.Copy(this.items, 0, array, arrayIndex, this.items.Length) }
    public func Remove(item int32) bool { throw NotSupportedException() }
    public func GetEnumerator() IEnumerator[int32] -> (cast[IEnumerable[int32]](this.items)).GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> this.GetEnumerator()
}

public func Main() int32 {
    let logger = LoggingList()
    let list IList[int32] = logger

    let inlineRead = list[Index(1, false)]
    let afterInlineRead = logger.CountReads

    list[Index(1, false)] = 99
    let afterInlineWrite = logger.CountReads

    let saved = Index(1, false)
    let savedRead = list[saved]
    let afterSavedRead = logger.CountReads

    list[saved] = 77
    let afterSavedWrite = logger.CountReads

    let fromEndRead = list[^1]
    let afterFromEndRead = logger.CountReads

    Console.WriteLine(
        "$inlineRead,$afterInlineRead,$afterInlineWrite,$savedRead,$afterSavedRead,$afterSavedWrite,$fromEndRead,$afterFromEndRead,${list[1]}"
    )
    return 0
}`
        let appPath = work.CompileApp("Probe.CountedFromStart6402.dll", "CountedFromStart6402.gs", source)
        IlVerifier.Verify(appPath, Array.Empty[string]())
        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal("20,1,2,99,3,4,30,5,77" + Environment.NewLine, stdout)
    }

    @Fact
    func DotNet11BclTypes_ImportCompileIlVerifyAndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Bcl6402

import System
import System.Globalization
import System.IO
import System.IO.Compression
import System.Numerics
import System.Runtime.Intrinsics
import System.Text

func FormatDecimal[T IDecimalFloatingPointIeee754[T]](value T) string -> value.ToString("G", CultureInfo.InvariantCulture)

public func Main() int32 {
    // 1. IEEE-754 decimal floating-point types + BFloat16 + generic interface constraint
    let d32 = Decimal32.Parse("1.25", CultureInfo.InvariantCulture) + Decimal32.Parse("2.50", CultureInfo.InvariantCulture)
    let d64 = Decimal64.Parse("10.125", CultureInfo.InvariantCulture) * Decimal64.Parse("2.0", CultureInfo.InvariantCulture)
    let d128 = Decimal128.Parse("100000000000000000000.5", CultureInfo.InvariantCulture) +
        Decimal128.Parse("0.5", CultureInfo.InvariantCulture)
    let bf = BFloat16.CreateChecked(3.0) + BFloat16.CreateChecked(4.5)
    Console.WriteLine(
        FormatDecimal(d32) + "|" +
        FormatDecimal(d64) + "|" +
        FormatDecimal(d128) + "|" +
        bf.ToString(CultureInfo.InvariantCulture)
    )

    // 2. Generic Complex[T] alongside non-generic Complex
    let c32a = Complex[float32](3.0f, 4.0f)
    let c32b = Complex[float32](1.0f, -2.0f)
    let c32sum = c32a + c32b
    let c32mag = Complex[float32].Abs(c32a)
    let c64 = Complex[float64](5.0, 12.0)
    let c64conj = Complex[float64].Conjugate(c64)
    let legacy = Complex(1.0, 2.0)
    Console.WriteLine(
        c32sum.Real.ToString(CultureInfo.InvariantCulture) + "," +
        c32sum.Imaginary.ToString(CultureInfo.InvariantCulture) + "," +
        c32mag.ToString(CultureInfo.InvariantCulture) + "|" +
        c64conj.Real.ToString(CultureInfo.InvariantCulture) + "," +
        c64conj.Imaginary.ToString(CultureInfo.InvariantCulture) + "|" +
        legacy.Real.ToString(CultureInfo.InvariantCulture) + "," +
        legacy.Imaginary.ToString(CultureInfo.InvariantCulture)
    )

    // 3. Zstandard one-shot encoder/decoder and ZstandardStream with options
    let text = "GSharp net11 Zstandard roundtrip payload! GSharp net11 Zstandard roundtrip payload!"
    let payload = Encoding.UTF8.GetBytes(text)
    let maxLen = int32(ZstandardEncoder.GetMaxCompressedLength(int64(payload.Length)))
    let compressed = [maxLen]uint8
    var written int32 = 0
    let okComp = ZstandardEncoder.TryCompress(ReadOnlySpan[uint8](payload), Span[uint8](compressed), out written)
    let decompressed = [payload.Length]uint8
    var readBack int32 = 0
    let okDecomp = ZstandardDecoder.TryDecompress(
        ReadOnlySpan[uint8](compressed, 0, written),
        Span[uint8](decompressed),
        out readBack
    )
    let roundtrip1 = Encoding.UTF8.GetString(decompressed, 0, readBack)

    let compOpts = ZstandardCompressionOptions()
    compOpts.Quality = 3
    let decompOpts = ZstandardDecompressionOptions()
    using let ms = MemoryStream()
    {
        using let zs = ZstandardStream(ms, compOpts, leaveOpen: true)
        zs.Write(payload, 0, payload.Length)
    }
    ms.Position = 0
    using let outMs = MemoryStream()
    {
        using let dzs = ZstandardStream(ms, decompOpts, leaveOpen: true)
        dzs.CopyTo(outMs)
    }
    let roundtrip2 = Encoding.UTF8.GetString(outMs.ToArray())
    Console.WriteLine("$okComp|$okDecomp|${roundtrip1 == text}|${roundtrip2 == text}")

    // 4. SIMD Vector64 / Vector128 / Vector256 / Vector512 Zip / Unzip / Concat
    let v64a = Vector64.Create(1, 2)
    let v64b = Vector64.Create(10, 20)
    let z64lo = Vector64.ZipLower(v64a, v64b)
    let c64lu = Vector64.ConcatLowerUpper(v64a, v64b)

    let v128a = Vector128.Create(1, 2, 3, 4)
    let v128b = Vector128.Create(10, 20, 30, 40)
    let z128lo = Vector128.ZipLower(v128a, v128b)
    let z128hi = Vector128.ZipUpper(v128a, v128b)
    let zipped128 = Vector128.Zip(v128a, v128b)
    let unzipped128 = Vector128.Unzip(zipped128.Item1, zipped128.Item2)
    let even128 = Vector128.UnzipEven(zipped128.Item1, zipped128.Item2)
    let odd128 = Vector128.UnzipOdd(zipped128.Item1, zipped128.Item2)
    let c128ll = Vector128.ConcatLowerLower(v128a, v128b)
    let c128ul = Vector128.ConcatUpperLower(v128a, v128b)
    let c128uu = Vector128.ConcatUpperUpper(v128a, v128b)

    let v256a = Vector256.Create(1, 2, 3, 4, 5, 6, 7, 8)
    let v256b = Vector256.Create(10, 20, 30, 40, 50, 60, 70, 80)
    let z256lo = Vector256.ZipLower(v256a, v256b)
    let c256ll = Vector256.ConcatLowerLower(v256a, v256b)

    let v512a = Vector512.Create(1L, 2L, 3L, 4L, 5L, 6L, 7L, 8L)
    let v512b = Vector512.Create(10L, 20L, 30L, 40L, 50L, 60L, 70L, 80L)
    let z512lo = Vector512.ZipLower(v512a, v512b)
    let c512uu = Vector512.ConcatUpperUpper(v512a, v512b)

    Console.WriteLine(
        "${z64lo.GetElement(0)},${z64lo.GetElement(1)},${c64lu.GetElement(0)},${c64lu.GetElement(1)}|" +
        "${z128lo.GetElement(0)},${z128lo.GetElement(1)},${z128hi.GetElement(0)},${z128hi.GetElement(1)}|" +
        "${unzipped128.Item1.GetElement(3)},${unzipped128.Item2.GetElement(3)},${even128.GetElement(2)},${odd128.GetElement(2)}|" +
        "${c128ll.GetElement(2)},${c128ul.GetElement(0)},${c128uu.GetElement(2)}|" +
        "${z256lo.GetElement(1)},${c256ll.GetElement(4)}|" +
        "${z512lo.GetElement(1)},${c512uu.GetElement(4)}"
    )
    return 0
}`
        let appPath = work.CompileApp("Probe.Bcl6402.dll", "Bcl6402.gs", source)

        IlVerifier.Verify(appPath, Array.Empty[string]())

        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal(
            "3.75|20.2500|100000000000000000001.0|7.5" +
                Environment.NewLine +
                "4,2,5|5,-12|1,2" +
                Environment.NewLine +
                "True|True|True|True" +
                Environment.NewLine +
                "1,10,1,20|1,10,3,30|4,40,3,30|10,3,30|10,10|10,50" +
                Environment.NewLine,
            stdout
        )
    }

    private sealed class DecodedMethodIl(HasLocals bool, OpCodes List[ILOpCode], MemberCalls List[string]) { }

    private sealed class Workspace : IDisposable {
        let Root string

        init() {
            this.Root = Directory.CreateTempSubdirectory("gs_issue6402_").FullName
        }

        func CompileApp(
            outputName string,
            fileName string,
            source string,
            extraArgs IReadOnlyList[string]? = nil
        ) string {
            let sourcePath = Path.Combine(this.Root, fileName)
            let outputPath = Path.Combine(this.Root, outputName)
            File.WriteAllText(sourcePath, source)
            let args = List[string]{"/out:" + outputPath, "/target:exe", "/targetframework:net11.0", "/nowarn:GS9100"}
            if extraArgs != nil {
                for arg in extraArgs {
                    args.Add(arg)
                }
            }
            for reference in LocateNet11ReferencePaths() {
                args.Add("/reference:" + reference)
            }
            args.Add(sourcePath)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exitCode int32
            try {
                exitCode = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            let output = stdout.ToString() + stderr.ToString()
            Assert.True(exitCode == 0, "gsc failed for $outputName:\n$output")
            return outputPath
        }

        func Run(appPath string, expectedExitCode int32) string {
            let dotnetExe = LocateNet11DotnetHost()
            let psi = ProcessStartInfo(dotnetExe){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = this.Root
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(Path.ChangeExtension(appPath, ".runtimeconfig.json"))
            psi.ArgumentList.Add(appPath)
            using let process = Process.Start(psi) ?? throw InvalidOperationException("failed to start dotnet exec")
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(60_000) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    /* The timed-out child may exit before cleanup can terminate it. */
                } catch (System.ComponentModel.Win32Exception) {
                    /* The timed-out child may exit before cleanup can terminate it. */
                }
                Assert.Fail("dotnet exec timed out after 60s for $appPath")
            }
            let stdout = stdoutTask.GetAwaiter().GetResult()
            let stderr = stderrTask.GetAwaiter().GetResult()
            Assert.True(
                process.ExitCode == expectedExitCode,
                "expected exit $expectedExitCode, got ${process.ExitCode}\nstdout:\n$stdout\nstderr:\n$stderr"
            )
            return stdout.ReplaceLineEndings(Environment.NewLine)
        }

        func Dispose() {
            try {
                Directory.Delete(this.Root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    shared {
        private func ReadMethodIl(assemblyPath string, typeName string, methodName string) DecodedMethodIl {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) != methodName {
                        continue
                    }
                    let body = pe.GetMethodBody(methodDef.RelativeVirtualAddress)
                    let il = body.GetILBytes()!!
                    let opCodes = List[ILOpCode]()
                    let calls = List[string]()
                    var i = 0
                    while i < il.Length {
                        var raw uint16 = uint16(il[i])
                        i = i + 1
                        if raw == 0xFE {
                            raw = uint16(0xFE00) | uint16(il[i])
                            i = i + 1
                        }
                        let code = ILOpCode(raw)
                        opCodes.Add(code)
                        switch code {
                            case ILOpCode.Ldarg_s,
                            ILOpCode.Ldarga_s,
                            ILOpCode.Starg_s,
                            ILOpCode.Ldloc_s,
                            ILOpCode.Ldloca_s,
                            ILOpCode.Stloc_s,
                            ILOpCode.Ldc_i4_s,
                            ILOpCode.Br_s,
                            ILOpCode.Brfalse_s,
                            ILOpCode.Brtrue_s,
                            ILOpCode.Beq_s,
                            ILOpCode.Bge_s,
                            ILOpCode.Bgt_s,
                            ILOpCode.Ble_s,
                            ILOpCode.Blt_s,
                            ILOpCode.Bne_un_s,
                            ILOpCode.Bge_un_s,
                            ILOpCode.Bgt_un_s,
                            ILOpCode.Ble_un_s,
                            ILOpCode.Blt_un_s,
                            ILOpCode.Leave_s,
                            ILOpCode.Unaligned {
                                i = i + 1
                            }
                            case ILOpCode.Ldarg,
                            ILOpCode.Ldarga,
                            ILOpCode.Starg,
                            ILOpCode.Ldloc,
                            ILOpCode.Ldloca,
                            ILOpCode.Stloc {
                                i = i + 2
                            }
                            case ILOpCode.Ldc_i8, ILOpCode.Ldc_r8 {
                                i = i + 8
                            }
                            case ILOpCode.Switch {
                                let count = BitConverter.ToInt32(il, i)
                                i = i + 4 + count * 4
                            }
                            case ILOpCode.Call, ILOpCode.Callvirt, ILOpCode.Newobj {
                                let token = BitConverter.ToInt32(il, i)
                                i = i + 4
                                calls.Add(FormatCallableToken(reader, token))
                            }
                            case ILOpCode.Br,
                            ILOpCode.Brfalse,
                            ILOpCode.Brtrue,
                            ILOpCode.Beq,
                            ILOpCode.Bge,
                            ILOpCode.Bgt,
                            ILOpCode.Ble,
                            ILOpCode.Blt,
                            ILOpCode.Bne_un,
                            ILOpCode.Bge_un,
                            ILOpCode.Bgt_un,
                            ILOpCode.Ble_un,
                            ILOpCode.Blt_un,
                            ILOpCode.Leave,
                            ILOpCode.Ldc_i4,
                            ILOpCode.Ldc_r4,
                            ILOpCode.Ldfld,
                            ILOpCode.Stfld,
                            ILOpCode.Ldflda,
                            ILOpCode.Ldsfld,
                            ILOpCode.Stsfld,
                            ILOpCode.Ldsflda,
                            ILOpCode.Ldobj,
                            ILOpCode.Stobj,
                            ILOpCode.Initobj,
                            ILOpCode.Cpobj,
                            ILOpCode.Box,
                            ILOpCode.Unbox,
                            ILOpCode.Unbox_any,
                            ILOpCode.Ldtoken,
                            ILOpCode.Newarr,
                            ILOpCode.Ldelema,
                            ILOpCode.Ldelem,
                            ILOpCode.Stelem,
                            ILOpCode.Castclass,
                            ILOpCode.Isinst,
                            ILOpCode.Constrained,
                            ILOpCode.Ldstr,
                            ILOpCode.Calli,
                            ILOpCode.Sizeof,
                            ILOpCode.Ldftn,
                            ILOpCode.Ldvirtftn,
                            ILOpCode.Mkrefany,
                            ILOpCode.Refanyval,
                            ILOpCode.Jmp {
                                i = i + 4
                            }
                            default { }
                        }
                    }
                    return DecodedMethodIl(!body.LocalSignature.IsNil, opCodes, calls)
                }
            }
            throw InvalidOperationException("Method $typeName.$methodName not found in $assemblyPath.")
        }

        private func FormatCallableToken(reader MetadataReader, token int32) string {
            let handle = MetadataTokens.EntityHandle(token)
            if handle.Kind == HandleKind.MemberReference {
                let mr = reader.GetMemberReference(cast[MemberReferenceHandle](handle))
                let memberName = reader.GetString(mr.Name)
                if mr.Parent.Kind == HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(cast[TypeReferenceHandle](mr.Parent))
                    return reader.GetString(tr.Name) + "::" + memberName
                }
                return "TypeSpec::" + memberName
            }
            if handle.Kind == HandleKind.MethodDefinition {
                let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](handle))
                return "MethodDef::" + reader.GetString(md.Name)
            }
            if handle.Kind == HandleKind.MethodSpecification {
                let ms = reader.GetMethodSpecification(cast[MethodSpecificationHandle](handle))
                return FormatCallableToken(reader, MetadataTokens.GetToken(ms.Method))
            }
            return "Token::0x${token:X8}"
        }

        private func LocateNet11DotnetHost() string {
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) &&
                string.Equals(
                    Path.GetFileNameWithoutExtension(processPath),
                    "dotnet",
                    StringComparison.OrdinalIgnoreCase
                ) {
                return processPath
            }
            return "dotnet"
        }

        private func LocateNet11ReferencePaths() []string {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dotnet"))
            candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory
                    .GetDirectories(packRoot, "11.*")
                    .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                    let refDir = Path.Combine(dir, "ref", "net11.0")
                    if Directory.Exists(refDir) {
                        return Directory.GetFiles(refDir, "*.dll")
                    }
                }
            }
            if Environment.Version.Major >= 11 {
                return ReferenceClosure.TrustedPlatformAssemblies().ToArray()
            }
            throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
        }
    }
}
