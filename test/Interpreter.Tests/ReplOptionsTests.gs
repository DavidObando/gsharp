// <copyright file="ReplOptionsTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Interpreter.Tests

import GSharp.CommandLine
import GSharp.Repl
import ReplProgram = GSharp.Repl.Program
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6529: gsi option table contract tests and prefix-validation regressions.
@Collection("ConsoleIo")
class ReplOptionsTests {
    @Theory
    @InlineData("---help")
    @InlineData("///r:a.dll")
    @InlineData("--/ui=spectre")
    @InlineData("-/version")
    @InlineData("--")
    @InlineData("/-help")
    func MalformedPrefixes_AreRejected(argument string) {
        Assert.Null(ReplOptions.Read(argument))
        let (exitCode, _, stderr) = RunMain(argument)
        Assert.Equal(1, exitCode)
        Assert.Contains("Unrecognized argument: $argument", stderr)
    }

    @Fact
    func EveryEntry_HasAHandler() {
        Assert.NotEmpty(ReplOptions.Table.Entries)
        for entry in ReplOptions.Table.Entries {
            for name in entry.Names() {
                var args []string
                if entry.ValueKind == OptionValueKind.None {
                    args = []string{"/$name"}
                } else {
                    let sample = if entry.ValueKind == OptionValueKind.Choice {
                        entry.Choices[0]
                    } else {
                        "value"
                    }
                    args = []string{"/$name:$sample", "--help"}
                }
                let (exitCode, _, stderr) = RunMain(args)
                Assert.True(exitCode == 0, "gsi /$name exited $exitCode: $stderr")
                Assert.Empty(stderr)
            }
        }
    }

    @Fact
    func EveryChoice_Parses() {
        let previousEngine string? = Environment.GetEnvironmentVariable("GSI_ENGINE")
        let previousUi string? = Environment.GetEnvironmentVariable("GSI_UI")
        Environment.SetEnvironmentVariable("GSI_ENGINE", nil)
        Environment.SetEnvironmentVariable("GSI_UI", nil)
        try {
            let choiceEntries = ReplOptions
                .Table
                .Entries
                .Where((entry OptionEntry) -> entry.ValueKind == OptionValueKind.Choice)
                .ToArray()
            Assert.NotEmpty(choiceEntries)
            for entry in choiceEntries {
                Assert.NotEmpty(entry.Choices)
                for choice in entry.Choices {
                    let inlineSwitch = ReplOptions.Read("--${entry.Name}=$choice")
                    Assert.NotNull(inlineSwitch)
                    Assert.Equal(entry, inlineSwitch!!.Entry)
                    Assert.Equal(choice, inlineSwitch!!.InlineValue)
                    let (exitCode, _, stderr) = RunMain("--${entry.Name}", choice, "missing.gs")
                    Assert.Equal(1, exitCode)
                    Assert.Contains("File not found: missing.gs", stderr)
                }
                let (badExit, _, badStderr) = RunMain("--${entry.Name}", "not-a-valid-choice", "missing.gs")
                Assert.Equal(1, badExit)
                Assert.DoesNotContain("File not found", badStderr)
                Assert.Contains("Unknown ", badStderr)
            }
        } finally {
            Environment.SetEnvironmentVariable("GSI_ENGINE", previousEngine)
            Environment.SetEnvironmentVariable("GSI_UI", previousUi)
        }
    }

    private func RunMain(args ...string)(ExitCode int32, Stdout string, Stderr string) {
        using let stdout = StringWriter()
        using let stderr = StringWriter()
        let previousOut = Console.Out
        let previousError = Console.Error
        Console.SetOut(stdout)
        Console.SetError(stderr)
        try {
            let exitCode = ReplProgram.Main(args)
            return (exitCode, stdout.ToString(), stderr.ToString())
        } finally {
            Console.SetOut(previousOut)
            Console.SetError(previousError)
        }
    }
}
