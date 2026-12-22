// <copyright file="StatementBinder.Loops.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Threading

internal partial class StatementBinder {
    private func ResolveExceptionType() TypeSymbol? {
        if $scope.TryResolveType("System.Exception", out var t) {
            return TypeSymbol.FromClrTypeWithoutNullability(t, NullabilityFreeReason.TypeLiteral)
        }
        return nil
    }

    private func BindForInfiniteStatement(syntax ForInfiniteStatementSyntax) BoundStatement {
        return BindForInfiniteStatementCore(syntax, syntax.Body, labelName: nil)
    }

    private func UnwrapLoopSyntax(syntax SyntaxNode) SyntaxNode {
        var current = syntax
        while current is LabeledStatementSyntax labeled {
            current = labeled.Statement
        }
        return current
    }

    /// Binds a `for { body }` infinite loop, with optional ADR-0070 label.
    /// @param originatingSyntax Originating syntax for diagnostics.
    /// @param bodySyntax The loop body.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @returns The bound for-infinite statement.
    private func BindForInfiniteStatementCore(
        originatingSyntax SyntaxNode,
        bodySyntax StatementSyntax,
        labelName string?
    ) BoundStatement {
        $scope = BoundScope($scope)
        let body = BindLoopBody(
            bodySyntax,
            labelName,
            out var breakLabel,
            out var continueLabel,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax)
        )
        $scope = $scope.Pop()
        return BoundForInfiniteStatement(originatingSyntax, body, breakLabel, continueLabel)
    }

    private func BindForEllipsisStatement(syntax ForEllipsisStatementSyntax) BoundStatement {
        return BindForEllipsisStatementCore(syntax, syntax, labelName: nil)
    }

    private func BindForEllipsisStatementCore(
        syntax ForEllipsisStatementSyntax,
        originatingSyntax SyntaxNode,
        labelName string?
    ) BoundStatement {
        let aliasesBeforeLower = CaptureExternalCallableAliases()
        let lowerBound = bindExpressionWithTargetType(syntax.LowerBound, TypeSymbol.Int32)
        RestoreExternalCallableAliases(aliasesBeforeLower)
        ApplyTrailingConditionEffects(syntax.LowerBound, lowerBound)
        RestoreExternalCallableAliases(AliasesAfter(lowerBound, aliasesBeforeLower, syntax.LowerBound))
        let aliasesBeforeUpper = CaptureExternalCallableAliases()
        let upperBound = bindExpressionWithTargetType(syntax.UpperBound, TypeSymbol.Int32)
        RestoreExternalCallableAliases(aliasesBeforeUpper)
        ApplyTrailingConditionEffects(syntax.UpperBound, upperBound)
        RestoreExternalCallableAliases(AliasesAfter(upperBound, aliasesBeforeUpper, syntax.UpperBound))
        $scope = BoundScope($scope)
        let variable = bindLocalVariable(syntax.Identifier, false, TypeSymbol.Int32)
        let body = BindLoopBody(syntax.Body, labelName, out var breakLabel, out var continueLabel, loopSyntax: syntax)
        $scope = $scope.Pop()
        return BoundForEllipsisStatement(nil, variable, lowerBound, upperBound, body, breakLabel, continueLabel)
    }

    private func BindForRangeStatement(syntax ForRangeStatementSyntax) BoundStatement {
        return BindForRangeStatementCore(syntax, labelName: nil, originatingSyntax: syntax)
    }

    private func BindForTupleRangeStatement(syntax ForTupleRangeStatementSyntax) BoundStatement {
        return BindForTupleRangeStatementCore(syntax, labelName: nil, originatingSyntax: syntax)
    }

    /// Issue #1922: binds `for (a, b, ...) in coll { ... }` by
    /// synthesizing a hidden single-identifier (cref:ForRangeStatementSyntax)
    /// (same shape cs2gs used to hand-emit as a temp variable plus a separate
    /// `let (a, b) = tmp`) and delegating to
    /// (cref:BindForRangeStatementCore)'s `bindLoopPrelude` hook —
    /// so every iteration strategy (arrays, slices, dictionaries, CLR/pattern
    /// enumerables, sequences, strings) keeps working with zero duplication.
    /// @param syntax The deconstructing for-range syntax.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @param originatingSyntax Syntax node used for the resulting bound node.
    /// @returns The bound for-range statement.
    private func BindForTupleRangeStatementCore(
        syntax ForTupleRangeStatementSyntax,
        labelName string?,
        originatingSyntax SyntaxNode
    ) BoundStatement {
        let tempName = "<fortuple${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        let tempIdentifier = SyntaxToken(
            syntax.SyntaxTree,
            SyntaxKind.IdentifierToken,
            syntax.OpenParenToken.Position,
            tempName,
            nil
        )
        let syntheticForRange = ForRangeStatementSyntax(
            syntax.SyntaxTree,
            syntax.Keyword,
            tempIdentifier,
            typeClause: nil,
            commaToken: nil,
            secondIdentifier: nil,
            colonEqualsToken: nil,
            rangeKeyword: nil,
            inToken: syntax.InToken,
            collection: syntax.Collection,
            body: syntax.Body
        )
        return BindForRangeStatementCore(
            syntheticForRange,
            labelName,
            originatingSyntax,
            bindLoopPrelude: (elementVariable VariableSymbol) -> BindForTupleLoopPrelude(
                syntax.Identifiers,
                syntax.CloseParenToken.Location,
                syntax.OpenParenToken.Location,
                elementVariable
            )
        )
    }

    /// Core for-range binder; accepts an optional ADR-0070 label name that is
    /// pushed onto the loop stack so a nested `break label` / `continue
    /// label` resolves to this loop's targets.
    /// @param syntax The for-range syntax.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @param originatingSyntax Syntax node used for the resulting bound node.
    /// @param bindLoopPrelude Issue #1922: optional hook invoked with the newly-declared single loop
    /// variable, still inside its scope, right before the body is bound.
    /// Lets `for (a, b) in coll` declare its deconstructed element
    /// locals (visible to the body) and return the field-extraction
    /// statements to prepend, reusing this method's entire iteration-strategy
    /// dispatch (arrays, slices, dictionaries, CLR/pattern enumerables,
    /// sequences, strings) instead of duplicating it.
    /// @returns The bound for-range statement.
    private func BindForRangeStatementCore(
        syntax ForRangeStatementSyntax,
        labelName string?,
        originatingSyntax SyntaxNode,
        bindLoopPrelude((VariableSymbol) -> ImmutableArray[BoundStatement])? = nil
    ) BoundStatement {
        var collection = bindExpression(syntax.Collection, false)
        // #6179: a later member of a type in the collection's hierarchy can hide the `GetEnumerator` that
        // types the loop variable.
        PrefixRetarget.NoteImplicitLookup(syntax.Collection, collection.Type, deconstruction: false)
        ApplyHeaderCallableEffects(collection)
        // ADR-0186 §4/§5: a `foreach`/`range` source is one of the positions
        // the ADR names explicitly — "used where the language requires a
        // non-null reference" — so it takes the coercion check. It also has
        // to be unwrapped for §5a's reason, and the two are the same
        // operation: this switch dispatches on the collection's SYMBOL KIND,
        // so a platform wrapper matched no arm at all and
        // `for v in obliviousList()` reported GS0116 "not indexable" — the
        // receiver's platform-ness changing what the binder found.
        collection = binderCtx.InsertPlatformCheck(collection, syntax.Collection.Location, "a 'for … in' source")
        // ADR-0174 D3: `for v in ch` drains a channel until it is closed. Decided
        // before the enumerator probe: a channel handle has no GetEnumerator,
        // and a foreign `Channel<T>` must take the same receive path as `chan[T]`.
        if collection.Type != TypeSymbol.Error &&
            ChannelTypeSymbol.TryGetChannelShape(collection.Type, out _, out _, out _) {
            return BindForInChannelStatement(syntax, collection, labelName, originatingSyntax, bindLoopPrelude)
        }
        // A class that declares no enumerator of its own but derives from an imported collection, such as
        // `class Items : ReadOnlyCollection[int32](list)`, iterates as that base: the conversion is an
        // implicit reference conversion, and the imported arms below then decide the shape and the lowering.
        if ImportedIterationBase(collection.Type) is {} importedBase {
            collection = BoundConversionExpression(syntax.Collection, importedBase, collection)
        }
        if StatementBinderHandleQueries.IsGetEnumeratorAmbiguous(collection.Type) {
            Diagnostics.ReportAmbiguousImportedMember(syntax.Collection.Location, collection.Type, "GetEnumerator")
            return BindForRangeBodyWithoutIteration(syntax, labelName, originatingSyntax, bindLoopPrelude, collection)
        }
        // Decide iteration strategy and element/key types based on the
        // collection type.
        var iterationKind ForRangeKind
        var keyType TypeSymbol
        var valueType TypeSymbol
        switch collection.Type {
            case arr is ArrayTypeSymbol {
                iterationKind = ForRangeKind.Indexed
                keyType = TypeSymbol.Int32
                valueType = arr.ElementType
            }
            case slice is SliceTypeSymbol {
                iterationKind = ForRangeKind.Indexed
                keyType = TypeSymbol.Int32
                valueType = slice.ElementType
            }
            case rectangular is RectangularArrayTypeSymbol {
                iterationKind = ForRangeKind.PatternEnumerator
                keyType = TypeSymbol.Int32
                valueType = rectangular.ElementType
            }
            case var handleBacked when StatementBinderHandleQueries.IsHandleBacked(handleBacked) {
                if StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                    handleBacked,
                    out var hbKind,
                    out var hbKey,
                    out var hbVal
                ) {
                    iterationKind = hbKind
                    keyType = hbKey
                    valueType = hbVal
                } else {
                    Diagnostics.ReportTypeNotIndexable(syntax.Collection.Location, collection.Type ?? TypeSymbol.Error)
                    return BindForRangeBodyWithoutIteration(
                        syntax,
                        labelName,
                        originatingSyntax,
                        bindLoopPrelude,
                        collection
                    )
                }
            }
            case var annotated when annotated.HasNullabilityAnnotation &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(annotated, out var annotatedClr) {
                if annotatedClr.IsArray && annotatedClr.GetArrayRank() == 1 {
                    iterationKind = if annotatedClr.IsSZArray {
                        ForRangeKind.Indexed
                    } else {
                        ForRangeKind.PatternEnumerator
                    }
                    keyType = TypeSymbol.Int32
                    let arrayElemClr = Invariant.Required(
                        annotatedClr.GetElementType(),
                        "a single-dimensional CLR array has an element type",
                        expression: "annotatedClr.GetElementType()"
                    )
                    valueType = ExpressionBinder.GetIndexElementType(annotated) ??
                        (
                            if annotated.TryGetAnnotatedTypeArgumentForClrType(arrayElemClr, out var annotatedElem) {
                                annotatedElem
                            } else {
                                TypeSymbol.FromClrTypeWithoutNullability(
                                    arrayElemClr,
                                    NullabilityFreeReason.TypeStructure
                                )
                            }
                        )
                } else if MemberLookup.GetProjectionReceiverImportedType(annotated) is ImportedTypeSymbol projected &&
                    MemberLookup.TryGetClrDictionaryTypes(
                        Invariant.Required(
                            projected.OpenDefinition ?? StatementBinderHandleQueries.GetClrTypeOrNull(projected, nil),
                            "an imported projection receiver has a CLR type",
                            expression: "projected.OpenDefinition"
                        ),
                        out var aDKey,
                        out var aDVal
                    ) {
                    iterationKind = ForRangeKind.Dictionary
                    keyType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(aDKey, "a dictionary has a key type", expression: "aDKey"),
                        projected,
                        NullabilityFreeReason.TypeStructure
                    )
                    valueType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(aDVal, "a dictionary has a value type", expression: "aDVal"),
                        projected,
                        NullabilityFreeReason.TypeStructure
                    )
                } else if MemberLookup.GetProjectionReceiverImportedType(annotated) is ImportedTypeSymbol enumerable &&
                    MemberLookup.TryGetClrEnumerableElementType(
                        Invariant.Required(
                            enumerable.OpenDefinition ?? StatementBinderHandleQueries.GetClrTypeOrNull(enumerable, nil),
                            "an imported projection receiver has a CLR type",
                            expression: "enumerable.OpenDefinition"
                        ),
                        out var aElemType
                    ) {
                    iterationKind = ForRangeKind.Enumerable
                    keyType = TypeSymbol.Int32
                    valueType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(aElemType, "an enumerable has an element type", expression: "aElemType"),
                        enumerable,
                        NullabilityFreeReason.TypeStructure
                    )
                } else if MemberLookup.GetProjectionReceiverImportedType(annotated) is ImportedTypeSymbol pattern &&
                    MemberLookup.TryGetClrPatternEnumerableCurrentMember(
                        Invariant.Required(
                            pattern.OpenDefinition ?? StatementBinderHandleQueries.GetClrTypeOrNull(pattern, nil),
                            "an imported projection receiver has a CLR type",
                            expression: "pattern.OpenDefinition"
                        ),
                        out var aPatternCurrent
                    ) {
                    iterationKind = ForRangeKind.PatternEnumerator
                    keyType = TypeSymbol.Int32
                    valueType = MemberLookup.DereferenceByRefElement(
                        MemberLookup.GetClrMemberValueTypeSymbol(
                            aPatternCurrent,
                            pattern.OpenDefinition,
                            pattern.TypeArguments
                        )
                    )
                } else {
                    Diagnostics.ReportTypeNotIndexable(syntax.Collection.Location, collection.Type ?? TypeSymbol.Error)
                    return BindForRangeBodyWithoutIteration(
                        syntax,
                        labelName,
                        originatingSyntax,
                        bindLoopPrelude,
                        collection
                    )
                }
            }
            case openImp is ImportedTypeSymbol when openImp.OpenDefinition != nil &&
                openImp.HasSubstitutableTypeArgument {
                if MemberLookup.TryGetClrDictionaryTypes(openImp.OpenDefinition, out var openDKey, out var openDVal) {
                    iterationKind = ForRangeKind.Dictionary
                    keyType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(openDKey, "a dictionary definition has a key type", expression: "openDKey"),
                        openImp,
                        NullabilityFreeReason.TypeStructure
                    )
                    valueType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(
                            openDVal,
                            "a dictionary definition has a value type",
                            expression: "openDVal"
                        ),
                        openImp,
                        NullabilityFreeReason.TypeStructure
                    )
                } else if MemberLookup.TryGetClrEnumerableElementType(openImp.OpenDefinition!!, out var openElemType) {
                    iterationKind = ForRangeKind.Enumerable
                    keyType = TypeSymbol.Int32
                    valueType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        Invariant.Required(
                            openElemType,
                            "an enumerable definition has an element type",
                            expression: "openElemType"
                        ),
                        openImp,
                        NullabilityFreeReason.TypeStructure
                    )
                } else if MemberLookup.TryGetClrPatternEnumerableCurrentMember(
                    openImp.OpenDefinition!!,
                    out var openPatternCurrent
                ) {
                    iterationKind = ForRangeKind.PatternEnumerator
                    keyType = TypeSymbol.Int32
                    valueType = MemberLookup.DereferenceByRefElement(
                        MemberLookup.GetClrMemberValueTypeSymbol(
                            openPatternCurrent,
                            openImp.OpenDefinition,
                            openImp.TypeArguments
                        )
                    )
                } else {
                    Diagnostics.ReportTypeNotIndexable(syntax.Collection.Location, collection.Type ?? TypeSymbol.Error)
                    return BindForRangeBodyWithoutIteration(
                        syntax,
                        labelName,
                        originatingSyntax,
                        bindLoopPrelude,
                        collection
                    )
                }
            }
            case imp is ImportedTypeSymbol when MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) {
                // Issue #520: CLR SZ arrays (`T[]`) — see the matching note in the
                // NullabilityAnnotatedTypeSymbol branch above. Detect first and
                // route to the Indexed path so iteration emits `ldelem <T>`
                // (type-aware) rather than walking a boxing IEnumerator.
                if impClr.IsArray && impClr.GetArrayRank() == 1 {
                    iterationKind = if impClr.IsSZArray {
                        ForRangeKind.Indexed
                    } else {
                        ForRangeKind.PatternEnumerator
                    }
                    keyType = TypeSymbol.Int32
                    valueType = ExpressionBinder.GetIndexElementType(imp) ??
                        TypeSymbol.FromClrTypeWithoutNullability(
                            Invariant.Required(
                                impClr.GetElementType(),
                                "a single-dimensional CLR array has an element type",
                                expression: "impClr.GetElementType()"
                            ),
                            NullabilityFreeReason.TypeStructure
                        )
                } else if MemberLookup.TryGetClrDictionaryTypes(impClr, out var dKey, out var dVal) {
                    iterationKind = ForRangeKind.Dictionary
                    keyType = TypeSymbol.FromClrTypeWithoutNullability(dKey, NullabilityFreeReason.TypeStructure)
                    valueType = TypeSymbol.FromClrTypeWithoutNullability(dVal, NullabilityFreeReason.TypeStructure)
                } else if MemberLookup.TryGetClrEnumerableElementType(impClr, out var elemType) {
                    iterationKind = ForRangeKind.Enumerable
                    keyType = TypeSymbol.Int32
                    valueType = TypeSymbol.FromClrTypeWithoutNullability(elemType, NullabilityFreeReason.TypeStructure)
                } else if MemberLookup.TryGetClrPatternEnumerableCurrentMember(impClr, out var patternCurrent) {
                    iterationKind = ForRangeKind.PatternEnumerator
                    keyType = TypeSymbol.Int32
                    valueType = MemberLookup.DereferenceByRefElement(
                        MemberLookup.GetClrMemberValueTypeSymbol(patternCurrent)
                    )
                } else {
                    Diagnostics.ReportTypeNotIndexable(syntax.Collection.Location, collection.Type ?? TypeSymbol.Error)
                    return BindForRangeBodyWithoutIteration(
                        syntax,
                        labelName,
                        originatingSyntax,
                        bindLoopPrelude,
                        collection
                    )
                }
            }
            case userType is StructSymbol when MemberLookup.TryGetUserPatternEnumerableElementType(
                userType,
                out var userElemType
            ) {
                iterationKind = ForRangeKind.PatternEnumerator
                keyType = TypeSymbol.Int32
                valueType = Invariant.Required(
                    userElemType,
                    "a pattern enumerable has an element type",
                    expression: "userElemType"
                )
            }
            case seq is SequenceTypeSymbol {
                // ADR-0040: sequence[T] is IEnumerable[T] — iterate via Enumerable strategy.
                iterationKind = ForRangeKind.Enumerable
                keyType = TypeSymbol.Int32
                valueType = seq.ElementType
            }
            case map_ is MapTypeSymbol {
                iterationKind = ForRangeKind.Dictionary
                keyType = map_.KeyType
                valueType = map_.ValueType
            }
            default {
                // Issue #537: `string` is iterable over `char` via its indexer
                // and Length property — same fast-path C# uses for
                // `foreach (char c in str)`.
                if collection.Type == TypeSymbol.String {
                    iterationKind = ForRangeKind.Indexed
                    keyType = TypeSymbol.Int32
                    valueType = TypeSymbol.Char
                    break
                }
                if collection.Type != TypeSymbol.Error {
                    Diagnostics.ReportTypeNotIndexable(syntax.Collection.Location, collection.Type ?? TypeSymbol.Error)
                }
                return BindForRangeBodyWithoutIteration(
                    syntax,
                    labelName,
                    originatingSyntax,
                    bindLoopPrelude,
                    collection
                )
            }
        }
        $scope = BoundScope($scope)
        var keyVariable VariableSymbol? = nil
        var valueVariable VariableSymbol
        var typedVariablePrelude = ImmutableArray[BoundStatement].Empty
        if syntax.SecondIdentifier != nil {
            keyVariable = bindLocalVariable(
                syntax.FirstIdentifier,
                false,
                Invariant.Required(keyType, "a range iteration has a key type", expression: "keyType")
            )
            valueVariable = bindLocalVariable(
                syntax.SecondIdentifier!!,
                false,
                Invariant.Required(valueType, "a range iteration has a value type", expression: "valueType")
            )
        } else {
            // `for v := range coll` — single var binds the value/element.
            //
            // Issue #1328: a SINGLE-identifier iteration over a dictionary
            // binds the whole `KeyValuePair[K, V]` element (the static type of
            // `Current`), matching `foreach (var kv in dict)` and single-var
            // iteration over an `IEnumerable[KeyValuePair[K, V]]`. The two-var
            // form `for k, v in dict` continues to destructure into K and V.
            // The symbolic `[K, V]` arguments are preserved so `kv.Key`/`kv.Value`
            // expose the user element types rather than erasing to `object`.
            let singleVarType = if iterationKind == ForRangeKind.Dictionary {
                BuildKeyValuePairType(
                    Invariant.Required(keyType, "a dictionary iteration has a key type", expression: "keyType"),
                    Invariant.Required(valueType, "a dictionary iteration has a value type", expression: "valueType")
                )
            } else {
                Invariant.Required(valueType, "a range iteration has a value type", expression: "valueType")
            }
            if syntax.TypeClause == nil {
                valueVariable = bindLocalVariable(syntax.FirstIdentifier, false, singleVarType)
            } else {
                let declaredType = bindTypeClause(syntax.TypeClause) ?? TypeSymbol.Error
                valueVariable = LocalVariableSymbol(
                    "<forrange${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: false,
                    type: singleVarType
                )
                let declaredVariable = bindLocalVariable(syntax.FirstIdentifier, false, declaredType)
                let convertedValue = conversions.BindConversion(
                    syntax.TypeClause!!.Location,
                    BoundVariableExpression(syntax, valueVariable),
                    declaredType,
                    allowExplicit: true
                )
                typedVariablePrelude = ImmutableArray.Create[BoundStatement](
                    BoundVariableDeclaration(syntax, declaredVariable, convertedValue)
                )
            }
        }
        let prelude = typedVariablePrelude.AddRange(
            bindLoopPrelude?(valueVariable) ?? ImmutableArray[BoundStatement].Empty
        )
        var body = BindLoopBody(
            syntax.Body,
            labelName,
            out var breakLabel,
            out var continueLabel,
            iterationRunsUserCode: iterationKind != ForRangeKind.Indexed || LoopPreludeRunsUserCode(prelude),
            enumeratorDisposalRunsUserCode: iterationKind != ForRangeKind.Indexed,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax)
        )
        if !prelude.IsEmpty {
            body = BoundBlockStatement(originatingSyntax, prelude.Add(body))
        }
        $scope = $scope.Pop()
        let enumeration = if iterationKind != ForRangeKind.Indexed {
            Lowerer.BindRangeEnumeration(originatingSyntax, collection, binderCtx.References)
        } else {
            nil
        }
        if enumeration != nil {
            for operation in[]BoundExpression? {
                enumeration.GetEnumerator,
                enumeration.MoveNext,
                enumeration.Current,
                enumeration.Dispose
            } {
                if operation != nil {
                    binderCtx.RecordImplicitUseSiteExpression?(originatingSyntax, operation)
                }
            }
        }
        return BoundForRangeStatement(
            originatingSyntax,
            keyVariable,
            valueVariable,
            collection,
            iterationKind,
            body,
            breakLabel,
            continueLabel,
            enumeration
        )
    }

    /// Issue #6140: a `for … in` whose collection cannot be iterated (the collection is already an error,
    /// or its diagnostic was just reported) still binds its body, with error-typed loop variables, so the
    /// body's declarations exist for the semantic model and the body's own errors are reported. The
    /// result is not a loop: the program has an error, so it is never lowered or emitted.
    /// @param syntax The for-range syntax.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @param originatingSyntax Syntax node used for the resulting bound node.
    /// @param bindLoopPrelude The deconstruction prelude of `for (a, b) in coll`, or `null`.
    /// @param collection The bound collection. It stays in the result, so an error keeps its
    /// failed-call records and failed receiver, and a collection of the wrong type keeps its anchors.
    /// @returns The collection statement, the header declarations and the bound body.
    private func BindForRangeBodyWithoutIteration(
        syntax ForRangeStatementSyntax,
        labelName string?,
        originatingSyntax SyntaxNode,
        bindLoopPrelude((VariableSymbol) -> ImmutableArray[BoundStatement])?,
        collection BoundExpression
    ) BoundStatement {
        $scope = BoundScope($scope)
        var valueVariable VariableSymbol
        if syntax.SecondIdentifier != nil {
            bindLocalVariable(syntax.FirstIdentifier, false, TypeSymbol.Error)
            valueVariable = bindLocalVariable(syntax.SecondIdentifier!!, false, TypeSymbol.Error)
        } else if syntax.TypeClause != nil {
            valueVariable = bindLocalVariable(
                syntax.FirstIdentifier,
                false,
                bindTypeClause(syntax.TypeClause) ?? TypeSymbol.Error
            )
        } else {
            valueVariable = bindLocalVariable(syntax.FirstIdentifier, false, TypeSymbol.Error)
        }
        let prelude = bindLoopPrelude?(valueVariable) ?? ImmutableArray[BoundStatement].Empty
        let headerDeclarations = DeclareRecoveredHeaderVariables(prelude)
        let body = BindLoopBody(
            syntax.Body,
            labelName,
            out var breakLabel,
            out var continueLabel,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax)
        )
        $scope = $scope.Pop()
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundExpressionStatement(syntax, collection))
        statements.AddRange(headerDeclarations)
        statements.AddRange(prelude)
        statements.Add(body)
        statements.Add(BoundLabelStatement(originatingSyntax, continueLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, breakLabel))
        return BoundBlockStatement(originatingSyntax, statements.ToImmutable())
    }

    /// Issue #6140: declares the header variables of a loop that is not iterated (the loop variables
    /// and any error-typed deconstruction locals), so the semantic model has them even when the body
    /// never reads them. Variables that [`prelude`](paramref) already declares are skipped.
    /// @param prelude The statements of the deconstruction prelude.
    /// @returns A declaration with an error initializer for each other variable of the header scope.
    private func DeclareRecoveredHeaderVariables(prelude ImmutableArray[BoundStatement]) ImmutableArray[
        BoundStatement
    ] {
        let declared = HashSet[VariableSymbol]()
        for statement in prelude {
            if statement is BoundVariableDeclaration declaration {
                declared.Add(declaration.Variable)
            }
        }
        let declarations = ImmutableArray.CreateBuilder[BoundStatement]()
        for variable in $scope.GetDeclaredVariables() {
            if declared.Add(variable) {
                declarations.Add(BoundVariableDeclaration(nil, variable, BoundErrorExpression(nil)))
            }
        }
        return declarations.ToImmutable()
    }

    private func BindForConditionStatement(syntax ForConditionStatementSyntax) BoundStatement {
        return BindForConditionStatementCore(syntax, syntax.Condition, syntax.Body, labelName: nil)
    }

    /// Core `for cond { body }` binder; accepts an optional ADR-0070 label.
    /// @param originatingSyntax Originating syntax for diagnostics.
    /// @param conditionSyntax Loop condition.
    /// @param bodySyntax Loop body.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @returns The lowered bound block.
    private func BindForConditionStatementCore(
        originatingSyntax SyntaxNode,
        conditionSyntax ExpressionSyntax,
        bodySyntax StatementSyntax,
        labelName string?
    ) BoundStatement {
        // Lowers to:
        //   {
        //     goto checkLabel
        //     bodyLabel:
        //     <body>
        //     continueLabel:
        //     checkLabel:
        //     if cond goto bodyLabel
        //     breakLabel:
        //   }
        $scope = BoundScope($scope)
        let body = BindConditionedLoopBody(
            conditionSyntax,
            bodySyntax,
            labelName,
            out var breakLabel,
            out var continueLabel,
            out var condition,
            out _,
            postSyntax: nil,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax)
        )
        $scope = $scope.Pop()
        let bodyLabel = BoundLabel("body${binderCtx.LabelCounter}")
        let checkLabel = BoundLabel("check${binderCtx.LabelCounter}")
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundGotoStatement(originatingSyntax, checkLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, bodyLabel))
        statements.Add(body)
        statements.Add(BoundLabelStatement(originatingSyntax, continueLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, checkLabel))
        statements.Add(
            BoundConditionalGotoStatement(
                originatingSyntax,
                bodyLabel,
                Invariant.Required(condition, "a conditional loop has a bound condition", expression: "condition"),
                jumpIfTrue: true
            )
        )
        statements.Add(BoundLabelStatement(originatingSyntax, breakLabel))
        return BoundBlockStatement(originatingSyntax, statements.ToImmutable())
    }

    private func BindForClauseStatement(syntax ForClauseStatementSyntax) BoundStatement {
        return BindForClauseStatementCore(syntax, syntax, labelName: nil)
    }

    /// Core C-style `for init; cond; post { body }` binder; accepts an
    /// optional ADR-0070 label.
    /// @param syntax The for-clause syntax.
    /// @param originatingSyntax Syntax used for bound-node diagnostics.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @returns The lowered bound block.
    private func BindForClauseStatementCore(
        syntax ForClauseStatementSyntax,
        originatingSyntax SyntaxNode,
        labelName string?
    ) BoundStatement {
        // Lowers to:
        //   {
        //     <init>?
        //     goto checkLabel
        //     bodyLabel:
        //     <body>
        //     continueLabel:
        //     <post>?
        //     checkLabel:
        //     [if cond] goto bodyLabel
        //     breakLabel:
        //   }
        $scope = BoundScope($scope)
        let externalCallableAliasesAtInitEntry = externalCallableAliases.ToArray()
        let init BoundStatement? = if syntax.Initializer == nil {
            default(BoundStatement?)
        } else {
            BindStatement(syntax.Initializer)
        }
        if init != nil {
            InvalidateNarrowingsForAssignedVariables(
                Invariant.Required(
                    syntax.Initializer,
                    "a bound for-clause initializer has initializer syntax",
                    expression: "syntax.Initializer"
                ),
                init,
                aliasesAtEntry: externalCallableAliasesAtInitEntry
            )
            if binderCtx.NarrowedVariables.Count > 0 {
                ApplyAssignmentNarrowing(
                    init,
                    binderCtx.NarrowedVariables[binderCtx.NarrowedVariables.Count - 1],
                    externalCallableAliasesAtInitEntry
                )
            }
            UpdateExternalCallableAliases(init, externalCallableAliasesAtInitEntry)
        }
        let body = BindConditionedLoopBody(
            syntax.Condition,
            syntax.Body,
            labelName,
            out var breakLabel,
            out var continueLabel,
            out var condition,
            out var post,
            syntax.Post,
            loopSyntax: syntax
        )
        $scope = $scope.Pop()
        let bodyLabel = BoundLabel("body${binderCtx.LabelCounter}")
        let checkLabel = BoundLabel("check${binderCtx.LabelCounter}")
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if init != nil {
            statements.Add(init)
        }
        statements.Add(BoundGotoStatement(originatingSyntax, checkLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, bodyLabel))
        statements.Add(body)
        statements.Add(BoundLabelStatement(originatingSyntax, continueLabel))
        if post != nil {
            statements.Add(post)
        }
        statements.Add(BoundLabelStatement(originatingSyntax, checkLabel))
        if condition == nil {
            statements.Add(BoundGotoStatement(originatingSyntax, bodyLabel))
        } else {
            statements.Add(BoundConditionalGotoStatement(originatingSyntax, bodyLabel, condition, jumpIfTrue: true))
        }
        statements.Add(BoundLabelStatement(originatingSyntax, breakLabel))
        return BoundBlockStatement(originatingSyntax, statements.ToImmutable())
    }

    // ADR-0213 table T5: the prelude of a `for ... in` runs before every body run. A tuple element, a field and
    // the element itself are read without user code; a `Deconstruct` call, a property getter and a user-defined
    // conversion of a typed loop variable (bound as a call) can run it. A (cref:BoundConversionExpression) is a
    // predefined conversion, which main's collector also walks through (`for n int64 in values`).
    private func LoopPreludeRunsUserCode(prelude ImmutableArray[BoundStatement]) bool {
        for statement in prelude {
            if statement is BoundVariableDeclaration declaration &&
                WithoutPredefinedConversions(declaration.Initializer) is BoundTupleElementAccessExpression or
                BoundFieldAccessExpression or
                BoundVariableExpression {
                continue
            }
            return true
        }
        return false
    }

    private func WithoutPredefinedConversions(expression BoundExpression?) BoundExpression? {
        var current = expression
        while current is BoundConversionExpression conversion {
            current = conversion.Expression
        }
        return current
    }

    private func BindConditionedLoopBody(
        conditionSyntax ExpressionSyntax?,
        bodySyntax StatementSyntax,
        labelName string?,
        out breakLabel BoundLabel,
        out continueLabel BoundLabel,
        out condition BoundExpression?,
        out post BoundStatement?,
        postSyntax StatementSyntax?,
        loopSyntax SyntaxNode
    ) BoundStatement {
        var boundCondition BoundExpression? = nil
        var boundPost BoundStatement? = nil
        let headerParentScope = $scope
        let body = BindLoopBody(
            bodySyntax,
            labelName,
            out breakLabel,
            out continueLabel,
            loopSyntax: loopSyntax,
            bindIteration: func() BoundStatement {
                // The header executes on every iteration, so it is bound inside the loop's
                // label scope under the lower bound of the loop (ADR-0213 section 6, I6).
                $scope = BoundScope(headerParentScope)
                try {
                    var loopNarrow Dictionary[AccessPath, TypeSymbol]? = nil
                    if conditionSyntax == nil {
                        boundCondition = nil
                    } else {
                        let aliasesBeforeCondition = CaptureExternalCallableAliases()
                        let bound = bindExpressionWithTargetType(conditionSyntax, TypeSymbol.Bool)
                        RestoreExternalCallableAliases(aliasesBeforeCondition)
                        ApplyTrailingConditionEffects(conditionSyntax, bound)
                        EnsureClosureAssignedNames(conditionSyntax)
                        let (thenNarrow, _, condWhenTrueAliases, _) = ComputeConditionNarrowingInOrder(
                            bound,
                            aliasesBeforeCondition,
                            forShortCircuitOperand: false,
                            allowBoolCall: true,
                            keepBoolCallInLogicalOps: true,
                            shortCircuitInComposedOps: false,
                            header: conditionSyntax
                        )
                        loopNarrow = thenNarrow
                        RestoreExternalCallableAliases(condWhenTrueAliases)
                        boundCondition = bound
                    }
                    let postFrameIndex = binderCtx.NarrowedVariables.Count
                    let postAliasesAtEntry = externalCallableAliases.ToImmutableArray()
                    let postEntryFrames = CaptureNarrowingFramesSnapshot()
                    let postEntryAliases = CaptureExternalCallableAliases()
                    boundPost = if postSyntax == nil {
                        default(BoundStatement?)
                    } else {
                        BindStatement(postSyntax)
                    }
                    if boundPost != nil {
                        boundStatementEntries[boundPost] = (postFrameIndex, postAliasesAtEntry)
                        RestoreNarrowingFramesSnapshot(postEntryFrames)
                        RestoreExternalCallableAliases(postEntryAliases)
                    }
                    let (patternWhenTrue, _) = PatternVariables.Classify(boundCondition)
                    let boundBody = PatternVariables.BindInScope(
                        binderCtx,
                        patternWhenTrue,
                        () -> BindConditionedLoopBodyWithNarrowing(loopNarrow, bodySyntax),
                        bodySyntax
                    )
                    return boundBody
                } finally {
                    $scope = headerParentScope
                }
            },
            loopCondition: () -> boundCondition,
            loopPost: () -> boundPost
        )
        condition = boundCondition
        post = boundPost
        return body
    }

    private func BindConditionedLoopBodyCore(condition BoundExpression?, bodySyntax StatementSyntax) BoundStatement {
        let loopNarrow Dictionary[AccessPath, TypeSymbol]? = if condition == nil {
            default(Dictionary[AccessPath, TypeSymbol]?)
        } else {
            ComputeConditionNarrowing(condition).Then
        }
        return BindConditionedLoopBodyWithNarrowing(loopNarrow, bodySyntax)
    }

    private func BindConditionedLoopBodyWithNarrowing(
        loopNarrow Dictionary[AccessPath, TypeSymbol]?,
        bodySyntax StatementSyntax
    ) BoundStatement {
        if loopNarrow == nil {
            return Invariant.Required(
                BindStatement(bodySyntax),
                "a loop body has a bound statement",
                expression: "BindStatement(bodySyntax)"
            )
        }
        binderCtx.PushNarrowingFrame(loopNarrow)
        try {
            return Invariant.Required(
                BindStatement(bodySyntax),
                "a loop body has a bound statement",
                expression: "BindStatement(bodySyntax)"
            )
        } finally {
            binderCtx.EndNarrowingProof()
        }
    }

    private func BindWhileStatement(syntax WhileStatementSyntax) BoundStatement {
        // ADR-0070: `while cond { body }` shares the lowering of `for cond { body }`.
        return BindForConditionStatementCore(syntax, syntax.Condition, syntax.Body, labelName: nil)
    }

    private func BindWhileLetStatement(syntax WhileLetStatementSyntax) BoundStatement {
        return BindWhileLetStatementCore(syntax, syntax.Bindings, syntax.Guard, syntax.Body, labelName: nil)
    }

    /// ADR-0163 / issue #3352, issue #4968 / ADR-0201: lowers `while let` through the existing
    /// declaration, nil-check, goto, and loop-label nodes. Binding declarations and the optional
    /// guard sit at the check label and short-circuit left to right, so each initializer runs only
    /// after earlier bindings matched, sees earlier bindings narrowed, and every `continue`
    /// re-enters through the same check.
    private func BindWhileLetStatementCore(
        originatingSyntax SyntaxNode,
        bindingSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[IfLetBindingClauseSyntax],
        guardSyntax ExpressionSyntax?,
        bodySyntax StatementSyntax,
        labelName string?
    ) BoundStatement {
        let enclosingScope = $scope
        let clauses = List[WhileLetChannelClause]()
        var boundGuard BoundExpression? = nil
        let body = BindLoopBody(
            bodySyntax,
            labelName,
            out var breakLabel,
            out var continueLabel,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax),
            bindIteration: func() BoundStatement {
                $scope = BoundScope(enclosingScope)
                let loopScope = $scope
                let loopFrame = binderCtx.PushNarrowingFrame(Dictionary[AccessPath, TypeSymbol]())
                try {
                    clauses.Clear()
                    boundGuard = nil
                    for var i = 0; i < bindingSyntaxes.Count; i++ {
                        let binding = bindingSyntaxes[i]
                        // ADR-0174 D3: channel gates short-circuit in source order
                        // and do not join the nullable-value check chain.
                        if IsChannelReceiveSyntax(binding.Initializer, out var receive) {
                            let channelClause = BindWhileLetChannelClause(binding, receive, loopScope)
                            clauses.Add(channelClause)
                            continue
                        }
                        let isFinalBeforeGuard = guardSyntax != nil && i == bindingSyntaxes.Count - 1
                        let (variable, underlying, declaration) = BindWhileLetBindingClause(
                            binding,
                            loopScope,
                            isFinalBeforeGuard
                        )
                        let gate = if variable != nil && underlying != nil {
                            IfLetBindingSupport.BuildNilCheckChain(binding, []VariableSymbol{variable})
                        } else {
                            default(BoundExpression?)
                        }
                        clauses.Add(WhileLetChannelClause(ImmutableArray.Create(declaration), Gate: gate))
                        if variable != nil && underlying != nil {
                            loopFrame[variable] = underlying
                        }
                    }
                    if guardSyntax != nil {
                        let (guardCondition, guardThenNarrow, _) = BindConditionWithEffects(guardSyntax)
                        conditionRemovedFacts = nil
                        let condWhenTrueAliases = lastConditionWhenTrueAliases ?? CaptureExternalCallableAliases()
                        lastConditionWhenTrueAliases = nil
                        lastConditionWhenFalseAliases = nil
                        RestoreExternalCallableAliases(condWhenTrueAliases)
                        if guardThenNarrow != nil {
                            for entry in guardThenNarrow {
                                loopFrame[entry.Key] = entry.Value
                            }
                        }
                        boundGuard = guardCondition
                    }
                    let (patternWhenTrue, _) = PatternVariables.Classify(boundGuard)
                    return PatternVariables.BindInScope(
                        binderCtx,
                        patternWhenTrue,
                        () -> Invariant.Required(
                            BindStatement(bodySyntax),
                            "a loop body has a bound statement",
                            expression: "BindStatement(bodySyntax)"
                        ),
                        bodySyntax
                    )
                } finally {
                    binderCtx.EndNarrowingProof()
                    $scope = enclosingScope
                }
            }
        )
        let usableGuard = if boundGuard is BoundErrorExpression {
            default(BoundExpression?)
        } else {
            boundGuard
        }
        var hasAnyGate = usableGuard != nil
        for clause in clauses {
            if clause.Gate != nil {
                hasAnyGate = true
            }
        }
        let lastGateIndex = if usableGuard == nil &&
            clauses.Count > 0 &&
            clauses[clauses.Count - 1].Gate != nil &&
            !clauses[clauses.Count - 1].IsChannelGate {
            clauses.Count - 1
        } else {
            -1
        }
        let bodyLabel = BoundLabel("body${binderCtx.LabelCounter}")
        let checkLabel = BoundLabel("check${binderCtx.LabelCounter}")
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundGotoStatement(originatingSyntax, checkLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, bodyLabel))
        statements.Add(body)
        statements.Add(BoundLabelStatement(originatingSyntax, continueLabel))
        statements.Add(BoundLabelStatement(originatingSyntax, checkLabel))
        for var i = 0; i < clauses.Count; i++ {
            let clause = clauses[i]
            statements.AddRange(clause.Declarations)
            if clause.Gate != nil && i != lastGateIndex {
                statements.Add(
                    BoundConditionalGotoStatement(originatingSyntax, breakLabel, clause.Gate, jumpIfTrue: false)
                )
            }
        }
        let condition = if usableGuard != nil {
            usableGuard
        } else if lastGateIndex >= 0 {
            clauses[lastGateIndex].Gate!!
        } else {
            BoundLiteralExpression(originatingSyntax, hasAnyGate, TypeSymbol.Bool)
        }
        statements.Add(BoundConditionalGotoStatement(originatingSyntax, bodyLabel, condition, jumpIfTrue: true))
        statements.Add(BoundLabelStatement(originatingSyntax, breakLabel))
        return BoundBlockStatement(originatingSyntax, statements.ToImmutable())
    }

    private func BindWhileLetBindingClause(
        binding IfLetBindingClauseSyntax,
        loopScope BoundScope,
        isFinalBeforeGuard bool = false
    )(Variable VariableSymbol?, Underlying TypeSymbol?, Declaration BoundStatement) {
        let bound = IfLetBindingSupport.BindBindingClause(
            binderCtx,
            binding,
            Diagnostics,
            conversions,
            bindTypeClause,
            (syntax ExpressionSyntax) -> {
                return BindInitializerWithEffects(syntax)
            },
            (identifier SyntaxToken, isReadOnly bool, type TypeSymbol) -> {
                let initializerScope = $scope
                $scope = loopScope
                try {
                    return bindLocalVariable(identifier, isReadOnly, type)
                } finally {
                    $scope = initializerScope
                }
            },
            reportNonNullableInitializer: (clause IfLetBindingClauseSyntax, initializer BoundExpression) -> {
                // ADR-0174 D3: `while let v = ch` names the channel itself;
                // the author almost certainly meant `<-ch`. Say so (GS0555)
                // instead of the generic must-be-nullable GS0296.
                if ChannelTypeSymbol.TryGetChannelShape(initializer.Type, out _, out var direction, out _) &&
                    direction != ChannelDirection.Out {
                    let location = clause.Initializer.Location
                    Diagnostics.ReportWhileLetOverChannelNeedsReceive(
                        location,
                        clause.Identifier.ValueText,
                        location.Text?.ToString(location.Span) ?? "ch"
                    )
                    return
                }
                if isFinalBeforeGuard {
                    IfLetBindingSupport.ReportFinalInitializerBeforeGuard(Diagnostics, clause, initializer)
                    return
                }
                Diagnostics.ReportIfLetInitializerMustBeNullable(
                    clause.Initializer.Location,
                    clause.Identifier.ValueText,
                    Invariant.Required(
                        initializer.Type,
                        "a bound initializer has a type",
                        expression: "initializer.Type"
                    )
                )
            }
        )
        if bound.IsValid &&
            isFinalBeforeGuard &&
            binding.Initializer is not ParenthesizedExpressionSyntax &&
            IfLetBindingSupport.HasAmbiguousBooleanContinuation(bound.Initializer, binding.Initializer) {
            Diagnostics.ReportIfLetGuardSplitsInitializer(
                binding.Initializer.Location,
                binding.Identifier.ValueText,
                bound.Initializer.Type
            )
        }
        let declaration = BoundVariableDeclaration(binding, bound.Variable, bound.Initializer)
        return if bound.IsValid {
            (bound.Variable, bound.Underlying, declaration)
        } else {
            (nil, nil, declaration)
        }
    }

    /// Issue #1885: lowers `lock expr { body }` to the classic
    /// `System.Threading.Monitor.Enter` / `try` / `finally` /
    /// `Monitor.Exit` pattern, evaluating `expr` exactly once into a
    /// synthesized readonly local so `Enter` and `Exit` always
    /// agree on the same monitor. Any reference-type target is accepted; a
    /// value-type target is rejected (matches C# CS0185) because Monitor
    /// would box a fresh copy on every entry, defeating mutual exclusion.
    private func BindLockStatement(syntax LockStatementSyntax) BoundStatement {
        var target = bindExpression(syntax.Expression, false)
        if target is BoundErrorExpression || ExpressionBinder.ReportUnresolvedTargetlessValues(Diagnostics, target) {
            return BindErrorStatement()
        }
        // ADR-0186 §4: a `lock`/`sync` subject is a position the ADR names
        // explicitly, and like `throw` it has its own binding path rather
        // than passing through `BindConversion`. It also needs the unwrap for
        // §5's reason: `IsLockableReferenceType` below dispatches on the
        // target's symbol KIND, which a platform wrapper is not.
        target = binderCtx.InsertPlatformCheck(target, syntax.Expression.Location, "a 'lock' subject")
        if !IsLockableReferenceType(target.Type) {
            Diagnostics.ReportLockTargetMustBeReferenceType(syntax.Expression.Location, target.Type ?? TypeSymbol.Error)
            return BindErrorStatement()
        }
        if target.Type.TryGetStatedNullableUnderlying(out var nullableLockTargetUnderlying) {
            Diagnostics.ReportCannotConvert(syntax.Expression.Location, target.Type, nullableLockTargetUnderlying)
            return BoundExpressionStatement(nil, BoundErrorExpression.WithFailedOperands(target))
        }
        let tempVar = LocalVariableSymbol(
            "$$lock$$target$$${binderCtx.SyntheticLocalCounter++}",
            isReadOnly: true,
            target.Type
        )
        $scope.TryDeclareVariable(tempVar)
        let tempDecl = BoundVariableDeclaration(syntax, tempVar, target)
        let TempAsObject = func() BoundExpression {
            let read = BoundVariableExpression(syntax, tempVar)
            return if read.Type == TypeSymbol.Object {
                cast[BoundExpression](read)
            } else {
                cast[BoundExpression](BoundConversionExpression(syntax, TypeSymbol.Object, read))
            }
        }
        let monitorType = typeof(Monitor)
        let importedClass = ImportedClassSymbol(monitorType, declaration: nil)
        let enterMethod = Invariant.Required(
            monitorType.GetMethod("Enter", []Type{typeof(object)}),
            "Monitor.Enter(object) exists",
            expression: "monitorType.GetMethod(\"Enter\", new[] { typeof(object) })"
        )
        let exitMethod = Invariant.Required(
            monitorType.GetMethod("Exit", []Type{typeof(object)}),
            "Monitor.Exit(object) exists",
            expression: "monitorType.GetMethod(\"Exit\", new[] { typeof(object) })"
        )
        let enterFn = ImportedFunctionSymbol(enterMethod.Name, importedClass, enterMethod, declaration: nil)
        let exitFn = ImportedFunctionSymbol(exitMethod.Name, importedClass, exitMethod, declaration: nil)
        let enterStmt = BoundExpressionStatement(
            syntax,
            BoundImportedCallExpression(syntax, enterFn, ImmutableArray.Create(TempAsObject()))
        )
        let body = BindStatement(syntax.Body)
        let exitCall = BoundImportedCallExpression(syntax, exitFn, ImmutableArray.Create(TempAsObject()))
        let tryStmt = BuildCleanupTryStatement(
            ImmutableArray.Create(Invariant.Required(body, "a lock statement has a bound body", expression: "body")),
            exitCall
        )
        return BoundBlockStatement(syntax, ImmutableArray.Create[BoundStatement](tempDecl, enterStmt, tryStmt))
    }

    private func BindDoWhileStatement(syntax DoWhileStatementSyntax) BoundStatement {
        return BindDoWhileStatementCore(syntax, syntax.Body, syntax.Condition, labelName: nil)
    }

    /// Lowers a `do { body } while cond` (or labeled equivalent) to the
    /// canonical post-test goto/label block (ADR-0070). The body runs once
    /// unconditionally before the first condition test.
    /// @param originatingSyntax The originating syntax node (used for diagnostics).
    /// @param bodySyntax The loop body statement.
    /// @param conditionSyntax The loop condition expression.
    /// @param labelName The ADR-0070 loop label, or `null`.
    /// @returns The bound block statement representing the lowered loop.
    private func BindDoWhileStatementCore(
        originatingSyntax SyntaxNode,
        bodySyntax StatementSyntax,
        conditionSyntax ExpressionSyntax,
        labelName string?
    ) BoundStatement {
        // Lowers to:
        //   {
        //     bodyLabel:
        //     <body>
        //     continueLabel:
        //     if cond goto bodyLabel
        //     breakLabel:
        //   }
        $scope = BoundScope($scope)
        var condition BoundExpression? = nil
        let headerParentScope = $scope
        let body = BindLoopBody(
            bodySyntax,
            labelName,
            out var breakLabel,
            out var continueLabel,
            loopSyntax: UnwrapLoopSyntax(originatingSyntax),
            bindIteration: func() BoundStatement {
                $scope = BoundScope(headerParentScope)
                try {
                    let boundBody = Invariant.Required(
                        BindStatement(bodySyntax),
                        "a loop body has a bound statement",
                        expression: "BindStatement(bodySyntax)"
                    )
                    condition = bindExpressionWithTargetType(conditionSyntax, TypeSymbol.Bool)
                    return boundBody
                } finally {
                    $scope = headerParentScope
                }
            },
            loopCondition: () -> condition
        )
        $scope = $scope.Pop()
        let bodyLabel = BoundLabel("body${binderCtx.LabelCounter}")
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundLabelStatement(originatingSyntax, bodyLabel))
        statements.Add(body)
        statements.Add(BoundLabelStatement(originatingSyntax, continueLabel))
        statements.Add(
            BoundConditionalGotoStatement(
                originatingSyntax,
                bodyLabel,
                Invariant.Required(condition, "a do-while loop has a bound condition", expression: "condition"),
                jumpIfTrue: true
            )
        )
        statements.Add(BoundLabelStatement(originatingSyntax, breakLabel))
        return BoundBlockStatement(originatingSyntax, statements.ToImmutable())
    }

    private func BindLabeledStatement(syntax LabeledStatementSyntax) BoundStatement {
        let labelName = syntax.LabelIdentifier.ValueText
        let inner = syntax.Statement
        // Issue #1884: a label on any non-loop statement is a `goto` target
        // rather than an ADR-0070 loop label. Emit a BoundLabelStatement
        // immediately ahead of the bound inner statement, grouped in a
        // BoundBlockStatement purely for return-shape convenience — Lowerer
        // flattens it into the enclosing statement list, so it introduces no
        // new binder scope (a `label: var x = …` still declares `x` into the
        // enclosing block, matching C#'s `goto`/label semantics).
        if !IsLabelableLoop(inner) {
            let reachableOnEntry = currentStatementListFallsThrough
            let userLabel = DefineUserLabel(labelName, syntax.LabelIdentifier.Location, syntax)
            let labelAliases = externalCallableAliases.ToArray()
            let boundInner = Invariant.Required(
                BindStatement(inner),
                "a labeled statement has a bound inner statement",
                expression: "boundInner"
            )
            let labeledStatement = BoundBlockStatement(
                syntax,
                ImmutableArray.Create[BoundStatement](BoundLabelStatement(syntax, userLabel), boundInner)
            )
            RecordFallbackExit(boundInner, labelAliases, inner)
            RecordJoinExits(labeledStatement, exitPredecessors)
            if !reachableOnEntry && currentStatementListFallsThrough && !EndsInUnconditionalExit(boundInner) {
                internallyReachableFallthroughStatements.Add(labeledStatement)
            }
            return labeledStatement
        }
        // ADR-0070: a label that shadows an enclosing live loop's label is a
        // warning — the inner label wins for break/continue resolution.
        for frame in binderCtx.LoopStack {
            if frame.LabelName == labelName {
                Diagnostics.ReportLabelShadowsEnclosingLoop(syntax.LabelIdentifier.Location, labelName)
                break
            }
        }
        return switch inner.Kind {
            case SyntaxKind.WhileLetStatement: BindWhileLetStatementCore(
                syntax,
                (cast[WhileLetStatementSyntax](inner)).Bindings,
                (cast[WhileLetStatementSyntax](inner)).Guard,
                (cast[WhileLetStatementSyntax](inner)).Body,
                labelName
            )
            case SyntaxKind.WhileStatement: BindForConditionStatementCore(
                syntax,
                (cast[WhileStatementSyntax](inner)).Condition,
                (cast[WhileStatementSyntax](inner)).Body,
                labelName
            )
            case SyntaxKind.DoWhileStatement: BindDoWhileStatementCore(
                syntax,
                (cast[DoWhileStatementSyntax](inner)).Body,
                (cast[DoWhileStatementSyntax](inner)).Condition,
                labelName
            )
            case SyntaxKind.ForInfiniteStatement: BindForInfiniteStatementCore(
                syntax,
                (cast[ForInfiniteStatementSyntax](inner)).Body,
                labelName
            )
            case SyntaxKind.ForEllipsisStatement: BindForEllipsisStatementCore(
                cast[ForEllipsisStatementSyntax](inner),
                syntax,
                labelName
            )
            case SyntaxKind.ForConditionStatement: BindForConditionStatementCore(
                syntax,
                (cast[ForConditionStatementSyntax](inner)).Condition,
                (cast[ForConditionStatementSyntax](inner)).Body,
                labelName
            )
            case SyntaxKind.ForClauseStatement: BindForClauseStatementCore(
                cast[ForClauseStatementSyntax](inner),
                syntax,
                labelName
            )
            case SyntaxKind.ForRangeStatement: BindForRangeStatementCore(
                cast[ForRangeStatementSyntax](inner),
                labelName,
                syntax
            )
            case SyntaxKind.ForTupleRangeStatement: BindForTupleRangeStatementCore(
                cast[ForTupleRangeStatementSyntax](inner),
                labelName,
                syntax
            )
            case SyntaxKind.AwaitForRangeStatement: BindAwaitForRangeStatementCore(
                cast[AwaitForRangeStatementSyntax](inner),
                labelName,
                syntax
            )
            default: Invariant.Required(
                BindStatement(inner),
                "a labeled statement has a bound inner statement",
                expression: "BindStatement(inner)"
            )
        }
    }

    shared {
        private func GetIteratorElementType(type TypeSymbol) TypeSymbol {
            var type = type
            // ADR-0186 §9: an iterator declared in an oblivious scope returns
            // `IEnumerable[string!]!`; its shape is the underlying type's.
            type = PlatformTypeSymbol.StripTopLevel(type)
            if type is SequenceTypeSymbol seq {
                return seq.ElementType
            }
            // Issue #798: `async sequence[T]` (ADR-0041) is AsyncSequenceTypeSymbol;
            // surface its ElementType the same way SequenceTypeSymbol does so
            // `yield` accepts the symbolic T rather than collapsing to `object`
            // through the type-erased ClrType.
            if type is AsyncSequenceTypeSymbol aseq {
                return aseq.ElementType
            }
            return StatementBinderHandleQueries.GetIteratorElementType(type)
        }

        /// Issue #1328: builds the symbolic `KeyValuePair[K, V]` element type
        /// for a single-identifier dictionary iteration. The closed
        /// `ImportedTypeSymbol.ClrType` is the type-erased
        /// `KeyValuePair<object, object>` (mirroring the #313/#671
        /// convention) while the symbolic `[K, V]` arguments are preserved so
        /// member access on the loop variable (`kv.Key`/`kv.Value`)
        /// recovers the user element types instead of erasing to `object`.
        /// This matches the element type the lowerer synthesises for the same loop
        /// ((cref:System.Collections.Generic.IEnumerable{T}) of
        /// `KeyValuePair[K, V]`).
        /// @param keyType The symbolic key type `K`.
        /// @param valueType The symbolic value type `V`.
        /// @returns The constructed `KeyValuePair[K, V]` symbol.
        private func BuildKeyValuePairType(keyType TypeSymbol, valueType TypeSymbol) TypeSymbol -> ImportedTypeSymbol
            .GetConstructed(
                typeof(KeyValuePair[object, object]),
                typeof(System.Collections.Generic.KeyValuePair[_, _]),
                ImmutableArray.Create(keyType, valueType)
            )

        /// Issue #1885: true when [`type`](paramref) is a reference type and
        /// therefore a legal `lock` target. Unwraps a nullable annotation to
        /// check the underlying type. G# classes ((cref:StructSymbol) with
        /// `IsClass`), interfaces, arrays, delegates, and function-value
        /// types are always reference types; imported CLR types defer to
        /// `ClrType.IsValueType`.
        private func IsLockableReferenceType(
            type TypeSymbol?
        ) bool -> StatementBinderHandleQueries.IsLockableReferenceType(type)

        internal func IsLabelableLoop(stmt SyntaxNode) bool {
            return switch stmt.Kind {
                case SyntaxKind.WhileLetStatement: true
                case SyntaxKind.WhileStatement: true
                case SyntaxKind.DoWhileStatement: true
                case SyntaxKind.ForInfiniteStatement: true
                case SyntaxKind.ForEllipsisStatement: true
                case SyntaxKind.ForConditionStatement: true
                case SyntaxKind.ForClauseStatement: true
                case SyntaxKind.ForRangeStatement: true
                case SyntaxKind.ForTupleRangeStatement: true
                case SyntaxKind.AwaitForRangeStatement: true
                default: false
            }
        }
    }

    /// ImportedIterationBase returns the imported collection that a G# class iterates as: the imported base of its
    /// hierarchy when the class declares no enumerator of its own and the base is iterable, otherwise nil. A base
    /// that is not iterable is not returned, so GS0116 still names the class. O(h + i) time, h the hierarchy depth
    /// and i the size of the base's interface closure.
    private func ImportedIterationBase(type TypeSymbol) TypeSymbol? {
        if type !is StructSymbol declared || DeclaresParameterlessGetEnumerator(declared) {
            return nil
        }
        if declared.GetHierarchy().Last().ImportedBaseType is ImportedTypeSymbol imported && IsIterable(imported) {
            return imported
        }
        return nil
    }

    /// DeclaresParameterlessGetEnumerator reports whether the class or one of its G# bases declares a parameterless
    /// `GetEnumerator`, whatever it returns: such a class iterates by its own pattern or reports GS0116, never as its
    /// imported base. Every overload counts, whatever its declaration order, except an explicit-interface
    /// implementation, which only its interface reaches. O(h + m²) time, h the hierarchy depth
    /// and m the `GetEnumerator` overloads that the merge of the hierarchy compares.
    private func DeclaresParameterlessGetEnumerator(declared StructSymbol) bool {
        return declared
            .GetMethodsIncludingInherited("GetEnumerator")
            .Any((method FunctionSymbol) -> !method.HasExplicitInterfaceClause && method.Parameters.Length == 0)
    }

    /// IsIterable reports whether an imported type has an enumerator: an `IEnumerable[T]` (which a dictionary also
    /// implements) or a public `GetEnumerator` pattern. A constructed generic is checked by its open definition, as
    /// the `openImp` arm of the loop binder does. O(i) time, i the size of the interface closure.
    private func IsIterable(imported ImportedTypeSymbol) bool {
        if imported.OpenDefinition is {} definition {
            return IsClrIterable(definition)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(imported, out var closed) && IsClrIterable(closed)
    }

    private func IsClrIterable(clrType Type) bool {
        return MemberLookup.TryGetClrEnumerableElementType(clrType, out _) ||
            MemberLookup.TryGetClrPatternEnumerableCurrentMember(clrType, out _)
    }
}
