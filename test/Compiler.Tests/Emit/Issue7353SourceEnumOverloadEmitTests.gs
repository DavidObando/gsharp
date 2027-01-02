// <copyright file="Issue7353SourceEnumOverloadEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import Xunit

/// Issue #7353: a source enum argument does not convert to a numeric parameter of an imported method.
/// Each positive test compiles with `gsc`, verifies the IL, then runs the program.
open class Issue7353SourceEnumOverloadEmitTests {
    @Fact
    func SourceEnum_Argument_Prints_Its_Name_At_Imported_Overloads() {
        let source = `package Test
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading

enum E { A, B }

class Failure : Exception {
    init(e E) : base(String.Concat(e)) {
    }
}

Console.WriteLine(E.B)
Console.Write(E.B)
Console.WriteLine()
Console.WriteLine(Convert.ToString(E.B))
Console.WriteLine(String.Concat(E.B))
Console.WriteLine("${E.B}")
Console.WriteLine(StringBuilder().Append(E.B).Insert(0, E.A).ToString())
Console.WriteLine(String.Format("{0}", E.B))
var n E? = E.B
Console.WriteLine(n)
Console.WriteLine(Convert.ToString(n))
let writer = StringWriter()
writer.Write(E.B)
Console.WriteLine(writer.ToString())
Console.WriteLine(Failure(E.B).Message)
var current = E.A
Interlocked.Exchange(&current, E.B)
Console.WriteLine(current)
Console.WriteLine(Convert.ToInt32(E.B))
let list = List[E]()
list.Add(E.B)
Console.WriteLine(list[0])
let byKey = Dictionary[E, E]()
byKey[E.B] = E.A
Console.WriteLine(byKey[E.B])`
        let output = CompileAndRun(source)
        let lines = []string{"B", "B", "B", "B", "B", "AB", "B", "B", "B", "B", "B", "B", "1", "B", "A", ""}
        Assert.Equal(string.Join(Environment.NewLine, lines), output)
    }

    @Fact
    func SourceEnum_Keeps_A_Numeric_Parameter_When_No_Other_Form_Applies() {
        let source = `package Test
import System
import System.Collections.Generic

enum E { A, B }

Console.WriteLine(Math.Abs(E.B))
Console.WriteLine(List[E](E.B).Capacity)`
        let output = CompileAndRun(source)
        Assert.Equal("1${Environment.NewLine}1${Environment.NewLine}", output)
    }

    shared {
        private func CompileAndRun(source string) string {
            let (exitCode, stdout, stderr) = CompileAndRunRaw(source)
            Assert.True(exitCode == 0, (`gsc/exec failed (exit ` + "$exitCode" + `):
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
            return stdout
        }

        private func CompileAndRunRaw(source string)(ExitCode int32, Stdout string, Stderr string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue7353_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0"}
                for reference in TrustedPlatformAssemblies() {
                    args.Add("/reference:" + reference)
                }
                args.Add("/nowarn:GS9100")
                args.Add(srcPath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                if compileExit != 0 {
                    return (compileExit, compileOut.ToString(), compileErr.ToString())
                }
                IlVerifier.Verify(outPath)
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
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                return (
                    proc.ExitCode,
                    stdout.ReplaceLineEndings(Environment.NewLine),
                    stderr.ReplaceLineEndings(Environment.NewLine)
                )
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func TrustedPlatformAssemblies() sequence[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                yield break
            }
            for path in tpa.Split(Path.PathSeparator) {
                if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                    yield path
                }
            }
        }
    }
}
