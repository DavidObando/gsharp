// <copyright file="DocCodeBlocks.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions

/// DocCheckSettings selects the documentation that the check reads and the SDK that
/// builds it (issue #6524). Unset, the check reads `website/docs` (the `next` version)
/// with the in-tree compiler. At release time, `GSHARP_DOC_VERSION` names the new
/// `versioned_docs` snapshot (for example `0.6`), and `GSHARP_DOC_SDK` the folder of the
/// released `Gsharp.NET.Sdk` package that the snapshot is an example for.
internal data class DocCheckSettings(Version string?, SdkDirectory string?) : IEquatable[DocCheckSettings] {
    /// DocsFolder is the folder of the documentation version, relative to the repository root.
    prop DocsFolder string -> if Version == nil {
        Path.Combine("website", "docs")
    } else {
        Path.Combine("website", "versioned_docs", "version-$Version")
    }

    shared {
        internal const VersionVariable string = "GSHARP_DOC_VERSION"
        internal const SdkVariable string = "GSHARP_DOC_SDK"

        /// Current holds the settings of this test run, read once from the environment.
        let Current DocCheckSettings = DocCheckSettings(Read(VersionVariable), Read(SdkVariable))

        /// Read returns the variable's value, or nil when it is unset or blank.
        private func Read(name string) string? {
            let value string? = Environment.GetEnvironmentVariable(name)
            if string.IsNullOrWhiteSpace(value) {
                return nil
            }
            return value
        }
    }
}

/// One fenced G# code block of the documentation version that
/// `DocCheckSettings.DocsFolder` names (issue #6524). `Line` is the 1-based line of the opening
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

    /// Finds every fenced G# block (`gsharp`, `gs`, or `g#`) under docsFolder, a folder of the
    /// repository such as `website/docs`, in page and line order. O(P log P + C) time for P pages
    /// of C characters in all.
    func Discover(repositoryRoot string, docsFolder string) IReadOnlyList[DocCodeBlock] {
        let docs = Path.Combine(repositoryRoot, docsFolder)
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
    /// CommonMark backtick and tilde fences (including inside block quotes) so
    /// nested non-G# content is ignored and quoted G# examples are discovered.
    func DiscoverInPage(page string, markdown string) IReadOnlyList[DocCodeBlock] {
        let blocks = List[DocCodeBlock]()
        let lines = markdown.ReplaceLineEndings("\n").Split('\n')
        var index = 0
        while index < lines.Length {
            let (quoteDepth, afterQuote) = StripBlockQuotePrefix(lines[index], maxDepth: -1)
            let fence = AnyOpenFence.Match(afterQuote)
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
                while index < lines.Length {
                    let (lineQuoteDepth, contentLine) = StripBlockQuotePrefix(lines[index], maxDepth: quoteDepth)
                    if lineQuoteDepth < quoteDepth {
                        // Left the enclosing block quote; the fence ended before this line.
                        index -= 1
                        break
                    }
                    if IsClosingFence(contentLine, markerChar, marker.Length) {
                        break
                    }
                    body.Add(
                        if contentLine.StartsWith(indent, StringComparison.Ordinal) {
                            contentLine.Substring(indent.Length)
                        } else {
                            contentLine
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

    /// Finds the blocks of the documentation version that `DocCheckSettings.Current` selects,
    /// in the repository that contains `startDirectory`.
    func DiscoverFrom(startDirectory string?) IReadOnlyList[DocCodeBlock] {
        let root string? = RepositoryRootMarker.Locate(startDirectory)
        if root == nil {
            throw DirectoryNotFoundException("Could not locate the repository root from '$startDirectory'.")
        }
        return Discover(root, DocCheckSettings.Current.DocsFolder)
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

    /// Extracts non-empty logical code lines from a snippet using the G# lexer.
    /// Comments and line-leading/trailing whitespace outside literals are
    /// ignored, while multiline string literals stay intact with their internal
    /// newlines and indentation preserved verbatim.
    func CodeLines(text string) []string {
        let normalized = text.ReplaceLineEndings("\n")
        let tokens = SyntaxTree.ParseTokens(normalized)
        let lines = List[string]()
        let current = StringBuilder()
        let pendingTrivia = StringBuilder()
        for token in tokens {
            if token.Kind == SyntaxKind.EndOfFileToken {
                break
            }
            if token.Kind == SyntaxKind.WhitespaceToken ||
                token.Kind == SyntaxKind.CommentToken ||
                token.Kind == SyntaxKind.DocumentationCommentToken {
                if token.Text.Contains('\n') {
                    if current.Length > 0 {
                        lines.Add(current.ToString())
                        current.Clear()
                    }
                    pendingTrivia.Clear()
                } else if current.Length > 0 {
                    if token.Kind == SyntaxKind.WhitespaceToken {
                        pendingTrivia.Append(token.Text)
                    } else {
                        pendingTrivia.Append(' ')
                    }
                }
            } else {
                if current.Length > 0 && pendingTrivia.Length > 0 {
                    current.Append(pendingTrivia.ToString())
                }
                pendingTrivia.Clear()
                current.Append(token.Text)
            }
        }
        if current.Length > 0 {
            lines.Add(current.ToString())
        }
        return lines.ToArray()
    }

    /// Splits a transcript into REPL cells. A `»` line starts a cell, a
    /// following line without the prompt continues it (preserving blank lines
    /// inside multiline cells), and a single `= value` line gives the value
    /// shown for the cell before it.
    func TranscriptCells(body string) IReadOnlyList[DocTranscriptCell] {
        let inputs = List[string]()
        let expected = List[string?]()
        var hasResult = false
        var pendingBlanks = 0
        for rawLine in body.ReplaceLineEndings("\n").Split('\n') {
            let trimmed = rawLine.Trim()
            if trimmed.Length == 0 {
                if inputs.Count > 0 && !hasResult {
                    pendingBlanks += 1
                }
                continue
            }
            let insideOpenToken = inputs.Count > 0 && !hasResult && IsInsideOpenMultilineToken(inputs[inputs.Count - 1])
            if !insideOpenToken && trimmed.StartsWith(TranscriptPrompt, StringComparison.Ordinal) {
                inputs.Add(trimmed.Substring(TranscriptPrompt.Length).Trim())
                expected.Add(nil)
                hasResult = false
                pendingBlanks = 0
            } else if !insideOpenToken && ResultLine.IsMatch(trimmed) {
                if inputs.Count == 0 {
                    throw InvalidOperationException("Transcript result line appears before any prompt: '$trimmed'.")
                }
                if hasResult {
                    throw InvalidOperationException("Transcript cell has more than one result line: '$trimmed'.")
                }
                expected[inputs.Count - 1] = ResultLine.Match(trimmed).Groups[1].Value
                hasResult = true
                pendingBlanks = 0
            } else {
                if inputs.Count == 0 {
                    throw InvalidOperationException("Transcript line appears before any prompt: '$trimmed'.")
                }
                if hasResult {
                    throw InvalidOperationException(
                        "Transcript continuation line appears after a result line: '$trimmed'."
                    )
                }
                let continuation = StringBuilder(inputs[inputs.Count - 1])
                for var b = 0; b < pendingBlanks; b++ {
                    continuation.Append('\n')
                }
                continuation.Append('\n')
                continuation.Append(rawLine)
                inputs[inputs.Count - 1] = continuation.ToString()
                pendingBlanks = 0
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

    private func IsInsideOpenMultilineToken(input string) bool {
        let _ = SyntaxTree.ParseTokens(input, out var diagnostics)
        for diagnostic in diagnostics {
            let id = diagnostic.Descriptor?.Id
            if id == DiagnosticDescriptors.UnterminatedComment.Id ||
                id == DiagnosticDescriptors.UnterminatedInterpolationHole.Id {
                return true
            }
            if id == DiagnosticDescriptors.UnterminatedString.Id {
                let start = diagnostic.Location.Span.Start
                if start >= 0 && start < input.Length && input[start] == '`' {
                    return true
                }
            }
        }
        return false
    }

    private func StripBlockQuotePrefix(line string, maxDepth int32)(Depth int32, Remaining string) {
        var depth = 0
        var i = 0
        while maxDepth < 0 || depth < maxDepth {
            var scan = i
            var spaces = 0
            while scan < line.Length && line[scan] == ' ' && spaces < 3 {
                scan += 1
                spaces += 1
            }
            if scan >= line.Length || line[scan] != '>' {
                break
            }
            scan += 1
            if scan < line.Length && line[scan] == ' ' {
                scan += 1
            }
            depth += 1
            i = scan
        }
        return (depth, line.Substring(i))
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
