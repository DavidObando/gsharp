// <copyright file="ProjectAnalyzerConfiguration.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import GSharp.Core.CodeAnalysis
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO

/// Project analyzer assembly paths and build severity configuration extracted from a
/// compiler response file or constructed directly by an in-process host (issue #6277).
class ProjectAnalyzerConfiguration {
    /// Initializes a new instance of the (cref:ProjectAnalyzerConfiguration) class.
    /// @param analyzerPaths The configured G# analyzer assembly paths.
    /// @param severityOptions The diagnostic severity configuration; `null` uses defaults.
    init(analyzerPaths ImmutableArray[string], severityOptions DiagnosticSeverityOptions? = nil) {
        AnalyzerPaths = if analyzerPaths.IsDefault {
            ImmutableArray[string].Empty
        } else {
            analyzerPaths
        }
        SeverityOptions = severityOptions ?? DiagnosticSeverityOptions.Default
    }

    /// Gets the configured G# analyzer assembly paths, in input order.
    prop AnalyzerPaths ImmutableArray[string] {
        get;
    }

    /// Gets the diagnostic severity configuration.
    prop SeverityOptions DiagnosticSeverityOptions {
        get;
    }

    shared {
        /// Gets an empty configuration with no analyzer paths and default severities.
        let Empty ProjectAnalyzerConfiguration = ProjectAnalyzerConfiguration(
            ImmutableArray[string].Empty,
            DiagnosticSeverityOptions.Default
        )

        /// Extracts `/gsanalyzer:` paths and severity switches from compiler command-line arguments.
        /// @param arguments The tokenized compiler arguments.
        /// @param baseDirectory Optional directory used to resolve relative analyzer paths.
        /// @returns The parsed project analyzer configuration.
        func FromCommandLineArguments(
            arguments IEnumerable[string],
            baseDirectory string? = nil
        ) ProjectAnalyzerConfiguration {
            ArgumentNullException.ThrowIfNull(arguments, paramName: "arguments")
            let materialized = List[string](arguments)
            let paths = ImmutableArray.CreateBuilder[string]()
            for raw in materialized {
                if string.IsNullOrEmpty(raw) || !DiagnosticSeverityOptions.IsSwitchToken(raw) {
                    continue
                }
                var body = raw.Substring(1)
                if body.StartsWith("-", StringComparison.Ordinal) {
                    body = body.Substring(1)
                }
                let separator = DiagnosticSeverityOptions.IndexOfSwitchValueSeparator(body)
                if separator <= 0 {
                    continue
                }
                let name = body.Substring(0, separator)
                if !string.Equals(name, "gsanalyzer", StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let value = body.Substring(separator + 1).Trim()
                if value.Length == 0 {
                    continue
                }
                let resolved = if !Path.IsPathRooted(value) && !string.IsNullOrWhiteSpace(baseDirectory) {
                    Path.GetFullPath(Path.Combine(baseDirectory, value))
                } else {
                    value
                }
                paths.Add(resolved)
            }
            let severity = DiagnosticSeverityOptions.FromCommandLineArguments(materialized)
            return ProjectAnalyzerConfiguration(paths.ToImmutable(), severity)
        }

        /// Reads an MSBuild-emitted compiler response file (`.rsp`) and extracts its `/gsanalyzer:`
        /// paths and severity configuration.
        /// @param responseFilePath Path to the `.rsp` file.
        /// @param workingDirectory Optional compiler working directory (typically the project directory,
        /// matching MSBuild's `BasePath`) used to resolve relative analyzer paths; `null` resolves
        /// relative paths against the response file's directory.
        /// @returns The project analyzer configuration recorded in the response file.
        func FromResponseFile(responseFilePath string, workingDirectory string? = nil) ProjectAnalyzerConfiguration {
            ArgumentNullException.ThrowIfNull(responseFilePath, paramName: "responseFilePath")
            let fullRspPath = Path.GetFullPath(responseFilePath)
            let baseDirectory = if string.IsNullOrWhiteSpace(workingDirectory) {
                Path.GetDirectoryName(fullRspPath)
            } else {
                Path.GetFullPath(workingDirectory)
            }
            let tokens = DiagnosticSeverityOptions.ReadResponseFileTokens(fullRspPath)
            return FromCommandLineArguments(tokens, baseDirectory)
        }
    }
}
