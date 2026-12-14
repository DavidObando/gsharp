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
/// compile with it. Setup a block needs (imports, names from elsewhere on the
/// page) is written in the block and hidden with `// hide-start` /
/// `// hide-end`; REPL transcripts are checked by `DocTranscriptTests`; a block
/// the check cannot build is marked `nocheck`, and that list is pinned.
open class DocCodeBlockTests {
    @Theory
    @MemberData("SourceBlocks")
    func DocumentationBlock_Compiles(key string) {
        let block = Blocks().Single((candidate DocCodeBlock) -> candidate.Key == key)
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
            let sample = CodeLines(File.ReadAllText(samplePath))
            var next = 0
            for line in CodeLines(block.Body) {
                while next < sample.Length && sample[next] != line {
                    next += 1
                }
                Assert.True(next < sample.Length, "${block.Key}: '$line' is not in $samplePath, or is out of order.")
                next += 1
            }
        }
    }

    shared {
        private const MinimumBlockCount int32 = 270
        private let ExemptPages[]string = []string{"tooling/sdk-projects.md"}
        private let ErrorDiagnostic Regex = Regex(": error (GS\\d{4}):")

        func SourceBlocks() sequence[[]object] {
            for block in Blocks() {
                if !block.IsExempt && !block.IsTranscript {
                    yield []object{block.Key}
                }
            }
        }

        private func Blocks() IReadOnlyList[DocCodeBlock] -> DocCodeBlocks.DiscoverFrom(
            Path.GetDirectoryName(typeof(DocCodeBlockTests).Assembly.Location)
        )

        private func CodeLines(text string)[]string -> text
            .ReplaceLineEndings("\n")
            .Split('\n')
            .Select((line string) -> StripLineComment(line).Trim())
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func StripLineComment(line string) string {
            let comment = line.IndexOf("//", StringComparison.Ordinal)
            return if comment >= 0 {
                line.Substring(0, comment)
            } else {
                line
            }
        }

        private func Compile(block DocCodeBlock, target string) DocCompileResult {
            let directory = Directory.CreateTempSubdirectory("gs_doc_block_").FullName
            try {
                let sourcePath = Path.Combine(directory, "Block.gs")
                File.WriteAllText(sourcePath, DocCodeBlocks.Wrap(block.Body))
                let companionPaths = List[string]()
                for companion in DocCodeBlocks.Companions(block, Blocks()) {
                    let companionPath = Path.Combine(directory, "Companion${companionPaths.Count}.gs")
                    File.WriteAllText(companionPath, DocCodeBlocks.Wrap(companion.Body))
                    companionPaths.Add(companionPath)
                }
                let arguments = List[string]{
                    "/out:" + Path.Combine(directory, "Block.dll"),
                    "/target:" + target,
                    "/targetframework:net10.0",
                    "/nowarn:GS9100"
                }
                // An SDK build passes the whole targeting pack; without it gsc sees only
                // the host's core assemblies and misses types such as HttpRequestException.
                arguments.AddRange(ReferenceClosure.RefPackAssemblies().Select((path string) -> "/r:" + path))
                if NeedsExtensions(block.Body) {
                    arguments.Add("/r:" + Assembly.Load("Gsharp.Extensions").Location)
                }
                // Analyzer examples reference GSharp.Core, as an analyzer project does.
                if block.Body.Contains("import GSharp.Core", StringComparison.Ordinal) {
                    arguments.Add("/r:" + Assembly.Load("GSharp.Core").Location)
                }
                arguments.AddRange(companionPaths)
                arguments.Add(sourcePath)
                using let standardOutput = StringWriter()
                using let standardError = StringWriter()
                let previousOutput = Console.Out
                let previousError = Console.Error
                Console.SetOut(standardOutput)
                Console.SetError(standardError)
                var exitCode int32
                try {
                    exitCode = Program.Main(arguments.ToArray())
                } finally {
                    Console.SetOut(previousOutput)
                    Console.SetError(previousError)
                }
                let output = standardOutput.ToString() + standardError.ToString()
                let ids = ErrorDiagnostic.Matches(output).Select((match Match) -> match.Groups[1].Value).ToArray()
                return DocCompileResult(exitCode, ids, output.Replace(directory, "<block>", StringComparison.Ordinal))
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }

        // The same rule as DriverConformanceHarness: `after`, `tick` and
        // `merge` live in the Extensions assembly (ADR-0174 D9).
        private func NeedsExtensions(source string) bool -> source.Contains(
            "Gsharp.Extensions",
            StringComparison.Ordinal
        ) ||
            source.Contains("Gsharp.Concurrency", StringComparison.Ordinal)
    }
}

/// The outcome of one in-process `gsc` run over a documentation block.
internal data class DocCompileResult(ExitCode int32, DiagnosticIds[]string, Output string) : IEquatable[
    DocCompileResult
] { }
