// <copyright file="Parser.Expressions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Runtime.CompilerServices

open partial class Parser {
    private func ParseExpression(
        stopAtTopLevelLogical bool = false,
        stopAtTopLevelConditional bool = false,
        colonTerminatedDepth int32 = 0
    ) ExpressionSyntax {
        // Recursion safety: ParseAssignmentExpression (the immediate delegate)
        // carries the issue #1602 recursion-depth guard for the whole
        // expression pipeline.
        let outerBoundary = this.stopAtTopLevelLogical
        let outerConditionalBoundary = this.suppressTopLevelConditionalTail
        let outerColonTerminatedDepth = this.colonTerminatedDepth
        this.stopAtTopLevelLogical = stopAtTopLevelLogical
        this.suppressTopLevelConditionalTail = stopAtTopLevelConditional
        this.colonTerminatedDepth = colonTerminatedDepth
        try {
            return ParseAssignmentExpression()
        } finally {
            this.stopAtTopLevelLogical = outerBoundary
            this.suppressTopLevelConditionalTail = outerConditionalBoundary
            this.colonTerminatedDepth = outerColonTerminatedDepth
        }
    }

    // Issue #1602: depth-guarded wrapper — see MaxRecursionDepth. Covers every
    // expression nesting cycle that funnels through ParseExpression as well as
    // the direct right-hand-side self-recursion of assignment forms.
    private func ParseAssignmentExpression() ExpressionSyntax {
        EnsureNestedParseAllowed()
        recursionDepth++
        try {
            return ParseAssignmentExpressionCore()
        } finally {
            recursionDepth--
        }
    }

    private func ParseAssignmentExpressionCore() ExpressionSyntax {
        if Peek(0).Kind == SyntaxKind.IdentifierToken &&
            Peek(1).Kind == SyntaxKind.OpenSquareBracketToken &&
            TryFindMatchingCloseBracketFollowedByEquals(out var equalsOffset) {
            let identifierToken = NextToken()
            let openBracket = MatchToken(SyntaxKind.OpenSquareBracketToken)
            // Issue #2465: use the same index-context parser as ordinary and
            // compound element access so a leading `^` is a from-end marker,
            // not the one's-complement unary operator.
            let indices = ParseIndexArguments()
            let closeBracket = MatchToken(SyntaxKind.CloseSquareBracketToken)
            let equalsToken = MatchToken(SyntaxKind.EqualsToken)
            let value = ParseAssignmentExpression()
            return IndexAssignmentExpressionSyntax(
                syntaxTree,
                identifierToken,
                openBracket,
                indices,
                closeBracket,
                equalsToken,
                value
            )
        }
        if Peek(0).Kind == SyntaxKind.IdentifierToken &&
            Peek(1).Kind == SyntaxKind.DotToken &&
            Peek(2).Kind == SyntaxKind.IdentifierToken &&
            Peek(3).Kind == SyntaxKind.EqualsToken {
            let identifierToken = NextToken()
            let dotToken = MatchToken(SyntaxKind.DotToken)
            let fieldIdentifier = MatchToken(SyntaxKind.IdentifierToken)
            let equalsToken = MatchToken(SyntaxKind.EqualsToken)
            let value = ParseAssignmentExpression()
            return FieldAssignmentExpressionSyntax(
                syntaxTree,
                identifierToken,
                dotToken,
                fieldIdentifier,
                equalsToken,
                value
            )
        }
        if Peek(0).Kind == SyntaxKind.IdentifierToken && Peek(1).Kind == SyntaxKind.EqualsToken {
            let identifierToken = NextToken()
            let operatorToken = NextToken()
            let right = ParseAssignmentExpression()
            return AssignmentExpressionSyntax(syntaxTree, identifierToken, operatorToken, right)
        }
        if Peek(0).Kind == SyntaxKind.IdentifierToken &&
            SyntaxFacts.TryGetCompoundAssignmentBaseOperator(Peek(1).Kind, out _) {
            let identifierToken = NextToken()
            let opToken = NextToken()
            let rhs = ParseAssignmentExpression()
            let leftName = NameExpressionSyntax(syntaxTree, identifierToken)
            return EventSubscriptionExpressionSyntax(syntaxTree, leftName, opToken, rhs)
        }
        var expression = ParseRangeExpression()
        // Issue #507: indexer assignment whose target is an arbitrary expression
        // (e.g. `obj.Member[k] = v`, `a.b.c[k] = v`, `(GetThing())[i] = v`). The
        // bare-identifier form `id[k] = v` is already handled above as
        // IndexAssignmentExpressionSyntax; this branch handles any other LHS shape
        // whose trailing primary is an index access. Because ParsePostfixChain
        // recursively folds `[...]` into the right-hand side of the most recent
        // `.`, the parsed tree for `obj.Member[k]` is
        // `AccessorExpression(obj, ., IndexExpression(Member, [k]))` — not a
        // top-level IndexExpression. TryLiftTrailingIndexer reshapes such chains
        // into the canonical `IndexExpression(<receiver-chain>, [k])` form before
        // wrapping in MemberIndexAssignmentExpressionSyntax.
        if Current.Kind == SyntaxKind.EqualsToken &&
            AssignmentTargetSyntaxFacts.TryLiftTrailingIndexer(expression, out var indexedLhs) {
            let equalsToken = NextToken()
            let value = ParseAssignmentExpression()
            return MemberIndexAssignmentExpressionSyntax(syntaxTree, indexedLhs, equalsToken, value)
        }
        // Issue #648: chained member-access assignment whose target is an
        // arbitrary expression (e.g. `a.B.C = v`, `GetObj().Field = v`). The
        // bare-identifier form `id.field = v` is handled above as
        // FieldAssignmentExpressionSyntax; this branch handles any deeper chain
        // where the last segment is a plain member name (NameExpressionSyntax).
        if Current.Kind == SyntaxKind.EqualsToken &&
            AssignmentTargetSyntaxFacts.TryLiftTrailingMemberAccess(
                expression,
                out var memberReceiver,
                out var memberDot,
                out var memberField
            ) {
            let equalsToken = NextToken()
            let value = ParseAssignmentExpression()
            return MemberFieldAssignmentExpressionSyntax(
                syntaxTree,
                memberReceiver,
                memberDot,
                memberField,
                equalsToken,
                value
            )
        }
        // Issue #507 follow-up: compound indexer assignment
        // (`d[k] += v`, `obj.Map[k] -= 1`, ...). Mirrors the bare `=` lift above
        // but routes through CompoundIndexAssignmentExpressionSyntax so the
        // binder can evaluate the receiver chain exactly once via a synthesized
        // temp local before desugaring to `tmp[k] = tmp[k] op v`. The
        // bare-identifier form `id[k] op= v` also lands here (TryLift returns
        // the IndexExpression directly when the expression already IS one).
        if SyntaxFacts.TryGetCompoundAssignmentBaseOperator(Current.Kind, out _) &&
            AssignmentTargetSyntaxFacts.TryLiftTrailingIndexer(expression, out var compoundIndexedLhs) {
            let compoundOpToken = NextToken()
            let compoundRhs = ParseAssignmentExpression()
            return CompoundIndexAssignmentExpressionSyntax(syntaxTree, compoundIndexedLhs, compoundOpToken, compoundRhs)
        }
        // ADR-0062: general two-arm conditional (ternary) expression
        // `cond ? a : b`. Right-associative; lower precedence than
        // logical-or and higher than assignment. When the `?` tail
        // matches the legacy ADR-0061 inner-modifier form
        // (`cond ? ref a : ref b`), produce a ConditionalRefArgumentExpression
        // for backward compatibility; otherwise produce the general
        // ConditionalExpressionSyntax.
        if !suppressTopLevelConditionalTail && Current.Kind == SyntaxKind.QuestionToken {
            expression = ParseConditionalTail(expression)
        }
        // ADR-0060 §13: indirect assignment `*p = expr`. Detected when the
        // parsed primary is a unary `*` dereference followed by `=`. The
        // binder produces a `BoundIndirectAssignmentExpression` which the
        // emitter lowers to `<load-address> <value> stind.*`.
        if expression is UnaryExpressionSyntax unaryDeref &&
            unaryDeref.OperatorToken.Kind == SyntaxKind.StarToken &&
            Current.Kind == SyntaxKind.EqualsToken {
            let equalsToken = NextToken()
            let value = ParseAssignmentExpression()
            return IndirectAssignmentExpressionSyntax(syntaxTree, unaryDeref, equalsToken, value)
        }
        // Issue #1925: compound indirect assignment `*p op= expr` (e.g.
        // `*(p + i) += 1`), for ANY compound operator (`+=`, `-=`, `*=`, ...).
        // Mirrors the plain `=` case above; the binder single-evaluates the
        // pointer expression via a synthesized temp local (see
        // CompoundIndexAssignmentExpressionSyntax for the analogous indexer
        // pattern) before desugaring to `*tmp = *tmp op value`.
        if expression is UnaryExpressionSyntax unaryDerefCompound &&
            unaryDerefCompound.OperatorToken.Kind == SyntaxKind.StarToken &&
            SyntaxFacts.TryGetCompoundAssignmentBaseOperator(Current.Kind, out _) {
            let compoundOpToken = NextToken()
            let value = ParseAssignmentExpression()
            return IndirectCompoundAssignmentExpressionSyntax(syntaxTree, unaryDerefCompound, compoundOpToken, value)
        }
        // Issue #4350: a writable ref-returning call is storage. Parse direct
        // assignment/compound assignment through the same indirect nodes as
        // `*p = value` / `*p op= value`; the binder verifies that the call
        // actually returns a writable reference and captures its address once.
        if AssignmentTargetSyntaxFacts.IsCallResult(expression) && Current.Kind == SyntaxKind.EqualsToken {
            let equalsToken = NextToken()
            let value = ParseAssignmentExpression()
            return IndirectAssignmentExpressionSyntax(syntaxTree, expression, equalsToken, value)
        }
        if AssignmentTargetSyntaxFacts.IsCallResult(expression) &&
            SyntaxFacts.TryGetCompoundAssignmentBaseOperator(Current.Kind, out _) {
            let compoundOpToken = NextToken()
            let value = ParseAssignmentExpression()
            return IndirectCompoundAssignmentExpressionSyntax(syntaxTree, expression, compoundOpToken, value)
        }
        // Stream B′: `receiver.Event += handler` / `receiver.Event -= handler`
        // is captured as an EventSubscriptionExpressionSyntax once the LHS has
        // been parsed as a member-access chain. The binder later validates that
        // the LHS resolves to a CLR EventInfo.
        //
        // Issue #2154: any OTHER compound operator (`*=`, `/=`, `%=`, `^=`,
        // `&=`, `|=`, ...) on the same member-access LHS can never denote an
        // event (events only support `+=`/`-=`), but it MAY denote a compound
        // assignment through a user-defined `operator` overload (e.g.
        // `obj.Field *= 2` where Field's type declares `operator *`). Route it
        // through the same EventSubscriptionExpressionSyntax node — the binder
        // dispatches on the actual operator token kind, skipping event lookup
        // entirely for non-`+=`/`-=` operators and going straight to compound
        // assignment.
        if expression is AccessorExpressionSyntax accessor &&
            !AssignmentTargetSyntaxFacts.IsCallResult(expression) &&
            SyntaxFacts.TryGetCompoundAssignmentBaseOperator(Current.Kind, out _) {
            let opToken = NextToken()
            let rhs = ParseAssignmentExpression()
            return EventSubscriptionExpressionSyntax(syntaxTree, accessor, opToken, rhs)
        }
        // Issue #1104: base-selector property assignment
        // `base[BaseClass].Prop = value`. The LHS parses to a parenthesis-less
        // property-form BaseInterfaceCallExpressionSyntax; attach the `= value`
        // tail so the binder routes it through the base-class property WRITE
        // path. Mirrors the indirect-assignment detection above.
        if expression is BaseInterfaceCallExpressionSyntax basePropForm &&
            basePropForm.IsPropertyAccess &&
            !basePropForm.IsPropertyWrite &&
            Current.Kind == SyntaxKind.EqualsToken {
            let equalsToken = NextToken()
            let value = ParseAssignmentExpression()
            return BaseInterfaceCallExpressionSyntax(
                syntaxTree,
                basePropForm.BaseKeyword,
                basePropForm.OpenBracketToken,
                basePropForm.InterfaceTypeClause,
                basePropForm.CloseBracketToken,
                basePropForm.DotToken,
                basePropForm.MethodIdentifier,
                equalsToken,
                value
            )
        }
        // ADR-0072 / issue #4967: `target ??= value` is an assignment
        // expression like every other assignment operator, so it is parsed
        // here rather than only after a whole statement-level expression. The
        // target is everything parsed so far (the same extent the statement
        // form used); the value recurses through ParseAssignmentExpression, so
        // `a ??= b ??= c` is right-associative (`a ??= (b ??= c)`) and
        // `a ??= b ?? c` reads as `a ??= (b ?? c)`, as in C#.
        if Current.Kind == SyntaxKind.QuestionQuestionEqualsToken {
            let coalesceOpToken = NextToken()
            let coalesceValue = ParseAssignmentExpression()
            return NullCoalescingAssignmentExpressionSyntax(syntaxTree, expression, coalesceOpToken, coalesceValue)
        }
        return expression
    }

    // Issue #1038: parse a standalone range expression `lo..hi` (and the open
    // forms `..hi`, `lo..`, `..`) producing a `System.Range` value. The `..`
    // operator binds looser than every binary operator, so `1+2..3+4` parses as
    // `(1+2)..(3+4)`: each bound is a full null-coalescing expression. A from-end
    // `^n` marker is recognised only in the *upper* bound (immediately after
    // `..`), where it is unambiguous with one's-complement; a leading `^` at the
    // very start keeps its one's-complement meaning and the binder rejects such a
    // standalone lower bound with GS0410 (use `arr[^a..]` or parenthesise).
    //
    // While parsing an index bound the range layer is suppressed (see
    // <see cref="suppressRangeOperator"/>) so `a[lo..hi]` / `a[^2..]` stay owned
    // by <see cref="ParseIndexArgument"/>.
    private func ParseRangeExpression() ExpressionSyntax {
        if suppressRangeOperator > 0 {
            return ParseNullCoalescingExpression()
        }
        var lower ExpressionSyntax? = nil
        if Current.Kind != SyntaxKind.DotDotToken {
            lower = ParseNullCoalescingExpression()
        }
        if Current.Kind != SyntaxKind.DotDotToken {
            // No `..` follows — an ordinary expression (`lower` is non-null here
            // because the open-lower `..` form is handled by the branch above).
            return lower!!
        }
        let dotDotToken = NextToken()
        var upper ExpressionSyntax? = nil
        if RangeUpperBoundFollows(dotDotToken) {
            upper = ParseRangeUpperBound()
        }
        return RangeExpressionSyntax(syntaxTree, lower, dotDotToken, upper)
    }

    // Issue #1038: decide whether an upper bound follows a standalone `lo..`. The
    // open-ended form `lo..` ends at a closing delimiter, a separator, or a
    // newline (G# treats a line break after `..` as terminating the open range,
    // so `let r = 1..\nfoo()` is `1..` followed by a fresh statement rather than
    // `1..foo()`).
    private func RangeUpperBoundFollows(dotDotToken SyntaxToken) bool {
        if IsCurrentOnNewLineAfter(dotDotToken) {
            return false
        }
        switch Current.Kind {
            case SyntaxKind.CloseParenthesisToken,
            SyntaxKind.CloseBraceToken,
            SyntaxKind.CloseSquareBracketToken,
            SyntaxKind.CommaToken,
            SyntaxKind.SemicolonToken,
            SyntaxKind.ColonToken,
            SyntaxKind.EqualsToken,
            SyntaxKind.EndOfFileToken,
            SyntaxKind.DotDotToken {
                return false
            }
            default {
                return true
            }
        }
    }

    // Issue #1038: parse the upper bound of a standalone range. A leading `^`
    // here (immediately after `..`) is the from-end marker (`lo..^hi`, `..^3`),
    // reusing the #1022 `FromEndIndexExpressionSyntax`; otherwise the bound is an
    // ordinary null-coalescing expression.
    private func ParseRangeUpperBound() ExpressionSyntax {
        if Current.Kind == SyntaxKind.HatToken {
            let hatToken = NextToken()
            let operand = ParseNullCoalescingExpression()
            return FromEndIndexExpressionSyntax(syntaxTree, hatToken, operand)
        }
        return ParseNullCoalescingExpression()
    }

    // Issue #941: `a ?? b` binary null-coalescing operator. Parsed as its own
    // layer between the binary-operator loop and the assignment/ternary tail so
    // that it (a) binds at a precedence strictly below `||` (the lowest binary
    // operator), and (b) is right-associative, so `a ?? b ?? c` parses as
    // `a ?? (b ?? c)` — matching C#'s `??`. The produced node is an ordinary
    // BinaryExpressionSyntax with a QuestionQuestionToken operator, so the
    // binder/emitter reuse the existing NullCoalesce machinery.
    private func ParseNullCoalescingExpression() ExpressionSyntax {
        // Issue #1602: depth-guarded — the right-associative `??` tail below
        // self-recurses once per operator, so the guard must tick here (not
        // only in ParseAssignmentExpression) for `a ?? a ?? …` chains to be
        // bounded.
        EnsureNestedParseAllowed()
        recursionDepth++
        try {
            return ParseNullCoalescingExpressionCore()
        } finally {
            recursionDepth--
        }
    }

    private func ParseNullCoalescingExpressionCore() ExpressionSyntax {
        let left = ParseBinaryExpression()
        if Current.Kind == SyntaxKind.QuestionQuestionToken {
            let operatorToken = NextToken()
            let right = ParseNullCoalescingExpression()
            return BinaryExpressionSyntax(syntaxTree, left, operatorToken, right)
        }
        return left
    }

    // Issue #1602: depth-guarded wrapper — prefix unary operators (`-`, `!`,
    // `*`, `&`, `++`, `await`, …) recurse directly into ParseBinaryExpression
    // without passing through ParseAssignmentExpression, so deep unary chains
    // need their own tick.
    private func ParseBinaryExpression(parentPrecedence int32 = 0) ExpressionSyntax {
        EnsureNestedParseAllowed()
        recursionDepth++
        try {
            return ParseBinaryExpressionCore(parentPrecedence)
        } finally {
            recursionDepth--
        }
    }

    private func ParseBinaryExpressionCore(parentPrecedence int32) ExpressionSyntax {
        var left ExpressionSyntax
        let unaryOperatorPrecedence = Current.Kind.GetUnaryOperatorPrecedence()
        if Current.Kind == SyntaxKind.PlusPlusToken || Current.Kind == SyntaxKind.MinusMinusToken {
            // ADR-0126 / issue #1027: prefix increment/decrement `++x` / `--x`.
            // Binds at the unary precedence tier so `++a.b[c]` targets the whole
            // lvalue and `++a + b` parses as `(++a) + b`.
            let prefixOp = NextToken()
            let prefixOperand = ParseBinaryExpression(6)
            left = BuildIncrementDecrementExpression(prefixOperand, prefixOp, isPrefix: true)
        } else if Current.Kind == SyntaxKind.HatToken && parentPrecedence <= 6 {
            // ADR-0187: prefix `^x` is the first-class `System.Index` from-end
            // expression in every expression context, at C#'s unary precedence
            // (`^a.b` is `^(a.b)`; `^a + 1` is `(^a) + 1`). One's-complement is
            // spelled `~x`, and binary `^` remains XOR.
            let hatToken = NextToken()
            let operand = ParseBinaryExpression(6)
            left = FromEndIndexExpressionSyntax(syntaxTree, hatToken, operand)
        } else if unaryOperatorPrecedence != 0 && unaryOperatorPrecedence >= parentPrecedence {
            let operatorToken = NextToken()
            let magnitude = if operatorToken.Kind == SyntaxKind.MinusToken && Current.RequiresInt64Negation {
                Current
            } else {
                default(SyntaxToken?)
            }
            let savedMagnitude = allowedInt64Magnitude
            allowedInt64Magnitude = magnitude
            var operand ExpressionSyntax
            try {
                operand = ParseBinaryExpression(unaryOperatorPrecedence)
            } finally {
                allowedInt64Magnitude = savedMagnitude
            }
            if magnitude != nil &&
                !(operand is LiteralExpressionSyntax{LiteralToken: var operandToken} && operandToken == magnitude) {
                Diagnostics.ReportInvalidNumber(
                    magnitude.Location,
                    magnitude.Text,
                    GSharp.Core.CodeAnalysis.Symbols.TypeSymbol.Int64
                )
            }
            // ADR-0061: support `&<cond> ? <lvalue> : <lvalue>` as a bare
            // address-of of a conditional lvalue. Without this special case,
            // a stray `?` after `&x` would otherwise be unparseable (there is
            // no general ternary in G#).
            if operatorToken.Kind == SyntaxKind.AmpersandToken && Current.Kind == SyntaxKind.QuestionToken {
                operand = MaybeParseConditionalRefArgumentTail(operand, operatorToken)
            }
            left = UnaryExpressionSyntax(syntaxTree, operatorToken, operand)
        } else if Current.Kind == SyntaxKind.AwaitKeyword {
            // Phase 5.1 / ADR-0023: `await e` is a prefix expression. Bind at
            // the same precedence as the established unary slot so it composes
            // identically with member access and call: `await f()` parses as
            // `await (f())` and `(await x).Member` requires parens.
            let awaitKeyword = NextToken()
            let operand = ParseBinaryExpression(6)
            left = AwaitExpressionSyntax(syntaxTree, awaitKeyword, operand)
        } else {
            left = ParsePrimaryExpression()
        }
        // Phase 3.C.3 / ADR-0001 + Issue #518: postfix null-assertion `!!`.
        // `!!` is a true postfix operator that composes with the other primary
        // continuations (`.`, `?.`, `[`). After consuming `!!` we re-enter the
        // postfix chain so subsequent member access / null-conditional access /
        // indexing all hang off the `!!`-wrapped expression — i.e.
        // `dir.Parent!!.Name` parses as `((dir.Parent)!!).Name` (the binder
        // sees an AccessorExpression whose LeftPart is the `!!` UnaryExpression
        // and falls through to the generic `BindExpression(leftPart)` path).
        // Mixing `!!` with `+`, `==`, ternary etc. just falls out of the
        // outer binary loop because `!!` itself has no precedence — it binds
        // tighter than every binary operator, same as before this fix.
        while Current.Kind == SyntaxKind.BangBangToken {
            let bangBangToken = NextToken()
            left = UnaryExpressionSyntax(syntaxTree, bangBangToken, left)
            left = ParsePostfixChain(left)
        }
        // ADR-0126 / issue #1027: postfix increment/decrement `x++` / `x--`.
        // A bare `identifier ++` in statement position is intercepted earlier by
        // ParseIncrementDecrementStatement, so this expression form fires for
        // value positions (`var j = i--`, `while i-- > 0`) and complex targets
        // (`a[i]++`, `obj.f--`). Only a single trailing operator is accepted
        // (C# likewise rejects `i++++`).
        if (Current.Kind == SyntaxKind.PlusPlusToken || Current.Kind == SyntaxKind.MinusMinusToken) &&
            !IsCurrentOnNewLineAfter(left) {
            let postfixOp = NextToken()
            left = BuildIncrementDecrementExpression(left, postfixOp, isPrefix: false)
            left = ParsePostfixChain(left)
        }
        while true {
            // Nested expression entries reset this boundary; continuations
            // such as assignment values and ?? tails retain it.
            if stopAtTopLevelLogical &&
                (Current.Kind == SyntaxKind.AmpersandAmpersandToken || Current.Kind == SyntaxKind.PipePipeToken) {
                break
            }
            // ADR-0122 / issue #1014: a `*` that begins a new source line is a
            // pointer-dereference statement (`*p = v` / `*p`), not a
            // continuation of the previous expression as multiplication. G#
            // is otherwise newline-insensitive, but a leading-`*` continuation
            // is never written (binary operators are placed at line end), so
            // stopping the binary loop here is safe and lets deref-write
            // statements parse after any preceding expression statement.
            if Current.Kind == SyntaxKind.StarToken && IsCurrentOnNewLineAfter(left) {
                break
            }
            let precedence = Current.Kind.GetBinaryOperatorPrecedence()
            if precedence == 0 || precedence <= parentPrecedence {
                // Issue #575: expression-level `is`/`as` operators bind at the
                // relational tier (precedence 3, same as <, <=, >, >=). They have
                // a Type RHS instead of an Expression RHS, so they're parsed
                // separately from the standard binary-operator path.
                if parentPrecedence < 3 &&
                    (Current.Kind == SyntaxKind.IsKeyword || Current.Kind == SyntaxKind.AsKeyword) {
                    let keyword = NextToken()
                    if keyword.Kind == SyntaxKind.IsKeyword {
                        let context = if suppressStructLiteral > 0 {
                            PatternParseContext.IsExpressionBodyHeader
                        } else {
                            PatternParseContext.IsExpression
                        }
                        let pattern = ParsePattern(context)
                        left = IsExpressionSyntax(syntaxTree, left, keyword, pattern)
                    } else {
                        let typeClause = ParseTypeClause()
                        left = AsExpressionSyntax(syntaxTree, left, keyword, typeClause)
                    }
                    continue
                }
                // ADR-0069 / issue #700: `!is` is recognised as the two-token
                // sequence `!` immediately followed by `is`. It lowers to
                // `!(left is T)` — the same bound tree the binder would produce
                // for the parenthesised form — so every downstream pass
                // (classification, narrowing, emit) handles it identically.
                if parentPrecedence < 3 &&
                    Current.Kind == SyntaxKind.BangToken &&
                    Peek(1).Kind == SyntaxKind.IsKeyword {
                    let bangToken = NextToken()
                    let isKeyword = NextToken()
                    let context = if suppressStructLiteral > 0 {
                        PatternParseContext.IsExpressionBodyHeader
                    } else {
                        PatternParseContext.IsExpression
                    }
                    let pattern = ParsePattern(context)
                    let inner = IsExpressionSyntax(syntaxTree, left, isKeyword, pattern)
                    left = UnaryExpressionSyntax(syntaxTree, bangToken, inner)
                    continue
                }
                break
            }
            let operatorToken = NextToken()
            let right = ParseBinaryExpression(precedence)
            left = BinaryExpressionSyntax(syntaxTree, left, operatorToken, right)
        }
        if parentPrecedence == 0 {
            while Current.Kind == SyntaxKind.IdentifierToken &&
                Current.Text == "with" &&
                Peek(1).Kind == SyntaxKind.OpenBraceToken {
                let withToken = MatchToken(SyntaxKind.IdentifierToken)
                let openBrace = MatchToken(SyntaxKind.OpenBraceToken)
                let initializers = ParseFieldEqualsInitializers()
                let closeBrace = MatchToken(SyntaxKind.CloseBraceToken)
                left = WithExpressionSyntax(left, withToken, openBrace, initializers, closeBrace)
            }
        }
        return left
    }

    private func ParsePrimaryExpression() ExpressionSyntax {
        switch Current.Kind {
            case SyntaxKind.UnderscoreKeyword when !(
                Peek(1).Kind == SyntaxKind.RightArrowToken && this.unsafeDepth == 0
            ) {
                let token = NextToken()
                if !parsingMultiAssignmentTarget {
                    Diagnostics.ReportUnexpectedToken(token.Location, token.Kind, SyntaxKind.IdentifierToken)
                    return NameExpressionSyntax(
                        syntaxTree,
                        SyntaxToken.Missing(syntaxTree, SyntaxKind.IdentifierToken, token.Position)
                    )
                }
                return NameExpressionSyntax(syntaxTree, token)
            }
            case SyntaxKind.AtToken {
                let atToken = NextToken()
                let identifier = MatchToken(SyntaxKind.IdentifierToken)
                if identifier.Text != "defined" {
                    Diagnostics.ReportUnexpectedToken(identifier.Location, identifier.Kind, SyntaxKind.IdentifierToken)
                }
                let openToken = MatchToken(SyntaxKind.OpenParenthesisToken)
                let arguments = ParseArguments()
                let close = MatchToken(SyntaxKind.CloseParenthesisToken)
                return ParsePostfixChain(
                    DefinedExpressionSyntax(syntaxTree, atToken, identifier, openToken, arguments, close)
                )
            }
            case SyntaxKind.OpenBraceToken {
                // Issue #3355: a block with a trailing expression is a
                // general primary expression. Statement-body parsers consume
                // their opening brace before entering the expression
                // pipeline, so this case is reached only from value position.
                return ParsePostfixChain(ParseBlockExpression())
            }
            case SyntaxKind.OpenParenthesisToken {
                // ADR-0074 / issue #714: `(p1 T1, p2 T2) -> body` is a lambda
                // expression. Disambiguated by bounded look-ahead — see
                // LooksLikeLambdaStart — so a parenthesised expression or
                // tuple literal that is not followed by `->` continues to
                // parse via the existing path.
                if LooksLikeLambdaStart() {
                    return ParseLambdaExpression()
                }
                return ParsePostfixChain(ParseParenthesizedExpression())
            }
            case SyntaxKind.FalseKeyword, SyntaxKind.TrueKeyword {
                return ParsePostfixChain(ParseBooleanLiteral())
            }
            case SyntaxKind.NilKeyword {
                return ParsePostfixChain(ParseNilLiteral())
            }
            case SyntaxKind.NumberToken {
                return ParseNumberLiteral()
            }
            case SyntaxKind.CharacterToken {
                return ParsePostfixChain(ParseCharacterLiteral())
            }
            case SyntaxKind.StringToken {
                return ParsePostfixChain(ParseStringLiteral())
            }
            case SyntaxKind.ByteStringToken, SyntaxKind.Utf8StringToken {
                return ParsePostfixChain(LiteralExpressionSyntax(syntaxTree, NextToken()))
            }
            case SyntaxKind.InterpolatedStringToken {
                return ParsePostfixChain(ParseInterpolatedStringLiteral())
            }
            case SyntaxKind.OpenSquareBracketToken when LooksLikeCompositeTypeConversionCall() {
                return ParsePostfixChain(ParseCompositeTypeConversionCall())
            }
            case SyntaxKind.OpenSquareBracketToken {
                return ParsePostfixChain(ParseArrayCreationExpression())
            }
            case SyntaxKind.MapKeyword {
                return ParsePostfixChain(ParseMapCreationExpression())
            }
            case SyntaxKind.ChanKeyword {
                // ADR-0174 D12: `chan[T]()` / `chan[T](n)` — the type clause
                // applied to arguments constructs the channel.
                return ParsePostfixChain(ParseChannelCreationExpression())
            }
            case SyntaxKind.FuncKeyword {
                return ParsePostfixChain(ParseFunctionLiteralExpression())
            }
            case SyntaxKind.AsyncKeyword when Peek(1).Kind == SyntaxKind.FuncKeyword {
                return ParsePostfixChain(ParseFunctionLiteralExpression())
            }
            case SyntaxKind.AsyncKeyword when LooksLikeLambdaStart(startOffset: 1) {
                // ADR-0076 / issue #716: `async (...) -> body` is an async
                // arrow lambda. The parser commits when the post-`async`
                // tokens match a lambda shape.
                return ParseLambdaExpression()
            }
            case SyntaxKind.IdentifierToken, SyntaxKind.UnderscoreKeyword
            when Peek(1).Kind == SyntaxKind.RightArrowToken && this.unsafeDepth == 0 {
                // Issue #932: a single-identifier arrow lambda `x -> body` is
                // accepted as shorthand for the parenthesised single-parameter
                // form `(x) -> body`. Disambiguation is unconditional here: in
                // an expression position `IDENT ->` cannot begin any other
                // construct (function-type clauses `(T) -> R` and the
                // deprecated switch-arm `case v -> r` are parsed in their own
                // type/pattern contexts, never via primary-expression
                // dispatch), so committing to a lambda is always correct.
                //
                // ADR-0122 §4 / issue #1034: EXCEPT inside an unsafe context,
                // where `p->member` is pointer member access `(*p).member`. The
                // `unsafeDepth == 0` guard routes `IDENT ->` to the lambda only
                // outside unsafe code; inside unsafe it falls through to the
                // name/postfix path which desugars `->` to a dereference member
                // access. A single-identifier lambda is still expressible inside
                // unsafe code via the parenthesised form `(x) -> body`.
                return ParseSingleIdentifierLambdaExpression()
            }
            case SyntaxKind.IdentifierToken when IsAnonymousClassLiteralStart() {
                // Issue #2243 (ADR-0146): an anonymous-object literal
                // expression in one of the redesigned shapes:
                //   object { let Name = value ... }
                //   object : IFace { func f() { ... } }
                //   object : Base(args) { override func f() ... }
                //   data object { let Name = value ... }
                // `object` (and the leading `data`) are contextual identifiers
                // (used elsewhere as the universal reference-type name and the
                // `data class`/`data struct` modifier), recognized as this
                // literal's lead-in only in these precise shapes — every other
                // position continues to lex and parse exactly as before.
                return ParsePostfixChain(ParseAnonymousClassExpression())
            }
            case SyntaxKind.SwitchKeyword {
                return ParsePostfixChain(ParseSwitchExpression())
            }
            case SyntaxKind.IfKeyword {
                // ADR-0151: `if let …` in an expression position is the
                // value-producing binding form; every other `if` is the
                // ADR-0064 if-expression. A statement-leading `if let` is
                // intercepted earlier by ParseStatement, so reaching here
                // always means a value position.
                return ParsePostfixChain(
                    if IsIfLetStart() {
                        cast[ExpressionSyntax](ParseIfLetExpression())
                    } else {
                        cast[ExpressionSyntax](ParseIfExpression())
                    }
                )
            }
            case SyntaxKind.ThrowKeyword {
                // Issue #1018: throw-expression in value position
                // (`x ?? throw e`, `cond ? a : throw e`, `return throw e`,
                // arrow bodies, arguments). A `throw` at statement start is
                // intercepted earlier by ParseStatement → ParseThrowStatement,
                // so reaching here always means an expression context.
                return ParseThrowExpression()
            }
            case SyntaxKind.IdentifierToken when Current.Text == "stackalloc" &&
                Peek(1).Kind == SyntaxKind.OpenSquareBracketToken {
                // ADR-0124 / issues #1024, #1057: `stackalloc [n]T` is a
                // stack-allocation expression in G#-style array grammar (the
                // bracketed count first, then the element type). `stackalloc`
                // is a contextual keyword recognised only in the precise
                // `stackalloc [` shape, so any existing identifier named
                // `stackalloc` in any other position continues to lex as a
                // plain identifier.
                return ParsePostfixChain(ParseStackAllocExpression())
            }
            case SyntaxKind.IdentifierToken when Current.Text == "base" &&
                Peek(1).Kind == SyntaxKind.OpenSquareBracketToken {
                // ADR-0091 / issue #757: explicit-base interface call
                // `base[IFoo].M(args)`. `base` is recognized as a contextual
                // keyword only when followed by `[`; every other position
                // continues to lex it as a plain identifier (so existing
                // shapes like `init(x) : base(x)` and `var base = 5` are
                // unaffected).
                return ParsePostfixChain(ParseBaseInterfaceCallExpression())
            }
            case SyntaxKind.DefaultKeyword {
                // ADR-0100 / issue #795: `default(T)` and bare `default`
                // expressions. The arm-leading `default` of a switch/select
                // case is matched earlier in ParseSwitchCase /
                // ParseSelectCase / ParseSwitchExpressionArm before reaching
                // primary-expression dispatch, so by the time we land here
                // the keyword is in a value position.
                return ParsePostfixChain(ParseDefaultExpression())
            }
            case SyntaxKind.IdentifierToken {
                return ParseNameOrCallExpression()
            }
            default {
                return ParseNameOrCallExpression()
            }
        }
    }

    // ADR-0054: chains postfix member access (`.` / `?.`) and indexing
    // (`[]` / `?[]`) onto an already-parsed primary expression. Used by both
    // the name/call path and the other primary-expression cases so accessors
    // work uniformly on parenthesized expressions, literals, and other primaries.
    // ADR-0073 / issue #710: the `?[` token is the prefix of a null-conditional
    // index access and is treated symmetrically to `[`, with the resulting
    // IndexExpressionSyntax carrying IsNullConditional = true. Issue #3356:
    // `?(` after any completed postfix receiver is the invocation counterpart,
    // represented by an indirect CallExpressionSyntax carrying the `?` token.
    // Issue #1602: depth-guarded wrapper — the postfix loop itself is
    // iterative, but an index argument re-enters the full expression grammar
    // (`a[a[a[…`), so the chain participates in the recursion cycle and ticks
    // the guard while an index (or accessor) argument parse is in flight.
    private func ParsePostfixChain(
        current ExpressionSyntax,
        stopBeforeIndirectInvocation bool = false
    ) ExpressionSyntax {
        EnsureNestedParseAllowed()
        recursionDepth++
        try {
            return ParsePostfixChainCore(current, stopBeforeIndirectInvocation)
        } finally {
            recursionDepth--
        }
    }

    private func ParsePostfixChainCore(current ExpressionSyntax, stopBeforeIndirectInvocation bool) ExpressionSyntax {
        var current = current
        if Current.Kind is SyntaxKind.Utf8StringToken or
            SyntaxKind.StringToken or
            SyntaxKind.ByteStringToken or
            SyntaxKind.InterpolatedStringToken {
            let utf8Representation = SyntaxFacts.IsUtf8LiteralRepresentation(current)
            if (utf8Representation || Current.Kind == SyntaxKind.Utf8StringToken) &&
                (utf8Representation || current is LiteralExpressionSyntax) &&
                current.Location.EndLine == Current.Location.StartLine {
                Diagnostics.ReportInvalidUtf8StringLiteral(
                    Current.Location,
                    "Adjacent literals are not concatenated; separate the expressions."
                )
            }
        }
        while true {
            if IsTupleElementSelectorToken(Current, includesDot: true) {
                // Issue #2924: the lexer keeps `.5` as a leading-dot float
                // token. In postfix position the same token spells a zero-based
                // tuple selector, so split it into the existing accessor shape.
                let selectorToken = NextToken()
                let dotToken = SyntaxToken(syntaxTree, SyntaxKind.DotToken, selectorToken.Position, ".", nil)
                let identifierToken = SyntaxToken(
                    syntaxTree,
                    SyntaxKind.IdentifierToken,
                    selectorToken.Position + 1,
                    selectorToken.Text.Substring(1),
                    nil
                )
                current = AccessorExpressionSyntax(
                    syntaxTree,
                    current,
                    dotToken,
                    NameExpressionSyntax(syntaxTree, identifierToken)
                )
            } else if Current.Kind == SyntaxKind.DotToken || Current.Kind == SyntaxKind.QuestionDotToken {
                let dotToken = NextToken()
                // Issue #2534: give the canonical `base.M(...)` form its own
                // syntax shape instead of relying on a binder-only rewrite of
                // an ordinary name/member-access pair. Parse only the immediate
                // call here so a following postfix chain binds to the call
                // result (`base.M().N`) rather than hiding M inside the right
                // side of a generic accessor. `base.Prop` remains an accessor,
                // and a real value named `base` is recovered by the binder.
                if dotToken.Kind == SyntaxKind.DotToken &&
                    current is NameExpressionSyntax{IdentifierToken: {Text: "base"}} baseName &&
                    Current.Kind == SyntaxKind.IdentifierToken &&
                    (
                        Peek(1).Kind == SyntaxKind.OpenParenthesisToken ||
                            (Peek(1).Kind == SyntaxKind.OpenSquareBracketToken && LooksLikeGenericCallSite(1))
                    ) {
                    let baseCall = cast[CallExpressionSyntax](
                        (
                            if Peek(1).Kind == SyntaxKind.OpenParenthesisToken {
                                cast[ExpressionSyntax](ParseCallExpression())
                            } else {
                                ParseGenericCallExpression()
                            }
                        )
                    )
                    current = BaseClassCallExpressionSyntax(syntaxTree, baseName.IdentifierToken, dotToken, baseCall)
                } else if dotToken.Kind == SyntaxKind.DotToken &&
                    current is NameExpressionSyntax &&
                    current.IdentifierToken.Text == "base" &&
                    Current.Kind == SyntaxKind.IdentifierToken {
                    // Issue #4331: `base.f` takes only the member name, so a
                    // following postfix chain applies to the base member
                    // (`base.f.ToString()`, `base.arr[0]`, `base.obj.Field = v`).
                    // A generic member continuation would take `f.ToString()`
                    // as the right side, leaving `base` to bind alone as a
                    // type name (GS0157). A real value named `base` binds the
                    // same left-associated chain as an ordinary receiver.
                    let memberName = NameExpressionSyntax(syntaxTree, NextToken())
                    current = AccessorExpressionSyntax(syntaxTree, current, dotToken, memberName)
                } else {
                    let rightSide = if dotToken.Kind == SyntaxKind.QuestionDotToken {
                        ParseNullConditionalContinuation()
                    } else {
                        ParseMemberContinuation()
                    }
                    current = AccessorExpressionSyntax(syntaxTree, current, dotToken, rightSide)
                }
            } else if Current.Kind == SyntaxKind.RightArrowToken {
                // ADR-0122 §4 / issue #1034: the pointer member-access arrow
                // `p->m` is sugar for `(*p).m`. Desugar at parse time into a
                // dereference (`*p`) accessed by a member name, so the binder and
                // emitter reuse the existing `(*p).field` / `(*p).method(...)`
                // bound shape without any new bound-node kinds.
                let arrowToken = NextToken()
                let rightSide = ParseNameOrCallExpression(stopBeforeIndirectInvocation: true, isMemberName: true)
                let starToken = SyntaxToken(syntaxTree, SyntaxKind.StarToken, arrowToken.Position, "*", nil)
                let deref = UnaryExpressionSyntax(syntaxTree, starToken, current)
                current = AccessorExpressionSyntax(syntaxTree, deref, arrowToken, rightSide)
            } else if Current.Kind == SyntaxKind.OpenSquareBracketToken ||
                Current.Kind == SyntaxKind.QuestionOpenBracketToken {
                let openBracket = NextToken()
                // Issue #522: an indexer is a fresh inner expression context.
                let savedSuppress = suppressTrailingObjectInitializer
                suppressTrailingObjectInitializer = 0
                let savedStructLiteral = suppressStructLiteral
                suppressStructLiteral = 0
                var indices SeparatedSyntaxList[ExpressionSyntax]
                try {
                    indices = ParseIndexArguments()
                } finally {
                    suppressTrailingObjectInitializer = savedSuppress
                    suppressStructLiteral = savedStructLiteral
                }
                let closeBracket = MatchToken(SyntaxKind.CloseSquareBracketToken)
                current = IndexExpressionSyntax(syntaxTree, current, openBracket, indices, closeBracket)
            } else if (
                Current.Kind == SyntaxKind.OpenParenthesisToken ||
                    (
                        Current.Kind == SyntaxKind.QuestionToken &&
                            Peek(1).Kind == SyntaxKind.OpenParenthesisToken &&
                            Current.Position == current.Span.End &&
                            Peek(1).Position == Current.Span.End
                    )
            ) &&
                !IsCurrentOnNewLineAfter(current) {
                if stopBeforeIndirectInvocation {
                    break
                }
                // Issue #2185: a same-line `(args)` following an arbitrary postfix
                // expression is an indirect invocation of that function-typed value.
                // Issue #3356: an adjacent `?(` uses the same machinery but carries
                // the question token so binding short-circuits on a nil receiver.
                var questionToken SyntaxToken? = nil
                if Current.Kind == SyntaxKind.QuestionToken {
                    questionToken = NextToken()
                }
                let openParen = MatchToken(SyntaxKind.OpenParenthesisToken)
                let savedInvokeSuppress = suppressTrailingObjectInitializer
                suppressTrailingObjectInitializer = 0
                let savedInvokeStructLiteral = suppressStructLiteral
                suppressStructLiteral = 0
                let savedInvokeRange = suppressRangeOperator
                suppressRangeOperator = 0
                var arguments SeparatedSyntaxList[ExpressionSyntax]
                try {
                    arguments = ParseArguments()
                } finally {
                    suppressTrailingObjectInitializer = savedInvokeSuppress
                    suppressStructLiteral = savedInvokeStructLiteral
                    suppressRangeOperator = savedInvokeRange
                }
                let closeParen = MatchToken(SyntaxKind.CloseParenthesisToken)
                arguments = MaybeAppendTrailingLambda(arguments)
                current = CallExpressionSyntax(syntaxTree, current, questionToken, openParen, arguments, closeParen)
            } else {
                break
            }
        }
        return current
    }

    private func ParseNullConditionalContinuation() ExpressionSyntax {
        var continuation = ParseMemberContinuation()
        while Current.Kind == SyntaxKind.BangBangToken {
            let bangBangToken = NextToken()
            continuation = UnaryExpressionSyntax(syntaxTree, bangBangToken, continuation)
            continuation = ParsePostfixChain(continuation, stopBeforeIndirectInvocation: true)
        }
        return continuation
    }

    private func ParseMemberContinuation() ExpressionSyntax {
        if !IsTupleElementSelectorToken(Current, includesDot: false) {
            // Contextual operators (`nameof`, `typeof`, `checked`, ...) are only
            // operators at expression roots. After `.`/`?.` they are ordinary
            // CLR/source member names and must not steal the call grammar.
            return ParseNameOrCallExpression(
                stopBeforeIndirectInvocation: true,
                allowContextualOperators: false,
                isMemberName: true
            )
        }
        let selectorToken = NextToken()
        let identifierToken = SyntaxToken(
            syntaxTree,
            SyntaxKind.IdentifierToken,
            selectorToken.Position,
            selectorToken.Text,
            nil
        )
        return NameExpressionSyntax(syntaxTree, identifierToken)
    }

    // Issue #1016: parse the argument of an index expression, allowing a
    // range/slice operand (`lo..hi`, `..hi`, `lo..`, `..`) in addition to an
    // ordinary single index. The `..` token is only meaningful in this
    // position, so range parsing is scoped here rather than to the general
    // expression grammar (keeping `.` member-access and float literals
    // unambiguous everywhere else).
    private func ParseIndexArgument() ExpressionSyntax {
        if TryParseRefArgument(out var refArg) {
            return refArg!!
        }
        var lower ExpressionSyntax? = nil
        if Current.Kind != SyntaxKind.DotDotToken && Current.Kind != SyntaxKind.CloseSquareBracketToken {
            lower = ParseIndexBound()
        }
        if Current.Kind != SyntaxKind.DotDotToken {
            // No `..` — an ordinary index. `lower` is necessarily non-null here
            // (an empty `[]` falls through to MatchToken's error recovery).
            return lower ?? ParseExpression()
        }
        let dotDotToken = NextToken()
        var upper ExpressionSyntax? = nil
        if Current.Kind != SyntaxKind.CloseSquareBracketToken && Current.Kind != SyntaxKind.DotDotToken {
            upper = ParseIndexBound()
        }
        return RangeExpressionSyntax(syntaxTree, lower, dotDotToken, upper)
    }

    private func ParseIndexArguments() SeparatedSyntaxList[ExpressionSyntax] {
        let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode]()
        nodesAndSeparators.Add(ParseIndexArgument())
        while Current.Kind == SyntaxKind.CommaToken {
            nodesAndSeparators.Add(MatchToken(SyntaxKind.CommaToken))
            nodesAndSeparators.Add(ParseIndexArgument())
        }
        return SeparatedSyntaxList[ExpressionSyntax](nodesAndSeparators.ToImmutable())
    }

    // Issue #1022: parse a single index/range bound, recognising a leading `^`
    // as the C# "from-end" index marker (`a[^1]`, `a[1..^1]`) rather than the
    // one's-complement unary operator. The disambiguation is intentionally
    // scoped to this leading position: a `^` anywhere else (including inside the
    // offset expression itself, e.g. `a[^(x ^ y)]`) keeps its ordinary
    // one's-complement / bitwise-XOR meaning.
    //
    // Issue #1038: the bound is parsed with the standalone range layer
    // suppressed, so the `..` between bounds (and the trailing `..` of `a[^2..]`)
    // is owned by <see cref="ParseIndexArgument"/> rather than being absorbed
    // into the bound's own expression. A parenthesised or argument-position
    // range nested inside the bound re-enables the layer at its grouping
    // boundary (`a[(1..3)]`).
    private func ParseIndexBound() ExpressionSyntax {
        suppressRangeOperator++
        try {
            if Current.Kind == SyntaxKind.HatToken {
                let hatToken = NextToken()
                let operand = ParseExpression()
                return FromEndIndexExpressionSyntax(syntaxTree, hatToken, operand)
            }
            return ParseExpression()
        } finally {
            suppressRangeOperator--
        }
    }

    shared {
        private func IsTupleElementSelectorToken(token SyntaxToken, includesDot bool) bool {
            let text = token.Text
            let digitStart = if includesDot { 1 } else { 0 }
            if token.Kind != SyntaxKind.NumberToken ||
                string.IsNullOrEmpty(text) ||
                (if includesDot { text[0] != '.' } else { text[0] == '.' }) {
                return false
            }
            for var i = digitStart; i < text.Length; i++ {
                if text[i] < '0' || text[i] > '9' {
                    return false
                }
            }
            return true
        }
    }
}
