// <copyright file="Issue1607UnboundedLookaheadPerfParserTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Tests
import System.Linq
import Xunit

/// Issue #1607: several speculative "does this look like X" token-lookahead
/// scans (`TryFindMatchingCloseBracketFollowedByEquals`,
/// `LooksLikeYieldTupleLiteral`, `LooksLikeCollectionInitializerBrace`,
/// `LooksLikeReceiverMethodDeclaration`, `LooksLikeIfExpression`) had
/// no scan bound and ran to EOF on malformed/unbalanced input. Since each is
/// invoked per statement/position, an unbalanced construct repeated many
/// times made parsing O(N^2). All five are now capped at the same
/// `LookaheadMaxScan` bound already used by `LooksLikeLambdaStart`,
/// so a malformed lookahead stops after a fixed number of tokens instead of scanning to EOF.
open class Issue1607UnboundedLookaheadPerfParserTests {
    // ADR-0238: parser work is measured in compiler events, not elapsed time.
    @Fact
    func Many_Unbalanced_Index_Assignments_Parse_In_Linear_Work() {
        // Each `a[` opens TryFindMatchingCloseBracketFollowedByEquals with no
        // matching `]` anywhere in the file. Before the fix, each occurrence
        // rescanned the remaining tokens to EOF -> O(N^2). The index content is
        // a literal (not another unclosed `ident[`) so each statement's index
        // expression terminates on its own instead of chaining into the next
        // statement's unclosed bracket (a separate, pre-existing recursion
        // concern unrelated to this lookahead-bound fix). 3000 statements are
        // about 12000 tokens, past LookaheadMaxScan, so capped scans grow linearly.
        let violations = CompilerEventRecorder.GrowthViolations(
            "issue1607-index",
            (statementCount int32) -> {
                let source = "package p\nfunc F() {\n" + string.Join(
                    "\n",
                    Enumerable.Range(0, statementCount).Select((i int32) -> "a$i[$i")
                ) +
                    "\n}"
                Assert.NotEmpty(SyntaxTree.Parse(source).Diagnostics)
            },
            3000
        )
        Assert.True(violations.Count == 0, "Superlinear unbalanced '[' work:\n" + string.Join("\n", violations))
    }

    @Fact
    func Many_Unclosed_If_Blocks_Parse_In_Linear_Work() {
        // Each nested `if` inside a block expression invokes LooksLikeIfExpression,
        // which used to walk to EOF when the `{` never closes.
        let violations = CompilerEventRecorder.GrowthViolations(
            "issue1607-if",
            (nestCount int32) -> {
                let source = "package p\nlet x = {\n" + string.Join("\n", Enumerable.Repeat("if true {", nestCount)) +
                    "\n}"
                SyntaxTree.Parse(source)
            },
            1500
        )
        Assert.True(violations.Count == 0, "Superlinear unclosed 'if' work:\n" + string.Join("\n", violations))
    }

    @Fact
    func Valid_Index_Assignment_Still_Parses() {
        const source = `package p
func F() {
 a[0] = 1
}`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
    }

    @Fact
    func Valid_Yield_Tuple_Literal_Still_Parses() {
        const source = `package p
class C {
    shared {
        func F() sequence[(int32, int32)] {
            yield (1, 2)
        }
    }
}`
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
    }

    @Fact
    func Valid_If_Expression_Chain_Still_Parses() {
        const source = "package P\nlet x = if true { 1 } else { 2 }"
        let tree = SyntaxTree.Parse(source)
        Assert.Empty(tree.Diagnostics)
    }
}
