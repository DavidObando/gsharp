// <copyright file="DocTranscriptTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Interpreter.Tests

import GSharp.Repl.Engine
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6524: a REPL transcript in the `next` documentation is marked with
/// `transcript` in its fence info string (`»` prompts and `= value` results)
/// and is an example for the in-tree REPL. Each cell is evaluated in order in
/// one session, as `gsi` would, and must give the value the page shows.
open class DocTranscriptTests {
    @Theory
    @MemberData("Transcripts")
    func DocumentationTranscript_EvaluatesAsShown(key string) {
        let block = Blocks().Single((candidate DocCodeBlock) -> candidate.Key == key)
        let cells = DocCodeBlocks.TranscriptCells(block.Body)
        Assert.NotEmpty(cells)
        using let engine = EmittedSessionEngine()
        for cell in cells {
            let result = engine.Evaluate(cell.Input)
            Assert.False(
                result.HasError,
                "$key: cell '${cell.Input}' failed: " +
                    string.Join(
                        "; ",
                        result.Diagnostics.Select(
                            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.ToString()
                        )
                    )
            )
            let actual string? = if result.Value != nil {
                ReplValueFormatter.Format(result.Value)
            } else {
                default(string?)
            }
            Assert.Equal(cell.Expected, actual)
        }
    }

    @Fact
    func Transcripts_AreDiscovered() {
        Assert.Contains(Blocks(), (block DocCodeBlock) -> block.IsTranscript)
    }

    @Fact
    func TranscriptCells_RejectsLeadingLinesBeforeFirstPrompt() {
        Assert.Throws[InvalidOperationException](() -> DocCodeBlocks.TranscriptCells("let stray = 1\n» 1 + 1\n= 2\n"))
        Assert.Throws[InvalidOperationException](() -> DocCodeBlocks.TranscriptCells("= 2\n» 1 + 1\n"))
    }

    @Fact
    func TranscriptCells_RejectsMultipleResultsAndPostResultContinuations() {
        Assert.Throws[InvalidOperationException](() -> DocCodeBlocks.TranscriptCells("» 1 + 1\n= 99\n= 2\n"))
        Assert.Throws[InvalidOperationException](() -> DocCodeBlocks.TranscriptCells("» 1 + 1\n= 2\n+ 3\n"))
    }

    @Fact
    func TranscriptCells_PreservesBlankLinesInsideMultilineCellsOnly() {
        let body = "» let s = `a\n\nb`\n\n= a\n\n» 1 + 2\n= 3\n"
        let cells = DocCodeBlocks.TranscriptCells(body)
        Assert.Equal(2, cells.Count)
        Assert.Equal("let s = `a\n\nb`", cells[0].Input)
        Assert.Equal("a", cells[0].Expected)
        Assert.Equal("1 + 2", cells[1].Input)
        Assert.Equal("3", cells[1].Expected)
    }

    @Fact
    func TranscriptCells_IgnoresMarkersInsideMultilineLiteralsAndComments() {
        let body = "» let s = `first\n= 2\n» not a prompt\nlast`\n= ok\n» /*\n= 99\n» also comment\n*/ 1 + 1\n= 2\n"
        let cells = DocCodeBlocks.TranscriptCells(body)
        Assert.Equal(2, cells.Count)
        Assert.Equal("let s = `first\n= 2\n» not a prompt\nlast`", cells[0].Input)
        Assert.Equal("ok", cells[0].Expected)
        Assert.Equal("/*\n= 99\n» also comment\n*/ 1 + 1", cells[1].Input)
        Assert.Equal("2", cells[1].Expected)
    }

    shared {
        func Transcripts() sequence[[]object] {
            for block in Blocks() {
                if block.IsTranscript && !block.IsExempt {
                    yield []object{block.Key}
                }
            }
        }

        private func Blocks() IReadOnlyList[DocCodeBlock] -> DocCodeBlocks.DiscoverFrom(
            System.IO.Path.GetDirectoryName(typeof(DocTranscriptTests).Assembly.Location)
        )
    }
}
