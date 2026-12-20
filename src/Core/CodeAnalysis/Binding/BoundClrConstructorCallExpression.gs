// <copyright file="BoundClrConstructorCallExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Immutable
import System.Reflection

/// Constructs a CLR class instance via a resolved (cref:ConstructorInfo)
/// (Phase 4 exit). Covers both non-generic imports (`StringBuilder()`) and
/// closed generic imports (`List[int]()`, `Dictionary[string, int]()`).
/// Interpreter-only: the evaluator calls `Constructor.Invoke(args)`.
class BoundClrConstructorCallExpression : BoundExpression {
    internal override func RecordSelectedUseSites(recorder UseSiteSelectionRecorder) {
        recorder.Member(ClrType)
        recorder.Member(Constructor)
    }

    init(
        syntax SyntaxNode?,
        clrType Type,
        constructor ConstructorInfo,
        arguments ImmutableArray[BoundExpression],
        resultType TypeSymbol,
        argumentRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind])
    ) : base(syntax) {
        ClrType = clrType
        Constructor = constructor
        Arguments = arguments
        _type = resultType
        ArgumentRefKinds = argumentRefKinds
    }

    internal init(
        syntax SyntaxNode?,
        clrType Type,
        constructor ConstructorInfo,
        arguments ImmutableArray[BoundExpression],
        resultType TypeSymbol,
        argumentRefKinds ImmutableArray[RefKind],
        functionLocalEscape bool
    ) : base(syntax) {
        FunctionLocalEscape = functionLocalEscape
        ClrType = clrType
        Constructor = constructor
        Arguments = arguments
        _type = resultType
        ArgumentRefKinds = if argumentRefKinds.IsDefault {
            default(ImmutableArray[RefKind])
        } else {
            argumentRefKinds
        }
    }

    internal prop FunctionLocalEscape bool

    prop ClrType Type {
        get;
    }

    prop Constructor ConstructorInfo {
        get;
    }

    prop Arguments ImmutableArray[BoundExpression] {
        get;
    }

    prop ArgumentRefKinds ImmutableArray[RefKind] {
        get;
    }

    /// Gets the candidate constructors considered before binding (#6223).
    internal prop ConstructorGroup ImmutableArray[object] {
        get;
        set;
    }

    internal prop RequiredMemberAssignments ImmutableArray[MemberInfo] {
        get;
        set;
    }

    private var _type TypeSymbol
    override prop Type TypeSymbol -> _type
    override prop Kind BoundNodeKind -> BoundNodeKind.ClrConstructorCallExpression

    /// Creates a copy of this constructor call with rewritten arguments.
    internal func WithArguments(arguments ImmutableArray[BoundExpression]) BoundClrConstructorCallExpression {
        return WithArgumentsAndType(arguments, _type)
    }

    internal func WithArgumentsAndType(
        arguments ImmutableArray[BoundExpression],
        type TypeSymbol
    ) BoundClrConstructorCallExpression {
        return BoundClrConstructorCallExpression(
            Syntax,
            ClrType,
            Constructor,
            arguments,
            type,
            ArgumentRefKinds,
            FunctionLocalEscape
        ){ConstructorGroup = ConstructorGroup, RequiredMemberAssignments = RequiredMemberAssignments}
    }
}
