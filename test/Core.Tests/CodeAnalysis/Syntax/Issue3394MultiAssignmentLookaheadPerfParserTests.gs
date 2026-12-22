// <copyright file="Issue3394MultiAssignmentLookaheadPerfParserTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Tests
import System.Text
import Xunit

/// Issue #3394: multi-assignment speculation must not recursively parse every
/// block-lambda body in an ordinary expression statement.
open class Issue3394MultiAssignmentLookaheadPerfParserTests {
    // ADR-0238: parser work is measured in compiler events, not elapsed time. Speculation that
    // re-parsed each lambda body doubled the work at every nesting level.
    @Fact
    func DeeplyNestedBlockLambdaCalls_ParseInLinearWork() {
        let violations = CompilerEventRecorder.GrowthViolations(
            "issue3394",
            (nestingDepth int32) -> {
                let body = StringBuilder("Use()")
                for var i = 0; i < nestingDepth; i++ {
                    body.Insert(0, "Sink(() -> {\n")
                    body.Append("\n})")
                }
                let tree = SyntaxTree.Parse("package p\nfunc F() {\n" + body.ToString() + "\n}\n")
                Assert.Empty(tree.Diagnostics)
            },
            11
        )
        Assert.True(violations.Count == 0, "Superlinear nested block-lambda work:\n" + string.Join("\n", violations))
    }
}
