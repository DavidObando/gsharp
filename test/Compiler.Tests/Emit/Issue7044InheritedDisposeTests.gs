package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7044InheritedDisposeTests {
    @Fact
    func StreamDisposeCallsTheProtectedOverride() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let caller = `import System
import System.IO

internal class MyStream : MemoryStream {
    protected override func Dispose(disposing bool) {
        Console.WriteLine("stream:$disposing")
        base.Dispose(disposing)
    }
}

let s = MyStream()
s.Dispose`
        let (code, diagnostics) = fixture.TryCompile(caller + "(false)\n", "StreamProtected", true)
        Assert.NotEqual(0, code)
        Assert.Contains("StreamProtected.gs(12,3,12,10): error GS0379:", diagnostics)

        let program = fixture.Compile(caller + "()\n", "Stream", true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("stream:True" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Fact
    func ImportedGsharpDisposeMatchesTheSameCompilationCall() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let consumerHeader = `package DisposeApp

import System
import DisposeFixture

`
        let service = `public abstract class Service : IDisposable {
    public func Dispose() {
        Console.WriteLine("public")
        Dispose(true)
    }

    protected open func Dispose(disposing bool) {}
}

`
        let caller = `internal class Forwarder : Service {
    protected override func Dispose(disposing bool) {
        Console.WriteLine("forwarder:$disposing")
        base.Dispose(disposing)
    }
}

let s = Forwarder()
s.Dispose`
        let expected = Encoding.UTF8.GetBytes("public\nforwarder:True\n".ReplaceLineEndings(Environment.NewLine))
        let sourceProgram = fixture.Compile("import System\n\n" + service + caller + "()\n", "SourceService", true)
        Assert.Equal(expected, fixture.RunBytes(sourceProgram))

        let library = fixture.Compile("package DisposeFixture\n\nimport System\n\n" + service, "DisposeFixture", false)
        let (code, diagnostics) = fixture.TryCompile(
            consumerHeader + caller + "(false)\n",
            "ImportedServiceProtected",
            true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains("ImportedServiceProtected.gs(14,3,14,10): error GS0379:", diagnostics)

        let importedProgram = fixture.Compile(
            consumerHeader + caller + "()\n",
            "ImportedService",
            true,
            "/r:" + library
        )
        IlVerifier.Verify(importedProgram, []string{library})
        Assert.Equal(expected, fixture.RunBytes(importedProgram))
    }
}
