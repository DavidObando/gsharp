// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import System.Linq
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
    @InlineData(
        "delegate Read(in s int32) sequence[int32];\nlet read Read = func(in s int32) sequence[int32] { yield s }",
        "(4,25,4,26): error GS9004:"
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

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func HandleBasedCompilationReportsEveryBadLiteralAndNamedParameter(extraFunctions int32) {
        var source = `import System
import System.Threading.Tasks

delegate Pair(left Span[int32], right ReadOnlySpan[int32]) Task[int32];
delegate Single(value Span[int32]) Task[int32];
let pair Pair = async func(left Span[int32], right ReadOnlySpan[int32]) int32 { return left.Length + right.Length }
`
        if extraFunctions >= 1 {
            source += "let single Single = async func(value Span[int32]) int32 { return value.Length }\n"
        }
        if extraFunctions == 2 {
            source += "async func Named(value Span[int32]) int32 { return value.Length }\n"
        }
        source += "Console.WriteLine(0)\n"
        let locations = []string{"(6,28,6,32)", "(6,46,6,51)", "(7,32,7,37)", "(8,18,8,23)"}
        let previousMode = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", "handles")
            CheckErrors(source, locations.Take(2 + extraFunctions).ToArray())
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previousMode)
        }
    }

    @Fact
    func IteratorPropertyAndIndexerReportTheirReceiverAtTheMember() {
        CheckErrors(`import System

ref struct Box {
    prop Items sequence[int32] { get { yield 1 } }
    prop this[i int32] sequence[int32] { get { yield i } }
}
Console.WriteLine(0)
`, []string{"(4,10,4,15)", "(5,10,5,14)"})
    }

    private func CheckErrors(source string, locations []string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, log) = fixture.TryCompile(source, "SignatureErrors", true)
        Assert.NotEqual(0, code)
        let errors = log
            .Split('\n')
            .Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
            .ToArray()
        Assert.Equal(locations.Length, errors.Length)
        for location in locations {
            Assert.Contains("SignatureErrors.gs$location: error GS0219:", log, StringComparison.Ordinal)
        }
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "SignatureErrors.dll")))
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
