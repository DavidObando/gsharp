// <copyright file="Issue7336DefaultCoalesceTypeParameterEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issue #7336: in `(c ? default : v) ?? w` with `v` of a type parameter, an argument typed `default`
/// from `v`. For a value type argument that is a zero and not nil, so an `object` parameter received
/// `0` where the initializer of an `object` variable received `w`.
open class Issue7336DefaultCoalesceTypeParameterEmitTests {
    @Fact
    func Argument_WithObjectTarget_MeansTheSameAsInitializer() {
        let source = `package P7336
import System
import System.Collections.Generic
func Show(x object) { Console.Write("${x};") }
func Params(xs ...object) { for x in xs { Console.Write("${x};") } }
func Explicit[U](x U) { Console.Write("${x};") }
func Both[T](a object, b T) { Console.Write("${a};${b};") }
func Cnt(c bool) bool {
    Console.Write("cond;")
    return c
}
class Box { init(x object) { Console.Write("${x};") } }
class Index { prop this[k object] string { get { return "${k};" } } }
class H[T] {
    func Run(c bool, v T, w T) {
        let r object = (c ? default : v) ?? w
        Show(r)
        Show((Cnt(c) ? default : v) ?? w)
        Show(c ? (c ? default : v) ?? w : w)
        Params((c ? default : v) ?? w)
        Explicit[object]((c ? default : v) ?? w)
        Both((c ? default : v) ?? w, (c ? default : v) ?? w)
        Box((c ? default : v) ?? w)
        Console.Write(Index()[(c ? default : v) ?? w])
        let a Action[object] = (x object) -> Show(x)
        a((c ? default : v) ?? w)
        let l = List[object]()
        l.Add((c ? default : v) ?? w)
        Show(l[0])
        Console.Write((c ? default : v) ?? w)
        Console.WriteLine(";")
    }
}
func Main() {
    H[int32]().Run(true, 2, 9)
    H[int32]().Run(false, 2, 9)
}`
        // `Both` takes the first argument as `object` and infers `T` from the second, which keeps
        // the type of the sibling: its `default` is a zero.
        let expected = "9;cond;9;9;9;9;9;0;9;9;9;9;9;\n" + "2;cond;2;9;2;2;2;2;2;2;2;2;2;\n"
        Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
    }

    @Fact
    func Argument_WithTypeParameterTarget_KeepsTheTypeOfTheSibling() {
        let source = `package P7336Generic
import System
func Infer[U](x U) { Console.Write("${x};") }
class H[T] {
    func Show(x T) { Console.Write("${x};") }
    func Run(c bool, v T, w T) {
        let r T = (c ? default : v) ?? w
        Show(r)
        Show((c ? default : v) ?? w)
        Infer((c ? default : v) ?? w)
    }
}
func Main() {
    H[int32]().Run(true, 2, 9)
}`
        Assert.Equal("0;0;0;", CompileAndRun(source))
    }

    /// The second binding must not report the warnings of the first again, at a site that has no
    /// argument snapshot either.
    @Fact
    func SecondBinding_ReportsAWarningOnce() {
        let source = `package P7336Warning
class H[T] {
    func Run(v T, w T) {
        var s = "a"
        let t (object, int32) = ((s!! == "a" ? default : v) ?? w, 1)
    }
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source)))
        let diagnostics = compilation.GlobalScope.Diagnostics.Concat(compilation.BoundProgram.Diagnostics)
        Assert.Equal(1, diagnostics.Count((d) -> d.Id == "GS0536"))
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_7336_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                IlVerifier.Verify(dllPath)
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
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
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
