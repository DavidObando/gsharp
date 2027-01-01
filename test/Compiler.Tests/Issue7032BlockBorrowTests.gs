// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import Xunit

open class Issue7032BlockBorrowTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func AnOutValueCannotRetainABlockBorrow(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let library = Path.Combine(fixture.Directory, "OutputBorrows.dll")
        let emitted = CSharpCompilation
            .Create("OutputBorrows", []SyntaxTree{CSharpSyntaxTree.ParseText(`
using System;
namespace OutputBorrows;
public static class Borrow {
    public static void Out(in int x, out ReadOnlySpan<int> r) => r = new(in x);
    public static void Default(out ReadOnlySpan<int> r, in int x = 12) => r = new(in x);
    public static void Ref([System.Diagnostics.CodeAnalysis.UnscopedRef] in int x, ref ReadOnlySpan<int> r)
        => r = new(in x);
    public static void Safe(scoped in int x, out ReadOnlySpan<char> r) => r = "safe".AsSpan();
    public static void FromArray(int[] data, out ReadOnlySpan<int> r) => r = data;
}
public class Constructor {
    public Constructor(in int x, out ReadOnlySpan<int> r) => r = new(in x);
}
public static class Extensions {
    public static void Borrow(this in int x, out ReadOnlySpan<int> r) => r = new(in x);
}
`)}, pack.Select(
                (path string) -> MetadataReference.CreateFromFile(path)
            ), CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .Emit(library)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        let refs = pack.Select(path -> "/r:" + path).Append("/r:" + library).ToArray()
        for invocation in[]string{
            "Borrow.Out(i + 5, out t)",
            "Borrow.Out(in n, out t)",
            "Borrow.Default(out t)",
            "Borrow.Ref(i + 5, ref t)",
            "let _ = Constructor(i + 5, out t)",
            "n.Borrow(out t)",
            "SourceOut(i + 5, out t)"
        } {
            let (code, log) = fixture.TryCompile(`import System
import OutputBorrows
func Probe() int32 {
    var s = ReadOnlySpan[int32]()
    for i in []int32{7, 8} {
        var t = ReadOnlySpan[int32]()
        var n = i + 5
        let _ = n
        ` + invocation + `
        if i == 7 { s = t }
    }
    return s[0]
}
func SourceOut(in value int32, out result ReadOnlySpan[int32]) {
    result = ReadOnlySpan[int32](in value)
}
`, "output-escape", false, refs)
            Assert.NotEqual(0, code)
            Assert.Contains("(10,25,10,26): error GS0219:", log)
        }
        let (_, escapeLog) = fixture.TryCompile(`import System
import OutputBorrows
func Probe(out destination ReadOnlySpan[int32]) {
    Borrow.Out(1 + 2, out destination)
}
`, "direct-output-escape", false, refs)
        Assert.Contains("GS0219: By-ref-like type 'System.ReadOnlySpan[int32]'", escapeLog)
        let exe = fixture.Compile(`import System
import OutputBorrows
var r = ReadOnlySpan[char]()
var a = ReadOnlySpan[int32]()
{
    Borrow.Safe(1 + 2, out r)
    Borrow.FromArray([]int32{9}, out a)
    var t = ReadOnlySpan[int32]()
    Borrow.Out(5 + 7, out t)
    Console.WriteLine(t[0])
}
Console.WriteLine(r.Length)
Console.WriteLine(a[0])
`, "output-safe", true, refs)
        Assert.Equal("12\n4\n9\n", fixture.Run(exe))
    }

    @Theory
    @InlineData("int32", "value", "(4,14,4,43): error GS0219:")
    @InlineData("Carrier", "value.Value", "(4,14,4,49): error GS0219:")
    func ASourceRefOutputCannotForwardAReturnOnlyInput(type string, value string, diagnostic string) {
        Reject(`import System
ref struct Carrier { var Value int32 }
func Probe(in value TYPE, ref result ReadOnlySpan[int32]) {
    result = ReadOnlySpan[int32](in VALUE)
}
`.Replace("TYPE", type).Replace("VALUE", value), diagnostic, "/target:library")
    }

    @Theory
    @InlineData(`import System
func Probe() int32 {
    var outer = 1
    var span = Span[int32](&outer)
    for value in []int32{17, 93} {
        var local = value
        if value == 17 { span = Span[int32](&local) }
    }
    return span[0]
}`, "(7,33,7,52): error GS0219:")
    @InlineData(`import System
func Probe() int32 {
    let target = {
        var local = 2
        Span[int32](&local)
    }
    return target.Length
}`, "(3,18,6,6): error GS0219:")
    @InlineData(`func Probe() int32 {
    var outer = 1
    var target = &outer
    {
        var local = 2
        target = &local
    }
    return *target
}`, "(6,18,6,24): error GS0257:")
    @InlineData(`import System
func Probe() int32 {
    let ref alias = ({
        var local = 2
        Span[int32](&local)
    })[0]
    return alias
}`, "(3,21,6,10): error GS0257:")
    @InlineData(`import System
class G { shared { var x int32 = 1 } }
func Probe() int32 {
    let f = () -> {
        var p = &G.x
        for value in []int32{7, 8} {
            var local = value
            if value == 7 { p = &local }
        }
        return *p
    }
    return f()
}`, "(8,33,8,39): error GS0257:")
    @InlineData(`import System
class Box { var Value object = 1 }
func Probe(b Box) int32 {
    var s ReadOnlySpan[int32] = []int32{0}
    {
        if b is Box { Value: int32 v } { s = ReadOnlySpan[int32](in v) }
    }
    return s[0]
}`, "(6,46,6,71): error GS0219:")
    func InnerLocalSlotCannotBeRetainedByAnOuterLocal(source string, diagnostic string) {
        Reject(source, diagnostic, "/target:library")
    }

    @Fact
    func EntryPointLocalCannotRetainBorrowOfLoopSlot() {
        Reject(`import System
var outer = 1
var p = &outer
for value in []int32{7, 8} {
    var local = value
    if value == 7 { p = &local }
}
Console.Write(*p)
`, "(6,25,6,31): error GS0257:", "/target:exe")
    }

    @Theory
    @InlineData("let g = func() int32 {", "return *p", "}\nConsole.Write(g())")
    @InlineData("let g = async func() int32 {", "return *p", "}\nConsole.Write(g().Result)")
    @InlineData("let outer = () -> Use(func() int32 {", "return *p", "})\nConsole.Write(outer())")
    @InlineData("go func() {", "Console.Write(*p)", "}()")
    func FunctionLiteralCannotRetainBorrowOfLoopSlot(opening string, result string, closing string) {
        Reject(`import System
class G { shared { var x int32 = 1 } }
func Use(body () -> int32) int32 -> body()
` + opening + `
    var p = &G.x
    for v in []int32{7, 8} {
        var local = v
        if v == 7 { p = &local }
    }
    ` + result + "\n" + closing, "(8,25,8,31): error GS0257:", "/target:exe")
    }

    @Fact
    func EntryPointSpanStoreReportsOnlyOneEscape() {
        Reject(`import System
var outer = 1
var span = Span[int32](&outer)
for v in []int32{7, 8} {
    var local = v
    if v == 7 { span = Span[int32](&local) }
}
Console.Write(span[0])
`, "(6,24,6,43): error GS0219:", "/target:exe")
    }

    @Theory
    @InlineData("ReadOnlySpan[int32](i + 5)")
    @InlineData("Borrowing.Api.Take(i + 5)")
    @InlineData("Borrowing.Api.Optional()")
    @InlineData("if i == 7 { Borrowing.Api.Take(i + 5) } else { span }")
    func ImplicitInTemporaryCannotEscapeItsBlock(call string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharpAgainst(`namespace Borrowing;
public static class Api {
    public static System.ReadOnlySpan<int> Take(in int v) => new(in v);
    public static System.ReadOnlySpan<int> Optional(in int v = 5) => new(in v);
}`, "Borrowing", ReferenceClosure.RefPackAssemblies())
        let source = `import System
func Probe() int32 {
    var initial = 0
    var span = ReadOnlySpan[int32](in initial)
    for i in []int32{7, 8} {
        let next = ` + call + `
        if i == 7 { span = next }
    }
    return span[0]
}`
        Reject(
            source,
            "(7,28,7,32): error GS0219:",
            "/target:library",
            fixture.ReferencePackArguments(true).Concat([]string{"/r:" + library}).ToArray()
        )
    }

    @Fact
    func ImplicitInTemporaryRemainsUsableInItsBlock() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
func Probe() int32 {
    var total = 0
    for i in []int32{7, 8} {
        let next = ReadOnlySpan[int32](i + 5)
        total += next[0]
    }
    return total
}
Console.WriteLine(Probe())
`, "SameBlockTemporaryBorrow", true, fixture.ReferencePackArguments(true))
        Assert.Equal("25\n", fixture.Run(assembly))
    }

    @Fact
    func ValueArmsKeepSeparateTemporarySlotsInTheirStatementBlock() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
for i in []int32{7, 8} {
    let a = if i == 7 { ReadOnlySpan[int32](i + 5) } else { ReadOnlySpan[int32](i + 6) }
    let b = switch i { case 7: ReadOnlySpan[int32](i + 15) default: ReadOnlySpan[int32](i + 16) }
    let c = ReadOnlySpan[int32](i + 25)
    Console.WriteLine("${a[0]}:${b[0]}:${c[0]}")
}
`, "ValueArmTemporaryBorrow", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(assembly)
        Assert.Equal("12:22:32\n14:24:33\n", fixture.Run(assembly))
    }

    private func Reject(source string, diagnostic string, target string) {
        Reject(source, diagnostic, target, []string{})
    }

    private func Reject(source string, diagnostic string, target string, references []string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let input = Path.Combine(fixture.Directory, "Borrow.gs")
        let output = Path.Combine(fixture.Directory, "Borrow.dll")
        File.WriteAllText(input, source)
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(
            "Compiler",
            "gsc.dll",
            []string{target, "/targetframework:net10.0", "/out:" + output, input}.Concat(references).ToArray()
        )
        Assert.NotEqual(0, code)
        let errors = (stdout + stderr)
            .Split('\n')
            .Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        Assert.Contains(diagnostic, Assert.Single(errors), StringComparison.Ordinal)
        Assert.False(File.Exists(output))
    }

    @Fact
    func SameBlockAndOuterSlotBorrowsAndScopedApisStillRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package BlockBorrowControls
import System
import System.Runtime.InteropServices

class Resource : IDisposable {
    func Dispose() { }
}

func Read(data []int32) int32 {
    var x = 2
    var y = 3
    var view = Span[int32](&x)
    view = Span[int32](&y)
    {
        let inner = Span[int32](&x)
        x = inner[0] + view[0]
    }
    var ptr = &x
    {
        let heapView Span[int32] = data
        ptr = &heapView[0]
    }
    var stack Span[int32] = data
    { stack = stackalloc []int32{7, 8} }
    {
        var local = 11
        view = MemoryMarshal.CreateSpan[int32](&local, 1)
    }
    using var resource = Resource()
    let ref sameBlock = resource
    sameBlock = resource
    return x + *ptr + stack[1] + view[0]
}
Console.WriteLine(Read([]int32{4}))
`, "BlockBorrowControls", true)
        Assert.Equal("28\n", fixture.Run(assembly))
    }
}
