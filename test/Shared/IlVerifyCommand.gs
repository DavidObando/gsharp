// <copyright file="IlVerifyCommand.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Collections.Generic
import System.IO
import System.Linq

/// One run of `dotnet-ilverify`. It owns the arguments and their response
/// file, which lives as long as this object. The references of an app that
/// uses ASP.NET do not fit into a Windows command line. The caller starts the
/// process and judges its result.
internal class IlVerifyCommand : IDisposable {
    private let arguments List[string]
    private let responseFile string

    /// Writes the response file. O(n) time in the number of arguments.
    /// @param image The assembly to verify.
    /// @param references The assemblies that it can refer to.
    /// @param options Further options of ilverify, such as `--verbose`.
    init(image string, references IEnumerable[string], options ...string) {
        arguments = List[string]{image, "-s", "System.Private.CoreLib"}
        for reference in references {
            arguments.Add("-r")
            arguments.Add(reference)
        }
        arguments.AddRange(options)
        responseFile = Path.GetTempFileName()
        try {
            // ilverify reads each line as one argument. It trims a line without
            // quotes, and skips it when it starts with `#`.
            File.WriteAllLines(responseFile, arguments.Select((argument string) -> "\"" + argument + "\""))
        } catch {
            Dispose()
            rethrow
        }
    }

    /// The arguments of an installed `ilverify` executable.
    prop ToolArguments []string -> []string{"@$responseFile"}

    /// The arguments of `dotnet` for this run with the local tool.
    prop DotnetArguments []string -> LocalTool.Concat(ToolArguments).ToArray()

    /// The arguments that ilverify reads from the response file, for a report.
    prop Arguments IReadOnlyList[string] -> arguments

    /// Deletes the response file.
    func Dispose() {
        try {
            File.Delete(responseFile)
        } catch (IOException) {
            /* Verification does not depend on removing the response file. */
        } catch (UnauthorizedAccessException) {
            /* Verification does not depend on removing the response file. */
        }
    }

    shared {
        /// The arguments of `dotnet` that start the local tool. Without `--`,
        /// `dotnet tool run` expands the response file itself and starts
        /// ilverify with the long command line again.
        let LocalTool []string = []string{"tool", "run", "ilverify", "--"}
    }
}
