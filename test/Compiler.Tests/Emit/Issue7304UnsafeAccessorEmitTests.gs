// <copyright file="Issue7304UnsafeAccessorEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import Xunit

/// Issue #7304 / ADR-0248: an `@UnsafeAccessor` declaration emits a method
/// with no IL body and no `ImplMap`, and the runtime supplies the access.
open class Issue7304UnsafeAccessorEmitTests {
    @Fact
    func EveryAccessorKind_ReachesThePrivateMember() {
        const source = `package P
import System
import System.Runtime.CompilerServices

class Target {
    private var value int32

    private init(seed int32) {
        value = seed
    }

    private func Twice(by int32) int32 -> value * 2 + by

    shared {
        private var total int32

        private func Echo(text string) string -> text

        func Create() Target -> Target(1)

        func ReadTotal() int32 -> total
    }

    func Read() int32 -> value
}

@UnsafeAccessor(UnsafeAccessorKind.Constructor)
func NewTarget(seed int32) Target;

@UnsafeAccessor(UnsafeAccessorKind.Method, Name = "Twice")
func CallTwice(target Target, by int32) int32;

@UnsafeAccessor(UnsafeAccessorKind.StaticMethod, Name = "Echo")
func CallEcho(target Target?, text string) string;

@UnsafeAccessor(UnsafeAccessorKind.Field, Name = "value")
func ValueField(target Target) ref int32;

@UnsafeAccessor(UnsafeAccessorKind.StaticField, Name = "total")
func TotalField(target Target?) ref int32;

func Main() {
    let created = NewTarget(20)
    Console.WriteLine(created.Read())
    Console.WriteLine(CallTwice(created, 2))
    Console.WriteLine(CallEcho(nil, "echo"))
    ValueField(created) = 7
    Console.WriteLine(created.Read())
    TotalField(nil) = 9
    TotalField(nil) += 1
    Console.WriteLine(Target.ReadTotal())
}
`
        let tempDir = Directory.CreateTempSubdirectory("gs_unsafe_accessor_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            Compile(srcPath, outPath)
            IlVerifier.Verify(outPath)
            AssertBodyless(outPath)
            Assert.Equal("20\n42\necho\n7\n10\n", Run(outPath, tempDir))
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    shared {
        private func AssertBodyless(outPath string) {
            using let pe = PEReader(File.OpenRead(outPath))
            let md = pe.GetMetadataReader()
            var found = 0
            for handle in md.MethodDefinitions {
                let method = md.GetMethodDefinition(handle)
                let name = md.GetString(method.Name)
                if name != "NewTarget" &&
                    name != "CallTwice" &&
                    name != "CallEcho" &&
                    name != "ValueField" &&
                    name != "TotalField" {
                    continue
                }
                found++
                Assert.Equal(0, method.RelativeVirtualAddress)
                Assert.True(method.GetImport().Module.IsNil, name)
            }
            Assert.Equal(5, found)
        }

        private func Compile(srcPath string, outPath string) {
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(
                    []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                )
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(compileExit == 0, "$compileOut$compileErr")
        }

        private func Run(outPath string, workingDirectory string) string {
            let psi = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = workingDirectory
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(Path.ChangeExtension(outPath, ".runtimeconfig.json"))
            psi.ArgumentList.Add(outPath)
            using let proc Process? = Process.Start(psi)
            let stdout = proc!!.StandardOutput.ReadToEnd()
            let stderr = proc!!.StandardError.ReadToEnd()
            Assert.True(proc!!.WaitForExit(30_000), "dotnet exec timed out")
            Assert.True(proc!!.ExitCode == 0, "$stdout$stderr")
            return stdout.ReplaceLineEndings("\n")
        }
    }
}
