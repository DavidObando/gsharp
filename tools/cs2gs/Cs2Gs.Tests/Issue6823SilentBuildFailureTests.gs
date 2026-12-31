// <copyright file="Issue6823SilentBuildFailureTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6823: the corpus compile stage reported a bare GS9999 next to an empty
/// `sdk.build.log`. A reused MSBuild worker node whose temporary directory had been
/// removed died during startup: it wrote `MSBuild_pid-*.failure.txt` into its own
/// temporary directory and nothing to the console, so `dotnet build` exited 1 with no
/// output at all. These tests cover the three parts of the fix: a per-build temporary
/// directory with node reuse disabled, a log that always records the exit reason, and a
/// fallback diagnostic that names the crash report.
open class Issue6823SilentBuildFailureTests {
    @Fact
    func IsolatedNugetEnvironment_IsolatesTheBuildTemporaryDirectoryAndDisablesNodeReuse() {
        let root = CreateRoot()
        try {
            let temporaryDirectory = SdkCompileRunner.CreateBuildTemporaryDirectory(root)
            let environment = SdkCompileRunner.IsolatedNugetEnvironment(root, temporaryDirectory)
            Assert.Equal(Path.Combine(root, ".build-temp"), SdkCompileRunner.BuildTemporaryDirectory(root))
            Assert.Equal(
                SdkCompileRunner.BuildTemporaryDirectory(root),
                Path.GetDirectoryName(temporaryDirectory.TrimEnd(Path.DirectorySeparatorChar))
            )
            Assert.True(Directory.Exists(temporaryDirectory))
            for variable in[]string{"TMPDIR", "TMP", "TEMP"} {
                Assert.Equal(temporaryDirectory, environment[variable])
            }
            Assert.Equal("1", environment["MSBUILDDISABLENODEREUSE"])
            Assert.Equal("1", environment["DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER"])
            Assert.Equal(Path.Combine(root, ".nuget-packages"), environment["NUGET_PACKAGES"])
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func ComposeBuildLog_RecordsTheExitReasonWhenTheBuildPrintedNothing() {
        let log = SdkCompileRunner.ComposeBuildLog(
            []string{"build", "App.gsproj", "-c", "Release"},
            "/repo",
            SdkCompileRunner.CollectWorkerFailureReports(nil),
            ProcessRunResult(1, string.Empty, string.Empty, false)
        )
        Assert.Contains(SdkCompileRunner.BuildOutcomeMarker, log, StringComparison.Ordinal)
        Assert.Contains("command: dotnet build App.gsproj -c Release\n", log, StringComparison.Ordinal)
        Assert.Contains("workingDirectory: /repo\n", log, StringComparison.Ordinal)
        Assert.Contains("exitCode: 1\n", log, StringComparison.Ordinal)
        Assert.Contains("timedOut: false\n", log, StringComparison.Ordinal)
        Assert.Contains("output: the build wrote nothing to stdout or stderr.\n", log, StringComparison.Ordinal)
        Assert.Contains("msbuildWorkerFailures: none\n", log, StringComparison.Ordinal)
    }

    @Fact
    func ComposeBuildLog_KeepsTheBuildOutputAheadOfTheExitReason() {
        let log = SdkCompileRunner.ComposeBuildLog(
            []string{"build"},
            "/repo",
            SdkCompileRunner.CollectWorkerFailureReports(nil),
            ProcessRunResult(0, "App -> App.dll", string.Empty, false)
        )
        Assert.StartsWith("App -> App.dll\n" + SdkCompileRunner.BuildOutcomeMarker, log, StringComparison.Ordinal)
        Assert.Contains("exitCode: 0\n", log, StringComparison.Ordinal)
    }

    @Fact
    func CollectWorkerFailureReports_ReadsNestedReportsInOrdinalPathOrder() {
        let root = CreateRoot()
        try {
            let temporaryDirectory = SdkCompileRunner.BuildTemporaryDirectory(root)
            WriteReport(temporaryDirectory, "MSBuildTempB", "MSBuild_pid-2_b.failure.txt", "second crash")
            WriteReport(temporaryDirectory, "MSBuildTempA", "MSBuild_pid-1_a.failure.txt", "first crash\nstack\n")
            WriteReport(temporaryDirectory, "MSBuildTempA", "MSBuild_pid-1_a.log", "not a failure report")
            let reports = SdkCompileRunner.CollectWorkerFailureReports(temporaryDirectory)
            Assert.Equal(
                []string{"MSBuild_pid-1_a.failure.txt", "MSBuild_pid-2_b.failure.txt"},
                reports.Select((report(Path string, Text string)) -> Path.GetFileName(report.Path)).ToArray()
            )
            let log = SdkCompileRunner.ComposeBuildLog(
                []string{"build"},
                "/repo",
                reports,
                ProcessRunResult(1, string.Empty, string.Empty, false)
            )
            Assert.DoesNotContain("msbuildWorkerFailures: none", log, StringComparison.Ordinal)
            Assert.Contains("first crash", log, StringComparison.Ordinal)
            Assert.Contains("second crash", log, StringComparison.Ordinal)
            Assert.True(
                log.IndexOf("first crash", StringComparison.Ordinal) <
                    log.IndexOf("second crash", StringComparison.Ordinal),
                log
            )
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func CollectWorkerFailureReports_IgnoresAMissingTemporaryDirectory() {
        Assert.Empty(
            SdkCompileRunner.CollectWorkerFailureReports(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")))
        )
    }

    @Fact
    func DescribeWorkerFailures_NamesTheCrashReportInsteadOfAnUnexplainedExitCode() {
        let root = CreateRoot()
        try {
            let temporaryDirectory = SdkCompileRunner.BuildTemporaryDirectory(root)
            WriteReport(
                temporaryDirectory,
                "MSBuildTempA",
                "MSBuild_pid-7_x.failure.txt",
                "\nUNHANDLED EXCEPTIONS FROM PROCESS 7:\n" +
                    "System.IO.DirectoryNotFoundException: Could not find a part of the path '/gone/shm/global'.\n"
            )
            let reports = SdkCompileRunner.CollectWorkerFailureReports(temporaryDirectory)
            let description = SdkCompileRunner.DescribeWorkerFailures(
                ProcessRunResult(1, string.Empty, string.Empty, false),
                reports
            )
            Assert.Contains("An MSBuild node failed to start", description, StringComparison.Ordinal)
            Assert.Contains("MSBuild_pid-7_x.failure.txt", description, StringComparison.Ordinal)
            Assert.Contains("UNHANDLED EXCEPTIONS FROM PROCESS 7", description, StringComparison.Ordinal)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func DescribeWorkerFailures_PointsAtTheLogWhenASilentBuildLeftNoReport() {
        let empty = SdkCompileRunner.CollectWorkerFailureReports(nil)
        Assert.Contains(
            "wrote nothing to stdout or stderr",
            SdkCompileRunner.DescribeWorkerFailures(ProcessRunResult(1, string.Empty, string.Empty, false), empty),
            StringComparison.Ordinal
        )
        Assert.Equal(
            string.Empty,
            SdkCompileRunner.DescribeWorkerFailures(ProcessRunResult(1, "error MSB1234", string.Empty, false), empty)
        )
    }

    @Fact
    func ASecondBuild_DoesNotReadTheFirstBuildsCrashReport() {
        // PR #6841 review: every app in a repository-layout run shares the artifact root, so one
        // temporary directory let a crash report from one build be reported against every later
        // build and every later polish round.
        let root = CreateRoot()
        try {
            let first = SdkCompileRunner.CreateBuildTemporaryDirectory(root)
            WriteReport(first, "MSBuildTempA", "MSBuild_pid-3_a.failure.txt", "first build crash")
            Assert.Single(SdkCompileRunner.CollectWorkerFailureReports(first))
            let second = SdkCompileRunner.CreateBuildTemporaryDirectory(root)
            Assert.NotEqual(first, second)
            Assert.Empty(SdkCompileRunner.CollectWorkerFailureReports(second))
            SdkCompileRunner.DeleteBuildTemporaryDirectory(first)
            Assert.False(Directory.Exists(first))
            Assert.Empty(SdkCompileRunner.CollectWorkerFailureReports(first))
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func AppendFallbackDiagnostics_NamesTheCrashReportInEveryLayout(relayBuildErrors bool) {
        // PR #6841 review: the repository (mirrored) layout CI uses never synthesized a fallback
        // diagnostic, so a silent worker crash reached the corpus report as a bare exit code. Both
        // layouts now go through one function, so the GS9999 text is identical.
        let root = CreateRoot()
        try {
            let temporaryDirectory = SdkCompileRunner.CreateBuildTemporaryDirectory(root)
            WriteReport(
                temporaryDirectory,
                "MSBuildTempA",
                "MSBuild_pid-9_z.failure.txt",
                "UNHANDLED EXCEPTIONS FROM PROCESS 9:\nSystem.IO.DirectoryNotFoundException: gone.\n"
            )
            let diagnostics = SdkCompileRunner.AppendFallbackDiagnostics(
                ProcessRunResult(1, string.Empty, string.Empty, false),
                Array.Empty[GscDiagnostic](),
                []string{Path.Combine(root, "App.gsproj")},
                SdkCompileRunner.CollectWorkerFailureReports(temporaryDirectory),
                relayBuildErrors
            )
            let diagnostic = Assert.Single(diagnostics)
            Assert.Equal("GS9999", diagnostic.Id)
            Assert.Equal("App.gsproj", diagnostic.File)
            Assert.Contains("An MSBuild node failed to start", diagnostic.Message, StringComparison.Ordinal)
            Assert.Contains("MSBuild_pid-9_z.failure.txt", diagnostic.Message, StringComparison.Ordinal)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func AppendFallbackDiagnostics_KeepsAParsedErrorAndASuccessfulBuildUntouched() {
        let parsed = []GscDiagnostic{GscDiagnostic("GS0001", "boom", "error", "App.gs", 1, 1)}
        let empty = SdkCompileRunner.CollectWorkerFailureReports(nil)
        Assert.Same(
            parsed,
            SdkCompileRunner.AppendFallbackDiagnostics(
                ProcessRunResult(1, string.Empty, string.Empty, false),
                parsed,
                []string{"App.gs"},
                empty,
                relayBuildErrors: true
            )
        )
        Assert.Empty(
            SdkCompileRunner.AppendFallbackDiagnostics(
                ProcessRunResult(0, "App -> App.dll", string.Empty, false),
                Array.Empty[GscDiagnostic](),
                []string{"App.gs"},
                empty,
                relayBuildErrors: true
            )
        )
    }

    @Fact
    func TheMirroredLayoutFallback_KeepsTheCrashTextAndAnchorsOnAnEmittedGsFile() {
        // PR #6841 review: the mirrored path built its own GS9999, so CompileStage's crash
        // description never ran there and a dead compiler reached the report as a bare exit code.
        let root = CreateRoot()
        try {
            let projectDirectory = Path.Combine(root, "App")
            Directory.CreateDirectory(projectDirectory)
            let projectPath = Path.Combine(projectDirectory, "App.gsproj")
            File.WriteAllText(projectPath, "<Project />")
            File.WriteAllText(Path.Combine(projectDirectory, "Program.gs"), "package P")
            let anchors = SdkCompileRunner.MirroredFallbackAnchors(projectDirectory, projectPath)
            Assert.Equal("Program.gs", Path.GetFileName(anchors[0]))
            Assert.Equal(projectPath, anchors[anchors.Count - 1])
            let output = "Unhandled exception. System.InvalidOperationException: boom\n   at GSharp.Core.X()\n"
            let diagnostics = SdkCompileRunner.AppendFallbackDiagnostics(
                ProcessRunResult(1, output, string.Empty, false),
                Array.Empty[GscDiagnostic](),
                anchors,
                SdkCompileRunner.CollectWorkerFailureReports(nil),
                relayBuildErrors: true
            )
            let diagnostic = Assert.Single(diagnostics)
            Assert.Equal("GS9999", diagnostic.Id)
            Assert.Equal("Program.gs", diagnostic.File)
            Assert.Contains("THE COMPILER CRASHED", diagnostic.Message, StringComparison.Ordinal)
            Assert.Contains("at GSharp.Core.X()", diagnostic.Message, StringComparison.Ordinal)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func TheReportPathInTheDiagnostic_StillExistsAfterTheTemporaryDirectoryIsRemoved() {
        // PR #6841 review: the message named a file under the per-build temporary directory, which
        // had already been deleted by the time anyone read it.
        let root = CreateRoot()
        try {
            let temporaryDirectory = SdkCompileRunner.CreateBuildTemporaryDirectory(root)
            WriteReport(
                temporaryDirectory,
                "MSBuildTempA",
                "MSBuild_pid-5_y.failure.txt",
                "UNHANDLED EXCEPTIONS FROM PROCESS 5:\nSystem.IO.DirectoryNotFoundException: gone.\n"
            )
            let preserved = SdkCompileRunner.PreserveWorkerFailureReports(
                SdkCompileRunner.CollectWorkerFailureReports(temporaryDirectory),
                root
            )
            SdkCompileRunner.DeleteBuildTemporaryDirectory(temporaryDirectory)
            let diagnostics = SdkCompileRunner.AppendFallbackDiagnostics(
                ProcessRunResult(1, string.Empty, string.Empty, false),
                Array.Empty[GscDiagnostic](),
                []string{Path.Combine(root, "Program.gs")},
                preserved,
                relayBuildErrors: true
            )
            let diagnostic = Assert.Single(diagnostics)
            let reportPath = Assert.Single(preserved).Path
            Assert.Contains(reportPath, diagnostic.Message, StringComparison.Ordinal)
            Assert.True(File.Exists(reportPath), reportPath)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    private func CreateRoot() string {
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-6823-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        return root
    }

    private func WriteReport(temporaryDirectory string, folder string, name string, text string) {
        let directory = Path.Combine(temporaryDirectory, folder)
        Directory.CreateDirectory(directory)
        File.WriteAllText(Path.Combine(directory, name), text)
    }
}
