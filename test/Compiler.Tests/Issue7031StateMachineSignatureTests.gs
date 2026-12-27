// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

open class Issue7031StateMachineSignatureTests {
    @Theory
    @InlineData(
        "async func Read(s Span[int32]) int32 {\n    let n = s.Length\n    await Task.Yield()\n    return n\n}",
        "(3,17,3,18): error GS0219:"
    )
    @InlineData("async func Read(s Span[int32]) int32 { return s.Length }", "(3,17,3,18): error GS0219:")
    @InlineData("func Read(s ReadOnlySpan[int32]) sequence[int32] { yield s.Length }", "(3,11,3,12): error GS0219:")
    @InlineData("async func (s Span[int32]) Read() int32 { return s.Length }", "(3,13,3,26): error GS0219:")
    @InlineData(
        "ref struct Box { var Value int32 }\nasync func Read(s Box) async sequence[int32] { yield s.Value }",
        "(4,17,4,18): error GS0219:"
    )
    @InlineData(
        "ref struct Box { async func Read() int32 {\n    await Task.Yield()\n    return 1\n} }",
        "(3,29,3,33): error GS0219:"
    )
    @InlineData(
        "delegate Read(s ReadOnlySpan[int32]) Task[int32];\nlet read Read = async func(s ReadOnlySpan[int32]) int32 {\n    let n = s.Length\n    await Task.Yield()\n    return n\n}",
        "(4,28,4,29): error GS0219:"
    )
    @InlineData(
        "delegate Read(s ReadOnlySpan[int32]) sequence[int32];\nlet read Read = func(s ReadOnlySpan[int32]) sequence[int32] { yield s.Length }",
        "(4,22,4,23): error GS0219:"
    )
    @InlineData(
        "delegate Read(ref s int32) sequence[int32];\nlet read Read = func(ref s int32) sequence[int32] { yield s }",
        "(4,26,4,27): error GS9004:"
    )
    func StateMachineRejectsStackOnlyInputsAtTheirDeclarations(body string, expectedDiagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sourcePath = Path.Combine(fixture.Directory, "Signature.gs")
        let outputPath = Path.Combine(fixture.Directory, "Signature.dll")
        File.WriteAllText(
            sourcePath,
            "import System\nimport System.Threading.Tasks\n" + body + "\nConsole.WriteLine(0)\n"
        )
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(
            "Compiler",
            "gsc.dll",
            []string{"/target:exe", "/targetframework:net10.0", "/out:" + outputPath, sourcePath}
        )
        Assert.NotEqual(0, code)
        Assert.Contains(expectedDiagnostic, stdout + stderr, StringComparison.Ordinal)
        Assert.False(File.Exists(outputPath))
    }

    @Fact
    func EagerSequenceAndSegmentLocalSpanExecute() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package SignatureControls
import System
import System.Threading.Tasks

func Eager(s ReadOnlySpan[int32]) sequence[int32] {
    return []int32{s.Length}
}

async func Read(items []int32) int32 {
    let span ReadOnlySpan[int32] = items
    let length = span.Length
    await Task.Yield()
    return length
}

let items = []int32{1, 2}
let span ReadOnlySpan[int32] = items
for n in Eager(span) { Console.WriteLine(n) }
Console.WriteLine(Read(items).Result)
`, "SignatureControls", true)
        Assert.Equal("2\n2\n", fixture.Run(assembly))
    }
}
