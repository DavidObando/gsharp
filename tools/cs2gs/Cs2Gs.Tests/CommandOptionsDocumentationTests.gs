// <copyright file="CommandOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Cli
import GSharp.CommandLine
import GSharp.Tests
import System
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

/// Issue #6529: the `migrate` option table matches the options table in `tooling/cs2gs.md`. Options with the
/// `Maintainer` audience serve the repository's own runs, and the page leaves them out.
class CommandOptionsDocumentationTests {
    shared {
        private let PageForms []string = DocumentationOptionTable.FirstColumnCode(
            "tooling/cs2gs.md",
            "Useful `migrate` options:"
        )
    }

    @Fact
    func EveryDocumentedOption_IsAUserEntry() {
        Assert.NotEmpty(PageForms)
        for form in PageForms {
            let entry = DashSyntax.Find(CommandOptions.Migrate, Name(form))
            Assert.True(entry != nil, "$form is documented but migrate has no such option.")
            Assert.Equal(OptionAudience.User, entry!!.Audience)
        }
    }

    @Fact
    func EveryUserEntry_IsDocumented() {
        let documented = PageForms.Select(Name).ToHashSet()
        let userEntries = CommandOptions.Migrate.ForUsers()
        Assert.NotEmpty(userEntries)
        for entry in userEntries {
            Assert.True(
                documented.Contains("--${entry.Name}"),
                "--${entry.Name} is a user option but tooling/cs2gs.md has no row for it."
            )
            for alias in entry.Aliases {
                let form = if alias.Length == 1 {
                    "-$alias"
                } else {
                    "--$alias"
                }
                Assert.True(
                    documented.Contains(form),
                    "$form is an alias of --${entry.Name} but tooling/cs2gs.md does not list it."
                )
            }
        }
    }

    @Fact
    async func EveryMigrateEntry_HasAHandler() {
        Assert.NotEmpty(CommandOptions.Migrate.Entries)
        let directory = Path.Combine(
            AppContext.BaseDirectory,
            "CommandOptionsDocumentationTests",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(directory)
        let baselinePath = Path.Combine(directory, "baseline.json")
        File.WriteAllText(baselinePath, "{\"entries\":[]}")
        try {
            for entry in CommandOptions.Migrate.Entries {
                for flag in FlagsFor(entry) {
                    var args []string
                    if entry.ValueKind == OptionValueKind.None {
                        args = []string{"migrate", flag, "--help"}
                    } else {
                        let sample = switch entry.Name {
                            case "sdk-version": "0.4.1200"
                            case "test-name-baseline": baselinePath
                            default: if entry.ValueKind == OptionValueKind.Choice {
                                entry.Choices[0]
                            } else {
                                "value"
                            }
                        }
                        args = []string{"migrate", flag, sample, "--help"}
                    }
                    let (exitCode, _, stderr) = await RunMainAsync(args).ConfigureAwait(false)
                    Assert.True(exitCode == 0, "migrate $flag exited $exitCode: $stderr")
                    Assert.Empty(stderr)
                }
            }
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    async func EveryMigrateChoice_Parses() {
        let choiceEntries = CommandOptions
            .Migrate
            .Entries
            .Where((entry OptionEntry) -> entry.ValueKind == OptionValueKind.Choice)
            .ToArray()
        Assert.NotEmpty(choiceEntries)
        for entry in choiceEntries {
            Assert.NotEmpty(entry.Choices)
            for choice in entry.Choices {
                let (exitCode, _, stderr) = await RunMainAsync(
                    []string{"migrate", "--${entry.Name}", choice, "--help"}
                ).ConfigureAwait(false)
                Assert.True(exitCode == 0, "migrate --${entry.Name} $choice exited $exitCode: $stderr")
                Assert.Empty(stderr)
            }
            let (badExit, _, badStderr) = await RunMainAsync(
                []string{"migrate", "--${entry.Name}", "not-a-valid-choice", "--help"}
            ).ConfigureAwait(false)
            Assert.Equal(1, badExit)
            Assert.NotEmpty(badStderr)
        }
    }

    @Fact
    func DocumentationOptionTable_IgnoresCs2GsTestSourceRoot() {
        let fakeRoot = Path.Combine(Path.GetTempPath(), "gs_fake_cs2gs_root_" + Guid.NewGuid().ToString("N"))
        let fakeToolingDir = Path.Combine(fakeRoot, "website", "docs", "tooling")
        Directory.CreateDirectory(fakeToolingDir)
        File.WriteAllText(Path.Combine(fakeRoot, RepositoryRootMarker.SolutionFileNames[0]), "")
        File.WriteAllText(
            Path.Combine(fakeToolingDir, "cs2gs.md"),
            "Useful `migrate` options:\n\n| Option | Effect |\n| --- | --- |\n| `--stale-only` | From frozen csharp-source. |\n"
        )
        let previous = Environment.GetEnvironmentVariable(RepositoryRootMarker.SourceRootEnvironmentVariable)
        Environment.SetEnvironmentVariable(RepositoryRootMarker.SourceRootEnvironmentVariable, fakeRoot)
        try {
            let forms = DocumentationOptionTable.FirstColumnCode("tooling/cs2gs.md", "Useful `migrate` options:")
            Assert.Contains(forms, (form string) -> Name(form) == "--artifacts")
            Assert.DoesNotContain(forms, (form string) -> Name(form) == "--stale-only")
        } finally {
            Environment.SetEnvironmentVariable(RepositoryRootMarker.SourceRootEnvironmentVariable, previous)
            Directory.Delete(fakeRoot, recursive: true)
        }
    }

    @Fact
    async func EveryReportEntry_HasAHandler() {
        Assert.NotEmpty(CommandOptions.Report.Entries)
        for entry in CommandOptions.Report.Entries {
            for flag in FlagsFor(entry) {
                let args = if entry.ValueKind == OptionValueKind.None {
                    []string{"report", flag, "--help"}
                } else {
                    []string{"report", flag, "value", "--help"}
                }
                let (exitCode, _, stderr) = await RunMainAsync(args).ConfigureAwait(false)
                Assert.True(exitCode == 0, "report $flag exited $exitCode: $stderr")
                Assert.Empty(stderr)
            }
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

    private func FlagsFor(entry OptionEntry) []string -> []string{"--${entry.Name}"}.Concat(
        entry.Aliases.Select(
            (alias string) -> if alias.Length == 1 {
                "-$alias"
            } else {
                "--$alias"
            }
        )
    )
        .ToArray()

    private async func RunMainAsync(args []string)(ExitCode int32, Stdout string, Stderr string) {
        let originalOut = Console.Out
        let originalError = Console.Error
        using let capturedOut = StringWriter()
        using let capturedError = StringWriter()
        Console.SetOut(capturedOut)
        Console.SetError(capturedError)
        var exitCode int32
        try {
            exitCode = await Program.Main(args).ConfigureAwait(false)
        } finally {
            Console.SetOut(originalOut)
            Console.SetError(originalError)
        }
        return (exitCode, capturedOut.ToString(), capturedError.ToString())
    }
}
