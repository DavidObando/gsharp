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

    /// A block marked `transcript` in its info string is a REPL transcript.
    prop IsTranscript bool -> DocCodeBlocks.HasInfoWord(Info, DocCodeBlocks.TranscriptMarker)
}

/// One REPL cell of a documentation transcript and the value the page shows for it.
internal data class DocTranscriptCell(Input string, Expected string?) : IEquatable[DocTranscriptCell] { }

/// Reads the G# code blocks of the `next` documentation (issue #6524).
/// Every block is an example for the in-tree compiler: a source block must
/// compile, and a transcript must evaluate in the REPL as the page shows.
internal shared class DocCodeBlocks {
    internal const ExemptMarker string = "nocheck"
    internal const TranscriptMarker string = "transcript"
    internal const TranscriptPrompt string = "»"

    /// Finds every fenced G# block (`gsharp`, `gs`, or `g#`) under `website/docs`, in page and line order.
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

    /// Returns only the lines rendered visibly on the page, stripping
    /// `// hide-start` ... `// hide-end` regions and `// hide-next-line`
    /// plus the following line.
    func VisibleBody(body string) string {
        let normalized = body.ReplaceLineEndings("\n")
        let withoutBlocks = HiddenBlock.Replace(normalized, "")
        return HiddenNextLine.Replace(withoutBlocks, "")
    }

    /// Removes a trailing `//` line comment without truncating `//` inside
    /// double-quoted, single-quoted, or backtick-delimited literals.
    func StripLineComment(line string) string {
        var inDouble = false
        var inSingle = false
        var inBacktick = false
        var i = 0
        while i < line.Length {
            let ch = line[i]
            if inBacktick {
                if ch == '`' {
                    inBacktick = false
                }
            } else if inDouble {
                if ch == '\\' && i + 1 < line.Length {
                    i += 2
                    continue
                }
                if ch == '"' {
                    inDouble = false
                }
            } else if inSingle {
                if ch == '\\' && i + 1 < line.Length {
                    i += 2
                    continue
                }
                if ch == '\'' {
                    inSingle = false
                }
            } else {
                if ch == '/' && i + 1 < line.Length && line[i + 1] == '/' {
                    return line.Substring(0, i)
                }
                if ch == '"' {
                    inDouble = true
                } else if ch == '\'' {
                    inSingle = true
                } else if ch == '`' {
                    inBacktick = true
                }
            }
            i += 1
        }
        return line
    }

    /// Splits a transcript into REPL cells. A `»` line starts a cell, a
    /// following line without the prompt continues it, and a `= value`
    /// line gives the value shown for the cell before it.
    func TranscriptCells(body string) IReadOnlyList[DocTranscriptCell] {
        let inputs = List[string]()
        let expected = List[string?]()
        for rawLine in body.ReplaceLineEndings("\n").Split('\n') {
            let trimmed = rawLine.Trim()
            if trimmed.Length == 0 {
                continue
            }
            if trimmed.StartsWith(TranscriptPrompt, StringComparison.Ordinal) {
                inputs.Add(trimmed.Substring(TranscriptPrompt.Length).Trim())
                expected.Add(nil)
            } else if ResultLine.IsMatch(trimmed) {
                if inputs.Count == 0 {
                    throw InvalidOperationException("Transcript result line appears before any prompt: '$trimmed'.")
                }
                expected[inputs.Count - 1] = ResultLine.Match(trimmed).Groups[1].Value
            } else {
                if inputs.Count == 0 {
                    throw InvalidOperationException("Transcript line appears before any prompt: '$trimmed'.")
                }
                inputs[inputs.Count - 1] = inputs[inputs.Count - 1] + "\n" + rawLine
            }
        }
        let cells = List[DocTranscriptCell]()
        for var i = 0; i < inputs.Count; i++ {
            cells.Add(DocTranscriptCell(inputs[i], expected[i]))
        }
        return cells
    }

    /// Earlier blocks on the same page that declare a package `block`
    /// imports (including aliased imports and transitive companions).
    /// When multiple earlier blocks declare the same package name, only the
    /// nearest preceding declaration for that package is included.
    func Companions(block DocCodeBlock, blocks IReadOnlyList[DocCodeBlock]) IReadOnlyList[DocCodeBlock] {
        let latestByPackage = Dictionary[string, DocCodeBlock](StringComparer.Ordinal)
        for candidate in blocks {
            if candidate.Page != block.Page || candidate.Line >= block.Line {
                continue
            }
            let declared = PackageName.Match(candidate.Body)
            if declared.Success {
                latestByPackage[declared.Groups[1].Value] = candidate
            }
        }
        let needed = Queue[string]()
        let visited = HashSet[string](StringComparer.Ordinal)
        EnqueueImports(block.Body, needed, visited)
        let selected = List[DocCodeBlock]()
        while needed.Count > 0 {
            let pkg = needed.Dequeue()
            if latestByPackage.TryGetValue(pkg, out var companion) {
                selected.Add(companion)
                EnqueueImports(companion.Body, needed, visited)
            }
        }
        return selected.OrderBy((candidate DocCodeBlock) -> candidate.Line).ToArray()
    }

    private func EnqueueImports(body string, queue Queue[string], visited HashSet[string]) {
        for match in ImportLine.Matches(body) {
            let pkg = match.Groups[1].Value
            if visited.Add(pkg) {
                queue.Enqueue(pkg)
            }
        }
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

    private let OpenFence Regex = Regex("^(\\s*)```(?:gsharp|gs|g#)(?![\\w-])(.*)$", RegexOptions.IgnoreCase)
    private let CloseFence Regex = Regex("^\\s*```\\s*$")
    private let PackageLine Regex = Regex("(?m)^\\s*package\\s")
    private let PackageName Regex = Regex("(?m)^\\s*package\\s+([\\w.]+)")
    private let ImportLine Regex = Regex("(?m)^\\s*import\\s+(?:[\\w]+\\s*=\\s*)?([\\w.]+)\\s*(?://.*)?$")
    private let ResultLine Regex = Regex("^=\\s+(.*)$")
    private let TitleAttribute Regex = Regex("title=\"(samples/[^\" ]+)[^\"]*\"")
    private let HiddenBlock Regex = Regex("(?m)^[ \\t]*// hide-start\\n[\\s\\S]*?^[ \\t]*// hide-end(?:\\n|$)")
    private let HiddenNextLine Regex = Regex("(?m)^[ \\t]*// hide-next-line\\n[^\\n]*(?:\\n|$)")
}
