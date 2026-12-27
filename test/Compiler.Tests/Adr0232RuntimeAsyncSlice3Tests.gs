// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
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
            let (exitCode, output) = RunGsc(
                BuildNet11GscArgs([]string{"/out:" + outPath, "/target:library", "/runtime-async+", srcPath})
            )
            Assert.NotEqual(0, exitCode)
            Assert.Contains("error GS0638:", output, StringComparison.Ordinal)
            Assert.DoesNotContain("error GS9998:", output, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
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
            let (defaultExit, defaultLog) = RunGsc(
                BuildNet11GscArgs([]string{"/out:" + defaultOut, "/target:library", srcPath})
            )
            Assert.True(defaultExit == 0, defaultLog)
            Assert.True(HasMethodImplAsync(defaultOut, "<Program>", "Work"))

            let (offExit, offLog) = RunGsc(
                BuildNet11GscArgs([]string{"/out:" + explicitOffOut, "/target:library", "/runtime-async-", srcPath})
            )
            Assert.True(offExit == 0, offLog)
            Assert.False(HasMethodImplAsync(explicitOffOut, "<Program>", "Work"))
        } finally {
            Environment.SetEnvironmentVariable(RuntimeAsyncTestHarness.EnvVarName, previous)
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    shared {
        private func BuildNet11GscArgs(baseArgs []string) []string {
            let args = List[string](baseArgs)
            args.Add("/targetframework:net11.0")
            for reference in LocateNet11ReferencePaths() {
                args.Add("/r:" + reference)
            }
            return args.ToArray()
        }

        private func LocateNet11ReferencePaths() []string {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dotnet"))
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add("/opt/homebrew/opt/dotnet/libexec")
            candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory
                    .GetDirectories(packRoot, "11.*")
                    .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                    let refDir = Path.Combine(dir, "ref", "net11.0")
                    if Directory.Exists(refDir) {
                        let dlls = Directory.GetFiles(refDir, "*.dll")
                        Array.Sort(dlls, StringComparer.Ordinal)
                        if dlls.Length > 0 {
                            return dlls
                        }
                    }
                }
            }
            if Environment.Version.Major >= 11 {
                return ReferenceClosure.TrustedPlatformAssemblies().ToArray()
            }
            throw InvalidOperationException(
                "Could not locate .NET 11 reference pack (packs/Microsoft.NETCore.App.Ref/11.*/ref/net11.0)."
            )
        }

        private func RunGsc(args []string)(ExitCode int32, Output string) {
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
