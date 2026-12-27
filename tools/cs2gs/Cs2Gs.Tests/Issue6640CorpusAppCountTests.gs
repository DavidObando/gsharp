// <copyright file="Issue6640CorpusAppCountTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Cli
import System
import System.IO
import System.Reflection
import System.Threading.Tasks
import Xunit

/// Issue #6640: a corpus whose C# projects have migrated away still runs green over whatever is left, so
/// `cs2gs migrate --expect-apps <n>` makes the discovered app count part of the gate.
class Issue6640CorpusAppCountTests : IDisposable {
    private let root string = Path.Combine(Path.GetTempPath(), "cs2gs-6640-" + Guid.NewGuid().ToString("N"))

    func Dispose() {
        try {
            Directory.Delete(this.root, recursive: true)
        } catch (DirectoryNotFoundException) {
            /* The directory is already absent. */
        } catch (IOException) {
            /* The test result does not depend on deleting its temporary directory. */
        }
    }

    /// The shape of #6640 itself: a corpus that discovers fewer apps than the gate expects fails, naming
    /// both counts, instead of reporting a green run over the survivors.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Migrate_FailsWhenTheCorpusDiscoversFewerAppsThanExpected() {
        let corpus = CreateCorpus(1)
        let (exitCode, _stdout, stderr) = await RunMainAsync(
            "migrate",
            "--diagnostic-run",
            "--corpus",
            corpus,
            "--out",
            Path.Combine(this.root, "runs"),
            "--expect-apps",
            "22"
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("expected 22 corpus app(s)", stderr, StringComparison.Ordinal)
        Assert.Contains("discovered 1", stderr, StringComparison.Ordinal)
    }

    /// A matching count passes the gate: the run reaches the stage selection, which rejects
    /// `--translate-only` outside repository migration, instead of stopping on the app count.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Migrate_AcceptsTheExpectedAppCount() {
        let corpus = CreateCorpus(3)
        let (exitCode, _stdout, stderr) = await RunMainAsync(
            "migrate",
            "--diagnostic-run",
            "--corpus",
            corpus,
            "--out",
            Path.Combine(this.root, "runs"),
            "--expect-apps",
            "3",
            "--translate-only"
        )
        Assert.Equal(1, exitCode)
        Assert.DoesNotContain("corpus app(s)", stderr, StringComparison.Ordinal)
        Assert.Contains("--translate-only applies to repository migration only", stderr, StringComparison.Ordinal)
    }

    /// PR #6824 review: an empty corpus is the sharpest form of #6640 — the gate must name both counts
    /// instead of the generic empty-corpus message, which says nothing about what was expected.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Migrate_ReportsTheExpectedCountWhenTheCorpusIsEmpty() {
        let corpus = CreateCorpus(0)
        Directory.CreateDirectory(corpus)
        let (exitCode, _stdout, stderr) = await RunMainAsync(
            "migrate",
            "--diagnostic-run",
            "--corpus",
            corpus,
            "--out",
            Path.Combine(this.root, "runs"),
            "--expect-apps",
            "22"
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("expected 22 corpus app(s)", stderr, StringComparison.Ordinal)
        Assert.Contains("discovered 0", stderr, StringComparison.Ordinal)
        Assert.DoesNotContain("no corpus apps discovered", stderr, StringComparison.Ordinal)
    }

    /// Without the gate an empty corpus keeps the generic message it always had.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Migrate_KeepsTheGenericEmptyCorpusMessageWithoutTheGate() {
        let corpus = CreateCorpus(0)
        Directory.CreateDirectory(corpus)
        let (exitCode, _stdout, stderr) = await RunMainAsync(
            "migrate",
            "--diagnostic-run",
            "--corpus",
            corpus,
            "--out",
            Path.Combine(this.root, "runs")
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("no corpus apps discovered", stderr, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("0")
    @InlineData("-3")
    @InlineData("twenty-two")
    func ExpectApps_RejectsAValueThatIsNotAPositiveCount(value string) {
        Assert.Null(Parse("--corpus", "/nonexistent-corpus", "--expect-apps", value))
    }

    @Fact
    func ExpectApps_IsUnsetByDefault_SoOtherRunsKeepTheirBehavior() {
        let parsed object? = Parse("--corpus", "/nonexistent-corpus")
        Assert.NotNull(parsed)
        Assert.Null(int32?(parsed!!.GetType().GetProperty("ExpectedApps")!!.GetValue(parsed)))
        let counted object? = Parse("--corpus", "/nonexistent-corpus", "--expect-apps", "22")
        Assert.NotNull(counted)
        Assert.Equal(22, int32?(counted!!.GetType().GetProperty("ExpectedApps")!!.GetValue(counted)))
    }

    private func CreateCorpus(apps int32) string {
        let corpus = Path.Combine(this.root, "corpus")
        for var i = 0; i < apps; i++ {
            let app = Path.Combine(corpus, "App$i")
            Directory.CreateDirectory(app)
            File.WriteAllText(
                Path.Combine(app, "App$i.csproj"),
                "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><OutputType>Exe</OutputType>" +
                    "<TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
            )
            File.WriteAllText(Path.Combine(app, "Program.cs"), "class Program { static void Main() { } }")
        }
        return corpus
    }

    shared {
        private async func RunMainAsync(args ...string)(ExitCode int32, Stdout string, Stderr string) {
            let originalOut = Console.Out
            let originalError = Console.Error
            let capturedOut = StringWriter()
            let capturedError = StringWriter()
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

        private func Parse(args ...string) object? {
            let parse MethodInfo? = typeof(Program).GetMethod(
                "ParseMigrateArgs",
                BindingFlags.NonPublic | BindingFlags.Static
            )
            Assert.NotNull(parse)
            return parse!!.Invoke(nil, []object? {args, false})
        }
    }
}
