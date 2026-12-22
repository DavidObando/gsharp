// <copyright file="ServerOptions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import GSharp.CommandLine
import System
import System.Linq

/// The language server's option table (#6529), written `--name` or `--name=value`. The documentation test
/// reads it. Other arguments are ignored, because an editor client may pass arguments of its own.
internal shared class ServerOptions {
    let Table OptionTable = TableOf(
        TextOption("pipe", "<name>", "Connect to a Windows named pipe or Unix domain socket instead of stdio."),
        TextOption(
            "log",
            "<path>",
            "Enable protocol logging to the given file or the default file."
        ).WithOptionalValue(),
        FlagOption(
            "debug",
            "Print the process ID to standard error and wait for a debugger to attach before the server starts."
        )
    )

    /// The value of the first argument for the entry `name`: the text after `=`, empty when the argument
    /// has no value, or nil when no argument names the entry. A flag such as `--debug` takes no value, so
    /// `--debug=true` does not name it; an option with a required value such as `--pipe` ignores a bare
    /// argument without `=`.
    func Value(args []string, name string) string? {
        let entry = Table.Find(name) ??
            throw ArgumentException("The language server has no option '$name'.", nameof(name))
        for argument in args {
            if !argument.StartsWith("--", StringComparison.Ordinal) {
                continue
            }
            let body = argument.Substring(2)
            let separator = body.IndexOf('=')
            let argumentName = if separator < 0 {
                body
            } else {
                body.Substring(0, separator)
            }
            let matchesForm = if entry.ValueKind == OptionValueKind.None {
                separator < 0
            } else if entry.ValuePresence == OptionValuePresence.Required {
                separator >= 0
            } else {
                true
            }
            if matchesForm && entry.Answers(argumentName.ToLowerInvariant()) {
                return if separator < 0 {
                    string.Empty
                } else {
                    body.Substring(separator + 1)
                }
            }
        }
        return nil
    }
}
