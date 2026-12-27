// <copyright file="Issue6785GenericCtorInParameterMemberRefTests.gs" company="GSharp">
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

/// Issue #6785: an explicit constructor on a generic type declares an `in`
/// parameter as `T& modreq(IsReadOnlyAttribute)`, but the MemberRef that a
/// `newobj` (or a `: base(...)` chain) uses on a constructed instance dropped
/// the modreq, so the runtime threw MissingMethodException. Each program
/// must verify, run, and print the values read through the `in` parameter.
open class Issue6785GenericCtorInParameterMemberRefTests {
    private const Prelude = `import System
struct Row[T] {
    var Value T
}
`

    @Theory
    @InlineData(
        "ref struct H[T] {\n    var V T\n    init(a int32, in row Row[T]) {\n        this.V = row.Value\n    }\n}"
    )
    @InlineData("struct H[T] {\n    var V T\n    init(a int32, in row Row[T]) {\n        this.V = row.Value\n    }\n}")
    @InlineData("class H[T] {\n    var V T\n    init(a int32, in row Row[T]) {\n        this.V = row.Value\n    }\n}")
    func InRowOfT_OnConstructedGeneric_RunsAndVerifies(declaration string) {
        let source = Prelude + declaration + `
shared class Demo {
    func Main() {
        let s = Row[string]{ Value: "x" }
        let h = H[string](1, in s)
        Console.WriteLine(h.V)
    }
}`
        Assert.Equal("x", CompileVerifyAndRun(source))
    }

    @Fact
    func InTypeParameter_OnConstructedRefStruct_RunsAndVerifies() {
        let source = Prelude + `ref struct H[T] {
    var V T
    init(a int32, in row T) {
        this.V = row
    }
}
shared class Demo {
    func Main() {
        let s = "y"
        let h = H[string](1, in s)
        Console.WriteLine(h.V)
    }
}`
        Assert.Equal("y", CompileVerifyAndRun(source))
    }

    /// The `: base(in ...)` chain to a constructed generic base uses the
    /// same explicit-constructor MemberRef shape.
    @Fact
    func BaseChain_ToConstructedGenericInCtor_RunsAndVerifies() {
        let source = Prelude + `open class B[T] {
    var V T
    init(in row Row[T]) {
        this.V = row.Value
    }
}
class D : B[string] {
    init(in row Row[string]) : base(in row) { }
}
shared class Demo {
    func Main() {
        let s = Row[string]{ Value: "z" }
        Console.WriteLine(D(in s).V)
    }
}`
        Assert.Equal("z", CompileVerifyAndRun(source))
    }

    /// Controls: by-value, `ref` and `out` parameters carry no modreq and
    /// already ran before the fix; they guard against over-applying it.
    @Fact
    func ByValueRefAndOut_Controls_RunAndVerify() {
        let source = Prelude + `class V[T] {
    var V T
    init(a int32, row Row[T]) {
        this.V = row.Value
    }
}
class R[T] {
    var V T
    init(a int32, ref row Row[T]) {
        this.V = row.Value
        row = Row[T]{ Value: row.Value }
    }
}
class O[T] {
    var V T
    init(a int32, out row Row[T], v T) {
        row = Row[T]{ Value: v }
        this.V = v
    }
}
shared class Demo {
    func Main() {
        var s = Row[string]{ Value: "x" }
        Console.WriteLine(V[string](1, s).V)
        Console.WriteLine(R[string](1, ref s).V + s.Value)
        var o Row[string]
        Console.WriteLine(O[string](1, out o, "z").V + o.Value)
    }
}`
        Assert.Equal("x|xx|zz", CompileVerifyAndRun(source))
    }

    private func CompileVerifyAndRun(source string) string {
        let tempDir = Directory.CreateTempSubdirectory("gs_issue6785_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            using let compileOut = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileOut)
            try {
                Program.Main([]string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath})
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(File.Exists(outPath), "gsc failed:\n" + compileOut.ToString())
            IlVerifier.Verify(outPath)
            File.WriteAllText(
                Path.ChangeExtension(outPath, "runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let psi = ProcessStartInfo("dotnet", "exec \"" + outPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let proc = Process.Start(psi) ?? throw XunitException("dotnet did not start")
            let stdout = proc.StandardOutput.ReadToEnd()
            let stderr = proc.StandardError.ReadToEnd()
            proc.WaitForExit()
            if proc.ExitCode != 0 {
                throw XunitException("exited ${proc.ExitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}")
            }
            return string.Join("|", stdout.ReplaceLineEndings("\n").TrimEnd('\n').Split('\n'))
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }
}
