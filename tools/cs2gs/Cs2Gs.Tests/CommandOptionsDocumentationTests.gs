// <copyright file="CommandOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Cli
import GSharp.CommandLine
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #6529: the `migrate` option table matches the options table in `tooling/cs2gs.md`. Options with the
/// `Maintainer` audience serve the repository's own runs, and the page leaves them out.
class CommandOptionsDocumentationTests {
    shared {
        private let PageForms[]string = DocumentationOptionTable.FirstColumnCode(
            "tooling/cs2gs.md",
            "Useful `migrate` options:"
        )
    }

    @Fact
    func EveryDocumentedOption_IsAUserEntry() {
        for form in PageForms {
            let entry = DashSyntax.Find(CommandOptions.Migrate, Name(form))
            Assert.True(entry != nil, "$form is documented but migrate has no such option.")
            Assert.Equal(OptionAudience.User, entry!!.Audience)
        }
    }

    @Fact
    func EveryUserEntry_IsDocumented() {
        let documented = PageForms.Select(Name).ToHashSet()
        for entry in CommandOptions.Migrate.ForUsers() {
            Assert.True(
                documented.Contains("--${entry.Name}"),
                "--${entry.Name} is a user option but tooling/cs2gs.md has no row for it."
            )
        }
    }

    /// The option of a form such as `--out <dir>`.
    private func Name(form string) string {
        let space = form.IndexOf(' ')
        return if space < 0 {
            form
        } else {
            form.Substring(0, space)
        }
    }
}
