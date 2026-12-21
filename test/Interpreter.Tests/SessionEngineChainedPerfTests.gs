// <copyright file="SessionEngineChainedPerfTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Interpreter.Tests

import GSharp.Repl.Engine
import GSharp.Tests
import Xunit

/// Issue #2101: chained REPL evaluation got dramatically slower as the number
/// of prior submissions grew — the evaluator engine's
/// `Compilation.ContinueWith(tree).Evaluate(variables)` per-submission
/// cost doubled roughly every additional cell (~O(2^n)), turning a 30-cell
/// session into a multi-minute CI hang. The evaluator-side chain guard
/// retired together with that engine (ADR-0156 Phase 3c, #3176); what remains
/// is the emitted engine's chain-scaling canary — a functional regression
/// guard that compares compiler event counts for 25 and 50 trivial
/// submissions (ADR-0238), so super-linear per-cell work fails without a
/// wall-clock budget.
open class SessionEngineChainedPerfTests {
    /// The emitted counterpart (ADR-0156 Phase 3b.3): the interactive-default
    /// (cref:EmittedSessionEngine) has a different per-submission cost
    /// channel — a full in-memory emit, an ALC assembly load, and an import
    /// surface that grows with every prior submission — so it needs its own
    /// chain-scaling canary; the retired evaluator chain guard could not
    /// cover it (the engines shared no chain machinery). Survived Phase 3c
    /// as planned. Also asserts the
    /// chain actually carries state end to end (first and last variables
    /// readable from cell 51 — the REPL model the chain exists for).
    @Fact
    func Evaluate_ChainedSubmissions_EmittedEngine_GrowsLinearly() {
        // ADR-0238: compare compiler work for 25 and 50 chained cells instead of
        // asserting elapsed time on shared CI runners.
        let violations = CompilerEventRecorder.GrowthViolations(
            "issue2101-emitted-chain",
            (count int32) -> {
                using let engine = EmittedSessionEngine()
                for var i = 0; i < count; i++ {
                    let cell = engine.Evaluate("var x$i = $i")
                    Assert.False(
                        cell.HasError,
                        "submission $i unexpectedly failed: ${string.Join(", ", cell.Diagnostics)}"
                    )
                }
                // The chain must still be live: the next cell reads globals declared by
                // the first and last submissions across their submission assemblies.
                let last = count - 1
                let sum = engine.Evaluate("x0 + x$last")
                Assert.False(
                    sum.HasError,
                    "state-carry submission unexpectedly failed: ${string.Join(", ", sum.Diagnostics)}"
                )
                Assert.Equal(last, sum.Value)
            },
            25
        )
        Assert.True(violations.Count == 0, string.Join("; ", violations))
    }
}
