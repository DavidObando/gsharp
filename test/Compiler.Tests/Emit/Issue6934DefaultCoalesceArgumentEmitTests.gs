// <copyright file="Issue6934DefaultCoalesceArgumentEmitTests.cs" company="GSharp">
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

/// Issue #6934: a bare `default` in a `?:` branch on the left of `??` means nil
/// when the whole expression has a target type. As an argument it took the type
/// of its sibling, so `(c ? default : 2) ?? 9` did not mean what it means in an
/// initializer. The `??` now waits for the parameter type.
open class Issue6934DefaultCoalesceArgumentEmitTests {
    @Fact
    func Argument_MeansTheSameAsInitializer_ForEachParameterForm() {
        let source = `package P6934
import System
import System.Collections.Generic
data struct Point6934(X int32)
open class Base6934 { init(x int32) { Console.Write("${x};") } }
class Derived6934 : Base6934 { init(c bool) : base((c ? default : 2) ?? 9) {} }
class Box6934 { init(x int32) { Console.Write("${x};") } }
func I32(x int32) { Console.Write("${x};") }
func U32(x uint32) { Console.Write("${x};") }
func Opt(x int32?) { Console.Write("${x};") }
func I64(x int64) { Console.Write("${x};") }
func Obj(x object) { Console.Write("${x};") }
func Flag(x bool) { Console.Write("${x};") }
func Pt(x Point6934) { Console.Write("${x.X};") }
func Gen[T](x T) { Console.Write("${x};") }
func Run(c bool) {
    let r int32 = (c ? default : 2) ?? 9
    I32(r)
    I32((c ? default : 2) ?? 9)
    I32((c ? 2 : default) ?? 9)
    U32((c ? default : 2) ?? 9)
    Opt((c ? default : 2) ?? 9)
    I64((c ? default : 2) ?? 9)
    Obj((c ? default : 2) ?? 9)
    Flag((c ? default : false) ?? true)
    Pt((c ? default : Point6934(2)) ?? Point6934(9))
    Gen[int32]((c ? default : 2) ?? 9)
    Box6934((c ? default : 2) ?? 9)
    Derived6934(c)
    Console.Write(Convert.ToString((c ? default : 2) ?? 9) + ";")
    Console.Write((c ? default : 2) ?? 9)
    Console.Write(";")
    let a = []int32{0, 10, 20, 30, 40, 50, 60, 70, 80, 90}
    Console.Write("${a[(c ? default : 2) ?? 9]};")
    let l = List[int32]()
    l.Add((c ? default : 2) ?? 9)
    I32((if c { default } else { 2 }) ?? 9)
    I32((switch c { case true: default default: 2 }) ?? 9)
    let act Action[int32] = (x int32) -> Console.Write("${x};")
    act((c ? default : l[0]) ?? 9)
    Console.WriteLine()
}
func Main() {
    Run(true)
    Run(false)
}`
        let expected = "9;9;2;9;9;9;9;True;9;9;9;9;9;9;90;9;9;9;\n" + "2;2;9;2;2;2;2;False;2;2;2;2;2;2;20;2;2;2;\n"
        Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
    }

    @Fact
    func Argument_WithAwaitInRightOperand_KeepsTheZeroOfTheLeftOperand() {
        let source = `package P6934Await
import System
import System.Threading.Tasks
func I32(x int32) { Console.Write("${x};") }
func I64(x int64) { Console.Write("${x};") }
async func Five() int32 {
    await Task.Yield()
    return 5
}
async func Run(c bool) {
    let r int32 = (c ? 0 : default) ?? await Five()
    I32(r)
    I32((if c { 0 } else { default }) ?? await Five())
    I32((c ? 0 : default) ?? await Five())
    I64((c ? 0 : default) ?? await Five())
}
func Main() {
    Run(true).Wait()
    Run(false).Wait()
}`
        Assert.Equal("0;0;0;0;5;5;5;5;", CompileAndRun(source))
    }

    /// Nothing else fixes `T`, so `default` keeps the type of its sibling and the
    /// left operand cannot be nil.
    @Fact
    func InferredTypeParameter_HasNoTarget_AndReportsGs0129() {
        let source = `package P6934Inferred
func Show[T](x T) { }
func Run(c bool) {
    Show((c ? default : 2) ?? 9)
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source)))
        let diagnostics = compilation.GlobalScope.Diagnostics.Concat(compilation.BoundProgram.Diagnostics)
        Assert.Equal("GS0129", Assert.Single(diagnostics).Id)
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6934_exe_").FullName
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
