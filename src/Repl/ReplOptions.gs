// <copyright file="ReplOptions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Repl

import GSharp.CommandLine
import System

/// One gsi switch as written: its entry, and the value after `:` or `=`, or nil when none is written.
internal data class ReplSwitch(Entry OptionEntry, InlineValue string?)

/// The gsi option table (#6529), in the slash syntax of gsc. A value follows `:` or `=`, or comes as the
/// next argument. The parser and `--help` read it; `tooling/repl.md` shows the help.
internal shared class ReplOptions {
    let Table OptionTable = TableOf(
        TextOption("r", "<file>", "Reference an assembly (repeatable).").WithAliases("reference"),
        TextOption("targetingpack", "<dir>", "Targeting-pack root for framework effect trust (repeatable)."),
        ChoiceOption(
            "ui",
            "Interactive UI: 'sharptui' (default) or 'spectre' (also via GSI_UI). Switch live with :ui.",
            "sharptui",
            "spectre"
        ),
        ChoiceOption(
            "engine",
            "Interactive engine: 'emit' (the default and only engine; also via GSI_ENGINE). The legacy 'evaluator' engine has been removed.",
            "emit"
        ),
        FlagOption("help", "Show this help and exit.").WithAliases("h", "?"),
        FlagOption("version", "Show the gsi version and exit.")
    )

    /// The switch that `argument` writes, such as `/r:a.dll`, `--ui=spectre` or `--ui`; nil for an
    /// argument that names no entry, such as a script path, or for a flag written with a value.
    func Read(argument string) ReplSwitch? {
        if argument.Length < 2 || (argument[0] != '/' && argument[0] != '-') {
            return nil
        }
        let body = if argument.StartsWith("--", StringComparison.Ordinal) {
            argument.Substring(2)
        } else {
            argument.Substring(1)
        }
        if body.Length == 0 {
            return nil
        }
        let separator = body.IndexOfAny([]char{':', '='})
        let name = if separator < 0 {
            body
        } else {
            body.Substring(0, separator)
        }
        let entry = Table.Find(name.ToLowerInvariant())
        if entry == nil || (entry.ValueKind == OptionValueKind.None && separator >= 0) {
            return nil
        }
        return ReplSwitch(
            entry,
            if separator < 0 {
                default(string?)
            } else {
                body.Substring(separator + 1)
            }
        )
    }

    /// The `--help` text: the usage lines, then one line per user entry.
    func HelpText() string -> "Usage: gsi [file.gs] [options]\n" +
        "  file.gs                       Run the given G# script and exit.\n" +
        "  (no args)                     Start the interactive REPL.\n\nOptions:" +
        SlashSyntax.HelpLines(Table)
}
