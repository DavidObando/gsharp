// <copyright file="IlVerifyCommandTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import GSharp.Tests
import System
import System.IO
import System.Linq
import Xunit

/// The command that every verification of cs2gs and its tests starts.
class IlVerifyCommandTests {
    /// Each argument has a quoted line of its own. Without quotes, ilverify
    /// takes a line that starts with `#` for a comment.
    @Fact
    func ResponseFile_HoldsOneQuotedArgumentPerLine() {
        using let command = IlVerifyCommand("#App.dll", []string{"/net/A.dll", "/my app/B.dll"}, "-g", "Code")
        let expected = []string{
            "#App.dll",
            "-s",
            "System.Private.CoreLib",
            "-r",
            "/net/A.dll",
            "-r",
            "/my app/B.dll",
            "-g",
            "Code",
        }
        Assert.Equal(expected, command.Arguments)
        Assert.Equal(
            expected.Select((argument string) -> "\"" + argument + "\""),
            File.ReadAllLines(ResponseFile(command))
        )
    }

    /// `dotnet tool run` passes on what follows `--`, and expands a response
    /// file before it.
    @Fact
    func DotnetArguments_NameTheResponseFileAfterTheSeparator() {
        using let command = IlVerifyCommand("App.dll", Array.Empty[string]())
        Assert.Equal([]string{"tool", "run", "ilverify", "--"}, command.DotnetArguments.SkipLast(1).ToArray())
        Assert.Equal(Assert.Single(command.ToolArguments), command.DotnetArguments.Last())
    }

    @Fact
    func Dispose_DeletesTheResponseFile() {
        let command = IlVerifyCommand("App.dll", Array.Empty[string]())
        let responseFile = ResponseFile(command)
        Assert.True(File.Exists(responseFile))
        command.Dispose()
        Assert.False(File.Exists(responseFile))
    }

    shared {
        private func ResponseFile(command IlVerifyCommand) string {
            let argument = Assert.Single(command.ToolArguments)
            Assert.StartsWith("@", argument, StringComparison.Ordinal)
            return argument.Substring(1)
        }
    }
}
