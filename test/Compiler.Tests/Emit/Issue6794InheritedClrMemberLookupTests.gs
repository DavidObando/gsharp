// <copyright file="Issue6794InheritedClrMemberLookupTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issues #6794, #6795 and #6793: members a G# class inherits from an imported
/// base class bind like members of a G# base. Lambda arguments take their
/// type from the inherited parameter, a wrong argument reports GS0154 naming
/// the parameter, and an inherited property can be the receiver of a write
/// without `this.`.
open class Issue6794InheritedClrMemberLookupTests {
    /// #6794: every lambda row of the issue compiles and runs.
    @Fact
    func LambdaArgumentsToInheritedImportedMethods_Run() {
        const source = `package i6794lambda
import System
import System.Collections.Generic

class Numbers : List[int32] {
    func Print() {
        ForEach(x -> { Console.Write("p$x ") })
    }
}

func Main() {
    let seen = HashSet[int32]()
    let numbers = Numbers()
    numbers.Add(0)
    numbers.Add(7)
    numbers.Print()
    numbers.ForEach(x -> { Console.Write("u$x ") })
    numbers.ForEach((x int32) -> {
        if x == 0 { return }
        seen.Add(x)
    })
    Console.WriteLine(seen.Count)
}`
        Assert.Equal("p0 p7 u0 u7 1${Environment.NewLine}", CompileAndRun(source))
    }

    /// #6793: an inherited imported property is the receiver of a member or
    /// index write without `this.`.
    @Fact
    func InheritedPropertyAsWriteReceiver_Runs() {
        const source = `package i6793write
import System
import System.IO

class Log : StreamWriter {
    init() : base(MemoryStream()) { }
    func Rewind() {
        this.BaseStream.Position = 0
        BaseStream.Position += 0
        BaseStream.Position = 0
    }
}

class Failure : Exception {
    func Tag() {
        this.Data["code"] = 1
        Data["code"] = 2
    }
}

func Main() {
    let log = Log()
    log.BaseStream.WriteByte(1)
    log.Rewind()
    let failure = Failure()
    failure.Tag()
    Console.WriteLine("${log.BaseStream.Position} ${failure.Data["code"]}")
}`
        Assert.Equal("0 2${Environment.NewLine}", CompileAndRun(source))
    }

    /// #6793: a bare inherited imported member is the receiver of a
    /// multi-index write, as `this.<member>` is.
    @Fact
    func InheritedMultiIndexWriteReceiver_MatchesQualified() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace Grid6793 {
    public class Matrix {
        private readonly int[,] cells = new int[2, 2];
        public int this[int row, int column] { get => cells[row, column]; set => cells[row, column] = value; }
    }
    public class Board {
        public int[,] Grid { get; } = new int[2, 2];
        public Matrix Cells { get; } = new Matrix();
    }
}`, "Grid6793")
        let consumer = fixture.Compile(`import System
import Grid6793

class Game : Board {
    func Qualified() {
        this.Grid[0, 1] = 1
        this.Cells[1, 0] = 2
    }
    func Bare() {
        Grid[1, 1] = 3
        Cells[0, 0] = 4
    }
}

let game = Game()
game.Qualified()
game.Bare()
Console.WriteLine("${game.Grid[0, 1]} ${game.Cells[1, 0]} ${game.Grid[1, 1]} ${game.Cells[0, 0]}")`, "game6793", true, "/r:" +
            producer)
        Assert.Equal("1 2 3 4\n", fixture.Run(consumer))
    }

    /// #6795: a generic imported candidate, at any argument count, leaves the
    /// call to GS0159 rather than reporting the count.
    @Fact
    func GenericCandidateWithWrongArity_ReportsGS0159() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6795_generic_").FullName
        try {
            let (exit, log) = Compile(
                Path.Combine(tempDir, "test.gs"),
                Path.Combine(tempDir, "test.dll"),
                `package i6795generic
import System.Collections.Generic

class Numbers : List[int32] {
    func Fill() {
        ConvertAll()
    }
}`
            )
            Assert.NotEqual(0, exit)
            Assert.Contains("error GS0159", log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0144", log, StringComparison.Ordinal)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// #6795: a call to an imported method that no candidate accepts reports
    /// what the same call to a G# method reports.
    /// @param fill The body of `Numbers.Fill`.
    /// @param call The call in `Main`.
    /// @param expected The diagnostic the log must contain.
    @Theory
    @MemberData("WrongArgumentCases")
    func WrongArgumentToImportedMethod_ReportsTheGsharpDiagnostic(fill string, call string, expected string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6795_").FullName
        try {
            let source = `package i6795wrong
import System
import System.Collections.Generic

class Numbers : List[int32] {
    func Fill() {
        ` + fill + `
    }
}

func Main() {
    ` + call + `
}`
            let (exit, log) = Compile(Path.Combine(tempDir, "test.gs"), Path.Combine(tempDir, "test.dll"), source)
            Assert.NotEqual(0, exit)
            Assert.Contains(expected, log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0130", log, StringComparison.Ordinal)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        /// Each row of the issue's table: a call that must report GS0154 naming
        /// the parameter and both types, or the arity/overload diagnostic an
        /// equivalent G# call reports, instead of GS0159/GS0130.
        func WrongArgumentCases() sequence[[]object] {
            yield []object{
                "",
                "List[int32]().Add(\"one\")",
                "error GS0154: Parameter 'item' requires a value of type 'int32' but was given a value of type 'string'."
            }
            yield []object{
                "",
                "Numbers().Add(\"one\")",
                "error GS0154: Parameter 'item' requires a value of type 'int32' but was given a value of type 'string'."
            }
            yield []object{
                "Add(\"one\")",
                "Numbers().Fill()",
                "(7,13,7,18): error GS0154: Parameter 'item' requires a value of type 'int32' but was given a value of type 'string'."
            }
            yield []object{
                "",
                "List[int32]().Add(1, 2)",
                "error GS0144: Function 'Add' requires 1 arguments but was given 2."
            }
            yield []object{
                "Add(1, 2)",
                "Numbers().Fill()",
                "(7,9,7,18): error GS0144: Function 'Add' requires 1 arguments but was given 2."
            }
            yield []object{
                "",
                "Math.Max(\"a\", 1)",
                "error GS0267: No overload of 'Max' is applicable to the given argument list."
            }
        }

        private func Compile(srcPath string, dllPath string, source string)(Exit int32, Log string) {
            File.WriteAllText(srcPath, source)
            let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
            using let writer = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(writer)
            Console.SetError(writer)
            try {
                return (Program.Main(args), writer.ToString())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
        }

        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6794_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                let (compileExit, log) = Compile(srcPath, dllPath, source)
                Assert.True(compileExit == 0, "gsc failed:\n" + log)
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
