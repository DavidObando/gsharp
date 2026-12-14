// <copyright file="DocCodeBlocks.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.RegularExpressions

/// One fenced `gsharp` code block of the `next` documentation under
/// `website/docs` (issue #6524). `Line` is the 1-based line of the opening
/// fence, so `Key` reads as `page.md:line`.
internal data class DocCodeBlock(Page string, Line int32, Info string, Body string) : IEquatable[DocCodeBlock] {
    prop Key string -> "${Page}:${Line}"

    /// A block marked `nocheck` in its info string is not compiled.
    prop IsExempt bool -> DocCodeBlocks.HasInfoWord(Info, DocCodeBlocks.ExemptMarker)

    /// A block whose lines start with the commented prompt is a REPL transcript.
    prop IsTranscript bool -> Body.Split('\n').Any(
        (line string) -> line.TrimStart().StartsWith(DocCodeBlocks.TranscriptPrompt, StringComparison.Ordinal)
    )
}

/// One REPL cell of a documentation transcript and the value the page shows for it.
internal data class DocTranscriptCell(Input string, Expected string?) : IEquatable[DocTranscriptCell] { }

/// Reads the `gsharp` code blocks of the `next` documentation (issue #6524).
/// Every block is an example for the in-tree compiler: a source block must
/// compile, and a transcript must evaluate in the REPL as the page shows.
internal shared class DocCodeBlocks {
    internal const ExemptMarker string = "nocheck"
    internal const TranscriptPrompt string = "/* » */"

    /// Finds every fenced `gsharp` block under `website/docs`, in page and line order.
    func Discover(repositoryRoot string) IReadOnlyList[DocCodeBlock] {
        let docs = Path.Combine(repositoryRoot, "website", "docs")
        let blocks = List[DocCodeBlock]()
        let pages = Directory
            .EnumerateFiles(docs, "*", SearchOption.AllDirectories)
            .Where(IsPage)
            .Select((path string) -> Path.GetRelativePath(docs, path).Replace('\\', '/'))
            .OrderBy((page string) -> page, StringComparer.Ordinal)
            .ToArray()
        for page in pages {
            let lines = File.ReadAllText(Path.Combine(docs, page)).ReplaceLineEndings("\n").Split('\n')
            var index = 0
            while index < lines.Length {
                let fence = OpenFence.Match(lines[index])
                if fence.Success {
                    let indent = fence.Groups[1].Value
                    let info = fence.Groups[2].Value.Trim()
                    let fenceLine = index + 1
                    let body = List[string]()
                    index += 1
                    while index < lines.Length && !CloseFence.IsMatch(lines[index]) {
                        let line = lines[index]
                        body.Add(
                            if line.StartsWith(indent, StringComparison.Ordinal) {
                                line.Substring(indent.Length)
                            } else {
                                line
                            }
                        )
                        index += 1
                    }
                    blocks.Add(DocCodeBlock(page, fenceLine, info, string.Join("\n", body) + "\n"))
                }
                index += 1
            }
        }
        return blocks
    }

    /// Finds the blocks for the repository that contains `startDirectory`.
    func DiscoverFrom(startDirectory string?) IReadOnlyList[DocCodeBlock] {
        let root string? = RepositoryRootMarker.Locate(startDirectory)
        if root == nil {
            throw DirectoryNotFoundException("Could not locate the repository root from '$startDirectory'.")
        }
        return Discover(root)
    }

    /// The source a block compiles as: blocks without a `package` line get the
    /// package and `import System` every page assumes.
    func Wrap(body string) string -> if PackageLine.IsMatch(body) {
        body
    } else {
        "package DocBlock\n\nimport System\n\n" + body
    }

    /// Splits a transcript into REPL cells. A `/* » */` line starts a cell, a
    /// following line without the prompt continues it, and a `/* = value */`
    /// line gives the value shown for the cell before it.
    func TranscriptCells(body string) IReadOnlyList[DocTranscriptCell] {
        let inputs = List[string]()
        let expected = List[string?]()
        for line in body.Split('\n') {
            let trimmed = line.Trim()
            let result = ResultLine.Match(trimmed)
            if trimmed.StartsWith(TranscriptPrompt, StringComparison.Ordinal) {
                inputs.Add(trimmed.Substring(TranscriptPrompt.Length).Trim())
                expected.Add(nil)
            } else if result.Success && inputs.Count > 0 {
                expected[inputs.Count - 1] = result.Groups[1].Value
            } else if trimmed.Length > 0 && inputs.Count > 0 {
                inputs[inputs.Count - 1] = inputs[inputs.Count - 1] + "\n" + line
            }
        }
        let cells = List[DocTranscriptCell]()
        for var i = 0; i < inputs.Count; i++ {
            cells.Add(DocTranscriptCell(inputs[i], expected[i]))
        }
        return cells
    }

    /// Earlier blocks on the same page that declare a package `block`
    /// imports. A page that shows a project one file at a time, such as
    /// `Core.gs` and then `Cli.gs`, builds those files together.
    func Companions(block DocCodeBlock, blocks IReadOnlyList[DocCodeBlock]) IReadOnlyList[DocCodeBlock] {
        let imports = HashSet[string](StringComparer.Ordinal)
        for match in ImportLine.Matches(block.Body) {
            imports.Add(match.Groups[1].Value)
        }
        let companions = List[DocCodeBlock]()
        for candidate in blocks {
            if candidate.Page != block.Page || candidate.Line >= block.Line {
                continue
            }
            let declared = PackageName.Match(candidate.Body)
            if declared.Success && imports.Contains(declared.Groups[1].Value) {
                companions.Add(candidate)
            }
        }
        return companions
    }

    private func IsPage(path string) bool {
        return path.EndsWith(".md", StringComparison.Ordinal) || path.EndsWith(".mdx", StringComparison.Ordinal)
    }

    /// The sample a block names in `title="samples/X.gs"` (a trailing note such
    /// as `(excerpt)` is ignored), or nil.
    func TitledSample(info string) string? {
        let title = TitleAttribute.Match(info)
        return if title.Success {
            title.Groups[1].Value
        } else {
            default(string?)
        }
    }

    func HasInfoWord(info string, word string) bool -> info.Split(' ', StringSplitOptions.RemoveEmptyEntries).Contains(
        word,
        StringComparer.Ordinal
    )

    private let OpenFence Regex = Regex("^(\\s*)```gsharp(?![\\w-])(.*)$")
    private let CloseFence Regex = Regex("^\\s*```\\s*$")
    private let PackageLine Regex = Regex("(?m)^\\s*package\\s")
    private let PackageName Regex = Regex("(?m)^\\s*package\\s+([\\w.]+)")
    private let ImportLine Regex = Regex("(?m)^\\s*import\\s+([\\w.]+)\\s*$")
    private let ResultLine Regex = Regex("^/\\* = (.*) \\*/$")
    private let TitleAttribute Regex = Regex("title=\"(samples/[^\" ]+)[^\"]*\"")
}
