// <copyright file="DocCodeBlockTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.LanguageConformance

import GSharp.Compiler
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Text.RegularExpressions
import Xunit

/// Issue #6524: every `gsharp` block in the `next` documentation
/// (`website/docs`) is an example for the in-tree compiler, so it must
/// compile with it. At release time, `DocCheckSettings` points the check at the
/// new `versioned_docs` snapshot and the released SDK it pins; only
/// `DocumentationBlock_Compiles` runs then, because the other facts are about `next`. Setup a block needs (imports, names from elsewhere on the
/// page) is written in the block and hidden with `// hide-start` /
/// `// hide-end`; REPL transcripts are checked by `DocTranscriptTests`; a block
/// the check cannot build is marked `nocheck`, and that list is pinned.
open class DocCodeBlockTests {
    @Theory
    @MemberData("SourceBlocks")
    func DocumentationBlock_Compiles(key string) {
        let block = BlocksByKey[key]
        let program = Compile(block, "exe")
        if program.ExitCode == 0 {
            return
        }
        // A block of declarations has no entry point; it compiles as a library.
        if program.DiagnosticIds.Length > 0 && program.DiagnosticIds.All((id string) -> id == "GS0634") {
            let library = Compile(block, "library")
            Assert.True(library.ExitCode == 0, "$key does not compile as a library:\n${library.Output}")
            return
        }
        Assert.True(false, "$key does not compile:\n${program.Output}")
    }

    @Fact
    func Discovery_IsNonVacuous() {
        let blocks = Blocks()
        Assert.True(
            blocks.Count >= MinimumBlockCount,
            "Expected at least $MinimumBlockCount documentation blocks, found ${blocks.Count}."
        )
        Assert.Contains(blocks, (block DocCodeBlock) -> block.IsTranscript)
    }

    /// Exemptions cannot grow silently: each `nocheck` page is listed here.
    @Fact
    func ExemptBlocks_ArePinned() {
        let pages = Blocks()
            .Where((block DocCodeBlock) -> block.IsExempt)
            .Select((block DocCodeBlock) -> block.Page)
            .OrderBy((page string) -> page, StringComparer.Ordinal)
            .ToArray()
        Assert.Equal(ExemptPages, pages)
    }

    /// A block titled `samples/X.gs` is an excerpt of that sample: its code
    /// lines appear in the sample in the same order. Comments and blank lines
    /// are not compared, so an excerpt may annotate or shorten the sample.
    @Fact
    func TitledSampleBlocks_AreExcerptsOfTheirSample() {
        let root = RepositoryRootMarker.Locate(Path.GetDirectoryName(typeof(DocCodeBlockTests).Assembly.Location))!!
        let titled = Blocks().Where((block DocCodeBlock) -> DocCodeBlocks.TitledSample(block.Info) != nil).ToArray()
        Assert.NotEmpty(titled)
        for block in titled {
            let samplePath = Path.Combine(root, DocCodeBlocks.TitledSample(block.Info)!!)
            Assert.True(File.Exists(samplePath), "${block.Key} names a sample that does not exist: $samplePath")
            let sample = DocCodeBlocks.CodeLines(File.ReadAllText(samplePath))
            var next = 0
            for line in DocCodeBlocks.CodeLines(DocCodeBlocks.VisibleBody(block.Body)) {
                while next < sample.Length && sample[next] != line {
                    next += 1
                }
                Assert.True(next < sample.Length, "${block.Key}: '$line' is not in $samplePath, or is out of order.")
                next += 1
            }
        }
    }

    @Fact
    func CodeLines_PreservesDoubleSlashAndWhitespaceInsideMultilineRawStrings() {
        let source = "  let url = \"https://example.com\" // comment\n" +
            "  let raw = `first\n  https://example.test/old\nthird` // trailing\n" +
            "/* block\ncomment */\n" +
            "  let escaped = \"a\\\"//b\"\n"
        let lines = DocCodeBlocks.CodeLines(source)
        Assert.Equal(
            []string{
                "let url = \"https://example.com\"",
                "let raw = `first\n  https://example.test/old\nthird`",
                "let escaped = \"a\\\"//b\""
            },
            lines
        )
        let altered = "  let raw = `first\nhttps://example.test/old\nthird`\n"
        Assert.NotEqual(lines[1], DocCodeBlocks.CodeLines(altered)[0])
    }

    @Fact
    func VisibleBody_StripsHiddenBlocksAndNextLineDirectives() {
        let source = "// hide-start\nlet a = 1\n// hide-end\nlet b = 2\n// hide-next-line\nlet c = 3\nlet d = 4\n"
        Assert.Equal("let b = 2\nlet d = 4\n", DocCodeBlocks.VisibleBody(source))
    }

    @Fact
    func HasInfoWord_IgnoresWordsInsideQuotedAttributes() {
        let quoted = DocCodeBlock("page.md", 1, "title=\"A transcript nocheck example\"", "let x = 1\n")
        Assert.False(quoted.IsTranscript)
        Assert.False(quoted.IsExempt)
        let flagged = DocCodeBlock("page.md", 2, "title=\"REPL demo\" transcript", "» 1\n= 1\n")
        Assert.True(flagged.IsTranscript)
        Assert.False(flagged.IsExempt)
    }

    @Fact
    func DiscoverInPage_TracksMarkdownFencesBlockQuotesAndNestedNonGSharpBlocks() {
        let markdown = "````md\n```gsharp\nnot real code\n```\n````\n\n" +
            "````gsharp\nlet a = 1\n````\n\n" +
            "~~~gs\nlet b = 2\n~~~\n\n" +
            "> ```gsharp\n> let c = 3\n> ```\n"
        let discovered = DocCodeBlocks.DiscoverInPage("test.md", markdown)
        Assert.Equal(3, discovered.Count)
        Assert.Equal("let a = 1\n", discovered[0].Body)
        Assert.Equal("let b = 2\n", discovered[1].Body)
        Assert.Equal("let c = 3\n", discovered[2].Body)
    }

    @Fact
    func Companions_UsesSyntaxTreeForEscapedNamesAndIgnoresCommentsAndRawStrings() {
        let commentOnly = DocCodeBlock("page.md", 1, "", "/*\npackage PkgA\n*/\nlet s = `\npackage PkgA\n`\n")
        let olderA = DocCodeBlock("page.md", 10, "", "package $$class.Inner\nclass Old {}\n")
        let newerA = DocCodeBlock("page.md", 20, "", "package $$class.Inner\nclass A {}\n")
        let b = DocCodeBlock("page.md", 30, "", "package PkgB\nimport AliasA = $$class.Inner // alias\nclass B {}\n")
        let c = DocCodeBlock("page.md", 40, "", "import PkgB\nlet b = B()\n")
        Assert.Null(DocCodeBlocks.DeclaredPackage(commentOnly.Body))
        let companions = DocCodeBlocks.Companions(c, []DocCodeBlock{commentOnly, olderA, newerA, b, c})
        Assert.Equal([]int32{20, 30}, companions.Select((item DocCodeBlock) -> item.Line).ToArray())
    }

    @Fact
    func StagedNet10TargetingPack_ExistsNextToTestAssembly() {
        let (packRoot, refDir) = ResolvedNet10TargetingPack()
        Assert.True(
            File.Exists(Path.Combine(packRoot, "data", "FrameworkList.xml")),
            "Expected staged FrameworkList.xml under '$packRoot'."
        )
        Assert.True(Directory.Exists(refDir), "Expected staged net10.0 ref pack directory at '$refDir'.")
        Assert.NotEmpty(Net10RefPackAssemblies(refDir))
    }

    shared {
        private const MinimumBlockCount int32 = 285
        private let ExemptPages []string = []string{"ref/diagnostics.md", "tooling/sdk-projects.md"}
        private let ErrorDiagnostic Regex = Regex(": error (GS\\d{4}):")
        private let BlockCompiler IDocBlockCompiler = DocBlockCompilers.For(DocCheckSettings.Current)

        func SourceBlocks() sequence[[]object] {
            for block in Blocks() {
                if !block.IsExempt && !block.IsTranscript {
                    yield []object{block.Key}
                }
            }
        }

        // The blocks are read once per run and indexed, so each case finds its block and the
        // blocks of its page in O(1) instead of rescanning the documentation (O(C) per lookup).
        private let AllBlocks IReadOnlyList[DocCodeBlock] = DocCodeBlocks.DiscoverFrom(
            Path.GetDirectoryName(typeof(DocCodeBlockTests).Assembly.Location)
        )
        private let BlocksByKey Dictionary[string, DocCodeBlock] = AllBlocks.ToDictionary(
            (block DocCodeBlock) -> block.Key,
            StringComparer.Ordinal
        )
        private let BlocksByPage ILookup[string, DocCodeBlock] = AllBlocks.ToLookup(
            (block DocCodeBlock) -> block.Page,
            StringComparer.Ordinal
        )

        private func Blocks() IReadOnlyList[DocCodeBlock] -> AllBlocks

        private func ResolvedNet10TargetingPack()(PackRoot string, RefDirectory string) {
            let packRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "net10-refpack"))
            let refDir = Path.Combine(packRoot, "ref", "net10.0")
            Assert.True(Directory.Exists(refDir), "Expected staged net10.0 targeting pack at '$refDir'.")
            return (packRoot, refDir)
        }

        private func Net10RefPackAssemblies(refDir string) []string -> Directory
            .EnumerateFiles(refDir, "*.dll")
            .OrderBy((path string) -> path, StringComparer.Ordinal)
            .ToArray()

        private func Compile(block DocCodeBlock, target string) DocCompileResult {
            let directory = Directory.CreateTempSubdirectory("gs_doc_block_").FullName
            try {
                let sourcePath = Path.Combine(directory, "Block.gs")
                File.WriteAllText(sourcePath, DocCodeBlocks.Wrap(block.Body))
                let companionPaths = List[string]()
                for companion in DocCodeBlocks.Companions(block, BlocksByPage[block.Page].ToArray()) {
                    let companionPath = Path.Combine(directory, "Companion${companionPaths.Count}.gs")
                    File.WriteAllText(companionPath, DocCodeBlocks.Wrap(companion.Body))
                    companionPaths.Add(companionPath)
                }
                let (packRoot, refDir) = ResolvedNet10TargetingPack()
                let arguments = List[string]{
                    "/out:" + Path.Combine(directory, "Block.dll"),
                    "/target:" + target,
                    "/targetframework:net10.0",
                    "/targetingpack:" + packRoot,
                    "/sdktoolsdir:" + BlockCompiler.ToolsDirectory,
                    "/nowarn:GS9100"
                }
                // Match documented net10.0 SDK builds: supply the staged net10.0 targeting
                // pack relative to the test assembly and the runtime assemblies of the SDK under test.
                arguments.AddRange(Net10RefPackAssemblies(refDir).Select((path string) -> "/r:" + path))
                arguments.AddRange(BlockCompiler.RuntimeReferences.Select((path string) -> "/r:" + path))
                // Analyzer examples reference GSharp.Core, as an analyzer project does.
                if block.Body.Contains("import GSharp.Core", StringComparison.Ordinal) {
                    arguments.Add("/r:" + BlockCompiler.CoreAssembly)
                }
                arguments.AddRange(companionPaths)
                arguments.Add(sourcePath)
                let (exitCode, output) = BlockCompiler.Run(arguments.ToArray())
                let ids = ErrorDiagnostic.Matches(output).Select((match Match) -> match.Groups[1].Value).ToArray()
                return DocCompileResult(exitCode, ids, output.Replace(directory, "<block>", StringComparison.Ordinal))
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }
    }
}

/// The outcome of one in-process `gsc` run over a documentation block.
internal data class DocCompileResult(ExitCode int32, DiagnosticIds []string, Output string) : IEquatable[
    DocCompileResult
] { }
