package Gsharp.NET.Sdk.Tools

import System
import System.Collections
import System.Collections.Generic
import System.IO

/// ProjectState holds what a tool needs of the MSBuild process, as it is for the project of the task.
/// MSBuild can change the process for another project during a yield, so a task creates it before.
internal class ProjectState {
    internal let Variables Dictionary[string, string] = CopyVariables()
    internal let Host string = DotnetHost.Path()

    /// The folder of the worker pipe, which is a file on Linux and macOS; empty on Windows.
    internal let PipeFolder string = if Path.DirectorySeparatorChar == '\\' {
        ""
    } else {
        Path.GetFullPath(Path.GetTempPath())
    }

    shared {
        private func CopyVariables() Dictionary[string, string] {
            let variables = Dictionary[string, string](StringComparer.Ordinal)
            for entry DictionaryEntry in Environment.GetEnvironmentVariables() {
                variables.Add(cast[string](entry.Key), cast[string](entry.Value))
            }
            return variables
        }
    }
}
