// <copyright file="Issue6577DeterministicPdbPathTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import Xunit

/// Issue #6577: end-to-end `gsc` CLI tests for `/pathmap:` and
/// `/deterministic-source-paths`, verifying PE CodeView entries, Portable PDB
/// document names, and cross-directory byte-for-byte reproducibility.
open class Issue6577DeterministicPdbPathTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func Gsc_CrossDirectory_WithDeterministicAndPathMap_ProducesByteIdenticalPeAndPdb(topLevel bool) {
        let source = if topLevel {
            `import System
import System.Runtime.CompilerServices
func Caller(@CallerFilePath file string? = nil) string -> file ?? "missing"
Console.Write(Caller())
`
        } else {
            SampleSource
        }
        let target = if topLevel {
            "/target:exe"
        } else {
            "/target:library"
        }
        let root = Directory.CreateTempSubdirectory("gsc-6577-").FullName
        try {
            let dirA = Path.Combine(root, "alpha")
            let dirB = Path.Combine(root, "beta-much-longer-directory")
            let srcA = Path.Combine(dirA, "src", "Lib.gs")
            let srcB = Path.Combine(dirB, "src", "Lib.gs")
            Directory.CreateDirectory(Path.GetDirectoryName(srcA)!!)
            Directory.CreateDirectory(Path.GetDirectoryName(srcB)!!)
            File.WriteAllText(srcA, source)
            File.WriteAllText(srcB, source)

            let outA = Path.Combine(dirA, "out", "DetLib.dll")
            let outB = Path.Combine(dirB, "out", "DetLib.dll")
            let pdbA = Path.ChangeExtension(outA, ".pdb")
            let pdbB = Path.ChangeExtension(outB, ".pdb")
            let refA = Path.Combine(dirA, "ref", "DetLib.dll")
            let refB = Path.Combine(dirB, "ref", "DetLib.dll")

            let resA = RunGsc(
                "/out:" + outA,
                "/refout:" + refA,
                "/pdb:" + pdbA,
                target,
                "/assemblyname:DetLib",
                "/version:1.0.0.0",
                "/debug:portable",
                "/deterministic+",
                "/deterministic-source-paths+",
                "/pathmap:" + EscapePathMap(dirA) + "=/_/",
                srcA
            )
            Assert.True(resA.ExitCode == 0, resA.Output)
            let resB = RunGsc(
                "/out:" + outB,
                "/refout:" + refB,
                "/pdb:" + pdbB,
                target,
                "/assemblyname:DetLib",
                "/version:1.0.0.0",
                "/debug:portable",
                "/deterministic+",
                "/deterministic-source-paths+",
                "/pathmap:" + EscapePathMap(dirB) + "=/_/",
                srcB
            )
            Assert.True(resB.ExitCode == 0, resB.Output)

            let peA = File.ReadAllBytes(outA)
            let peB = File.ReadAllBytes(outB)
            let pdbBytesA = File.ReadAllBytes(pdbA)
            let pdbBytesB = File.ReadAllBytes(pdbB)
            let refBytesA = File.ReadAllBytes(refA)
            let refBytesB = File.ReadAllBytes(refB)

            Assert.Equal(Sha256Hex(peA), Sha256Hex(peB))
            Assert.Equal(Sha256Hex(pdbBytesA), Sha256Hex(pdbBytesB))
            Assert.Equal(Sha256Hex(refBytesA), Sha256Hex(refBytesB))

            let codeView = ReadCodeViewPath(peA)
            Assert.Equal("DetLib.pdb", codeView)
            Assert.DoesNotContain("alpha", codeView, StringComparison.OrdinalIgnoreCase)

            let docs = ReadDocumentNames(pdbBytesA)
            Assert.Equal([]string{"/_/src/Lib.gs"}, docs)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func Gsc_PathMap_SupportsRepeatableSwitchesLongestPrefixTrailingSlashesAndEscapes() {
        let root = Directory.CreateTempSubdirectory("gsc-6577-map-").FullName
        try {
            let specialDir = Path.Combine(root, "a,b=c")
            let nestedDir = Path.Combine(specialDir, "inner")
            Directory.CreateDirectory(nestedDir)
            let rootFile = Path.Combine(specialDir, "Root.gs")
            let nestedFile = Path.Combine(nestedDir, "Inner.gs")
            File.WriteAllText(rootFile, "package MapTest\n\nfunc RootVal() int32 -> 1\n")
            File.WriteAllText(nestedFile, "package MapTest\n\nfunc InnerVal() int32 -> RootVal() + 1\n")

            let outPath = Path.Combine(root, "MapTest.dll")
            let pdbPath = Path.Combine(root, "MapTest.pdb")
            let exit = Program.Main(
                []string{
                    "/out:" + outPath,
                    "/pdb:" + pdbPath,
                    "/target:library",
                    "/debug:portable",
                    "/deterministic+",
                    "/pathmap:" + EscapePathMap(specialDir) + "=/_/root/",
                    "/pathmap:" + EscapePathMap(nestedDir) + "/=/_/nested",
                    rootFile,
                    nestedFile
                }
            )
            Assert.Equal(0, exit)
            Assert.Equal("MapTest.pdb", ReadCodeViewPath(File.ReadAllBytes(outPath)))
            let docs = ReadDocumentNames(File.ReadAllBytes(pdbPath))
            Assert.Contains("/_/root/Root.gs", docs)
            Assert.Contains("/_/nested/Inner.gs", docs)
            for doc in docs {
                Assert.DoesNotContain("a,b=c", doc, StringComparison.Ordinal)
            }
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func Gsc_DeterministicSourcePaths_WithoutPathMap_EmitsBareCodeView_WhileDefaultPreservesLocalPath() {
        let root = Directory.CreateTempSubdirectory("gsc-6577-dsp-").FullName
        try {
            let src = Path.Combine(root, "Program.gs")
            File.WriteAllText(src, SampleSource)

            let ciOut = Path.Combine(root, "Ci.dll")
            Assert.Equal(
                0,
                Program.Main(
                    []string{
                        "/out:" + ciOut,
                        "/target:library",
                        "/debug:portable",
                        "/deterministic+",
                        "/deterministic-source-paths+",
                        src
                    }
                )
            )
            Assert.Equal("Ci.pdb", ReadCodeViewPath(File.ReadAllBytes(ciOut)))

            let localOut = Path.Combine(root, "Local.dll")
            Assert.Equal(
                0,
                Program.Main([]string{"/out:" + localOut, "/target:library", "/debug:portable", "/deterministic+", src})
            )
            let localCodeView = ReadCodeViewPath(File.ReadAllBytes(localOut))
            Assert.True(Path.IsPathRooted(localCodeView), "expected rooted local CodeView path, got: $localCodeView")
            Assert.EndsWith("Local.pdb", localCodeView, StringComparison.Ordinal)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Theory
    @InlineData("/pathmap:")
    @InlineData("/pathmap:missing-equals")
    @InlineData("/pathmap:=/target")
    @InlineData("/pathmap:/source=")
    @InlineData("/pathmap:/source=/a=b")
    func Gsc_PathMap_Malformed_ReturnsError(flag string) {
        using let err = StringWriter()
        let prevErr = Console.Error
        Console.SetError(err)
        try {
            let exit = Program.Main([]string{flag, "a.gs"})
            Assert.NotEqual(0, exit)
            Assert.Contains("/pathmap", err.ToString())
        } finally {
            Console.SetError(prevErr)
        }
    }

    shared {
        private const SampleSource string = `package DetLib

func Compute(x int32) int32 {
    let doubled = x * 2
    return doubled + 1
}
`

        private func EscapePathMap(value string) string -> value.Replace(",", ",,").Replace("=", "==")

        private func RunGsc(arguments ...string)(ExitCode int32, Output string) {
            let start = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            start.ArgumentList.Add(typeof(Program).Assembly.Location)
            for arg in arguments {
                start.ArgumentList.Add(arg)
            }
            using let process = Process.Start(start)!!
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            process.WaitForExit()
            return (process.ExitCode, stdoutTask.Result + stderrTask.Result)
        }

        private func Sha256Hex(bytes []uint8) string -> Convert.ToHexString(SHA256.HashData(bytes))

        private func ReadCodeViewPath(peBytes []uint8) string {
            using let reader = PEReader(MemoryStream(peBytes))
            let entry = reader
                .ReadDebugDirectory()
                .Single((e DebugDirectoryEntry) -> e.Type == DebugDirectoryEntryType.CodeView)
            return reader.ReadCodeViewDebugDirectoryData(entry).Path
        }

        private func ReadDocumentNames(pdbBytes []uint8) []string {
            using let provider = MetadataReaderProvider.FromPortablePdbStream(MemoryStream(pdbBytes))
            let reader = provider.GetMetadataReader()
            let names = List[string]()
            for handle in reader.Documents {
                names.Add(reader.GetString(reader.GetDocument(handle).Name))
            }
            return names.ToArray()
        }
    }
}
