// <copyright file="CommandOptions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Cli

import Cs2Gs.Pipeline
import GSharp.CommandLine

/// The option tables of the cs2gs `migrate` and `report` commands (#6529), in the dash syntax. The parsers,
/// the usage text and the documentation test read them. `Maintainer` options serve the repository's own
/// migration runs, so `tooling/cs2gs.md` leaves them out.
internal shared class CommandOptions {
    let Migrate OptionTable = TableOf(
        TextOption("corpus", "<dir>", "Source repository root (default: tools/cs2gs/corpus)."),
        TextOption(
            "out",
            "<dir>",
            "Empty destination repository (required by default). With --diagnostic-run, the runs root."
        ),
        TextOption("artifacts", "<dir>", "Validation runs root (default: <out>.cs2gs-runs)."),
        FlagOption("diagnostic-run", "Preserve the historical timestamped corpus/CI layout.").ForMaintainers(),
        TextOption("app", "<id>", "Diagnostic-run only; migrate one app (repeatable).").ForMaintainers(),
        TextOption("gsc", "<path>", "Override gsc.dll (default: out/bin/<Config>/Compiler/gsc.dll)."),
        TextOption(
            "gsgen",
            "<path>",
            "Override gsgen.dll (default: out/bin/<Config>/Gsgen.Cli/gsgen.dll)."
        ).ForMaintainers(),
        TextOption("config", "<name>", "Build config used to find gsc (default: Release)."),
        TextOption(
            "exclude",
            "<path>",
            "Repository migration only: exclude apps whose repo-relative id starts with <path> (repeatable)."
        ),
        TextOption(
            "passthrough",
            "<path>",
            "Repository migration only: keep matching apps' original C# project and sources untranslated."
        ),
        TextOption(
            "baseline",
            "<file>",
            "Gate on the gap ledger (tools/cs2gs/triage/gaps.json): fail only on NEW or REGRESSED fingerprints."
        ).ForMaintainers(),
        FlagOption("baseline-strict", "Also fail on STALE ledger entries.").ForMaintainers(),
        TextOption(
            "expect-apps",
            "<n>",
            "Fail when the corpus does not discover exactly <n> apps, so a silent drop cannot pass a gate."
        ).ForMaintainers(),
        TextOption(
            "test-allowlist",
            "<file>",
            "Test-parity failure allow-list (default: <corpus>/" +
                TestParityAllowList.DefaultRelativePath +
                " when present)."
        ).ForMaintainers(),
        TextOption(
            "csharp-test-oracle",
            "<dir>",
            "Check mirrored test projects name for name against the C# case lists that capture-test-oracle wrote."
        ),
        TextOption(
            "test-name-baseline",
            "<file>",
            "Use this per-test-name baseline (default: <corpus>/" + TestNameParityBaseline.DefaultRelativePath + ")."
        ).ForMaintainers(),
        FlagOption("via-sdk", "Build emitted G# via 'dotnet build' + Gsharp.NET.Sdk (default)."),
        FlagOption("no-via-sdk", "Use the legacy direct-gsc compile path."),
        FlagOption(
            "allow-conditional-compilation",
            "Translate the active arm of each C# #if/#elif with a CS2GS-CONDITIONAL-COMPILATION warning instead of failing."
        ),
        FlagOption(
            "translate-only",
            "Repository migration only: run stage 1 across the whole repository and write each app's validation-context.json."
        ),
        ChoiceOption(
            "stop-after",
            "Run the stages up to and including this one (default: test-parity).",
            "translate",
            "compile",
            "ilverify",
            "test-parity"
        ),
        TextOption(
            "sdk-version",
            "<v>",
            "Repository migration only: pin Gsharp.NET.Sdk to exactly <v> (default: the newest local nupkg)."
        ),
        ChoiceOption(
            "sdk-pin",
            "Repository migration only: write the SDK version into each project (default) or into global.json.",
            "project",
            "global-json"
        ),
        FlagOption("format", "Run the gsfmt post-pass (default)."),
        FlagOption("no-format", "Keep the printer layout instead (A/B measurement only)."),
        FlagOption("help", "Print this usage and exit.").WithAliases("h")
    )

    let Report OptionTable = TableOf(
        TextOption("run", "<dir>", "Existing run directory containing run.json (required)."),
        TextOption(
            "out",
            "<file-or-dir>",
            "Output location for report.html + summary.json (default: the run dir). A path ending in .html, .htm or .json names that one file."
        ),
        FlagOption("help", "Print this usage and exit.").WithAliases("h")
    )
}
