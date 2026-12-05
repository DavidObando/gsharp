// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import System
import System.Collections.Generic
import System.IO
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import Xunit

/// ADR-0232 Slice 3 (#6400): Runtime Async conformance regressions and test-harness switch contract.
@Collection("ConsoleCapture")
public class Adr0232RuntimeAsyncSlice3Tests {
    private const MethodImplAsyncFlag int32 = 0x2000

    private const BoneInfoPrelude string = `package Probe.Slice3.FixedBuffer

import System
import System.Threading.Tasks

unsafe struct BoneInfo {
    fixed Name [16]int8
}

func MakeBone() BoneInfo -> BoneInfo{}

async func NextIndex() int32 {
    await Task.Yield()
    return 0
}
`

    @Theory
    @InlineData("let p *int8 = MakeBone().Name\n    await Task.Yield()\n    return int32(p[0])")
    @InlineData("return int32((MakeBone().Name)[await NextIndex()])")
    @InlineData("return int32(((b, 0).Item1.Name)[await NextIndex()])")
    func RuntimeAsync_TemporaryFixedBufferDecayAcrossAwait_ReportsGs0638(statement string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_adr0232_s3_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "fixed_decay.gs")
            let outPath = Path.Combine(tempDir, "fixed_decay.dll")
            let source = BoneInfoPrelude + `unsafe async func Bad(b BoneInfo) int32 {
    ` + statement + `
}`
            File.WriteAllText(srcPath, source)
            let (exitCode, output) = RunGsc([]string{"/out:" + outPath, "/target:library", "/runtime-async+", srcPath})
            Assert.NotEqual(0, exitCode)
            Assert.Contains("error GS0638:", output, StringComparison.Ordinal)
            Assert.DoesNotContain("error GS9998:", output, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    @Fact
    func CommandLine_RuntimeAsyncFlagSeen_TracksExplicitOverridesWithoutEnablingDefault() {
        let unset = Program.ParseCommandLine([]string{"a.gs"})
        Assert.False(unset.RuntimeAsync)
        Assert.False(unset.RuntimeAsyncFlagSeen)

        let explicitOn = Program.ParseCommandLine([]string{"/runtime-async+", "a.gs"})
        Assert.True(explicitOn.RuntimeAsync)
        Assert.True(explicitOn.RuntimeAsyncFlagSeen)

        let explicitOff = Program.ParseCommandLine([]string{"/runtime-async-", "a.gs"})
        Assert.False(explicitOff.RuntimeAsync)
        Assert.True(explicitOff.RuntimeAsyncFlagSeen)

        let longOff = Program.ParseCommandLine([]string{"--runtime-async=off", "a.gs"})
        Assert.False(longOff.RuntimeAsync)
        Assert.True(longOff.RuntimeAsyncFlagSeen)
    }

    @Fact
    func TestHarnessEnvVar_EnablesRuntimeAsyncByDefault_AndRespectsExplicitRuntimeAsyncMinus() {
        let tempDir = Directory.CreateTempSubdirectory("gs_adr0232_s3_env_").FullName
        let previous = Environment.GetEnvironmentVariable(RuntimeAsyncTestHarness.EnvVarName)
        try {
            let srcPath = Path.Combine(tempDir, "probe.gs")
            let defaultOut = Path.Combine(tempDir, "probe_default.dll")
            let explicitOffOut = Path.Combine(tempDir, "probe_off.dll")
            File.WriteAllText(srcPath, `package Probe.Slice3.Env
import System.Threading.Tasks
public async func Work(x int32) int32 {
    await Task.Yield()
    return x + 1
}`)

            Environment.SetEnvironmentVariable(RuntimeAsyncTestHarness.EnvVarName, "1")
            let (defaultExit, defaultLog) = RunGsc([]string{"/out:" + defaultOut, "/target:library", srcPath})
            Assert.True(defaultExit == 0, defaultLog)
            Assert.True(HasMethodImplAsync(defaultOut, "<Program>", "Work"))

            let (offExit, offLog) = RunGsc(
                []string{"/out:" + explicitOffOut, "/target:library", "/runtime-async-", srcPath}
            )
            Assert.True(offExit == 0, offLog)
            Assert.False(HasMethodImplAsync(explicitOffOut, "<Program>", "Work"))
        } finally {
            Environment.SetEnvironmentVariable(RuntimeAsyncTestHarness.EnvVarName, previous)
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    shared {
        private func RunGsc(args[]string)(ExitCode int32, Output string) {
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exitCode int32
            try {
                exitCode = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return (exitCode, stdout.ToString() + stderr.ToString())
        }

        private func HasMethodImplAsync(assemblyPath string, typeName string, methodName string) bool {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) == methodName {
                        return (int32(methodDef.ImplAttributes) & MethodImplAsyncFlag) != 0
                    }
                }
            }
            throw InvalidOperationException("Method $typeName.$methodName not found in $assemblyPath")
        }
    }
}
