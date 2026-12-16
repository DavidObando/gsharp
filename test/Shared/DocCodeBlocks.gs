// <copyright file="DocCodeBlocks.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions

/// One fenced G# code block of the `next` documentation under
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
            let text = File.ReadAllText(Path.Combine(docs, page))
            blocks.AddRange(DiscoverInPage(page, text))
        }
        return blocks
    }

    /// Finds every fenced G# block in a single Markdown document, tracking all
    /// CommonMark backtick and tilde fences so nested non-G# content is ignored.
    func DiscoverInPage(page string, markdown string) IReadOnlyList[DocCodeBlock] {
        let blocks = List[DocCodeBlock]()
        let lines = markdown.ReplaceLineEndings("\n").Split('\n')
        var index = 0
        while index < lines.Length {
            let fence = AnyOpenFence.Match(lines[index])
            if fence.Success {
                let indent = fence.Groups[1].Value
                let marker = fence.Groups[2].Value
                let rawInfo = fence.Groups[3].Value
                let markerChar = marker[0]
                if markerChar == '`' && rawInfo.Contains('`') {
                    index += 1
                    continue
                }
                let fenceLine = index + 1
                let body = List[string]()
                index += 1
                while index < lines.Length && !IsClosingFence(lines[index], markerChar, marker.Length) {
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
                let (language, restInfo) = SplitFenceInfo(rawInfo)
                if IsGSharpLanguage(language) {
                    blocks.Add(DocCodeBlock(page, fenceLine, restInfo, string.Join("\n", body) + "\n"))
                }
            }
            index += 1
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

    /// The source a block compiles as: blocks without a `package` declaration get
    /// the package and `import System` every page assumes.
    func Wrap(body string) string -> if DeclaredPackage(body) != nil {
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

    /// Extracts trimmed non-empty code lines from a snippet using the G# lexer
    /// so comments are ignored while `//` inside multiline raw strings or string
    /// literals is preserved.
    func CodeLines(text string)[]string {
        let normalized = text.ReplaceLineEndings("\n")
        let tokens = SyntaxTree.ParseTokens(normalized)
        let sb = StringBuilder(normalized.Length)
        for token in tokens {
            if token.Kind == SyntaxKind.EndOfFileToken {
                continue
            }
            if token.Kind == SyntaxKind.CommentToken || token.Kind == SyntaxKind.DocumentationCommentToken {
                if token.Text.Contains('\n') {
                    sb.Append('\n')
                } else {
                    sb.Append(' ')
                }
            } else {
                sb.Append(token.Text)
            }
        }
        return sb
            .ToString()
            .Split('\n')
            .Select((line string) -> line.Trim())
            .Where((line string) -> line.Length > 0)
            .ToArray()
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

    /// Returns the package name declared by `body` via the G# syntax tree (using
    /// `ValueText` so escaped identifiers resolve to their semantic names), or nil.
    func DeclaredPackage(body string) string? {
        let tree = SyntaxTree.Parse(body)
        for member in tree.Root.Members {
            if member is PackageSyntax pkg && pkg.Identifiers.Length > 0 {
                return string.Join(".", pkg.Identifiers.Select((token SyntaxToken) -> token.ValueText))
            }
        }
        return nil
    }

    /// Returns the imported package paths declared by `body` via the G# syntax tree.
    func ImportedPackages(body string) IReadOnlyList[string] {
        let tree = SyntaxTree.Parse(body)
        let imports = List[string]()
        for member in tree.Root.Members {
            if member is ImportSyntax imp && imp.Identifiers.Length > 0 {
                imports.Add(string.Join(".", imp.Identifiers.Select((token SyntaxToken) -> token.ValueText)))
            }
        }
        return imports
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
            if DeclaredPackage(candidate.Body) is {} pkg {
                latestByPackage[pkg] = candidate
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
        for pkg in ImportedPackages(body) {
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

    /// Checks whether `word` appears as a standalone unquoted metadata token in
    /// the fence info string (ignoring words inside quoted attributes such as
    /// `title="A transcript example"`).
    func HasInfoWord(info string, word string) bool {
        var i = 0
        while i < info.Length {
            while i < info.Length && char.IsWhiteSpace(info[i]) {
                i += 1
            }
            if i >= info.Length {
                break
            }
            let start = i
            var hasQuotes = false
            while i < info.Length && !char.IsWhiteSpace(info[i]) {
                let ch = info[i]
                if ch == '"' || ch == '\'' {
                    hasQuotes = true
                    let quote = ch
                    i += 1
                    while i < info.Length && info[i] != quote {
                        if info[i] == '\\' && i + 1 < info.Length {
                            i += 2
                            continue
                        }
                        i += 1
                    }
                    if i < info.Length {
                        i += 1
                    }
                } else {
                    i += 1
                }
            }
            if !hasQuotes {
                let token = info.Substring(start, i - start)
                if string.Equals(token, word, StringComparison.Ordinal) {
                    return true
                }
            }
        }
        return false
    }

    private func IsClosingFence(line string, markerChar char, minLength int32) bool {
        var i = 0
        while i < line.Length && (line[i] == ' ' || line[i] == '\t') {
            i += 1
        }
        var count = 0
        while i < line.Length && line[i] == markerChar {
            count += 1
            i += 1
        }
        if count < minLength {
            return false
        }
        while i < line.Length {
            if !char.IsWhiteSpace(line[i]) {
                return false
            }
            i += 1
        }
        return true
    }

    private func SplitFenceInfo(rawInfo string)(Language string, Attributes string) {
        let trimmed = rawInfo.Trim()
        if trimmed.Length == 0 {
            return ("", "")
        }
        var i = 0
        while i < trimmed.Length && !char.IsWhiteSpace(trimmed[i]) {
            i += 1
        }
        let language = trimmed.Substring(0, i)
        let rest = if i < trimmed.Length {
            trimmed.Substring(i).Trim()
        } else {
            ""
        }
        return (language, rest)
    }

    private func IsGSharpLanguage(language string) bool -> string.Equals(
        language,
        "gsharp",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(language, "gs", StringComparison.OrdinalIgnoreCase) || string.Equals(
        language,
        "g#",
        StringComparison.OrdinalIgnoreCase
    )

    private let AnyOpenFence Regex = Regex("^(\\s*)(`{3,}|~{3,})(.*)$")
    private let ResultLine Regex = Regex("^=\\s+(.*)$")
    private let TitleAttribute Regex = Regex("title=\"(samples/[^\" ]+)[^\"]*\"")
    private let HiddenBlock Regex = Regex("(?m)^[ \\t]*// hide-start\\n[\\s\\S]*?^[ \\t]*// hide-end(?:\\n|$)")
    private let HiddenNextLine Regex = Regex("(?m)^[ \\t]*// hide-next-line\\n[^\\n]*(?:\\n|$)")
}
