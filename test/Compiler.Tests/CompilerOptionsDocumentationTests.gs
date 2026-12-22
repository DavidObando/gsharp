// <copyright file="CompilerOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.CommandLine
import GSharp.Compiler
import GSharp.Tests
import System
import System.Linq
import System.Reflection
import Xunit

/// Issue #6529: the gsc option table, which the parser and `/help` read, matches the options table in
/// `tooling/gsc.md` and the compiler flags in `tooling/debugging.md`.
open class CompilerOptionsDocumentationTests {
    shared {
        private let GscPageForms []string = DocumentationOptionTable.FirstColumnCode(
            "tooling/gsc.md",
            "## Command-line options"
        )

        private let DebuggingPageForms []string = DocumentationOptionTable.FirstColumnCode(
            "tooling/debugging.md",
            "## Compiler flags"
        )
    }

    @Fact
    func EveryDocumentedSwitch_IsAUserEntry() {
        for form in GscPageForms.Concat(DebuggingPageForms) {
            let use = Resolve(form)
            Assert.True(use != nil, "$form is documented but gsc has no such option.")
            Assert.Equal(OptionAudience.User, use!!.Entry.Audience)
        }
    }

    @Fact
    func EveryUserNameAndAlias_IsInTheGscPage() {
        let documented = GscPageForms.Select(Stem).ToHashSet()
        for entry in CompilerOptions.Table.ForUsers() {
            for name in entry.Names() {
                Assert.True(documented.Contains(name), "/$name is a gsc option but tooling/gsc.md has no row for it.")
            }
        }
    }

    @Fact
    func EveryDocumentedFormWithoutPlaceholder_Parses() {
        let concrete = GscPageForms
            .Concat(DebuggingPageForms)
            .Where((form string) -> !form.Contains('<') && !form.EndsWith(":", StringComparison.Ordinal))
            .ToArray()
        Assert.NotEmpty(concrete)
        for form in concrete {
            Program.ParseCommandLine([]string{form, "a.gs"})
        }
    }

    @Fact
    func EveryChoice_Parses() {
        for entry in CompilerOptions
            .Table
            .Entries
            .Where((entry OptionEntry) -> entry.ValueKind == OptionValueKind.Choice) {
            for choice in entry.Choices {
                Program.ParseCommandLine([]string{"/${entry.Name}:$choice", "a.gs"})
            }
        }
    }

    @Fact
    func EveryEntry_HasAHandler() {
        for entry in CompilerOptions.Table.Entries {
            let form = switch entry.ValueKind {
                case OptionValueKind.Choice: "/${entry.Name}:${entry.Choices[0]}"
                case OptionValueKind.Text: "/${entry.Name}:1"
                default: "/${entry.Name}"
            }
            try {
                Program.ParseCommandLine([]string{form, "a.gs"})
            } catch (expected Program.CommandLineException) {
                // The handler ran and rejected the sample value; the entry is handled.
                Assert.DoesNotContain("Unrecognized option", expected.Message)
            }
        }
    }

    @Fact
    func SlashFormWithEquals_RecognizesSwitchesAndPreservesUnixPaths() {
        let parsed = Program.ParseCommandLine(
            []string{"/out=bin/app.dll", "/r=/path/Lib.dll", "/Users/me/a=b/Program.gs", "/repo=work/Program.gs"}
        )
        Assert.Equal("bin/app.dll", parsed.OutputPath)
        Assert.Equal([]string{"/path/Lib.dll"}, parsed.References)
        Assert.Equal([]string{"/Users/me/a=b/Program.gs", "/repo=work/Program.gs"}, parsed.SourceFiles)
        let error = Assert.Throws[Program.CommandLineException](
            () -> Program.ParseCommandLine([]string{"/unknown=value", "a.gs"})
        )
        Assert.Contains("Unrecognized option", error.Message)
    }

    @Fact
    func OptionTableFactories_AreNotPubliclyExported() {
        let host = typeof(CompilerOptions).Assembly.GetType("GSharp.CommandLine.<Program>")
        Assert.NotNull(host)
        let publicFactories = host!!
            .GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly)
            .Where((method MethodInfo) -> !method.Name.StartsWith("<", StringComparison.Ordinal))
            .ToArray()
        Assert.Empty(publicFactories)
        for name in[]string{"FlagOption", "TextOption", "ChoiceOption", "BooleanOption", "TableOf"} {
            let method = host!!.GetMethod(
                name,
                BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            )
            Assert.NotNull(method)
            Assert.True(method!!.IsAssembly, "$name should be internal (Assembly visibility).")
        }
    }

    @Fact
    func AnOptionThatTakesNoValue_RejectsOne() {
        let error = Assert.Throws[Program.CommandLineException](
            () -> Program.ParseCommandLine([]string{"/noimplicitimports:true", "a.gs"})
        )
        Assert.Contains("takes no value", error.Message)
    }

    @Fact
    func HelpText_ListsEveryEntry() {
        let help = CompilerOptions.HelpText()
        for entry in CompilerOptions.Table.Entries {
            Assert.Contains(SlashSyntax.Form(entry), help)
        }
    }

    private func Resolve(form string) OptionUse? -> CompilerOptions.Table.Resolve(Name(form))

    /// The name as written, with any `+` or `-` suffix: `/optimize-` gives `optimize-`.
    private func Name(form string) string {
        let body = form.TrimStart('/', '-')
        let end = body.IndexOfAny([]char{':', '=', '['})
        let name = if end < 0 {
            body
        } else {
            body.Substring(0, end)
        }
        return name.ToLowerInvariant()
    }

    /// The name without its `+` or `-` suffix: `/optimize-` gives `optimize`.
    private func Stem(form string) string {
        let name = Name(form)
        return if Resolve(form) is {} use && use.Toggle != OptionToggle.None {
            name.Substring(0, name.Length - 1)
        } else {
            name
        }
    }
}
