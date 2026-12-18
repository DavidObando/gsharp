// <copyright file="FormatterOptions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Gsfmt

import GSharp.CommandLine

/// The gsfmt option table (#6529), in the dash syntax. The parser, `--help` and the documentation test all
/// read it.
internal shared class FormatterOptions {
    let Table OptionTable = TableOf(
        FlagOption("write", "rewrite files in place").WithAliases("w"),
        FlagOption("list", "list files whose formatting would change").WithAliases("l"),
        FlagOption("check", "list files that would change and exit 1"),
        FlagOption("diff", "print a unified diff").WithAliases("d"),
        TextOption("stdin-name", "<name>", "diagnostic filename for standard input"),
        FlagOption("help", "show this help").WithAliases("h")
    )

    /// The entry that `argument` names, or nil.
    func Find(argument string) OptionEntry? -> DashSyntax.Find(Table, argument)

    /// The `--help` text: the usage line, then one line per entry.
    func UsageText() string -> "Usage: gsfmt [flags] [path ...]" + DashSyntax.HelpLines(Table)
}
