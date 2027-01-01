// <copyright file="ProcessRunnerTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

/// Covers the #1748 subprocess-runner fixes directly against real child
/// processes, which run in the bash of (cref:GitBash) on every system:
/// concurrent stdout+stderr draining
/// (no pipe-buffer deadlock), timeout-triggered kill of a wedged child, and
/// (cref:System.Diagnostics.ProcessStartInfo.ArgumentList)-based
/// argument passing (no hand-rolled quoting).
open class ProcessRunnerTests {
    /// Writing well past the OS pipe buffer (~64 KB) to BOTH stdout and stderr
    /// before exiting used to deadlock every call site's sequential
    /// `ReadToEnd()` pair. (cref:ProcessRunner) drains both
    /// concurrently, so this must complete comfortably within the test's own
    /// generous timeout instead of hanging forever.
    @Fact
    async func Run_LargeStdoutAndStderr_DoesNotDeadlock() {
        // ~200 KB on each stream: several multiples of any plausible OS pipe
        // buffer size, so a sequential ReadToEnd/ReadToEnd pair would wedge.
        let script = "yes stdout-line-01234567890123456789012345678901234567890 | head -c 200000 >&1; " +
            "yes stderr-line-01234567890123456789012345678901234567890 | head -c 200000 >&2; " +
            "exit 7"
        let runTask = ProcessRunner.RunAsync(
            GitBash.FileName,
            []string{"-c", script},
            timeout: TimeSpan.FromSeconds(30)
        )
        // If ProcessRunner regresses to sequential ReadToEnd, this deadlocks;
        // fail fast instead of hanging the test run indefinitely.
        let winner = await Task.WhenAny(runTask, Task.Delay(TimeSpan.FromSeconds(20)))
        Assert.True(
            object.ReferenceEquals(winner, runTask),
            "ProcessRunner.Run deadlocked reading large stdout+stderr concurrently."
        )
        let result = await runTask
        Assert.False(result.TimedOut)
        Assert.Equal(7, result.ExitCode)
        // `head -c` byte-count boundaries can land mid-line depending on the
        // platform's pipe/buffering behavior, so assert "comfortably past any
        // OS pipe buffer" rather than an exact byte count.
        Assert.True(result.Stdout.Length >= 190000, "stdout too short: ${result.Stdout.Length}")
        Assert.True(result.Stderr.Length >= 190000, "stderr too short: ${result.Stderr.Length}")
    }

    /// A child that never exits must be killed once it exceeds its timeout —
    /// not left to hang the pipeline forever — and the result must clearly
    /// report the timeout rather than silently returning partial/zero output.
    @Fact
    func Run_ChildExceedsTimeout_IsKilledAndReportsTimeout() {
        let result = ProcessRunner.Run(
            GitBash.FileName,
            []string{"-c", "sleep 60"},
            timeout: TimeSpan.FromMilliseconds(300)
        )
        Assert.True(result.TimedOut)
        Assert.Equal(-1, result.ExitCode)
        Assert.Contains("timed out", result.Stderr, StringComparison.OrdinalIgnoreCase)
    }

    /// Arguments containing spaces and embedded quotes must survive intact
    /// via (cref:System.Diagnostics.ProcessStartInfo.ArgumentList)
    /// rather than a hand-rolled quoted command-line string, which is exactly
    /// the class of bug `GscInvoker`'s old quoting had (#1748 item 4).
    @Fact
    func Run_ArgumentsWithSpacesAndQuotes_PassThroughExactly() {
        let args []string = []string{"arg with spaces", "arg\"with\"quotes", "trailing\\backslash\\"}
        // `bash -c '... "$@"' _ <args>`: $0 becomes the placeholder "_", and the
        // real arguments land in "$@" exactly as ArgumentList delivered them.
        let bashArgs = []string{"-c", "for a in \"$$@\"; do printf '%s\\n' \"$$a\"; done", "_"}.Concat(args).ToArray()
        let result = ProcessRunner.Run(GitBash.FileName, bashArgs, timeout: TimeSpan.FromSeconds(10))
        Assert.False(result.TimedOut)
        Assert.Equal(0, result.ExitCode)
        let lines = result.Stdout.Split("\n", StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(args, lines)
    }

    @Fact
    func Run_EnvironmentOverrides_AreVisibleToChild() {
        let result = ProcessRunner.Run(
            GitBash.FileName,
            []string{"-c", "printf '%s' \"$$GSHARP_PROCESS_RUNNER_TEST\""},
            timeout: TimeSpan.FromSeconds(10),
            environment: Dictionary[string, string]{["GSHARP_PROCESS_RUNNER_TEST"] = "current-package"}
        )
        Assert.Equal(0, result.ExitCode)
        Assert.Equal("current-package", result.Stdout)
    }

    @Fact
    func Run_InheritedSdkEnvironmentPolicy_StripsSdkPathsAndPreservesRollForward() {
        let sdkVars = []string{
            "MSBuildSDKsPath",
            "MSBUILD_EXE_PATH",
            "MSBuildExtensionsPath",
            "MSBuildExtensionsPath32",
            "MSBuildExtensionsPath64",
            "MSBuildUserExtensionsPath",
            "DOTNET_MSBUILD_SDK_RESOLVER_SDKS_DIR",
            "DOTNET_MSBUILD_SDK_RESOLVER_SDKS_VER",
            "DOTNET_MSBUILD_SDK_RESOLVER_CLI_DIR"
        }
        let saved = Dictionary[string, string?](StringComparer.Ordinal)
        for name in sdkVars {
            saved[name] = Environment.GetEnvironmentVariable(name)
        }
        saved["DOTNET_ROLL_FORWARD"] = Environment.GetEnvironmentVariable("DOTNET_ROLL_FORWARD")
        try {
            for name in sdkVars {
                Environment.SetEnvironmentVariable(name, "/fake/" + name)
            }
            Environment.SetEnvironmentVariable("DOTNET_ROLL_FORWARD", "LatestMajor")
            let result = ProcessRunner.Run(
                GitBash.FileName,
                []string{
                    "-c",
                    "printf 'MSBuildSDKsPath=%s\\n' \"$${MSBuildSDKsPath:-<unset>}\"; " +
                        "printf 'MSBUILD_EXE_PATH=%s\\n' \"$${MSBUILD_EXE_PATH:-<unset>}\"; " +
                        "printf 'MSBuildExtensionsPath=%s\\n' \"$${MSBuildExtensionsPath:-<unset>}\"; " +
                        "printf 'MSBuildExtensionsPath32=%s\\n' \"$${MSBuildExtensionsPath32:-<unset>}\"; " +
                        "printf 'MSBuildExtensionsPath64=%s\\n' \"$${MSBuildExtensionsPath64:-<unset>}\"; " +
                        "printf 'MSBuildUserExtensionsPath=%s\\n' \"$${MSBuildUserExtensionsPath:-<unset>}\"; " +
                        "printf 'DOTNET_MSBUILD_SDK_RESOLVER_SDKS_DIR=%s\\n' \"$${DOTNET_MSBUILD_SDK_RESOLVER_SDKS_DIR:-<unset>}\"; " +
                        "printf 'DOTNET_MSBUILD_SDK_RESOLVER_SDKS_VER=%s\\n' \"$${DOTNET_MSBUILD_SDK_RESOLVER_SDKS_VER:-<unset>}\"; " +
                        "printf 'DOTNET_MSBUILD_SDK_RESOLVER_CLI_DIR=%s\\n' \"$${DOTNET_MSBUILD_SDK_RESOLVER_CLI_DIR:-<unset>}\"; " +
                        "printf 'DOTNET_ROLL_FORWARD=%s\\n' \"$${DOTNET_ROLL_FORWARD:-<unset>}\""
                },
                timeout: TimeSpan.FromSeconds(10)
            )
            Assert.Equal(0, result.ExitCode)
            let lines = result.Stdout.Split("\n", StringSplitOptions.RemoveEmptyEntries)
            for name in sdkVars {
                Assert.Contains(name + "=<unset>", lines)
            }
            Assert.Contains("DOTNET_ROLL_FORWARD=LatestMajor", lines)
        } finally {
            for (name, previous) in saved {
                Environment.SetEnvironmentVariable(name, previous)
            }
        }
    }

    @Fact
    func Run_InheritedSdkEnvironmentPolicy_RespectsExplicitCallerOverridesAndRemovals() {
        let previousSdkPath = Environment.GetEnvironmentVariable("MSBuildSDKsPath")
        let previousRollForward = Environment.GetEnvironmentVariable("DOTNET_ROLL_FORWARD")
        try {
            Environment.SetEnvironmentVariable("MSBuildSDKsPath", "/fake/inherited-sdks")
            Environment.SetEnvironmentVariable("DOTNET_ROLL_FORWARD", "LatestMajor")
            let overridden = ProcessRunner.Run(
                GitBash.FileName,
                []string{"-c", "printf '%s|%s' \"$${MSBuildSDKsPath:-<unset>}\" \"$${DOTNET_ROLL_FORWARD:-<unset>}\""},
                timeout: TimeSpan.FromSeconds(10),
                environment: Dictionary[string, string]{
                    ["MSBuildSDKsPath"] = "/custom/caller-sdks",
                    ["DOTNET_ROLL_FORWARD"] = "LatestMajor"
                }
            )
            Assert.Equal(0, overridden.ExitCode)
            Assert.Equal("/custom/caller-sdks|LatestMajor", overridden.Stdout)
            let removed = ProcessRunner.RunWithRemovedEnvironment(
                GitBash.FileName,
                []string{"-c", "printf '%s' \"$${DOTNET_ROLL_FORWARD:-<unset>}\""},
                []string{"DOTNET_ROLL_FORWARD"},
                timeout: TimeSpan.FromSeconds(10)
            )
            Assert.Equal(0, removed.ExitCode)
            Assert.Equal("<unset>", removed.Stdout)
        } finally {
            Environment.SetEnvironmentVariable("MSBuildSDKsPath", previousSdkPath)
            Environment.SetEnvironmentVariable("DOTNET_ROLL_FORWARD", previousRollForward)
        }
    }

    /// Stage 4 (and every other stage) must never let a child inherit our
    /// console's stdin: `cat` with no input reads until EOF, so it only
    /// exits immediately if stdin was redirected and closed rather than
    /// inherited.
    @Fact
    func Run_NeverInheritsStdin_ChildSeesImmediateEof() {
        let result = ProcessRunner.Run(GitBash.FileName, []string{"-c", "cat"}, timeout: TimeSpan.FromSeconds(10))
        Assert.False(result.TimedOut)
        Assert.Equal(0, result.ExitCode)
        Assert.Equal(string.Empty, result.Stdout)
    }

    /// #1817 N1: canceling the caller-supplied token (not the timeout) used to
    /// let (cref:OperationCanceledException) propagate straight past
    /// the timeout-only catch filter, skipping `KillTree` entirely and
    /// leaking the still-running child. The child must be dead by the time
    /// the exception reaches the caller.
    @Fact
    async func Run_ExternalCancellation_ThrowsAndKillsChild() {
        using let cts = CancellationTokenSource()
        let heartbeat = Path.Combine(AppContext.BaseDirectory, "external-cancel-" + Guid.NewGuid().ToString("N"))
        File.WriteAllText(heartbeat, "")
        try {
            // The loop shows that it lives by a file that grows. It runs in a subshell, so that only a kill of the
            // whole tree stops it, and it ends when the file is gone, in case the kill regresses.
            let runTask = ProcessRunner.RunAsync(
                GitBash.FileName,
                []string{
                    "-c",
                    `(for i in {1..300}; do [ -f "$1" ] || exit; echo >> "$1"; sleep 0.1; done); :`,
                    "_",
                    heartbeat
                },
                timeout: TimeSpan.FromSeconds(30),
                cancellationToken: cts.Token
            )
            // Let the child actually start before cancelling externally, so this
            // exercises the external-token path rather than racing process start.
            for var i = 0; i < 100 && FileInfo(heartbeat).Length == 0; i++ {
                await Task.Delay(100)
            }
            Assert.True(FileInfo(heartbeat).Length > 0, "The child must run before the cancellation.")
            cts.Cancel()
            await Assert.ThrowsAnyAsync[OperationCanceledException](
                func() Task {
                    return runTask
                }
            )
            let length = FileInfo(heartbeat).Length
            await Task.Delay(TimeSpan.FromSeconds(1))
            Assert.True(
                length == FileInfo(heartbeat).Length,
                "External cancellation must kill the child process tree, not leak it."
            )
        } finally {
            File.Delete(heartbeat)
        }
    }

    /// #1817 N2: once the drain-timeout window elapses, `using var
    /// process` disposes the stdout/stderr (cref:System.IO.StreamReader)s
    /// while their read tasks may still be pending, faulting them with
    /// (cref:ObjectDisposedException). Left unobserved, that becomes an
    /// unobserved task exception once the task is garbage collected.
    /// (cref:ProcessRunner)'s private `ObserveWhenDone` helper
    /// must attach a continuation that observes any such late fault.
    @Fact
    func ObserveWhenDone_LateFaultAfterDrainWindow_IsObservedNotUnobserved() {
        let pending = TaskCompletionSource[string]()
        var unobserved = false
        let handler EventHandler[UnobservedTaskExceptionEventArgs] = (
            _ object?,
            e UnobservedTaskExceptionEventArgs
        ) -> {
            unobserved = true
            e.SetObserved()
        }
        TaskScheduler.UnobservedTaskException += handler
        try {
            let observeWhenDone MethodInfo? = typeof(ProcessRunner).GetMethod(
                "ObserveWhenDone",
                BindingFlags.NonPublic | BindingFlags.Static
            )
            Assert.NotNull(observeWhenDone)
            observeWhenDone!!.Invoke(nil, []object? {pending.Task})
            // Simulate the drain-window expiring and `using var process`
            // disposing the StreamReader out from under the still-pending read.
            pending.SetException(ObjectDisposedException("StreamReader"))
            GC.Collect()
            GC.WaitForPendingFinalizers()
            GC.Collect()
        } finally {
            TaskScheduler.UnobservedTaskException -= handler
        }
        Assert.False(
            unobserved,
            "A late read-task fault must be observed by ObserveWhenDone, not left to the finalizer."
        )
    }
}
