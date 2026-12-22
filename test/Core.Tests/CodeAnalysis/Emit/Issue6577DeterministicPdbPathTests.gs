// <copyright file="Issue6577DeterministicPdbPathTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import Xunit

/// Issue #6577: deterministic CodeView PDB paths and `/pathmap:` Portable PDB
/// document remapping in `GSharp.Core`.
open class Issue6577DeterministicPdbPathTests {
    @Fact
    func SourcePathMapper_TryParsePathMap_ParsesMultipleEntriesTrailingCommasAndEscapes() {
        Assert.True(
            SourcePathMapper.TryParsePathMap("/work/a,,1==x=/_/a,,1==x,/work/b=/_/b,", out var entries, out var error),
            error ?? string.Empty
        )
        Assert.Null(error)
        Assert.Equal(2, entries.Count)
        Assert.Equal("/work/a,1=x", entries[0].Key)
        Assert.Equal("/_/a,1=x", entries[0].Value)
        Assert.Equal("/work/b", entries[1].Key)
        Assert.Equal("/_/b", entries[1].Value)
    }

    @Theory
    @InlineData("")
    @InlineData(",")
    @InlineData("noequals")
    @InlineData("=/target")
    @InlineData("/source=")
    @InlineData("/source=/target=extra")
    @InlineData("/ok=/_,bad")
    func SourcePathMapper_TryParsePathMap_RejectsMalformedSpecs(spec string) {
        Assert.False(SourcePathMapper.TryParsePathMap(spec, out var entries, out var error))
        Assert.False(string.IsNullOrWhiteSpace(error))
    }

    @Fact
    func SourcePathMapper_MapPath_PrefersLongestDirectoryPrefixAndNormalizesSlashes() {
        let pathMap = ImmutableArray.Create(
            KeyValuePair[string, string]("/repo", "/_/root"),
            KeyValuePair[string, string]("/repo/sub/", "/_/sub"),
            KeyValuePair[string, string]("/repo/sub", "/_/duplicate-ignored"),
            KeyValuePair[string, string]("C:\\work\\proj\\", "/_/win")
        )
        Assert.Equal("/_/sub/File.gs", SourcePathMapper.MapPath("/repo/sub/File.gs", pathMap))
        Assert.Equal("/_/root/other/File.gs", SourcePathMapper.MapPath("/repo/other/File.gs", pathMap))
        // Directory boundary: /repo must not match /repo2.
        Assert.Equal("/repo2/File.gs", SourcePathMapper.MapPath("/repo2/File.gs", pathMap))
        // Windows-style separators normalize to forward slashes on mapped output.
        Assert.Equal("/_/win/src/File.gs", SourcePathMapper.MapPath("C:\\work\\proj\\src\\File.gs", pathMap))
    }

    @Fact
    func Emit_DeterministicSourcePaths_EmitsBareCodeViewPath_WhileDefaultRemainsAbsolute() {
        let source = SourceText.From(SampleProgram, "/local/checkout/Program.gs")
        let pdbPath = Path.Combine("relative", "dir", "Sample.pdb")

        let ciPe = EmitPeAndPdb(
            source,
            DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                PdbFilePath: pdbPath,
                Deterministic: true,
                DeterministicSourcePaths: true
            }
        ).Pe
        Assert.Equal("Sample.pdb", ReadCodeViewPath(ciPe))

        let localPe = EmitPeAndPdb(
            source,
            DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                PdbFilePath: pdbPath,
                Deterministic: true,
                DeterministicSourcePaths: false
            }
        ).Pe
        let localCodeView = ReadCodeViewPath(localPe)
        Assert.True(Path.IsPathRooted(localCodeView), "expected rooted local CodeView path, got: $localCodeView")
        Assert.EndsWith("Sample.pdb", localCodeView, StringComparison.Ordinal)
    }

    @Fact
    func Emit_WithPathMap_ProducesByteIdenticalPeAndPdbAcrossDirectories() {
        let buildA = EmitPeAndPdb(
            SourceText.From(SampleProgram, "/workspace/dir-a/src/Main.gs"),
            DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                PdbFilePath: "/workspace/dir-a/obj/App.pdb",
                Deterministic: true,
                DeterministicSourcePaths: true,
                PathMap: ImmutableArray.Create(KeyValuePair[string, string]("/workspace/dir-a", "/_/"))
            }
        )
        let buildB = EmitPeAndPdb(
            SourceText.From(SampleProgram, "/another/much/longer/dir-b/src/Main.gs"),
            DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                PdbFilePath: "/another/much/longer/dir-b/obj/App.pdb",
                Deterministic: true,
                DeterministicSourcePaths: true,
                PathMap: ImmutableArray.Create(KeyValuePair[string, string]("/another/much/longer/dir-b", "/_/"))
            }
        )
        Assert.Equal(buildA.Pe, buildB.Pe)
        Assert.Equal(buildA.Pdb, buildB.Pdb)
        Assert.Equal("App.pdb", ReadCodeViewPath(buildA.Pe))
        Assert.Equal([]string{"/_/src/Main.gs"}, ReadDocumentNames(buildA.Pdb))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Compilation_RebindsCallerFilePathWhenPathMapChanges(fork bool) {
        let source = `package App
import System.Runtime.CompilerServices

func CallerFile(@CallerFilePath path string? = nil) string -> path ?? ""
class Reader {
    var File string = CallerFile()
    func ReadCallerFile() string -> CallerFile()
}
`
        using let references = ReferenceResolver.Default()
        let original = SyntaxTree.Parse(SourceText.From(SampleProgram, "/dirA/Other.gs"))
        using let compilation = Compilation(
            references,
            SyntaxTree.Parse(SourceText.From(source, "/dirA/Main.gs")),
            original
        ){
            IsLibrary = true,
            IncrementalBodyReuse = true,
            DebugInformation = DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                Deterministic: true,
                DeterministicSourcePaths: true,
                PathMap: ImmutableArray.Create(KeyValuePair[string, string]("/dirA", "/_a/"))
            }
        }

        using let firstPe = MemoryStream()
        using let firstPdb = MemoryStream()
        let firstResult = compilation.Emit(
            peStream: firstPe,
            pdbStream: firstPdb,
            refStream: nil,
            assemblyName: "App",
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(firstResult.Success, string.Join("\n", firstResult.Diagnostics.Select((d Diagnostic) -> d.Message)))
        Assert.Contains(
            Encoding.Latin1.GetString(Encoding.Unicode.GetBytes("/_a/Main.gs")),
            Encoding.Latin1.GetString(firstPe.ToArray()),
            StringComparison.Ordinal
        )

        let updated = SyntaxTree.Parse(SourceText.From(SampleProgram.Replace("a + b", "a - b"), "/dirA/Other.gs"))
        using let successor = if fork {
            compilation.Fork(original, updated)
        } else {
            compilation
        }
        successor.DebugInformation!!.PathMap = ImmutableArray.Create(KeyValuePair[string, string]("/dirA", "/_b/"))
        using let secondPe = MemoryStream()
        using let secondPdb = MemoryStream()
        let secondResult = successor.Emit(
            peStream: secondPe,
            pdbStream: secondPdb,
            refStream: nil,
            assemblyName: "App",
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(
            secondResult.Success,
            string.Join("\n", secondResult.Diagnostics.Select((d Diagnostic) -> d.Message))
        )
        let image = Encoding.Latin1.GetString(secondPe.ToArray())
        Assert.Contains(
            Encoding.Latin1.GetString(Encoding.Unicode.GetBytes("/_b/Main.gs")),
            image,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain(
            Encoding.Latin1.GetString(Encoding.Unicode.GetBytes("/_a/Main.gs")),
            image,
            StringComparison.Ordinal
        )
    }

    @Fact
    func Compilation_Fork_PreservesDeterministicSourcePathsAndPathMap() {
        let pathMap = ImmutableArray.Create(KeyValuePair[string, string]("/dirA", "/_/"))
        let originalTree = SyntaxTree.Parse(SourceText.From(SampleProgram, "/dirA/Main.gs"))
        let updatedTree = SyntaxTree.Parse(SourceText.From(SampleProgram + "\n", "/dirA/Main.gs"))
        let compilation = Compilation(originalTree){
            DebugInformation = DebugInformationOptions{
                Format: DebugInformationFormat.Portable,
                Deterministic: true,
                DeterministicSourcePaths: true,
                PathMap: pathMap
            }
        }
        using let forked = compilation.Fork(originalTree, updatedTree)
        Assert.True(forked.DebugInformation!!.DeterministicSourcePaths)
        Assert.Equal(pathMap, forked.DebugInformation!!.PathMap)
    }

    shared {
        private const SampleProgram string = `package App

func Add(a int32, b int32) int32 {
    return a + b
}
`

        private func EmitPeAndPdb(source SourceText, options DebugInformationOptions)(Pe[]uint8, Pdb[]uint8) {
            using let peStream = MemoryStream()
            using let pdbStream = MemoryStream()
            let compilation = Compilation(SyntaxTree.Parse(source)){IsLibrary = true, DebugInformation = options}
            let result = compilation.Emit(
                peStream: peStream,
                pdbStream: pdbStream,
                refStream: nil,
                assemblyName: "App",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.Message)))
            return (peStream.ToArray(), pdbStream.ToArray())
        }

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
