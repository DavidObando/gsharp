// <copyright file="DocBlockCompilers.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.LanguageConformance

import GSharp.Compiler
import GSharp.Tests
import System
import System.Diagnostics
import System.IO
import System.Reflection
import Xunit

/// IDocBlockCompiler runs one `gsc` over a documentation block, with the G# runtime
/// references that its SDK passes to every build (issue #6524).
internal interface IDocBlockCompiler {
    /// ToolsDirectory is the SDK tools folder that `gsc` receives as `/sdktoolsdir`.
    prop ToolsDirectory string {
        get;
    }

    /// RuntimeReferences are the G# runtime assemblies that every build references.
    prop RuntimeReferences []string {
        get;
    }

    /// CoreAssembly is the `GSharp.Core.dll` that analyzer examples reference.
    prop CoreAssembly string {
        get;
    }

    /// Run runs `gsc` with the arguments and returns its exit code and its whole output.
    func Run(arguments []string)(ExitCode int32, Output string);
}

/// DocBlockCompilers chooses the compiler for the documentation version under test
/// (factory method): the in-tree compiler for `next`, or a released SDK's compiler.
internal shared class DocBlockCompilers {
    /// For returns the compiler that settings select.
    func For(settings DocCheckSettings) IDocBlockCompiler -> if settings.SdkDirectory == nil {
        InTreeDocCompiler()
    } else {
        ReleasedSdkDocCompiler(settings.SdkDirectory)
    }
}

/// InTreeDocCompiler runs the compiler of this checkout in process, with the checkout-built
/// `Gsharp.Extensions.dll`, as the `next` documentation describes `main`.
internal class InTreeDocCompiler : IDocBlockCompiler {
    prop ToolsDirectory string -> Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "Gsharp.Extensions"))

    prop RuntimeReferences []string -> []string{Path.Combine(ToolsDirectory, "Gsharp.Extensions.dll")}

    prop CoreAssembly string -> Assembly.Load("GSharp.Core").Location

    func Run(arguments []string)(ExitCode int32, Output string) {
        Assert.True(
            File.Exists(RuntimeReferences[0]),
            "Expected checkout-built Gsharp.Extensions.dll at '${RuntimeReferences[0]}'."
        )
        using let standardOutput = StringWriter()
        using let standardError = StringWriter()
        let previousOutput = Console.Out
        let previousError = Console.Error
        Console.SetOut(standardOutput)
        Console.SetError(standardError)
        try {
            let exitCode = Program.Main(arguments)
            return (exitCode, standardOutput.ToString() + standardError.ToString())
        } finally {
            Console.SetOut(previousOutput)
            Console.SetError(previousError)
        }
    }
}

/// ReleasedSdkDocCompiler runs the `gsc` of a released `Gsharp.NET.Sdk` package out of
/// process, with the runtime assemblies that the package's build passes
/// (`tools/extensions`, `tools/channels`, `tools/values`), as a versioned snapshot describes
/// that release.
internal class ReleasedSdkDocCompiler(SdkDirectory string) : IDocBlockCompiler {
    prop ToolsDirectory string -> Path.Combine(SdkDirectory, "tools")

    prop RuntimeReferences []string -> []string{
        Path.Combine(ToolsDirectory, "extensions", "Gsharp.Extensions.dll"),
        Path.Combine(ToolsDirectory, "channels", "Gsharp.Runtime.Channels.dll"),
        Path.Combine(ToolsDirectory, "values", "Gsharp.Runtime.Values.dll")
    }

    prop CoreAssembly string -> Path.Combine(ToolsDirectory, "compiler", "GSharp.Core.dll")

    func Run(arguments []string)(ExitCode int32, Output string) {
        let compiler = Path.Combine(ToolsDirectory, "compiler", "gsc.dll")
        Assert.True(
            File.Exists(compiler),
            "Expected the released compiler at '$compiler'; set ${DocCheckSettings.SdkVariable} to a Gsharp.NET.Sdk package folder."
        )
        let startInfo = ProcessStartInfo("dotnet"){
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        }
        startInfo.ArgumentList.Add(compiler)
        for argument in arguments {
            startInfo.ArgumentList.Add(argument)
        }
        using let process Process? = Process.Start(startInfo)
        Assert.NotNull(process)
        let stdoutTask = process!!.StandardOutput.ReadToEndAsync()
        let stderrTask = process!!.StandardError.ReadToEndAsync()
        let finished = process!!.WaitForExit(120_000)
        if !finished {
            process!!.Kill(entireProcessTree: true)
            process!!.WaitForExit()
        }
        Assert.True(finished, "The released compiler did not finish within 120 seconds.")
        return (process!!.ExitCode, stdoutTask.Result + stderrTask.Result)
    }
}
