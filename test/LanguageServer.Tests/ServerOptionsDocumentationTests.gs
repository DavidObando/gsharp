// <copyright file="ServerOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.CommandLine
import GSharp.LanguageServer
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #6529: the language server's option table matches the arguments table in `tooling/lsp.md`.
class ServerOptionsDocumentationTests {
    shared {
        private let PageForms []string = DocumentationOptionTable.FirstColumnCode(
            "tooling/lsp.md",
            "## Starting the server"
        )
    }

    @Fact
    func EveryDocumentedArgument_IsAnEntry() {
        for form in PageForms {
            Assert.True(
                ServerOptions.Table.Find(Name(form)) != nil,
                "$form is documented but the server has no such option."
            )
        }
    }

    @Fact
    func EveryEntry_IsDocumented() {
        let documented = PageForms.Select(Name).ToHashSet()
        for entry in ServerOptions.Table.ForUsers() {
            Assert.True(
                documented.Contains(entry.Name),
                "--${entry.Name} is a server option but tooling/lsp.md has no row for it."
            )
        }
    }

    @Fact
    func EveryDocumentedForm_GivesItsEntryAValue() {
        for form in PageForms {
            Assert.NotNull(ServerOptions.Value([]string{form}, Name(form)))
        }
    }

    @Fact
    func AnArgumentWithoutAnEntry_IsIgnored() {
        Assert.Null(ServerOptions.Value([]string{"--stdio"}, "pipe"))
    }

    @Fact
    func BarePipe_IsSkippedSoLaterPipeValueWins() {
        Assert.Equal("editor.sock", ServerOptions.Value([]string{"--pipe", "--pipe=editor.sock"}, "pipe"))
        Assert.Null(ServerOptions.Value([]string{"--pipe"}, "pipe"))
    }

    @Fact
    func BareLog_StillSelectsDefaultLog() {
        Assert.Equal(string.Empty, ServerOptions.Value([]string{"--log"}, "log"))
    }

    @Fact
    func FlagWithValue_IsSkippedSoLaterBareFlagWins() {
        Assert.Equal(string.Empty, ServerOptions.Value([]string{"--debug=true", "--debug"}, "debug"))
        Assert.Null(ServerOptions.Value([]string{"--debug=true"}, "debug"))
    }

    /// The option name of a form such as `--log=<path>`.
    private func Name(form string) string {
        let body = form.Substring(2)
        let separator = body.IndexOf('=')
        return if separator < 0 {
            body
        } else {
            body.Substring(0, separator)
        }
    }
}
