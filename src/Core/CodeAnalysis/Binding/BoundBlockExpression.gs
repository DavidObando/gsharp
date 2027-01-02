// <copyright file="BoundBlockExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Immutable

/// An expression that evaluates synthetic statements before yielding a final expression value.
class BoundBlockExpression : BoundExpression {
    internal override func RecordSelectedUseSites(recorder UseSiteSelectionRecorder) {
        if Expression.Syntax == nil || IsSyntheticCapture {
            Expression.RecordSelectedUseSites(recorder)
        }
    }

    /// Initializes a new instance of the (cref:BoundBlockExpression) class.
    /// @param syntax The originating syntax.
    /// @param statements The synthetic prefix statements.
    /// @param expression The resulting expression.
    init(syntax SyntaxNode?, statements ImmutableArray[BoundStatement], expression BoundExpression) : base(syntax) {
        Statements = statements
        Expression = expression
    }

    /// Gets the synthetic prefix statements.
    prop Statements ImmutableArray[BoundStatement] {
        get;
    }

    /// Gets the resulting expression.
    prop Expression BoundExpression {
        get;
    }

    /// Gets or sets the original pre-conversion index argument captured by a native-slice
    /// index block, for semantic-model recovery only (#6204).
    internal prop CapturedIndexExpression BoundExpression? {
        get;
        set;
    }

    /// Gets or sets the packed elements of an `Add`-built params collection carrier
    /// (issue #6625): the same nodes the block passes to `Add`, in source order, so
    /// named-argument ordering can rewrite them while binding the call.
    internal prop ParamsAddCarrierElements BoundArrayCreationExpression? {
        get;
        set;
    }

    /// Gets or sets whether this block is a compiler-synthesized receiver-capture
    /// wrapper rather than a user-written block expression (#6388).
    internal prop IsSyntheticCapture bool {
        get;
        set;
    }

    /// Gets or sets whether this block is a `??` that converts its left operand: one temporary
    /// for that operand, then a conditional whose false branch is the right operand (#7336).
    internal prop IsConvertedCoalesce bool {
        get;
        set;
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override prop Type TypeSymbol -> Expression.Type

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override prop Kind BoundNodeKind -> BoundNodeKind.BlockExpression
}
