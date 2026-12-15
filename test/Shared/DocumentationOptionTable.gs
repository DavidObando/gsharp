// <copyright file="DocumentationOptionTable.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.RegularExpressions

/// Reads the option table of a tool's documentation page (#6529), so that a test can compare it with the
/// tool's option table.
internal shared class DocumentationOptionTable {
    /// The code spans in the first column of the first Markdown table after `heading`, such as
    /// `/out:<file>` and `/tfm:<tfm>`, with `\|` read as `|`.
    internal func FirstColumnCode(pagePath string, heading string)[]string -> Rows(pagePath, heading).SelectMany(
        (cells[]string) -> CodeSpans(cells[0])
    )
        .ToArray()

    /// The cells of each body row of the first Markdown table after `heading`.
    internal func Rows(pagePath string, heading string)[][]string {
        let lines = File.ReadAllLines(PageFile(pagePath))
        let headingIndex = Array.IndexOf(lines, heading)
        Assert(headingIndex >= 0, "$pagePath has no heading '$heading'.")
        let rows = lines
            .Skip(headingIndex + 1)
            .SkipWhile((line string) -> !line.StartsWith("|", StringComparison.Ordinal))
            .TakeWhile((line string) -> line.StartsWith("|", StringComparison.Ordinal))
            .Skip(2)
            .Select(Cells)
            .ToArray()
        Assert(rows.Length > 0, "$pagePath has no table rows after '$heading'.")
        return rows
    }

    /// The code spans of a table cell, with `\|` read as `|`.
    internal func CodeSpans(cell string)[]string -> Regex
        .Matches(cell, "`([^`]+)`")
        .Select((span Match) -> span.Groups[1].Value.Replace("\\|", "|", StringComparison.Ordinal))
        .ToArray()

    /// The text of the first fenced block after `heading`, without its fences.
    internal func FirstCodeBlock(pagePath string, heading string) string {
        let lines = File.ReadAllLines(PageFile(pagePath))
        let headingIndex = Array.IndexOf(lines, heading)
        Assert(headingIndex >= 0, "$pagePath has no heading '$heading'.")
        let body = lines
            .Skip(headingIndex + 1)
            .SkipWhile((line string) -> !line.StartsWith("```", StringComparison.Ordinal))
            .Skip(1)
            .TakeWhile((line string) -> !line.StartsWith("```", StringComparison.Ordinal))
        return string.Join("\n", body)
    }

    private func PageFile(pagePath string) string {
        let root = RepositoryRootMarker.Locate() ??
            throw InvalidOperationException(
            "The repository root was not found; set ${RepositoryRootMarker.SourceRootEnvironmentVariable}."
        )
        return Path.Combine(root, "website", "docs", pagePath)
    }

    private func Cells(row string)[]string -> Regex.Split(row.Trim().Trim('|'), "(?<!\\\\)\\|")

    private func Assert(condition bool, message string) {
        if !condition {
            throw InvalidOperationException(message)
        }
    }
}
