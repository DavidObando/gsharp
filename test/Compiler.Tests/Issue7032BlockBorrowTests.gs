// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

open class Issue7032BlockBorrowTests {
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

    private func Reject(source string, diagnostic string, target string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let input = Path.Combine(fixture.Directory, "Borrow.gs")
        let output = Path.Combine(fixture.Directory, "Borrow.dll")
        File.WriteAllText(input, source)
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(
            "Compiler",
            "gsc.dll",
            []string{target, "/targetframework:net10.0", "/out:" + output, input}
        )
        Assert.NotEqual(0, code)
        Assert.Contains(diagnostic, stdout + stderr, StringComparison.Ordinal)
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
