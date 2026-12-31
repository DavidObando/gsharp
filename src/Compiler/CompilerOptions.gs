package GSharp.Compiler

import GSharp.CommandLine
import System

/// The gsc option table. The parser, `/help` and the documentation test all read it.
internal shared class CompilerOptions {
    let Table OptionTable = TableOf(
        TextOption("out", "<file>", "Output assembly path."),
        TextOption("refout", "<file>", "Output reference assembly path."),
        TextOption("assemblyname", "<name>", "Output assembly name."),
        TextOption("version", "<string>", "Informational version stamped on the output assembly."),
        ChoiceOption("target", "Output type (default: exe).", "exe", "winexe", "library", "lib", "dll"),
        TextOption("targetframework", "<tfm>", "Target framework moniker.").WithAliases("tfm"),
        TextOption("r", "<file>", "Reference an assembly (repeatable).").WithAliases("reference"),
        TextOption(
            "define",
            "<names>",
            "Define case-sensitive symbols (comma/semicolon separated; repeatable)."
        ).WithAliases("d"),
        TextOption(
            "resource",
            "<file>[,<name>[,public|private]]",
            "Embed a managed resource (repeatable)."
        ).WithAliases("res"),
        TextOption("analyzer", "<file>", "Analyzer/generator assembly; runs gsgen before compiling (repeatable)."),
        TextOption(
            "gsgentool",
            "<file>",
            "Override the resolved path to gsgen.dll (default: GSHARP_GSGEN_TOOL, then the SDK tools folder, then the sibling of gsc.dll)."
        ),
        TextOption("sdktoolsdir", "<dir>", "SDK package tools folder with gsgen/ and the portable runtime files."),
        TextOption(
            "targetingpack",
            "<dir>",
            "Targeting-pack root whose FrameworkList.xml gives framework effect trust (repeatable, ADR-0208)."
        ),
        TextOption(
            "gsanalyzer",
            "<file>",
            "G# diagnostic analyzer assembly, run in-process after binding (repeatable, ADR-0169)."
        ),
        TextOption(
            "gsdiag",
            "<ID>=<severity>",
            "Per-diagnostic severity override: none, hidden, info, warning, or error (repeatable)."
        ),
        TextOption("lib", "<path>", "Accepted for csc compatibility (currently a no-op)."),
        BooleanOption("implicitimports", "Enable/disable the implicit System import.").WithAliases("implicit-imports"),
        FlagOption("noimplicitimports", "Disable the implicit System import.").WithAliases("no-implicit-imports"),
        TextOption("targetos", "windows|any", "Declare a Windows-only or portable interop target (default: any)."),
        ChoiceOption(
            "nullability",
            "Nullability mode: platform-types (default, ADR-0186); oblivious also makes this compilation's own declarations oblivious (ADR-0186 §9).",
            "platform-types",
            "platformtypes",
            "oblivious"
        ),
        ChoiceOption(
            "platform-nil-checks",
            "Insert the ADR-0186 nil check where a platform value is coerced to a non-null type (default: on; off is an escape hatch, not a supported mode).",
            "on",
            "off",
            "true",
            "false",
            "+",
            "-"
        )
            .WithOptionalValue()
            .WithAliases("platformnilchecks"),
        TextOption("nowarn", "<ids>", "Suppress the given diagnostic IDs (comma/semicolon separated)."),
        TextOption("warnaserror", "<ids>", "Treat warnings as errors, globally or for specific IDs.").WithPlusMinus(),
        BooleanOption("optimize", "Enable/disable JIT optimization (default: enabled)."),
        BooleanOption(
            "runtime-async",
            "Enable/disable opt-in .NET 11 Runtime Async emission (default: disabled)."
        ).WithAliases("runtimeasync"),
        BooleanOption("trim-analyzer", "Enable/disable trimming use-site diagnostics."),
        BooleanOption("aot-analyzer", "Enable/disable Native AOT use-site diagnostics."),
        BooleanOption("single-file-analyzer", "Enable/disable single-file use-site diagnostics."),
        ChoiceOption(
            "debug",
            "Emit debug info (default with no value: portable).",
            "none",
            "portable",
            "full",
            "pdbonly",
            "embedded"
        ).WithPlusMinus(),
        TextOption("pdb", "<file>", "Sidecar PDB path."),
        TextOption("doc", "<file>", "XML documentation output path."),
        TextOption("sourcelink", "<file>", "Source Link JSON file."),
        BooleanOption("deterministic", "Enable/disable deterministic emit."),
        BooleanOption(
            "deterministic-source-paths",
            "Emit directory-independent CodeView PDB paths (default: disabled)."
        ).WithAliases("deterministicsourcepaths"),
        TextOption(
            "pathmap",
            "<K1=V1,K2=V2>",
            "Remap source path prefixes in Portable PDB document names (repeatable)."
        ),
        BooleanOption("embed", "Embed all primary sources in the PDB."),
        TextOption(
            "additionalfile",
            "<file>",
            "Non-source generator input (e.g. Avalonia .axaml); forwarded to gsgen (repeatable)."
        ),
        TextOption(
            "globaloption",
            "<key>=<value>",
            "Project-wide generator option (build_property.*); forwarded to gsgen (repeatable)."
        ),
        TextOption("log", "<file>", "Write the compiler diagnostic log to a file.").WithOptionalValue(),
        TextOption("workers", "<1..32>", "Opt into bounded within-project work (default: 1)."),
        TextOption("worker-memory-mib", "<MiB>", "Concurrent workspace budget, minimum 256 (default: 1024)."),
        FlagOption("help", "Show this help message.").WithAliases("?")
    )

    /// The `/help` text: the usage line, then one line per user entry.
    func HelpText() string -> "Usage: gsc <source-files> [options]\n\nOptions:" + SlashSyntax.HelpLines(Table)
}
