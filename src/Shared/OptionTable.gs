package GSharp.CommandLine

import System
import System.Linq
import System.Text

/// How an option takes its value.
internal enum OptionValueKind {
    None,
    Text,
    Choice,
    Boolean
}

/// Whether an option's value may be left out.
internal enum OptionValuePresence {
    Required,
    Optional
}

/// Whether an option also accepts a `+` or `-` suffix, as in `/optimize-`.
internal enum OptionSuffix {
    None,
    PlusMinus
}

/// The `+` or `-` suffix written after an option name, if any.
internal enum OptionToggle {
    None,
    Plus,
    Minus
}

/// Who an option is for. The help lists every option; the user documentation lists only `User` options.
internal enum OptionAudience {
    User,
    Maintainer
}

/// One entry of a tool's option table. Each tool writes the entry in its own syntax.
internal data class OptionEntry(
    Name string,
    ValueKind OptionValueKind,
    Help string,
    ValueSyntax string,
    Aliases []string,
    Choices []string,
    ValuePresence OptionValuePresence = OptionValuePresence.Required,
    Suffix OptionSuffix = OptionSuffix.None,
    Audience OptionAudience = OptionAudience.User
) {
    /// The canonical name followed by the aliases.
    func Names() []string -> []string{Name}.Concat(Aliases).ToArray()

    /// Whether `name` is this entry's name or one of its aliases.
    func Answers(name string) bool -> Name == name || Aliases.Contains(name)

    /// Whether the entry accepts a `+` or `-` suffix.
    func AcceptsToggle() bool -> ValueKind == OptionValueKind.Boolean || Suffix == OptionSuffix.PlusMinus

    /// A copy of this entry that also answers to `aliases`.
    func WithAliases(aliases ...string) OptionEntry -> this with { Aliases = aliases }

    /// A copy of this entry that also accepts a `+` or `-` suffix; its value is then optional.
    func WithPlusMinus() OptionEntry -> this with {
        Suffix = OptionSuffix.PlusMinus,
        ValuePresence = OptionValuePresence.Optional
    }

    /// A copy of this entry whose value may be left out.
    func WithOptionalValue() OptionEntry -> this with { ValuePresence = OptionValuePresence.Optional }

    /// A copy of this entry that is for the repository's own runs, so the user documentation leaves it out.
    func ForMaintainers() OptionEntry -> this with { Audience = OptionAudience.Maintainer }
}

/// An option name as written, resolved to its entry and its suffix.
internal data class OptionUse(Entry OptionEntry, Toggle OptionToggle)

/// A tool's option table.
internal data class OptionTable(Entries []OptionEntry) {
    /// The entry that answers to `name`, or nil.
    func Find(name string) OptionEntry? -> Entries.FirstOrDefault((entry OptionEntry) -> entry.Answers(name))

    /// The entry and suffix for `name`, such as `optimize-`, or nil when no entry answers.
    func Resolve(name string) OptionUse? {
        if Find(name) is {} exact {
            return OptionUse(exact, OptionToggle.None)
        }
        if name.Length < 2 {
            return nil
        }
        let toggle = switch name[name.Length - 1] {
            case '+': OptionToggle.Plus
            case '-': OptionToggle.Minus
            default: OptionToggle.None
        }
        if toggle == OptionToggle.None {
            return nil
        }
        if Find(name.Substring(0, name.Length - 1)) is {} stem && stem.AcceptsToggle() {
            return OptionUse(stem, toggle)
        }
        return nil
    }

    /// The entries that the user documentation lists.
    func ForUsers() []OptionEntry -> Entries
        .Where((entry OptionEntry) -> entry.Audience == OptionAudience.User)
        .ToArray()
}

/// The syntax of gsc and gsi: `/name`, `-name` or `--name`, then `:` or `=` and the value.
internal shared class SlashSyntax {
    /// The column where the help text of each option starts.
    const HelpColumn = 32

    /// One help line per entry of `table`, with the aliases after the help.
    func HelpLines(table OptionTable) string {
        let text = StringBuilder()
        for entry in table.Entries {
            let form = Form(entry)
            text.Append("\n  ")
            if form.Length < HelpColumn - 3 {
                text.Append(form.PadRight(HelpColumn - 2))
            } else {
                text.Append(form).Append('\n').Append(' ', HelpColumn)
            }
            text.Append(entry.Help)
            if entry.Aliases.Length > 0 {
                text
                    .Append(" (alias: ")
                    .Append(string.Join(", ", entry.Aliases.Select((alias string) -> "/$alias")))
                    .Append(')')
            }
        }
        return text.ToString()
    }

    /// The entry as written, such as `/out:<file>`, `/optimize[+|-]` or `/debug[+|-][:none|portable]`.
    func Form(entry OptionEntry) string {
        let toggle = if entry.AcceptsToggle() {
            "[+|-]"
        } else {
            ""
        }
        let value = if entry.ValueSyntax.Length == 0 {
            ""
        } else if entry.ValuePresence == OptionValuePresence.Optional {
            "[:${entry.ValueSyntax}]"
        } else {
            ":${entry.ValueSyntax}"
        }
        return "/${entry.Name}$toggle$value"
    }
}

/// The syntax of gsfmt and cs2gs: a name is written `--write`, a one-letter alias `-w`, and a value follows
/// as the next argument.
internal shared class DashSyntax {
    /// The entry of `table` that `argument` names, or nil.
    func Find(table OptionTable, argument string) OptionEntry? {
        if argument.StartsWith("--", StringComparison.Ordinal) {
            let name = argument.Substring(2)
            return table.Entries.FirstOrDefault((entry OptionEntry) -> entry.Name == name)
        }
        if argument.Length == 2 && argument[0] == '-' {
            let alias = argument.Substring(1)
            return table.Entries.FirstOrDefault((entry OptionEntry) -> entry.Aliases.Contains(alias))
        }
        return nil
    }

    /// One help line per entry of `table`, with the help texts aligned.
    func HelpLines(table OptionTable) string {
        let width = table.Entries.Max((entry OptionEntry) -> Form(entry).Length) + 3
        let text = StringBuilder()
        for entry in table.Entries {
            text.Append("\n  ").Append(Form(entry).PadRight(width)).Append(entry.Help)
        }
        return text.ToString()
    }

    /// The entry as written, such as `-w, --write` or `    --stdin-name <name>`.
    func Form(entry OptionEntry) string {
        let alias = entry.Aliases.FirstOrDefault((name string) -> name.Length == 1)
        let shortForm = if alias == nil {
            "    "
        } else {
            "-$alias, "
        }
        let value = if entry.ValueSyntax.Length == 0 {
            ""
        } else {
            " ${entry.ValueSyntax}"
        }
        return "$shortForm--${entry.Name}$value"
    }
}

/// An option that takes no value, such as `/help`.
internal func FlagOption(name string, help string) OptionEntry -> OptionEntry{
    Name: name,
    ValueKind: OptionValueKind.None,
    Help: help,
    ValueSyntax: ""
}

/// An option that takes free text, such as a path; `valueSyntax` shows its form, such as `<file>`.
internal func TextOption(name string, valueSyntax string, help string) OptionEntry -> OptionEntry{
    Name: name,
    ValueKind: OptionValueKind.Text,
    Help: help,
    ValueSyntax: valueSyntax
}

/// An option that takes one of `choices`.
internal func ChoiceOption(name string, help string, choices ...string) OptionEntry -> OptionEntry{
    Name: name,
    ValueKind: OptionValueKind.Choice,
    Help: help,
    ValueSyntax: string.Join("|", choices),
    Choices: choices
}

/// An option that is on or off, such as `/optimize`, `/optimize-` or `/optimize:false`.
internal func BooleanOption(name string, help string) OptionEntry -> OptionEntry{
    Name: name,
    ValueKind: OptionValueKind.Boolean,
    Help: help,
    ValueSyntax: "",
    ValuePresence: OptionValuePresence.Optional
}

/// A tool's option table.
internal func TableOf(entries ...OptionEntry) OptionTable -> OptionTable(entries)
