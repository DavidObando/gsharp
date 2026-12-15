// <copyright file="FormatterOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Gsfmt
import GSharp.Tests
import System
import System.IO
import Xunit

/// Issue #6529: the usage block in `tooling/gsfmt.md` is exactly what `gsfmt --help` prints, and every
/// option that the help lists is one that the parser accepts.
class FormatterOptionsDocumentationTests {
    @Fact
    func UsageBlock_MatchesHelpOutput() {
        let stdout = StringWriter()
        Assert.Equal(0, Program.Run([]string{"--help"}, stdout, StringWriter()))
        let help = stdout.ToString().ReplaceLineEndings("\n").TrimEnd('\n')
        Assert.Equal(DocumentationOptionTable.FirstCodeBlock("tooling/gsfmt.md", "## Usage"), help)
    }

    @Fact
    func EveryNameAndOneLetterAlias_IsAccepted() {
        for entry in FormatterOptions.Table.Entries {
            Assert.Equal(entry, FormatterOptions.Find("--${entry.Name}"))
            for alias in entry.Aliases {
                Assert.Equal(entry, FormatterOptions.Find("-$alias"))
            }
        }
    }

    @Fact
    func EveryEntry_HasAHandler() {
        for entry in FormatterOptions.Table.Entries {
            let args = if entry.ValueSyntax.Length == 0 {
                []string{"--${entry.Name}", "--help"}
            } else {
                []string{"--${entry.Name}", "value", "--help"}
            }
            Assert.Equal(0, Program.Run(args, StringWriter(), StringWriter()))
        }
    }
}
