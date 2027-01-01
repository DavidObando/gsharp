// <copyright file="CSharpToGSharpTranslator.Statements.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.FlowAnalysis
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        private let reachingTupleProjections Dictionary[
            string,
            (Source ExpressionSyntax?, Path IReadOnlyList[int32])
        ] = Dictionary[string, (Source ExpressionSyntax?, Path IReadOnlyList[int32])]()
        private let predeclaredOutLocalNames Dictionary[ILocalSymbol, string] = Dictionary[ILocalSymbol, string](
            SymbolEqualityComparer.Default
        )
        private let predeclaredOutLocalInProgress HashSet[ILocalSymbol] = HashSet[ILocalSymbol](
            SymbolEqualityComparer.Default
        )
        private let claimedPredeclaredOutNamesByBody Dictionary[SyntaxNode, HashSet[string]] = Dictionary[
            SyntaxNode,
            HashSet[string]
        ]()
        private let defaultOriginQueries Dictionary[ExpressionSyntax, DefaultOriginQuery] = Dictionary[
            ExpressionSyntax,
            DefaultOriginQuery
        ]()
        private let defaultOriginProjections Dictionary[(ExpressionSyntax, string), ExpressionSyntax] = Dictionary[
            (ExpressionSyntax, string),
            ExpressionSyntax
        ]()
        private let defaultOriginReachingValues Dictionary[
            (SyntaxNode, int32),
            IReadOnlyList[ExpressionSyntax]
        ] = Dictionary[(SyntaxNode, int32), IReadOnlyList[ExpressionSyntax]]()
        private let defaultOriginFinal DefaultOriginQuery = DefaultOriginQuery(nil)
        private let defaultOriginPending Queue[DefaultOriginQuery] = Queue[DefaultOriginQuery]()
        private let defaultOriginEdges Queue[DefaultOriginEdge] = Queue[DefaultOriginEdge]()
        private let defaultOriginPositive Queue[DefaultOriginQuery] = Queue[DefaultOriginQuery]()
        private var defaultOriginOperations int64 = 0
        // Include full index construction, semantic lookups, and candidate reads in the resource oracle.
        private var localStorageScanWork int64 = 0
        private var genericLocalStorageEvaluation Dictionary[ILocalSymbol, GenericLocalStorageContract]?
        private var genericLocalStorageConsumer GenericLocalStorageConsumer?
        private let defaultOriginEdgeKeys HashSet[(DefaultOriginQuery, DefaultOriginQuery, int32)] = HashSet[
            (DefaultOriginQuery, DefaultOriginQuery, int32)
        ]()
        private let defaultOriginIndices HashSet[int32] = HashSet[int32]()
        private let defaultOriginNulls List[DefaultOriginQuery] = List[DefaultOriginQuery]()
        private let defaultOriginGuards List[(DefaultOriginQuery, DefaultOriginQuery)] = List[
            (DefaultOriginQuery, DefaultOriginQuery)
        ]()
        private let tupleReachingStateKeys Dictionary[ExpressionSyntax, string] = Dictionary[ExpressionSyntax, string](
            ReferenceEqualityComparer.Instance
        )

        private func TupleReachingStateKey(expression ExpressionSyntax) string {
            if !this.tupleReachingStateKeys.TryGetValue(expression, out var key) {
                key = ComputeTupleReachingStateKey(expression)
                this.tupleReachingStateKeys.Add(expression, key)
                CompilationMeasurements.Count("translation.tuple_state_keys")
                CompilationMeasurements.Count("translation.tuple_state_key_characters", key.Length)
            }
            return key
        }

        private class DefaultOriginQuery {
            public let Source ExpressionSyntax?
            public let ConsumingOutgoing List[DefaultOriginEdge] = List[DefaultOriginEdge]()
            public let ConsumingByIndex Dictionary[int32, List[DefaultOriginEdge]] = Dictionary[
                int32,
                List[DefaultOriginEdge]
            ]()
            public let EpsilonIncoming List[DefaultOriginEdge] = List[DefaultOriginEdge]()
            public let PushParents Dictionary[int32, List[DefaultOriginQuery]] = Dictionary[
                int32,
                List[DefaultOriginQuery]
            ]()
            public var Witness ExpressionSyntax? = nil
            public var ProjectedNullDefault ExpressionSyntax? = nil

            init(source ExpressionSyntax?) {
                this.Source = source
            }
        }

        private class DefaultOriginEdge {
            // An edge consumes one tuple index; -1 consumes none. Push rules prepend an index before entering another source.
            public let From DefaultOriginQuery
            public let To DefaultOriginQuery
            public let Index int32
            public let Witness ExpressionSyntax?

            init(from DefaultOriginQuery, to DefaultOriginQuery, index int32, witness ExpressionSyntax?) {
                this.From = from
                this.To = to
                this.Index = index
                this.Witness = witness
            }
        }

        // Count adjacency visits and insertion/evidence attempts, including duplicates, to detect dense-closure and rejected-scan regressions.
        func GetDefaultOriginMetrics()(SourceCount int32, EdgeCount int32, OperationCount int64) -> (
            this.defaultOriginQueries.Count,
            this.defaultOriginEdgeKeys.Count,
            this.defaultOriginOperations
        )

        func GetLocalStorageScanWork() int64 -> this.localStorageScanWork

        private class GenericLocalStorageContract {
            private var parent GenericLocalStorageContract?
            private var rank int32 = 0
            public var HasDefault bool = false
            public var HasExplicit bool = false
            public var IsFixed bool = false
            public let Dependents HashSet[GenericLocalStorageConsumer] = HashSet[GenericLocalStorageConsumer]()

            func Root() GenericLocalStorageContract {
                var root = this
                while root.parent is {} nextRoot {
                    root = nextRoot
                }
                var node = this
                while node.parent is {} next {
                    node.parent = root
                    node = next
                }
                return root
            }

            func Join(other GenericLocalStorageContract) {
                var first = this.Root()
                var second = other.Root()
                if object.ReferenceEquals(first, second) {
                    return
                }
                if first.rank < second.rank {
                    let swap = first
                    first = second
                    second = swap
                }
                second.parent = first
                if first.rank == second.rank {
                    first.rank++
                }
                first.HasDefault |= second.HasDefault
                first.HasExplicit |= second.HasExplicit
            }
        }

        private class GenericLocalStorageConsumer {
            public let Contract GenericLocalStorageContract
            public let Value ExpressionSyntax
            public let Target ISymbol?
            public let InferredTypeParameter ITypeParameterSymbol?

            init(
                contract GenericLocalStorageContract,
                value ExpressionSyntax,
                target ISymbol? = nil,
                inferredTypeParameter ITypeParameterSymbol? = nil
            ) {
                this.Contract = contract
                this.Value = value
                this.Target = target
                this.InferredTypeParameter = inferredTypeParameter
            }
        }

        private enum DelegateArgumentBehavior {
            NotObserved,
            InvokedDuringCall,
            Escapes
        }

        /// Whether an explicitly typed C# local keeps its type clause in G#. Without it, the
        /// local takes the type of its initializer (issue #6702 relies on this).
        private func LocalDeclarationEmitsTypeClause(
            declaration VariableDeclarationSyntax,
            declarator VariableDeclaratorSyntax,
            hasInitializer bool,
            localAcceptsNil bool,
            out declaredType ITypeSymbol?
        ) bool {
            // Issue #5537: storage of an imported oblivious container always
            // states its nullable element positions.
            var emitType = !hasInitializer ||
                this.StoresObliviousContainerElements(this.context.GetDeclaredSymbol(declarator))
            // Prefer the local symbol's type: it carries the flow
            // nullable annotation (`SttsBox?`), whereas
            // `GetTypeInfo(declaration.Type)` reports the bare type and
            // silently drops the `?`, so a nullable-enabled local would
            // be rendered non-nullable and later `= nil`/`== nil` fail.
            let declaredLocal ILocalSymbol? = this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
            declaredType = TranslationContext.GetRawCSharpSymbolType(
                declaredLocal,
                RawRoslynTypeReason.SyntaxDispatch
            ) ??
                this.context.GetRawCSharpExpressionType(declaration.Type, RawRoslynTypeReason.SyntaxDispatch)
            if declaredLocal != nil &&
                this.effectiveTypes.TryGetProjectedLocalType(declaredLocal, out var projectedDeclaredLocalType) &&
                projectedDeclaredLocalType != nil {
                declaredType = projectedDeclaredLocalType
            }
            if this.GetEnumerateOnlyNullableElementArrayTargetType(declaredLocal) is {} repairedDeclaredType {
                declaredType = repairedDeclaredType
                emitType = true
            }
            if !emitType && hasInitializer && declaredType != nil {
                // Preserve the explicit type only when it differs from the
                // initializer's natural type (an implicit conversion). When
                // they match, omit the clause and rely on inference — the
                // idiomatic common case. A declared nullable reference
                // (`Box?`) whose initializer is non-null would infer the
                // narrower non-null type, so always emit it to keep the `?`.
                let naturalType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    declarator.Initializer!!.Value,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                if naturalType == nil ||
                    !SymbolEqualityComparer.Default.Equals(declaredType, naturalType) ||
                    IsAnnotatedNullableReference(declaredType) ||
                    localAcceptsNil {
                    emitType = true
                } else if this.context.GetDeclaredSymbol(declarator) is ILocalSymbol equalTypeLocal &&
                    (
                        this.ShouldPromoteToNullableReference(equalTypeLocal) ||
                            this.StoredValueContractRequiresType(equalTypeLocal)
                    ) {
                    // Issue #1737: the explicit-type-equals-initializer-type
                    // shape above bypasses the type clause entirely (relying
                    // on inference), which would also silently drop the
                    // #1072 nullable promotion below. Route it through the
                    // same emitType=true path as every other explicit-typed
                    // shape so `var x = e;` and `T x = e;` (declared type ==
                    // natural type) promote identically.
                    emitType = true
                }
            }
            return emitType
        }

        private func TranslateLocalDeclaration(
            declaration VariableDeclarationSyntax?,
            isConst bool,
            isUsing bool = false,
            isAwait bool = false
        ) IEnumerable[GStatement] {
            // Issue #1900: `ref int r = ref xs[1];` — a ref local. `declaration.Type`
            // is a `RefTypeSyntax`; every declarator in this statement is a ref
            // local aliasing storage, which maps to G#'s native ref-aliasing local
            // (see TranslateRefExpression / TranslateRefLocalDeclaration).
            let isScopedRef = declaration!!.Type is ScopedTypeSyntax{Type: RefTypeSyntax}
            if isScopedRef || declaration!!.Type is RefTypeSyntax {
                return this.TranslateRefLocalDeclaration(declaration, isScopedRef)
            }
            let results = List[GStatement]()
            let hasExplicitType = !declaration!!.Type.IsVar
            for declarator in declaration!!.Variables {
                let declaredCellLocal = this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
                let isSharedCaptureCell = declaredCellLocal != nil &&
                    this.state.SharedCaptureCells.TryGetValue(declaredCellLocal, out var captureCell)
                let selfReferencingCell = isSharedCaptureCell &&
                    declaredCellLocal != nil &&
                    declarator.Initializer != nil &&
                    this.InitializerReferencesSymbol(declarator.Initializer!!.Value, declaredCellLocal)
                let selfRefInitPrologue List[GStatement]? = if selfReferencingCell { List[GStatement]() } else { nil }
                var localAcceptsNil = false
                var bridgeTarget ILocalSymbol? = nil
                var bridgeTargetType ITypeSymbol? = nil
                var initializer GExpression?
                if declarator.Initializer == nil {
                    initializer = nil
                } else {
                    // Value-position deconstruction assignments still need a
                    // statement seam; ordinary assignments remain inline.
                    let savedSpillPrologue = this.state.PendingSpillPrologue
                    let savedOutDeclarations = this.state.FunctionArgumentOutDeclarations
                    let hoistTarget = selfRefInitPrologue ?? results
                    if selfRefInitPrologue != nil {
                        this.state.PendingSpillPrologue = selfRefInitPrologue
                        this.state.FunctionArgumentOutDeclarations = selfRefInitPrologue
                    }
                    let replacements = List[ExpressionSyntax]()
                    let initializerEmbedded = this.HoistAssignmentsInOrder(
                        declarator.Initializer!!.Value,
                        includeSelf: true,
                        hoistTarget,
                        replacements
                    )
                    try {
                        let repairedEnumerateTarget ITypeSymbol? = if hasExplicitType {
                            this.GetEnumerateOnlyNullableElementArrayTargetType(
                                this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
                            )
                        } else {
                            nil
                        }
                        initializer = this.CoerceCovariantArrayConversion(
                            declarator.Initializer!!.Value,
                            this.CoercePointerConversion(
                                declarator.Initializer!!.Value,
                                this.CoerceConstantToUnsigned(
                                    declarator.Initializer!!.Value,
                                    this.TranslateExpression(declarator.Initializer!!.Value)
                                )
                            ),
                            repairedEnumerateTarget ??
                                this.context.GetRawCSharpConvertedType(
                                    declarator.Initializer!!.Value,
                                    RawRoslynTypeReason.CSharpConversionClassification
                                )
                        )
                    } finally {
                        this.ReleaseHoistedAssignments(initializerEmbedded, replacements)
                        if selfRefInitPrologue != nil {
                            this.state.PendingSpillPrologue = savedSpillPrologue
                            this.state.FunctionArgumentOutDeclarations = savedOutDeclarations
                        }
                    }
                }
                if initializer != nil &&
                    declarator.Initializer?.Value is {} initializerSyntax &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol localTarget {
                    var targetType ITypeSymbol? = TranslationContext.GetRawCSharpLocalType(
                        localTarget,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    localAcceptsNil = this.LocalInitializerMakesStorageNullable(localTarget, initializerSyntax)
                    if localAcceptsNil {
                        targetType = NullabilityImportAdapter.WithDeclaredNullable(targetType!!)
                    }
                    if IsImplicitlyTypedLocal(localTarget) &&
                        this
                            .effectiveTypes
                            .GetExpressionType(initializerSyntax)
                            .StructuralProjectedRoslynType is {} projectedType &&
                        !SymbolEqualityComparer.IncludeNullability.Equals(
                            TranslationContext.GetRawCSharpLocalType(localTarget, RawRoslynTypeReason.SyntaxDispatch),
                            projectedType
                        ) {
                        let unparenthesizedInitializer ExpressionSyntax? = Unparenthesize(initializerSyntax)
                        let compositeInitializer = unparenthesizedInitializer is ConditionalExpressionSyntax ||
                            unparenthesizedInitializer is SwitchExpressionSyntax
                        if !compositeInitializer ||
                            this.InferredLocalAssignmentsMatch(localTarget, initializerSyntax, projectedType) {
                            targetType = projectedType
                            this.effectiveTypes.SetProjectedLocalType(localTarget, projectedType)
                        } else if this.IsRejectableManagedReferenceProjection(
                            initializerSyntax,
                            projectedType,
                            TranslationContext.GetRawCSharpLocalType(localTarget, RawRoslynTypeReason.SyntaxDispatch)
                        ) {
                            this.context.ReportUnsupported(
                                initializerSyntax,
                                "managed-reference array widening conflicts with a later assignment or consumer of this inferred local; no exact G# translation exists."
                            )
                        }
                    }
                    bridgeTarget = localTarget
                    bridgeTargetType = targetType
                }
                var binding BindingKind
                if isConst {
                    binding = BindingKind.Const
                } else if isUsing {
                    // A `using` resource is read-only after acquisition; it maps to
                    // the immutable `using let` form (sample Defer.gs).
                    binding = BindingKind.Let
                } else {
                    let local ILocalSymbol? = this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
                    binding = if local != nil && this.IsLocalReassigned(local) {
                        BindingKind.Var
                    } else {
                        BindingKind.Let
                    }
                }
                // An immutable `let` requires an initializer; a declaration with no
                // initializer (e.g. a pre-declared `out` target, `int x;`) must bind
                // as mutable `var <name> <type>` so the zero value is named and the
                // subsequent assignment is legal (spec §Bindings, ADR-0115 §B.3).
                if declarator.Initializer == nil && binding == BindingKind.Let {
                    binding = BindingKind.Var
                }
                // A type clause is required when there is no initializer (it names
                // the zero/default value, spec §Bindings). With an initializer the
                // type is normally inferred (ADR-0115 §B.3) — but when the C#
                // developer wrote an explicit type that differs from the
                // initializer's natural type (an implicit conversion, e.g.
                // `long startSample = 0;` where `0` is `int`), G# would re-infer
                // the narrower natural type and later operations (e.g. `+=` with an
                // `int64` value) fail with GS0129. In that case preserve the
                // developer's declared type so the binding keeps the intended type.
                var type GTypeReference? = nil
                if hasExplicitType {
                    let declaredLocal ILocalSymbol? = this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
                    let emitType = this.LocalDeclarationEmitsTypeClause(
                        declaration!!,
                        declarator,
                        initializer != nil,
                        localAcceptsNil,
                        out var declaredType
                    )
                    if emitType {
                        // Issue #4045: an explicitly named delegate is a nominal
                        // CLR type, even when it comes from metadata. Preserve
                        // that identity instead of inferring an equivalent
                        // System.Action/Func structural arrow at runtime.
                        type = if declaredType != nil {
                            this.typeMapper.MapExplicitType(
                                declaredType,
                                this.context,
                                declaration!!.Type.GetLocation()
                            )
                        } else {
                            default(GTypeReference?)
                        }
                        if !this.IsEnumerateOnlyNullableElementArrayLocal(declaredLocal) {
                            type = this.PromoteObliviousContainerStorage(
                                type,
                                this.context.GetDeclaredSymbol(declarator)
                            )
                            if type != nil &&
                                declaredType != nil &&
                                declarator.Initializer?.Value is {} explicitInit &&
                                SymbolEqualityComparer.Default.Equals(
                                    declaredType,
                                    this.context.GetRawCSharpExpressionType(
                                        explicitInit,
                                        RawRoslynTypeReason.SyntaxDispatch
                                    )
                                ) &&
                                this.ObliviousValuePositions(explicitInit) is {} explicitInitPositions &&
                                explicitInitPositions.Nullable.Count > 0 {
                                let nestedPositions = HashSet[string](
                                    explicitInitPositions.Nullable,
                                    System.StringComparer.Ordinal
                                )
                                nestedPositions.Remove("")
                                if declaredLocal != nil {
                                    nestedPositions.RemoveWhere(
                                        (position string) -> !this
                                            .ObliviousContainerFlowState()
                                            .AllowsPosition(declaredLocal, position)
                                    )
                                }
                                if nestedPositions.Count > 0 {
                                    type = PromoteNestedPositions(type, declaredType, nestedPositions, "")
                                }
                            }
                            if declaredType != nil &&
                                Unparenthesize(declarator.Initializer?.Value) is LambdaExpressionSyntax{
                                    Body: InvocationExpressionSyntax materializer
                                } &&
                                this.IsWidenedLocalListMaterialization(materializer, arraySink: false) {
                                type = PromoteNestedPositions(
                                    type,
                                    declaredType,
                                    HashSet[string](StringComparer.Ordinal){"0.0"},
                                    ""
                                )
                            }
                        }
                        // Issue #1072: a non-nullable reference/array local that is
                        // null-checked or null-assigned in its scope is really nullable.
                        if this.context.GetDeclaredSymbol(declarator) is ILocalSymbol localSymbol {
                            type = this.PromoteIfUsedAsNullable(type, localSymbol)
                            if localAcceptsNil ||
                                this.ObliviousFlowLocalHasNullableTopLevel(localSymbol) ||
                                (
                                    declarator.Initializer?.Value is {} localInitializer &&
                                        IsNullOrSuppressedNull(localInitializer) &&
                                        TranslationContext
                                            .GetRawCSharpLocalType(localSymbol, RawRoslynTypeReason.SyntaxDispatch)
                                            .IsReferenceType
                                ) {
                                type = MakeNullable(type)
                            }
                        }
                    }
                } else if initializer != nil &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol fixedGenericLocal &&
                    this.GenericLocalStorageIsFixed(fixedGenericLocal) {
                    type = this.typeMapper.MapEventType(
                        NullabilityImportAdapter.WithDeclaredNonNull(
                            TranslationContext.GetRawCSharpLocalType(
                                fixedGenericLocal,
                                RawRoslynTypeReason.SyntaxDispatch
                            )
                        ),
                        this.context,
                        declaration!!.Type.GetLocation()
                    )
                } else if initializer != nil &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol containerLocal &&
                    this.StoresObliviousContainerElements(containerLocal) &&
                    !(
                        Unparenthesize(declarator.Initializer!!.Value) is ArrayCreationExpressionSyntax &&
                            !this.InferredLocalDeclarationIsNullable(containerLocal)
                    ) {
                    // Issue #5537: an inferred local that is also assigned an imported
                    // oblivious container states the nullable positions of its storage.
                    let storedType ITypeSymbol = NullabilityImportAdapter.WithDeclaredNonNull(
                        (
                            this.context.GetRawCSharpExpressionType(
                                declarator.Initializer!!.Value,
                                RawRoslynTypeReason.SyntaxDispatch
                            ) ??
                                TranslationContext.GetRawCSharpLocalType(
                                    containerLocal,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                        )
                    )
                    type = this.PromoteObliviousContainerStorage(
                        this.typeMapper.MapExplicitType(storedType, this.context, declaration!!.Type.GetLocation()),
                        containerLocal
                    )
                    // The outer nullability keeps the existing inferred-local decision.
                    if this.InferredLocalDeclarationIsNullable(containerLocal) &&
                        !this.InferredContainerCastIsExplicitlyNonNull(containerLocal, declarator.Initializer!!.Value) {
                        type = MakeNullable(type)
                    }
                } else if initializer != nil &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol storedLocal &&
                    this.StoredValueContractRequiresType(storedLocal) {
                    type = this.PromoteIfUsedAsNullable(
                        this.MapInferredLocalDeclarationType(storedLocal, declaration!!.Type.GetLocation()),
                        storedLocal
                    )
                } else if initializer != nil &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol inferredLocal &&
                    this.InferredLocalDeclarationIsNullable(inferredLocal) {
                    // Issue #1072/#2305 (inferred-type form): a `var x = e` local
                    // whose uses prove it nullable needs an explicit `T?`.
                    // Otherwise G# may re-infer a non-null type from `e`, making a
                    // later nil check fail GS0129.
                    //
                    // Issue #3907: map through MapEventType, not Map. The C#
                    // author wrote no type here at all — the clause exists only
                    // to carry the `?` — so the spelling must be one G# accepts
                    // for the initializer's own type. `Map` erases a DELEGATE to
                    // its structural arrow type (`EventHandler<T>` becomes
                    // `(object?, T) -> void`), and in G# those are different
                    // types: the conversion between them exists but is
                    // EXPLICIT, so the emitted `let h ((object?, T) -> void)? =
                    // <delegate>` failed with GS0156. MapEventType keeps the
                    // nominal delegate name for exactly the reason it already
                    // documents — structurally equivalent delegates are not
                    // interchangeable — and falls through to Map unchanged for
                    // every non-delegate type, so only this shape moves.
                    var inferredBaseType = this.MapInferredLocalDeclarationType(
                        inferredLocal,
                        declaration!!.Type.GetLocation()
                    )
                    let initPositions = this.ObliviousValuePositions(declarator.Initializer!!.Value)
                    if inferredBaseType != nil && initPositions != nil && initPositions.Nullable.Count > 0 {
                        let nestedPositions = HashSet[string](initPositions.Nullable, System.StringComparer.Ordinal)
                        nestedPositions.Remove("")
                        if nestedPositions.Count > 0 {
                            let storedInitType ITypeSymbol = this.context.GetRawCSharpExpressionType(
                                declarator.Initializer!!.Value,
                                RawRoslynTypeReason.SyntaxDispatch
                            ) ??
                                TranslationContext.GetRawCSharpLocalType(
                                    inferredLocal,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                            inferredBaseType = PromoteNestedPositions(
                                inferredBaseType,
                                storedInitType,
                                nestedPositions,
                                ""
                            )
                        }
                    }
                    type = MakeNullable(inferredBaseType)
                } else if initializer != nil &&
                    (
                        (
                            declarator.Initializer!!.Value is BaseObjectCreationExpressionSyntax and
                                {ArgumentList: {Arguments: {Count: 1}}}
                        ) ||
                            this
                                .context
                                .SemanticModel
                                .GetMemberGroup(Unparenthesize(declarator.Initializer!!.Value)!!)
                                .Length > 0
                    ) &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol delegateInferredLocal &&
                    TranslationContext.GetRawCSharpLocalType(
                        delegateInferredLocal,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is INamedTypeSymbol namedDelegateLocalType &&
                    namedDelegateLocalType.TypeKind == TypeKind.Delegate {
                    // Issue #4127/#4129 (self-hosting regression, #3501):
                    // decomposed into a designation (`is ILocalSymbol
                    // delegateInferredLocal`) plus a separate, PLAIN enum
                    // comparison (`namedDelegateLocalType.TypeKind ==
                    // TypeKind.Delegate`) — not a nested `{ Type:
                    // INamedTypeSymbol { TypeKind: TypeKind.Delegate } }`
                    // property pattern — because gsc's pattern matcher does
                    // not reliably evaluate a property pattern containing an
                    // enum-constant sub-pattern against an
                    // imported-interface-typed scrutinee (`ILocalSymbol.Type`
                    // is declared `ITypeSymbol`) once this exact translator
                    // source is itself translated to G# and compiled by gsc
                    // — the self-hosting pipeline issue #4116 exists to fix.
                    // See CSharpTypeMapper.MapEventType and
                    // CSharpToGSharpTranslator.Constructors.cs's
                    // `explicitlyNamedDelegate` for the same workaround
                    // already applied elsewhere in this translator (issue
                    // #4153's own repro isolates the trigger to the enum
                    // sub-pattern alone).
                    //
                    // Issue #4116: a `var`-typed local initialized by a
                    // delegate-CREATION expression (`var handler = new
                    // Action(() => counter++);`) can lose its C# delegate
                    // identity entirely. TranslateObjectCreation unwraps
                    // `new SomeDelegate(lambda)` straight to the bare lambda
                    // argument (G# has no delegate-wrapper constructor to
                    // keep), and a `var` local — unlike an EXPLICITLY typed
                    // one (`EventHandler handler = ...`, issue #4045, handled
                    // by the `hasExplicitType` branch above) — has no OTHER
                    // place in the emitted G# that still carries the C#
                    // delegate type forward. Left un-annotated, G# infers the
                    // arrow lambda's type from its own BODY instead: a VOID
                    // delegate whose lambda body is a value-producing
                    // expression (e.g. `counter++` — G# models
                    // increment/decrement as value-producing, ADR-0115 §B /
                    // gsc issue #1027) infers a non-void `Func&lt;T&gt;`
                    // rather than the source's `Action`, and a
                    // reflection-based `MethodInfo.Invoke` against the real
                    // (`Action`-typed) parameter then rejects it outright.
                    // This is the same nominal-identity-preservation rule
                    // already applied to an explicit local's declared type, a
                    // `typeof(...)` operand (issue #4113), and an explicit
                    // generic type argument (issue #4113) — MapExplicitType,
                    // not the general structurally-canonicalizing Map.
                    //
                    // Scoped to exactly this shape (an object-CREATION
                    // initializer, the one TranslateObjectCreation unwraps):
                    // a `var` local initialized by a BARE lambda (`var f = (x
                    // int32 = 10) => x * 2;`, no wrapping delegate
                    // constructor at all) loses nothing — there is no unwrap
                    // step to discard information — and must keep the
                    // idiomatic unannotated arrow form (issue #1901's own
                    // coverage pins this; a broader condition here
                    // regressed it).
                    //
                    // Method-group initializers (`var f = obj.M;`) likewise
                    // need a target delegate type in G# (GS0582).
                    type = this.typeMapper.MapExplicitType(
                        namedDelegateLocalType,
                        this.context,
                        declaration!!.Type.GetLocation()
                    )
                    if type is ArrowTypeReference inferredArrow &&
                        Unparenthesize(declarator.Initializer!!.Value) is {} unwrappedMethodGroup &&
                        this.context.SemanticModel.GetMemberGroup(unwrappedMethodGroup).Length > 0 &&
                        this.context.GetSymbolInfo(unwrappedMethodGroup).Symbol is IMethodSymbol methodGroupTarget {
                        let parameterList = inferredArrow.ParameterTypes.ToList()
                        var parameterTypes IReadOnlyList[GTypeReference] = parameterList
                        var parametersChanged = false
                        if parameterList.Count == methodGroupTarget.Parameters.Length {
                            let updatedParameters = List[GTypeReference](parameterList.Count)
                            for var i = 0; i < parameterList.Count; i++ {
                                let parameterType = parameterList[i]
                                if !parameterType.IsNullable &&
                                    this.ShouldPromoteToNullableReference(methodGroupTarget.Parameters[i]) {
                                    updatedParameters.Add(MakeNullable(parameterType)!!)
                                    parametersChanged = true
                                } else {
                                    updatedParameters.Add(parameterType)
                                }
                            }
                            if parametersChanged {
                                parameterTypes = updatedParameters
                            }
                        }
                        let returnList = inferredArrow.ReturnTypes.ToList()
                        var returnTypes IReadOnlyList[GTypeReference] = returnList
                        var returnsChanged = inferredArrow.IsAsync
                        if methodGroupTarget.ReturnsVoid {
                            if returnList.Count != 0 {
                                returnTypes = List[GTypeReference]()
                                returnsChanged = true
                            }
                        } else if this.MapDelegateLikeReturnType(
                            methodGroupTarget,
                            isAsync: false,
                            declaration!!.Type.GetLocation()
                        ) is {} mappedMethodReturn {
                            returnTypes = List[GTypeReference]{mappedMethodReturn}
                            returnsChanged = true
                        }
                        if parametersChanged || returnsChanged {
                            type = ArrowTypeReference(parameterTypes, returnTypes, isAsync: false){
                                IsNullable = inferredArrow.IsNullable
                            }
                        }
                    }
                }
                // Keep nullable tuple storage even when the initializer is non-null.
                if (binding == BindingKind.Var || hasExplicitType) &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol tupleStorage &&
                    TranslationContext
                        .GetRawCSharpLocalType(tupleStorage, RawRoslynTypeReason.SyntaxDispatch)
                        .TypeKind != TypeKind.Delegate &&
                    (
                        TranslationContext.GetRawCSharpLocalType(
                            tupleStorage,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is INamedTypeSymbol{IsTupleType: true} ||
                            ObliviousNullabilityAnalyzer.HasNestedTupleSlots(
                                TranslationContext.GetRawCSharpLocalType(
                                    tupleStorage,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                            )
                    ) {
                    var mapped = type ??
                        this.typeMapper.MapExplicitType(
                            TranslationContext.GetRawCSharpLocalType(tupleStorage, RawRoslynTypeReason.SyntaxDispatch),
                            this.context,
                            declaration!!.Type.GetLocation()
                        )
                    if type == nil &&
                        CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                            TranslationContext.GetRawCSharpLocalType(tupleStorage, RawRoslynTypeReason.SyntaxDispatch)
                        ) {
                        mapped = CSharpTypeMapper.WithNullable(
                            mapped,
                            this.InferredLocalDeclarationIsNullable(tupleStorage)
                        )
                    }
                    var promoted = this.PromoteTupleDeclarationIfTainted(
                        mapped,
                        TranslationContext.GetRawCSharpLocalType(tupleStorage, RawRoslynTypeReason.SyntaxDispatch),
                        tupleStorage
                    )
                    var widenedTupleNeedsExplicitType = false
                    if IsImplicitlyTypedLocal(tupleStorage) {
                        promoted = this.PromoteTupleStorageForWidenedGenericLocals(
                            promoted,
                            tupleStorage,
                            out widenedTupleNeedsExplicitType
                        )
                    }
                    if type != nil ||
                        widenedTupleNeedsExplicitType ||
                        !object.ReferenceEquals(mapped, promoted) ||
                        !SymbolEqualityComparer.IncludeNullability.Equals(
                            NullabilityImportAdapter.WithDeclaredOblivious(
                                TranslationContext.GetRawCSharpLocalType(
                                    tupleStorage,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                            ),
                            if this.context.GetRawCSharpExpressionType(
                                declarator.Initializer!!.Value,
                                RawRoslynTypeReason.SyntaxDispatch
                            ) is {} __nonNullType {
                                NullabilityImportAdapter.WithDeclaredOblivious(__nonNullType)
                            } else {
                                default(ITypeSymbol?)
                            }
                        ) {
                        type = promoted
                    }
                }
                // Issue #5602: the initializer is a store into the storage that the
                // declaration emits. A type clause fixes that storage, so a promoted
                // value gets the bridge that an assignment to the local gets. Without
                // a clause, G# infers the storage from the initializer.
                if bridgeTarget != nil {
                    initializer = this.ForgiveNullableReferenceValue(
                        declarator.Initializer!!.Value,
                        initializer,
                        bridgeTargetType,
                        bridgeTarget,
                        includePromotedValue: type != nil || isSharedCaptureCell
                    )
                }
                // Issue #4709: gsc does not track field-by-field definite assignment of
                // structs, so an uninitialized struct local that is written through its
                // fields needs an explicit default initializer to satisfy `ref` uses.
                if !isSharedCaptureCell &&
                    initializer == nil &&
                    type != nil &&
                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol uninitializedStructLocal &&
                    this.RequiresStructFieldWiseDefaultInitializer(uninitializedStructLocal) {
                    initializer = DefaultValueExpression(type)
                }
                // Issue #5561: record whether the emitted storage accepts nil.
                if this.context.GetDeclaredSymbol(declarator) is ILocalSymbol storageLocal &&
                    (type != nil || initializer != nil) {
                    this.InvalidateLocalPromotedValue(storageLocal)
                    if type != nil {
                        this.state.EmittedLocalTypeClauses.Add(storageLocal)
                    }
                    this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(
                        storageLocal,
                        if type != nil {
                            type.IsNullable
                        } else if this.GenericLocalStorageIsFixed(storageLocal) {
                            false
                        } else {
                            // G# infers the type from the emitted initializer; only an
                            // initializer that is certainly non-null fixes non-null storage.
                            !this.GSharpExpressionIsStaticallyNonNull(declarator.Initializer?.Value, initializer)
                        }
                    )
                }
                // Issue #4356: record the emitted G# nullability of this local
                // (analyzer mode), for every later read of it.
                if this.context.GetDeclaredSymbol(declarator) is ILocalSymbol storedLocal {
                    type = this.PromoteStoredValueContract(type, storedLocal)
                }
                if (
                    type is ArrayTypeReference{Rank: 1, ElementType: {IsNullable: true}} ||
                        (
                            type is NamedTypeReference{TypeArguments: {Count: 1}} namedLocalType &&
                                namedLocalType.TypeArguments[0].IsNullable
                        )
                ) &&
                    initializer != nil &&
                    declarator.Initializer?.Value is {} initExpr {
                    let localTargetType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                        (this.context.GetDeclaredSymbol(declarator) as ILocalSymbol),
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    initializer = this.TryBridgeNonNullMetadataArrayToWidenedArrayTarget(
                        initExpr,
                        initializer,
                        localTargetType,
                        this.context.GetDeclaredSymbol(declarator),
                        emittedTargetType: type
                    )
                }
                if isSharedCaptureCell &&
                    this.BuildSharedCaptureCellType(
                        captureCell,
                        declaration!!.Type.GetLocation(),
                        explicitElementType: type
                    ) is {} cellType {
                    let elementType = captureCell.ElementType
                    if elementType != nil && declaredCellLocal != nil {
                        this.InvalidateLocalPromotedValue(declaredCellLocal)
                        this.state.EmittedLocalTypeClauses.Add(declaredCellLocal)
                        this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(declaredCellLocal, elementType.IsNullable)
                    }
                    this.RecordEmittedLocalNullability(
                        declaredCellLocal,
                        elementType,
                        declarator.Initializer?.Value,
                        initializer
                    )
                    if selfReferencingCell && initializer != nil {
                        results.Add(
                            LocalDeclarationStatement(
                                BindingKind.Let,
                                captureCell.CellName,
                                type: nil,
                                BuildConstruction(cellType, []GExpression{})
                            )
                        )
                        if selfRefInitPrologue != nil && selfRefInitPrologue.Count > 0 {
                            results.AddRange(selfRefInitPrologue)
                        }
                        results.Add(
                            AssignmentStatement(
                                MemberAccessExpression(IdentifierExpression(captureCell.CellName), "Value"),
                                initializer
                            )
                        )
                    } else {
                        let cellArguments = if initializer != nil {
                            []GExpression{initializer}
                        } else {
                            []GExpression{}
                        }
                        results.Add(
                            LocalDeclarationStatement(
                                BindingKind.Let,
                                captureCell.CellName,
                                type: nil,
                                BuildConstruction(cellType, cellArguments)
                            )
                        )
                    }
                    continue
                }
                if selfRefInitPrologue != nil && selfRefInitPrologue.Count > 0 {
                    results.AddRange(selfRefInitPrologue)
                }
                this.RecordEmittedLocalNullability(
                    this.context.GetDeclaredSymbol(declarator) as ILocalSymbol,
                    type,
                    declarator.Initializer?.Value,
                    initializer
                )
                results.Add(
                    LocalDeclarationStatement(
                        binding,
                        this.EmittedName(declarator, declarator.Identifier),
                        type,
                        initializer,
                        isUsing: isUsing,
                        isAwait: isAwait
                    )
                )
            }
            return results
        }

        private func LocalInitializerMakesStorageNullable(
            local ILocalSymbol,
            initializer ExpressionSyntax
        ) bool -> TranslationContext
            .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
            .IsReferenceType &&
            !this
                .context
                .SemanticModel
                .GetNullableContext(initializer.SpanStart)
                .HasFlag(NullableContext.AnnotationsEnabled) &&
            (
                (
                    ObliviousLocalPreservesFlowTopLevel(local, initializer, this.context.SemanticModel) &&
                        (
                            this.ReadsObliviousContainerStorageElement(initializer) ||
                                this.ObliviousFlowLocalHasNullableTopLevel(local)
                        )
                ) ||
                    (
                        (
                            this.context.IsFlowNullable(initializer) ||
                                ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                                    this.context.GetSymbolInfo(initializer).Symbol,
                                    this.context.Compilation
                                ) ||
                                this.ShouldPromoteToNullableReference(this.context.GetSymbolInfo(initializer).Symbol)
                        ) &&
                            ObliviousNullabilityAnalyzer.IsSemanticallyNullableInitializer(
                                initializer,
                                this.context.SemanticModel
                            )
                    )
            )

        private func LocalInitializerMakesStorageNullable(local ILocalSymbol) bool -> local
            .DeclaringSyntaxReferences
            .FirstOrDefault()
            ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} &&
            this.LocalInitializerMakesStorageNullable(local, initializer)

        /// Issue #1072/#2305/#3771/#4445: whether a `var` local's emitted G#
        /// declaration is widened to `T?`.
        /// @remarks This is the single rule shared by the declaration site (which emits the
        /// explicit `T?` clause) and by the assignment-RHS forgiveness, which
        /// must NOT bridge an assignment into a target that is nullable in G#:
        /// unlike C#'s erased `!`, G#'s `!!` is a checked assertion that
        /// THROWS on nil.
        private func InferredLocalDeclarationIsNullable(local ILocalSymbol) bool {
            if this.GenericLocalStorageIsFixed(local) {
                return false
            }
            if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, local) ||
                this.ShouldPromoteToNullableReference(local) ||
                (
                    IsAnnotatedNullableReference(
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                        this.IsUsedAsNullable(local, this.GetNullabilityScope(local))
                ) {
                return true
            }
            return this.InferredLocalDefaultRequiresTypedDeclaration(local)
        }

        private func MapInferredLocalDeclarationType(local ILocalSymbol, location Location) GTypeReference? {
            if this.effectiveTypes.TryGetProjectedLocalType(local, out var projectedLocalType) &&
                projectedLocalType is INamedTypeSymbol {
                return this.typeMapper.MapProjectedSignatureType(projectedLocalType, this.context, location)
            }
            var mapped = this.GetDeconstructedTupleStorageType(local) ??
                this.typeMapper.MapEventType(
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                    this.context,
                    location
                )
            let initializer = this.GetInferredLocalInitializer(local, out _, out _)
            if initializer != nil &&
                SymbolEqualityComparer.Default.Equals(
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                    this.context.GetRawCSharpExpressionType(initializer, RawRoslynTypeReason.SyntaxDispatch)
                ) {
                mapped = this.PromoteCreationTupleArguments(
                    mapped,
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                    initializer
                )
                if initializer is ArrayCreationExpressionSyntax creation &&
                    TranslationContext.GetRawCSharpLocalType(
                        local,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is IArrayTypeSymbol createdArray &&
                    mapped is ArrayTypeReference mappedCreation &&
                    this.MapArrayCreationElementType(creation) is {} createdElement {
                    mapped = ArrayTypeReference(createdElement, createdArray.Rank){
                        IsNullable = mappedCreation.IsNullable
                    }
                }
            }
            let source = if initializer != nil {
                this.context.GetSymbolInfo(initializer).Symbol
            } else {
                default(ISymbol?)
            }
            if source != nil &&
                SymbolEqualityComparer.Default.Equals(
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                    ObliviousNullabilityAnalyzer.SymbolValueType(source)
                ) {
                mapped = this.PromoteIfUsedAsNullable(mapped, source)
            }
            if TranslationContext.GetRawCSharpLocalType(
                local,
                RawRoslynTypeReason.SyntaxDispatch
            ) is IArrayTypeSymbol array &&
                mapped is ArrayTypeReference mappedArray &&
                this.TryResolveLocalWidenedImplicitArrayInitializer(
                    local,
                    out var depth,
                    HashSet[ILocalSymbol](SymbolEqualityComparer.Default)
                ) is {} origin {
                let element = if depth == 0 {
                    this.PromoteInferredDelegateArrayElementType(mappedArray.ElementType, array.ElementType, origin)
                } else {
                    let component = this.GetImplicitArrayComponent(origin)
                    this.PromoteImplicitArrayLevel(
                        mappedArray.ElementType,
                        array.ElementType,
                        origin,
                        component.Levels,
                        component.Depth + depth
                    )
                }
                if element != nil && !object.ReferenceEquals(element, mappedArray.ElementType) {
                    mapped = ArrayTypeReference(element, mappedArray.Rank){IsNullable = mappedArray.IsNullable}
                }
            }
            if TranslationContext.GetRawCSharpLocalType(
                local,
                RawRoslynTypeReason.SyntaxDispatch
            ) is IArrayTypeSymbol &&
                mapped is ArrayTypeReference promotedFreshArray &&
                !promotedFreshArray.ElementType.IsNullable &&
                this.IsFreshLocalArrayPromotedToNullableElement(local) {
                mapped = ArrayTypeReference(MakeNullable(promotedFreshArray.ElementType)!!, promotedFreshArray.Rank){
                    IsNullable = promotedFreshArray.IsNullable
                }
            }
            return this.PromoteIfUsedAsNullable(mapped, local)
        }

        private func ExplicitGenericLocalNeedsNullableStorage(local ILocalSymbol) bool {
            if !GenericLocalStorageCanVary(local) || IsImplicitlyTypedLocal(local) {
                return false
            }
            let evaluation = this.genericLocalStorageEvaluation
            if evaluation != nil && evaluation.TryGetValue(local, out var evaluating) {
                let root = evaluating.Root()
                return root.HasDefault && !root.IsFixed
            }
            this.EnsureGenericLocalStorageContracts(local)
            return this.state.GenericLocalStorageNullable.TryGetValue(local, out var nullable) && nullable
        }

        private func GenericLocalStorageIsFixed(local ILocalSymbol) bool {
            if !GenericLocalStorageCanVary(local) {
                return false
            }
            let evaluation = this.genericLocalStorageEvaluation
            if evaluation != nil && evaluation.TryGetValue(local, out var evaluating) {
                this.TryGetEvaluatingGenericLocalStorage(local, out _)
                return evaluating.Root().HasExplicit && evaluating.Root().IsFixed
            }
            this.EnsureGenericLocalStorageContracts(local)
            return this.state.FixedGenericLocalStorage.Contains(local)
        }

        private func GenericLocalStorageCanVary(local ILocalSymbol) bool -> TranslationContext.GetRawCSharpLocalType(
            local,
            RawRoslynTypeReason.SyntaxDispatch
        ) is ITypeParameterSymbol &&
            CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
            ) &&
            local.RefKind == RefKind.None &&
            (
                if IsImplicitlyTypedLocal(local) {
                    !this.InferredLocalHasIndependentlyNullableStorage(local)
                } else {
                    !NullabilityImportAdapter.IsDeclaredNullable(
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                    )
                }
            )

        private func PromoteTupleStorageForWidenedGenericLocals(
            mapped GTypeReference?,
            tupleStorage ILocalSymbol,
            out requiresExplicitType bool
        ) GTypeReference? {
            requiresExplicitType = false
            if mapped == nil ||
                TranslationContext.GetRawCSharpLocalType(
                    tupleStorage,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is not INamedTypeSymbol{IsTupleType: true} tupleType ||
                !MentionsTypeParameter(tupleType) {
                return mapped
            }
            let scope_ = this.GetNullabilityScope(tupleStorage)
            if scope_ == nil {
                return mapped
            }
            if scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                if !this.context.Compilation.ContainsSyntaxTree(scope_.SyntaxTree) {
                    return mapped
                }
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                return this.PromoteTupleStorageForWidenedGenericLocals(mapped, tupleStorage, out requiresExplicitType)
            }
            let executable = scope_
                .AncestorsAndSelf()
                .LastOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                ) ??
                scope_
            let index = this.GetProjectionConsumerIndex(executable)
            if !index.TryGetValue(tupleStorage, out var uses) {
                return mapped
            }
            let widenedPositions = HashSet[string](StringComparer.Ordinal)
            for use in uses.OfType[IdentifierNameSyntax]() {
                let targetNode = WalkUpParentheses(use)
                if targetNode.Parent is AssignmentExpressionSyntax assignment &&
                    assignment.Left == targetNode &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                    this.CollectWidenedGenericTuplePositions(assignment.Right, tupleType, "", widenedPositions)
                }
            }
            if widenedPositions.Count == 0 {
                return mapped
            }
            requiresExplicitType = true
            return PromoteNestedPositions(mapped, tupleType, widenedPositions, "")
        }

        private func CollectWidenedGenericTuplePositions(
            expression ExpressionSyntax?,
            expectedType ITypeSymbol,
            prefix string,
            widenedPositions HashSet[string]
        ) {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return
            }
            if unwrapped is TupleExpressionSyntax tuple &&
                expectedType is INamedTypeSymbol{IsTupleType: true} expectedTuple &&
                tuple.Arguments.Count == expectedTuple.TupleElements.Length {
                for var i = 0; i < tuple.Arguments.Count; i++ {
                    let elemPos = if prefix.Length == 0 {
                        TupleElementPosition(i)
                    } else {
                        prefix + "." + TupleElementPosition(i)
                    }
                    let elemType = TranslationContext.GetRawCSharpFieldType(
                        expectedTuple.TupleElements[i],
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    let elemExpr = tuple.Arguments[i].Expression
                    if elemType is INamedTypeSymbol{IsTupleType: true} {
                        this.CollectWidenedGenericTuplePositions(elemExpr, elemType, elemPos, widenedPositions)
                    } else if CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(elemType) &&
                        this.ExpressionReadsWidenedGenericLocal(elemExpr) {
                        widenedPositions.Add(elemPos)
                    }
                }
            }
        }

        private func ExpressionReadsWidenedGenericLocal(expression ExpressionSyntax?) bool {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return false
            }
            if this.ComposedValueOperands(unwrapped) is {} operands {
                for operand in operands {
                    if this.ExpressionReadsWidenedGenericLocal(operand) {
                        return true
                    }
                }
                return false
            }
            if this.context.GetSymbolInfo(unwrapped).Symbol is ILocalSymbol local {
                return this.ExplicitGenericLocalNeedsNullableStorage(local) ||
                    (IsImplicitlyTypedLocal(local) && this.InferredLocalDeclarationIsNullable(local))
            }
            return false
        }

        private func WalkUpParentheses(node SyntaxNode) SyntaxNode {
            var current = node
            while current.Parent is ParenthesizedExpressionSyntax parenthesized {
                current = parenthesized
            }
            return current
        }

        private func InferredLocalHasIndependentlyNullableStorage(local ILocalSymbol) bool {
            if this.state.IndependentlyNullableInferredLocals.TryGetValue(local, out var cached) {
                return cached
            }
            let discovered = HashSet[ILocalSymbol](SymbolEqualityComparer.Default)
            let exploreQueue = Queue[ILocalSymbol]()
            let dependents = Dictionary[ILocalSymbol, List[ILocalSymbol]](SymbolEqualityComparer.Default)
            let nullable = HashSet[ILocalSymbol](SymbolEqualityComparer.Default)
            let propagateQueue = Queue[ILocalSymbol]()
            let MarkNullable = func(target ILocalSymbol) {
                if nullable.Add(target) {
                    propagateQueue.Enqueue(target)
                }
            }
            let DrainPropagate = func() {
                while propagateQueue.TryDequeue(out var source) {
                    this.localStorageScanWork++
                    if dependents.TryGetValue(source, out var listeners) {
                        for listener in listeners {
                            this.localStorageScanWork++
                            MarkNullable(listener)
                        }
                    }
                }
            }
            discovered.Add(local)
            exploreQueue.Enqueue(local)
            while exploreQueue.TryDequeue(out var current) {
                DrainPropagate()
                if nullable.Contains(current) {
                    continue
                }
                this.localStorageScanWork++
                let dependencies = List[ILocalSymbol]()
                let seenContainers = Dictionary[
                    ILocalSymbol,
                    List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]
                ](SymbolEqualityComparer.Default)
                if this.CollectInferredLocalIndependentlyNullableOrigins(
                    current,
                    nullable,
                    dependencies,
                    seenContainers
                ) {
                    MarkNullable(current)
                    DrainPropagate()
                    continue
                }
                let uniqueDeps = HashSet[ILocalSymbol](SymbolEqualityComparer.Default)
                for dep in dependencies {
                    if !uniqueDeps.Add(dep) {
                        continue
                    }
                    if nullable.Contains(dep) {
                        MarkNullable(current)
                        DrainPropagate()
                        break
                    }
                    if !dependents.TryGetValue(dep, out var listeners) {
                        listeners = List[ILocalSymbol]()
                        dependents.Add(dep, listeners)
                    }
                    listeners.Add(current)
                    if discovered.Add(dep) {
                        exploreQueue.Enqueue(dep)
                    }
                }
            }
            DrainPropagate()
            for symbol in discovered {
                this.state.IndependentlyNullableInferredLocals[symbol] = nullable.Contains(symbol)
            }
            return nullable.Contains(local)
        }

        private func CollectInferredLocalIndependentlyNullableOrigins(
            local ILocalSymbol,
            nullable HashSet[ILocalSymbol],
            dependencies List[ILocalSymbol],
            seenContainers Dictionary[ILocalSymbol, List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]]
        ) bool {
            let syntax = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            if syntax is not VariableDeclaratorSyntax declarator {
                return NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                ) ||
                    ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, local)
            }
            if declarator.Initializer?.Value is {} initializer &&
                this.CollectExpressionIndependentlyNullableOrigins(
                    initializer,
                    nullable,
                    dependencies,
                    seenContainers
                ) {
                return true
            }
            let scope_ = this.GetNullabilityScope(local)
            if scope_ == nil {
                return false
            }
            if scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                if !this.context.Compilation.ContainsSyntaxTree(scope_.SyntaxTree) {
                    return false
                }
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                return this.CollectInferredLocalIndependentlyNullableOrigins(
                    local,
                    nullable,
                    dependencies,
                    seenContainers
                )
            }
            let executable = scope_
                .AncestorsAndSelf()
                .LastOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                ) ??
                scope_
            let index = this.GetProjectionConsumerIndex(executable)
            if !index.TryGetValue(local, out var uses) {
                return false
            }
            for use in uses.OfType[IdentifierNameSyntax]() {
                this.localStorageScanWork++
                let targetNode SyntaxNode = WalkUpParentheses(use)
                if targetNode.Parent is AssignmentExpressionSyntax assignment &&
                    assignment.Left == targetNode &&
                    (
                        assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                            assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression)
                    ) {
                    if this.CollectExpressionIndependentlyNullableOrigins(
                        assignment.Right,
                        nullable,
                        dependencies,
                        seenContainers
                    ) {
                        return true
                    }
                } else if targetNode.Parent is ArgumentSyntax argument &&
                    (
                        argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) ||
                            argument.RefKindKeyword.IsKind(SyntaxKind.RefKeyword)
                    ) {
                    if this.GetArgumentParameter(argument) is {} param &&
                        (
                            NullabilityImportAdapter.IsDeclaredNullable(
                                ObliviousNullabilityAnalyzer.SymbolDeclaredType(param)
                            ) ||
                                ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, param) ||
                                ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                                    param,
                                    this.context.Compilation
                                )
                        ) {
                        return true
                    }
                } else if this.CollectDeconstructionWriteIndependentlyNullableOrigins(
                    targetNode,
                    nullable,
                    dependencies,
                    seenContainers
                ) {
                    return true
                }
            }
            return false
        }

        private func CollectDeconstructionWriteIndependentlyNullableOrigins(
            targetNode SyntaxNode,
            nullable HashSet[ILocalSymbol],
            dependencies List[ILocalSymbol],
            seenContainers Dictionary[ILocalSymbol, List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]]
        ) bool {
            let indices = List[int32]()
            var current SyntaxNode = targetNode
            while current.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} argument {
                let idx = tuple.Arguments.IndexOf(argument)
                if idx < 0 {
                    return false
                }
                indices.Insert(0, idx)
                current = WalkUpParentheses(tuple)
            }
            if indices.Count == 0 ||
                current.Parent is not AssignmentExpressionSyntax assignment ||
                assignment.Left != current ||
                !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return false
            }
            var rhs ExpressionSyntax? = assignment.Right
            for idx in indices {
                var unwrappedRhs = Unparenthesize(rhs)
                if unwrappedRhs is TupleExpressionSyntax rhsTuple && idx >= 0 && idx < rhsTuple.Arguments.Count {
                    rhs = rhsTuple.Arguments[idx].Expression
                } else {
                    rhs = nil
                    break
                }
            }
            if rhs != nil {
                return this.CollectExpressionIndependentlyNullableOrigins(rhs, nullable, dependencies, seenContainers)
            }
            // GetTupleSlot consumes paths innermost-first, while indices is built outermost-first.
            indices.Reverse()
            let slotType = GetTupleSlot(
                this.context.GetRawCSharpExpressionType(assignment.Right, RawRoslynTypeReason.SyntaxDispatch),
                indices
            )
            return NullabilityImportAdapter.IsDeclaredNullable(slotType)
        }

        private func InferredLocalHasNonInitializerWrite(local ILocalSymbol) bool {
            let scope_ = this.GetNullabilityScope(local)
            if scope_ == nil {
                return false
            }
            if scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                if !this.context.Compilation.ContainsSyntaxTree(scope_.SyntaxTree) {
                    return false
                }
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                return this.InferredLocalHasNonInitializerWrite(local)
            }
            let executable = scope_
                .AncestorsAndSelf()
                .LastOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                ) ??
                scope_
            let index = this.GetProjectionConsumerIndex(executable)
            if !index.TryGetValue(local, out var uses) {
                return false
            }
            for use in uses.OfType[IdentifierNameSyntax]() {
                let targetNode SyntaxNode = WalkUpParentheses(use)
                if targetNode.Parent is AssignmentExpressionSyntax assignment && assignment.Left == targetNode {
                    return true
                }
                if targetNode.Parent is ArgumentSyntax argument &&
                    (
                        argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) ||
                            argument.RefKindKeyword.IsKind(SyntaxKind.RefKeyword)
                    ) {
                    return true
                }
                var current SyntaxNode = targetNode
                while current.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} {
                    current = WalkUpParentheses(tuple)
                }
                if current.Parent is AssignmentExpressionSyntax tupleAssignment &&
                    tupleAssignment.Left == current &&
                    Unparenthesize(current as ExpressionSyntax) is TupleExpressionSyntax {
                    return true
                }
            }
            return false
        }

        private func CollectExpressionIndependentlyNullableOrigins(
            expression ExpressionSyntax,
            nullable HashSet[ILocalSymbol],
            dependencies List[ILocalSymbol],
            seenContainers Dictionary[ILocalSymbol, List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]]
        ) bool {
            this.localStorageScanWork++
            var unwrapped ExpressionSyntax? = expression
            while (
                unwrapped is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.CheckedExpressionSyntax
            ) {
                unwrapped = switch unwrapped {
                    case parenthesized is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ParenthesizedExpressionSyntax: parenthesized.Expression
                    case checkedExpression is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .CheckedExpressionSyntax: checkedExpression.Expression
                    default: unwrapped
                }
            }
            if unwrapped == nil {
                return false
            }
            if IsNullOrSuppressedNull(unwrapped) {
                return true
            }
            if unwrapped is Microsoft.CodeAnalysis.CSharp.Syntax.DefaultExpressionSyntax typedDefault {
                return NullabilityImportAdapter.IsDeclaredNullable(
                    this.context.GetRawCSharpExpressionType(typedDefault.Type, RawRoslynTypeReason.SyntaxDispatch)
                )
            }
            if unwrapped is LiteralExpressionSyntax literal && literal.IsKind(SyntaxKind.DefaultLiteralExpression) {
                return false
            }
            if unwrapped is ConditionalAccessExpressionSyntax || unwrapped.IsKind(SyntaxKind.AsExpression) {
                return true
            }
            if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.CollectExpressionIndependentlyNullableOrigins(
                    coalesce.Right,
                    nullable,
                    dependencies,
                    seenContainers
                )
            }
            if this.ComposedValueOperands(unwrapped) is {} operands {
                for operand in operands {
                    if this.CollectExpressionIndependentlyNullableOrigins(
                        operand,
                        nullable,
                        dependencies,
                        seenContainers
                    ) {
                        return true
                    }
                }
                return false
            }
            if unwrapped is AssignmentExpressionSyntax assignment &&
                assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return this.CollectExpressionIndependentlyNullableOrigins(
                    assignment.Right,
                    nullable,
                    dependencies,
                    seenContainers
                )
            }
            let symbol = this.context.GetSymbolInfo(unwrapped).Symbol
            if symbol is ILocalSymbol otherLocal {
                if TranslationContext.GetRawCSharpLocalType(
                    otherLocal,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is not ITypeParameterSymbol {
                    return true
                }
                if !IsImplicitlyTypedLocal(otherLocal) {
                    return NullabilityImportAdapter.IsDeclaredNullable(
                        TranslationContext.GetRawCSharpLocalType(otherLocal, RawRoslynTypeReason.SyntaxDispatch)
                    )
                }
                if this.state.IndependentlyNullableInferredLocals.TryGetValue(otherLocal, out var cached) {
                    return cached
                }
                if nullable.Contains(otherLocal) {
                    return true
                }
                dependencies.Add(otherLocal)
                return false
            }
            if unwrapped is ElementAccessExpressionSyntax elementAccess {
                if symbol is IPropertySymbol indexer {
                    if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, indexer) ||
                        ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                            indexer.OriginalDefinition,
                            this.context.Compilation
                        ) ||
                        NullabilityImportAdapter.IsDeclaredNullable(
                            TranslationContext.GetRawCSharpPropertyType(
                                indexer.OriginalDefinition,
                                RawRoslynTypeReason.SyntaxDispatch
                            )
                        ) {
                        return true
                    }
                    if TranslationContext.GetRawCSharpPropertyType(
                        indexer.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is ITypeParameterSymbol elemTp &&
                        elemTp.TypeParameterKind == TypeParameterKind.Type &&
                        indexer
                            .OriginalDefinition
                            .ContainingType is INamedTypeSymbol{IsGenericType: true} containerType {
                        return this.CollectContainerElementIndependentlyNullableOrigins(
                            elementAccess.Expression,
                            containerType,
                            elemTp,
                            nullable,
                            dependencies,
                            seenContainers
                        )
                    }
                } else if this.context.GetRawCSharpExpressionType(
                    elementAccess.Expression,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is IArrayTypeSymbol receiverArray &&
                    this.context.GetRawCSharpExpressionType(
                        unwrapped,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is ITypeParameterSymbol actualArrElem {
                    let bareArrElem = NullabilityImportAdapter.WithDeclaredNonNull(actualArrElem)
                    let arrayPattern = this.context.Compilation.CreateArrayTypeSymbol(bareArrElem, receiverArray.Rank)
                    return this.CollectContainerElementIndependentlyNullableOrigins(
                        elementAccess.Expression,
                        arrayPattern,
                        bareArrElem as ITypeParameterSymbol,
                        nullable,
                        dependencies,
                        seenContainers
                    )
                }
            }
            if unwrapped is MemberAccessExpressionSyntax memberAccess &&
                symbol is {} memberSym &&
                (memberSym is IFieldSymbol or IPropertySymbol) {
                let canonicalMember ISymbol = (memberSym as IFieldSymbol)?.CorrespondingTupleField ?? memberSym
                if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, canonicalMember) ||
                    ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                        canonicalMember.OriginalDefinition,
                        this.context.Compilation
                    ) {
                    return true
                }
                if memberSym is IFieldSymbol tupleField &&
                    this.context.GetRawCSharpExpressionType(
                        memberAccess.Expression,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is INamedTypeSymbol{IsTupleType: true} tupleReceiver &&
                    this.context.GetRawCSharpExpressionType(
                        unwrapped,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is ITypeParameterSymbol actualTupleElem {
                    let bareElem = NullabilityImportAdapter.WithDeclaredNonNull(actualTupleElem) as ITypeParameterSymbol
                    if bareElem != nil &&
                        this.TryBuildSingleElementTuplePattern(
                            tupleReceiver,
                            tupleField,
                            bareElem,
                            out var tuplePattern
                        ) {
                        return this.CollectContainerElementIndependentlyNullableOrigins(
                            memberAccess.Expression,
                            tuplePattern,
                            bareElem,
                            nullable,
                            dependencies,
                            seenContainers
                        )
                    }
                }
                let declaredMemberType = switch memberSym {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    default: default(ITypeSymbol?)
                }
                if declaredMemberType is ITypeParameterSymbol memberTp &&
                    !NullabilityImportAdapter.IsDeclaredNullable(declaredMemberType) &&
                    memberTp.TypeParameterKind == TypeParameterKind.Type &&
                    memberSym.OriginalDefinition.ContainingType is INamedTypeSymbol{IsGenericType: true} containerType {
                    return this.CollectContainerElementIndependentlyNullableOrigins(
                        memberAccess.Expression,
                        containerType,
                        memberTp,
                        nullable,
                        dependencies,
                        seenContainers
                    )
                }
            }
            if symbol is {} memberSymbol && (memberSymbol is IParameterSymbol or IFieldSymbol or IPropertySymbol) {
                return NullabilityImportAdapter.IsDeclaredNullable(
                    ObliviousNullabilityAnalyzer.SymbolDeclaredType(memberSymbol)
                ) ||
                    ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, memberSymbol) ||
                    ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                        memberSymbol,
                        this.context.Compilation
                    )
            }
            if unwrapped is InvocationExpressionSyntax invocation && symbol is IMethodSymbol method {
                if NullabilityImportAdapter.IsDeclaredNullable(
                    ObliviousNullabilityAnalyzer.SymbolDeclaredType(method)
                ) ||
                    ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(method, this.context.Compilation) ||
                    this.DeclaredCallResultIsAnnotatedNullable(unwrapped) {
                    return true
                }
                let unreduced = method.ReducedFrom ?? method
                if TranslationContext.GetRawCSharpReturnType(
                    unreduced.OriginalDefinition,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is ITypeParameterSymbol returnParam {
                    if returnParam.TypeParameterKind == TypeParameterKind.Method {
                        return this.CollectCallArgumentIndependentlyNullableOrigins(
                            invocation,
                            method,
                            returnParam,
                            nullable,
                            dependencies,
                            seenContainers
                        )
                    }
                    if !method.IsStatic &&
                        method.ReducedFrom == nil &&
                        returnParam.TypeParameterKind == TypeParameterKind.Type &&
                        method
                            .OriginalDefinition
                            .ContainingType is INamedTypeSymbol{IsGenericType: true} containerType &&
                        invocation.Expression is MemberAccessExpressionSyntax methodAccess {
                        return this.CollectContainerElementIndependentlyNullableOrigins(
                            methodAccess.Expression,
                            containerType,
                            returnParam,
                            nullable,
                            dependencies,
                            seenContainers
                        )
                    }
                }
                return false
            }
            if unwrapped is AwaitExpressionSyntax awaited {
                if this.DeclaredAwaitedResultIsAnnotatedNullable(awaited) {
                    return true
                }
                if awaited.Expression is InvocationExpressionSyntax awaitedInv &&
                    this.context.GetSymbolInfo(awaitedInv).Symbol is IMethodSymbol awaitedMethod {
                    if NullabilityImportAdapter.IsDeclaredNullable(
                        GetEffectiveReturnType(
                            TranslationContext.GetRawCSharpReturnType(
                                awaitedMethod,
                                RawRoslynTypeReason.SyntaxDispatch
                            ),
                            isAsync: true
                        )
                    ) {
                        return true
                    }
                    if GetEffectiveReturnType(
                        TranslationContext.GetRawCSharpReturnType(
                            awaitedMethod.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isAsync: true
                    ) is ITypeParameterSymbol awaitedReturnParam {
                        if awaitedReturnParam.TypeParameterKind == TypeParameterKind.Method {
                            return this.CollectCallArgumentIndependentlyNullableOrigins(
                                awaitedInv,
                                awaitedMethod,
                                awaitedReturnParam,
                                nullable,
                                dependencies,
                                seenContainers
                            )
                        }
                        if !awaitedMethod.IsStatic &&
                            awaitedMethod.ReducedFrom == nil &&
                            awaitedReturnParam.TypeParameterKind == TypeParameterKind.Type &&
                            awaitedMethod
                                .OriginalDefinition
                                .ContainingType is INamedTypeSymbol{IsGenericType: true} containerType &&
                            awaitedInv.Expression is MemberAccessExpressionSyntax awaitedAccess {
                            return this.CollectContainerElementIndependentlyNullableOrigins(
                                awaitedAccess.Expression,
                                containerType,
                                awaitedReturnParam,
                                nullable,
                                dependencies,
                                seenContainers
                            )
                        }
                    }
                }
                return false
            }
            return NullabilityImportAdapter.IsDeclaredNullable(
                this.context.GetRawCSharpExpressionType(unwrapped, RawRoslynTypeReason.SyntaxDispatch)
            )
        }

        private func CollectContainerElementIndependentlyNullableOrigins(
            expr ExpressionSyntax?,
            declaredPattern ITypeSymbol?,
            targetTp ITypeParameterSymbol?,
            nullable HashSet[ILocalSymbol],
            dependencies List[ILocalSymbol],
            seenContainers Dictionary[ILocalSymbol, List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]]
        ) bool {
            this.localStorageScanWork++
            if expr == nil || declaredPattern == nil || targetTp == nil {
                return true
            }
            var unwrapped ExpressionSyntax? = expr
            while (
                unwrapped is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.CheckedExpressionSyntax
            ) {
                unwrapped = switch unwrapped {
                    case parenthesized is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ParenthesizedExpressionSyntax: parenthesized.Expression
                    case checkedExpression is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .CheckedExpressionSyntax: checkedExpression.Expression
                    default: unwrapped
                }
            }
            if unwrapped == nil {
                return true
            }
            if declaredPattern is ITypeParameterSymbol {
                return !SymbolEqualityComparer.Default.Equals(declaredPattern, targetTp) ||
                    this.CollectExpressionIndependentlyNullableOrigins(
                        unwrapped,
                        nullable,
                        dependencies,
                        seenContainers
                    )
            }
            if unwrapped is TupleExpressionSyntax tuple &&
                declaredPattern is INamedTypeSymbol{IsTupleType: true} tuplePattern &&
                tuple.Arguments.Count == tuplePattern.TupleElements.Length {
                for var i = 0; i < tuplePattern.TupleElements.Length; i++ {
                    let elementType = TranslationContext.GetRawCSharpFieldType(
                        tuplePattern.TupleElements[i],
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    if MentionsTypeParameter(elementType, targetTp) &&
                        this.CollectContainerElementIndependentlyNullableOrigins(
                            tuple.Arguments[i].Expression,
                            elementType,
                            targetTp,
                            nullable,
                            dependencies,
                            seenContainers
                        ) {
                        return true
                    }
                }
                return false
            }
            let symbol = this.context.GetSymbolInfo(unwrapped).Symbol
            if symbol is ILocalSymbol local {
                if !IsImplicitlyTypedLocal(local) {
                    return true
                }
                let declarator = local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() as VariableDeclaratorSyntax
                if declarator?.Initializer?.Value is not{} initExpr || this.InferredLocalHasNonInitializerWrite(local) {
                    return true
                }
                if !seenContainers.TryGetValue(local, out var seenPatterns) {
                    seenPatterns = List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]()
                    seenContainers.Add(local, seenPatterns)
                }
                for seen in seenPatterns {
                    if SymbolEqualityComparer.Default.Equals(seen.Pattern, declaredPattern) &&
                        SymbolEqualityComparer.Default.Equals(seen.TypeParameter, targetTp) {
                        return false
                    }
                }
                if seenPatterns.Count >= 4 || ProjectedTypeDepth(declaredPattern) > 16 {
                    return true
                }
                seenPatterns.Add((declaredPattern, targetTp))
                return this.CollectContainerElementIndependentlyNullableOrigins(
                    initExpr,
                    declaredPattern,
                    targetTp,
                    nullable,
                    dependencies,
                    seenContainers
                )
            }
            if unwrapped is InvocationExpressionSyntax invocation && symbol is IMethodSymbol method {
                if NullabilityImportAdapter.IsDeclaredNullable(
                    ObliviousNullabilityAnalyzer.SymbolDeclaredType(method)
                ) ||
                    ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(method, this.context.Compilation) ||
                    this.DeclaredCallResultIsAnnotatedNullable(unwrapped) {
                    return true
                }
                let unreduced = method.ReducedFrom ?? method
                let canProjectContainingType = !method.IsStatic &&
                    method.ReducedFrom == nil &&
                    method.OriginalDefinition.ContainingType is INamedTypeSymbol{IsGenericType: true} &&
                    invocation.Expression is MemberAccessExpressionSyntax
                let fedInnerPatterns = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                if !this.CollectInnerMethodTypeParametersFeedingTarget(
                    declaredPattern,
                    TranslationContext.GetRawCSharpReturnType(
                        unreduced.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    ),
                    targetTp,
                    fedInnerPatterns,
                    includeTypeParameters: canProjectContainingType
                ) ||
                    fedInnerPatterns.Count == 0 {
                    return true
                }
                let containingBindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                let methodEntries = List[(TypeParameter ITypeParameterSymbol, Pattern ITypeSymbol)]()
                for entry in fedInnerPatterns {
                    if entry.Key.TypeParameterKind == TypeParameterKind.Type {
                        containingBindings[entry.Key.OriginalDefinition] = entry.Value
                    } else {
                        methodEntries.Add((entry.Key, entry.Value))
                    }
                }
                if containingBindings.Count > 0 {
                    if !canProjectContainingType ||
                        method
                            .OriginalDefinition
                            .ContainingType is not INamedTypeSymbol{IsGenericType: true} containerType ||
                        invocation.Expression is not MemberAccessExpressionSyntax containerAccess {
                        return true
                    }
                    let projectedContainer = this.SubstituteTypeParameters(containerType, containingBindings)
                    if this.CollectContainerElementIndependentlyNullableOrigins(
                        containerAccess.Expression,
                        projectedContainer,
                        targetTp,
                        nullable,
                        dependencies,
                        seenContainers
                    ) {
                        return true
                    }
                }
                for entry in methodEntries {
                    let innerTp = entry.TypeParameter
                    let innerPattern = entry.Pattern
                    let innerIsReduced = method.ReducedFrom != nil
                    var matched = false
                    if innerIsReduced &&
                        unreduced.Parameters.Length > 0 &&
                        invocation.Expression is MemberAccessExpressionSyntax memberAccess &&
                        MentionsTypeParameter(
                            TranslationContext.GetRawCSharpParameterType(
                                unreduced.Parameters[0].OriginalDefinition,
                                RawRoslynTypeReason.SyntaxDispatch
                            ),
                            innerTp
                        ) {
                        matched = true
                        let argPattern = this.SubstituteTypeParameters(
                            TranslationContext.GetRawCSharpParameterType(
                                unreduced.Parameters[0].OriginalDefinition,
                                RawRoslynTypeReason.SyntaxDispatch
                            ),
                            Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default){
                                [innerTp.OriginalDefinition] = innerPattern
                            }
                        )
                        if this.CollectContainerElementIndependentlyNullableOrigins(
                            memberAccess.Expression,
                            argPattern,
                            targetTp,
                            nullable,
                            dependencies,
                            seenContainers
                        ) {
                            return true
                        }
                    }
                    for arg in invocation.ArgumentList.Arguments {
                        if this.GetArgumentParameter(arg, unreduced) is {} argParam &&
                            MentionsTypeParameter(
                                TranslationContext.GetRawCSharpParameterType(
                                    argParam.OriginalDefinition,
                                    RawRoslynTypeReason.SyntaxDispatch
                                ),
                                innerTp
                            ) {
                            matched = true
                            let argPattern = this.SubstituteTypeParameters(
                                TranslationContext.GetRawCSharpParameterType(
                                    argParam.OriginalDefinition,
                                    RawRoslynTypeReason.SyntaxDispatch
                                ),
                                Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default){
                                    [innerTp.OriginalDefinition] = innerPattern
                                }
                            )
                            if this.CollectContainerElementIndependentlyNullableOrigins(
                                arg.Expression,
                                argPattern,
                                targetTp,
                                nullable,
                                dependencies,
                                seenContainers
                            ) {
                                return true
                            }
                        }
                    }
                    if !matched {
                        return true
                    }
                }
                return false
            }
            return true
        }

        private func CollectCallArgumentIndependentlyNullableOrigins(
            invocation InvocationExpressionSyntax,
            method IMethodSymbol,
            returnParam ITypeParameterSymbol,
            nullable HashSet[ILocalSymbol],
            dependencies List[ILocalSymbol],
            seenContainers Dictionary[ILocalSymbol, List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]]
        ) bool {
            if method.ReducedFrom is {} unreducedMethod &&
                unreducedMethod.Parameters.Length > 0 &&
                TranslationContext.GetRawCSharpParameterType(
                    unreducedMethod.Parameters[0].OriginalDefinition,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is ITypeParameterSymbol receiverTp &&
                SymbolEqualityComparer.Default.Equals(receiverTp, returnParam) &&
                invocation.Expression is MemberAccessExpressionSyntax memberAccess &&
                this.CollectExpressionIndependentlyNullableOrigins(
                    memberAccess.Expression,
                    nullable,
                    dependencies,
                    seenContainers
                ) {
                return true
            }
            for arg in invocation.ArgumentList.Arguments {
                if this.GetArgumentParameter(arg) is {} argParam &&
                    this.InferredGenericParameterTypeParameter(argParam, arg.Expression) is {} argTp &&
                    SymbolEqualityComparer.Default.Equals(argTp, returnParam) &&
                    this.CollectExpressionIndependentlyNullableOrigins(
                        arg.Expression,
                        nullable,
                        dependencies,
                        seenContainers
                    ) {
                    return true
                }
            }
            return false
        }

        private func TryGetEvaluatingGenericLocalStorage(local ILocalSymbol, out nullable bool) bool {
            nullable = false
            let evaluation = this.genericLocalStorageEvaluation
            if evaluation == nil || !evaluation.TryGetValue(local, out var contract) {
                return false
            }
            let root = contract.Root()
            if !root.HasExplicit || (!root.HasDefault && !root.IsFixed) {
                return false
            }
            let consumer = this.genericLocalStorageConsumer
            // A newly fixed component schedules only inference queries that read its contract.
            if consumer != nil && !object.ReferenceEquals(root, consumer.Contract.Root()) {
                root.Dependents.Add(consumer)
            }
            nullable = root.HasDefault && !root.IsFixed
            return true
        }

        // Publish only completed component facts. Inference queries use a separate dependency-tracked evaluation view.
        private func EnsureGenericLocalStorageContracts(local ILocalSymbol) {
            if !GenericLocalStorageCanVary(local) || this.state.GenericLocalStorageNullable.ContainsKey(local) {
                return
            }
            let scope_ = this.GetNullabilityScope(local)
            if scope_ == nil {
                return
            }
            if scope_ != nil && scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                if !this.context.Compilation.ContainsSyntaxTree(scope_.SyntaxTree) {
                    return
                }
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                this.EnsureGenericLocalStorageContracts(local)
                return
            }
            let executable = scope_
                .AncestorsAndSelf()
                .LastOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                ) ??
                scope_
            if this.state.GenericLocalStorageBodies.Contains(executable) {
                this.state.GenericLocalStorageNullable[local] = false
                return
            }
            let index = this.GetProjectionConsumerIndex(executable)
            if IsImplicitlyTypedLocal(local) &&
                !index
                    .Keys
                    .OfType[ILocalSymbol]()
                    .Any(
                        (candidate ILocalSymbol) -> GenericLocalStorageCanVary(candidate) &&
                            !IsImplicitlyTypedLocal(candidate)
                    ) {
                // Inferred-only bodies keep their existing declaration and provenance queries.
                for candidate in index.Keys.OfType[ILocalSymbol]() {
                    if GenericLocalStorageCanVary(candidate) {
                        this.state.GenericLocalStorageNullable[candidate] = false
                    }
                }
                this.state.GenericLocalStorageNullable[local] = false
                this.state.GenericLocalStorageBodies.Add(executable)
                return
            }
            let contracts = Dictionary[ILocalSymbol, GenericLocalStorageContract](SymbolEqualityComparer.Default)
            let GetContract = func(symbol ILocalSymbol) GenericLocalStorageContract {
                if !contracts.TryGetValue(symbol, out var contract) {
                    contract = GenericLocalStorageContract(){HasExplicit = !IsImplicitlyTypedLocal(symbol)}
                    contracts.Add(symbol, contract)
                }
                return contract
            }
            GetContract(local)
            let consumers = List[GenericLocalStorageConsumer]()
            for entry in index {
                if entry.Key is not ILocalSymbol source || !GenericLocalStorageCanVary(source) {
                    continue
                }
                let contract = GetContract(source)
                let visitedProjectedLocals = Dictionary[
                    ILocalSymbol,
                    List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]
                ](SymbolEqualityComparer.Default)
                for read in entry.Value.OfType[IdentifierNameSyntax]() {
                    this.localStorageScanWork++
                    this.CollectGenericLocalStorageConsumers(
                        TranslationContext.GetRawCSharpLocalType(source, RawRoslynTypeReason.SyntaxDispatch),
                        contract,
                        read,
                        index,
                        GetContract,
                        consumers,
                        visitedProjectedLocals
                    )
                    if !contract.Root().HasDefault &&
                        this.context.IsFlowMaybeNull(read) &&
                        this.FindDefaultOrigin(read, Array.Empty[int32]()) != nil {
                        contract.Root().HasDefault = true
                    }
                }
            }
            let pending = Queue[GenericLocalStorageConsumer]()
            let queued = HashSet[GenericLocalStorageConsumer]()
            for consumer in consumers {
                let root = consumer.Contract.Root()
                if root.HasExplicit && root.HasDefault && queued.Add(consumer) {
                    pending.Enqueue(consumer)
                }
            }
            let previousEvaluation = this.genericLocalStorageEvaluation
            let previousConsumer = this.genericLocalStorageConsumer
            this.genericLocalStorageEvaluation = contracts
            this.genericLocalStorageConsumer = nil
            try {
                while pending.TryDequeue(out var consumer) {
                    queued.Remove(consumer)
                    let root = consumer.Contract.Root()
                    if root.IsFixed {
                        continue
                    }
                    this.localStorageScanWork++
                    this.genericLocalStorageConsumer = consumer
                    if consumer.InferredTypeParameter is {} inferredTp &&
                        consumer.Target is IParameterSymbol paramTarget {
                        if !NullableTypeArgumentViolatesTranslatedConstraints(inferredTp) &&
                            !this.OtherArgumentFixesTypeParameterToNonNull(consumer.Value, paramTarget, inferredTp) {
                            continue
                        }
                    } else if consumer.Target != nil && this.SinkInfersTypeFromValue(consumer.Target, consumer.Value) {
                        continue
                    }
                    root.IsFixed = true
                    for dependent in root.Dependents {
                        if queued.Add(dependent) {
                            pending.Enqueue(dependent)
                        }
                    }
                }
            } finally {
                this.genericLocalStorageConsumer = previousConsumer
                this.genericLocalStorageEvaluation = previousEvaluation
            }
            for entry in contracts {
                let root = entry.Value.Root()
                this.state.GenericLocalStorageNullable[entry.Key] = root.HasExplicit && root.HasDefault && !root.IsFixed
                if root.HasExplicit && root.IsFixed {
                    this.state.FixedGenericLocalStorage.Add(entry.Key)
                }
            }
            this.state.GenericLocalStorageBodies.Add(executable)
        }

        private func CollectGenericLocalStorageConsumers(
            sourceType ITypeSymbol,
            contract GenericLocalStorageContract,
            expr ExpressionSyntax,
            index Dictionary[ISymbol, List[SyntaxNode]],
            getContract(ILocalSymbol) -> GenericLocalStorageContract,
            consumers List[GenericLocalStorageConsumer],
            visitedProjectedLocals Dictionary[
                ILocalSymbol,
                List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]
            ],
            projectedPattern ITypeSymbol? = nil,
            projectedTypeParameter ITypeParameterSymbol? = nil
        ) {
            let storeNodes = List[SyntaxNode]()
            let outermost = OutermostTransparentNode(expr, storeNodes: storeNodes)
            if storeNodes.Count == 0 {
                if this.HasErasingProjectionConversion(expr, projectedPattern) {
                    return
                }
                var (sink, slotType) = this.ResolveValueStoreContract(expr)
                sink ??= this.TryResolveReducedExtensionReceiverParameter(expr)
                if sink == nil &&
                    projectedPattern != nil &&
                    projectedTypeParameter != nil &&
                    this.TryProjectMemberOrIndexerResult(
                        expr,
                        projectedPattern,
                        projectedTypeParameter
                    ) is {} projectedMember {
                    this.CollectGenericLocalStorageConsumers(
                        sourceType,
                        contract,
                        projectedMember.NextExpr,
                        index,
                        getContract,
                        consumers,
                        visitedProjectedLocals,
                        projectedMember.Pattern,
                        projectedMember.TypeParameter
                    )
                    return
                }
                this.RecordGenericLocalStorageConsumer(
                    sourceType,
                    contract,
                    expr,
                    outermost,
                    sink,
                    slotType,
                    index,
                    getContract,
                    consumers,
                    visitedProjectedLocals,
                    projectedPattern,
                    projectedTypeParameter
                )
                return
            }
            for var i = 0; i < storeNodes.Count; i++ {
                if storeNodes[i] is ExpressionSyntax intermediateExpr {
                    if this.HasErasingProjectionConversion(intermediateExpr, projectedPattern) {
                        continue
                    }
                    let (sink, knownSlot) = this.ResolveStoreAtNode(intermediateExpr, intermediateExpr)
                    this.ClassifyGenericStoreSlot(intermediateExpr, sink, knownSlot, out var slotType, out _)
                    this.RecordGenericLocalStorageConsumer(
                        sourceType,
                        contract,
                        intermediateExpr,
                        intermediateExpr,
                        sink,
                        slotType ?? knownSlot,
                        index,
                        getContract,
                        consumers,
                        visitedProjectedLocals,
                        projectedPattern,
                        projectedTypeParameter
                    )
                }
            }
            if outermost is ExpressionSyntax outerExpr {
                if this.HasErasingProjectionConversion(outerExpr, projectedPattern) {
                    return
                }
                var (sink, knownSlot) = this.ResolveStoreAtNode(outerExpr, outerExpr)
                if sink == nil {
                    sink = this.TryResolveReducedExtensionReceiverParameter(outerExpr)
                }
                if sink == nil &&
                    projectedPattern != nil &&
                    projectedTypeParameter != nil &&
                    this.TryProjectMemberOrIndexerResult(
                        outerExpr,
                        projectedPattern,
                        projectedTypeParameter
                    ) is {} projectedMember {
                    this.CollectGenericLocalStorageConsumers(
                        sourceType,
                        contract,
                        projectedMember.NextExpr,
                        index,
                        getContract,
                        consumers,
                        visitedProjectedLocals,
                        projectedMember.Pattern,
                        projectedMember.TypeParameter
                    )
                    return
                }
                this.ClassifyGenericStoreSlot(outerExpr, sink, knownSlot, out var slotType, out _)
                this.RecordGenericLocalStorageConsumer(
                    sourceType,
                    contract,
                    expr,
                    outerExpr,
                    sink,
                    slotType ?? knownSlot,
                    index,
                    getContract,
                    consumers,
                    visitedProjectedLocals,
                    projectedPattern,
                    projectedTypeParameter
                )
            }
        }

        private func TryWrapEnclosingTupleProjection(
            expr ExpressionSyntax,
            stopNode SyntaxNode?,
            sourceType ITypeSymbol,
            projectedPattern ITypeSymbol?,
            projectedTypeParameter ITypeParameterSymbol?
        )(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)? {
            let baseTp = projectedTypeParameter ??
                (NullabilityImportAdapter.WithDeclaredNonNull(sourceType) as ITypeParameterSymbol)
            if baseTp == nil {
                return nil
            }
            var currentPattern ITypeSymbol = projectedPattern ?? baseTp
            var wrapped = false
            let objectType ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Object)
            var current SyntaxNode? = expr
            while current != nil && !object.ReferenceEquals(current, stopNode) {
                if current.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} argument {
                    let idx = tuple.Arguments.IndexOf(argument)
                    if idx < 0 || tuple.Arguments.Count < 2 {
                        return nil
                    }
                    let elements = ImmutableArray.CreateBuilder[ITypeSymbol](tuple.Arguments.Count)
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        elements.Add(if i == idx { currentPattern } else { objectType })
                    }
                    currentPattern = this.context.Compilation.CreateTupleTypeSymbol(elements.MoveToImmutable())
                    wrapped = true
                    current = tuple
                } else {
                    current = current.Parent
                }
            }
            return if wrapped { (currentPattern, baseTp) } else { nil }
        }

        private func RecordGenericLocalStorageConsumer(
            sourceType ITypeSymbol,
            contract GenericLocalStorageContract,
            expr ExpressionSyntax,
            stopNode SyntaxNode?,
            sink ISymbol?,
            slotType ITypeSymbol?,
            index Dictionary[ISymbol, List[SyntaxNode]],
            getContract(ILocalSymbol) -> GenericLocalStorageContract,
            consumers List[GenericLocalStorageConsumer],
            visitedProjectedLocals Dictionary[
                ILocalSymbol,
                List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]
            ],
            projectedPattern ITypeSymbol?,
            projectedTypeParameter ITypeParameterSymbol?
        ) {
            if sink == nil {
                return
            }
            let tupleWrapped = this.TryWrapEnclosingTupleProjection(
                expr,
                stopNode,
                sourceType,
                projectedPattern,
                projectedTypeParameter
            )
            let effectivePattern ITypeSymbol? = if sink is ILocalSymbol inferredSink &&
                IsImplicitlyTypedLocal(inferredSink) &&
                tupleWrapped is {} wrappedLocal {
                wrappedLocal.Pattern
            } else if sink is IParameterSymbol paramSink &&
                tupleWrapped is {} wrappedParam &&
                (
                    projectedPattern != nil ||
                        TranslationContext.GetRawCSharpParameterType(
                            paramSink.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is INamedTypeSymbol{IsTupleType: true} ||
                        TranslationContext.GetRawCSharpParameterType(
                            paramSink.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is ITypeParameterSymbol
                ) {
                wrappedParam.Pattern
            } else {
                projectedPattern
            }
            let effectiveTypeParameter ITypeParameterSymbol? = if sink is ILocalSymbol inferredSink2 &&
                IsImplicitlyTypedLocal(inferredSink2) &&
                tupleWrapped is {} wrappedLocal2 {
                wrappedLocal2.TypeParameter
            } else if sink is IParameterSymbol paramSink2 &&
                tupleWrapped is {} wrappedParam2 &&
                (
                    projectedPattern != nil ||
                        TranslationContext.GetRawCSharpParameterType(
                            paramSink2.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is INamedTypeSymbol{IsTupleType: true} ||
                        TranslationContext.GetRawCSharpParameterType(
                            paramSink2.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is ITypeParameterSymbol
                ) {
                wrappedParam2.TypeParameter
            } else {
                projectedTypeParameter
            }
            let usedTupleWrap = tupleWrapped is {} wrappedCheck &&
                object.ReferenceEquals(effectivePattern, wrappedCheck.Pattern)
            let consumerExpr ExpressionSyntax = if usedTupleWrap && stopNode is ExpressionSyntax stopExpr {
                stopExpr
            } else {
                expr
            }
            if effectivePattern != nil && effectiveTypeParameter != nil {
                if sink is ILocalSymbol inferredLocal && IsImplicitlyTypedLocal(inferredLocal) {
                    if !MentionsTypeParameter(
                        TranslationContext.GetRawCSharpLocalType(inferredLocal, RawRoslynTypeReason.SyntaxDispatch)
                    ) {
                        return
                    }
                    if !visitedProjectedLocals.TryGetValue(inferredLocal, out var seenPatterns) {
                        seenPatterns = List[(Pattern ITypeSymbol, TypeParameter ITypeParameterSymbol)]()
                        visitedProjectedLocals.Add(inferredLocal, seenPatterns)
                    }
                    if seenPatterns.Count >= 4 || ProjectedTypeDepth(effectivePattern) > 16 {
                        // Preserve the explicit contract when projection traversal hits its cycle/depth bound.
                        consumers.Add(GenericLocalStorageConsumer(contract, consumerExpr))
                        return
                    }
                    for seen in seenPatterns {
                        if SymbolEqualityComparer.Default.Equals(seen.Pattern, effectivePattern) &&
                            SymbolEqualityComparer.Default.Equals(seen.TypeParameter, effectiveTypeParameter) {
                            return
                        }
                    }
                    seenPatterns.Add((effectivePattern, effectiveTypeParameter))
                    if index.TryGetValue(inferredLocal, out var localReads) {
                        for localRead in localReads.OfType[IdentifierNameSyntax]() {
                            this.localStorageScanWork++
                            this.CollectGenericLocalStorageConsumers(
                                sourceType,
                                contract,
                                localRead,
                                index,
                                getContract,
                                consumers,
                                visitedProjectedLocals,
                                effectivePattern,
                                effectiveTypeParameter
                            )
                        }
                    }
                    return
                }
                if sink is ILocalSymbol && !this.SlotTypeIsDeclared(sink, consumerExpr) {
                    return
                }
                if sink is IParameterSymbol outerParam {
                    let bindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                    let projectedCall = this.TryProjectInferredCallResult(
                        consumerExpr,
                        outerParam,
                        sourceType,
                        effectivePattern,
                        effectiveTypeParameter,
                        bindings
                    )
                    if TranslationContext.GetRawCSharpParameterType(
                        outerParam.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is not ITypeParameterSymbol {
                        for boundTp in bindings.Keys {
                            consumers.Add(GenericLocalStorageConsumer(contract, consumerExpr, outerParam, boundTp))
                        }
                    }
                    if projectedCall is {} projected {
                        this.CollectGenericLocalStorageConsumers(
                            sourceType,
                            contract,
                            projected.NextExpr,
                            index,
                            getContract,
                            consumers,
                            visitedProjectedLocals,
                            projected.Pattern,
                            projected.TypeParameter
                        )
                        return
                    }
                    // An unpropagated inferred method parameter receives the whole container value (`IsNull(Wrap(value))`).
                    if this.InferredGenericParameterTypeParameter(outerParam, consumerExpr) != nil ||
                        bindings.Count > 0 {
                        return
                    }
                }
                let effectiveSlot = if usedTupleWrap {
                    DeclaredGenericLocalConsumerSlotType(sink)
                } else {
                    slotType ?? DeclaredGenericLocalConsumerSlotType(sink)
                }
                if effectiveSlot != nil &&
                    ParameterArgumentPreventsNullableInference(
                        effectivePattern,
                        effectiveSlot,
                        nil,
                        effectiveTypeParameter,
                        VarianceKind.In
                    ) {
                    consumers.Add(GenericLocalStorageConsumer(contract, consumerExpr, sink))
                }
                return
            }
            if sink is ILocalSymbol target &&
                GenericLocalStorageCanVary(target) &&
                SymbolEqualityComparer.Default.Equals(
                    sourceType,
                    TranslationContext.GetRawCSharpLocalType(target, RawRoslynTypeReason.SyntaxDispatch)
                ) {
                contract.Join(getContract(target))
            } else if sink is not ILocalSymbol || this.SlotTypeIsDeclared(sink, expr) {
                if IsBareTypeParameter(slotType) {
                    consumers.Add(GenericLocalStorageConsumer(contract, expr, sink))
                } else if sink is IParameterSymbol parameter &&
                    this.InferredGenericParameterTypeParameter(parameter, expr) is {} typeParameter &&
                    IsBareTypeParameter(typeParameter) {
                    consumers.Add(GenericLocalStorageConsumer(contract, expr, sink))
                    if this.TryProjectInferredCallResult(
                        expr,
                        parameter,
                        sourceType,
                        nil,
                        nil,
                        nil
                    ) is {} projectedCall {
                        this.CollectGenericLocalStorageConsumers(
                            sourceType,
                            contract,
                            projectedCall.NextExpr,
                            index,
                            getContract,
                            consumers,
                            visitedProjectedLocals,
                            projectedCall.Pattern,
                            projectedCall.TypeParameter
                        )
                    }
                }
            }
        }

        private func AwaitAwareExpression(expression ExpressionSyntax)(NextExpr ExpressionSyntax, IsAwaited bool) {
            var awaitedNode SyntaxNode = expression
            while awaitedNode.Parent is ParenthesizedExpressionSyntax or CheckedExpressionSyntax {
                awaitedNode = awaitedNode.Parent!!
            }
            let isAwaited = awaitedNode.Parent is AwaitExpressionSyntax
            let nextExpr ExpressionSyntax = if isAwaited {
                cast[ExpressionSyntax](awaitedNode.Parent!!)
            } else {
                expression
            }
            return (nextExpr, isAwaited)
        }

        private func TryProjectMemberOrIndexerResult(
            expr ExpressionSyntax,
            projectedPattern ITypeSymbol,
            projectedTypeParameter ITypeParameterSymbol
        )(NextExpr ExpressionSyntax, Pattern ITypeSymbol?, TypeParameter ITypeParameterSymbol?)? {
            let parentNode = OutermostTransparentNode(expr, stopAtAssignment: true)
            if parentNode?.Parent is ElementAccessExpressionSyntax elementAccess &&
                elementAccess.Expression == parentNode {
                if projectedPattern is IArrayTypeSymbol arrPattern {
                    let elementType = arrPattern.ElementType
                    if !MentionsTypeParameter(elementType, projectedTypeParameter) {
                        return nil
                    }
                    if SymbolEqualityComparer.Default.Equals(elementType, projectedTypeParameter) {
                        return (cast[ExpressionSyntax](elementAccess), nil, nil)
                    }
                    return (cast[ExpressionSyntax](elementAccess), elementType, projectedTypeParameter)
                }
                let indexer = this.context.GetSymbolInfo(elementAccess).Symbol as IPropertySymbol ??
                    (this.context.SemanticModel.GetOperation(elementAccess) as IPropertyReferenceOperation)?.Property
                if indexer == nil ||
                    this.ShouldPromoteToNullableReference(indexer) ||
                    this.IsTranslatorWidenedDeclaration(indexer) ||
                    this.IsImportedObliviousNullableMember(indexer) ||
                    ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                        indexer.OriginalDefinition,
                        this.context.Compilation
                    ) ||
                    NullabilityImportAdapter.IsDeclaredNullable(
                        TranslationContext.GetRawCSharpPropertyType(
                            indexer.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        )
                    ) {
                    return nil
                }
                let bindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                this.CollectProjectedTypeParameterBindings(
                    indexer.OriginalDefinition.ContainingType,
                    projectedPattern,
                    projectedTypeParameter,
                    bindings,
                    includeTypeParameters: true
                )
                if bindings.Count == 0 {
                    return nil
                }
                let composed = this.SubstituteTypeParameters(
                    TranslationContext.GetRawCSharpPropertyType(
                        indexer.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    ),
                    bindings
                )
                if NullabilityImportAdapter.IsDeclaredNullable(composed) ||
                    !MentionsTypeParameter(composed, projectedTypeParameter) {
                    return nil
                }
                if SymbolEqualityComparer.Default.Equals(composed, projectedTypeParameter) {
                    return (cast[ExpressionSyntax](elementAccess), nil, nil)
                }
                return (cast[ExpressionSyntax](elementAccess), composed, projectedTypeParameter)
            }
            if parentNode?.Parent is MemberAccessExpressionSyntax memberAccess &&
                memberAccess.Expression == parentNode {
                let memberSymbol = this.context.GetSymbolInfo(memberAccess).Symbol
                if memberSymbol is {} memberSym && (memberSym is IFieldSymbol or IPropertySymbol) {
                    let canonicalMember ISymbol = (memberSym as IFieldSymbol)?.CorrespondingTupleField ?? memberSym
                    if this.ShouldPromoteToNullableReference(canonicalMember) ||
                        this.IsTranslatorWidenedDeclaration(canonicalMember) ||
                        this.IsImportedObliviousNullableMember(canonicalMember) ||
                        ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                            canonicalMember.OriginalDefinition,
                            this.context.Compilation
                        ) {
                        return nil
                    }
                    if memberSym is IFieldSymbol tupleField &&
                        projectedPattern is INamedTypeSymbol{IsTupleType: true} tuplePattern {
                        let matchName = tupleField.CorrespondingTupleField?.Name ?? tupleField.Name
                        for candidate in tuplePattern.TupleElements {
                            let candidateName = candidate.CorrespondingTupleField?.Name ?? candidate.Name
                            if candidate.Name == tupleField.Name || candidateName == matchName {
                                let elementType = TranslationContext.GetRawCSharpFieldType(
                                    candidate,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                                if !MentionsTypeParameter(elementType, projectedTypeParameter) {
                                    return nil
                                }
                                if SymbolEqualityComparer.Default.Equals(elementType, projectedTypeParameter) {
                                    return (cast[ExpressionSyntax](memberAccess), nil, nil)
                                }
                                return (cast[ExpressionSyntax](memberAccess), elementType, projectedTypeParameter)
                            }
                        }
                        return nil
                    }
                    let declaredMemberType = switch memberSym {
                        case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                            field.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        )
                        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                            property.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        )
                        default: default(ITypeSymbol?)
                    }
                    if declaredMemberType == nil || NullabilityImportAdapter.IsDeclaredNullable(declaredMemberType) {
                        return nil
                    }
                    let bindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                    this.CollectProjectedTypeParameterBindings(
                        memberSym.OriginalDefinition.ContainingType,
                        projectedPattern,
                        projectedTypeParameter,
                        bindings,
                        includeTypeParameters: true
                    )
                    if bindings.Count == 0 {
                        return nil
                    }
                    let composed = this.SubstituteTypeParameters(declaredMemberType, bindings)
                    if NullabilityImportAdapter.IsDeclaredNullable(composed) ||
                        !MentionsTypeParameter(composed, projectedTypeParameter) {
                        return nil
                    }
                    if SymbolEqualityComparer.Default.Equals(composed, projectedTypeParameter) {
                        return (cast[ExpressionSyntax](memberAccess), nil, nil)
                    }
                    return (cast[ExpressionSyntax](memberAccess), composed, projectedTypeParameter)
                }
                if memberAccess.Parent is InvocationExpressionSyntax invocation &&
                    memberSymbol is IMethodSymbol method &&
                    !method.IsStatic &&
                    method.ReducedFrom == nil {
                    if this.ShouldPromoteToNullableReference(method) ||
                        this.IsTranslatorWidenedDeclaration(method) ||
                        this.IsImportedObliviousNullableMember(method) ||
                        ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(
                            method,
                            this.context.Compilation
                        ) ||
                        this.DeclaredCallResultIsAnnotatedNullable(invocation) {
                        return nil
                    }
                    let (nextExpr, isAwaited) = this.AwaitAwareExpression(invocation)
                    let effectiveReturn = GetEffectiveReturnType(
                        TranslationContext.GetRawCSharpReturnType(
                            method.OriginalDefinition,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isAwaited
                    )
                    if effectiveReturn == nil || NullabilityImportAdapter.IsDeclaredNullable(effectiveReturn) {
                        return nil
                    }
                    let containingBindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](
                        SymbolEqualityComparer.Default
                    )
                    this.CollectProjectedTypeParameterBindings(
                        method.OriginalDefinition.ContainingType,
                        projectedPattern,
                        projectedTypeParameter,
                        containingBindings,
                        includeTypeParameters: true
                    )
                    if containingBindings.Count == 0 ||
                        !containingBindings.Keys.Any(
                            (tp ITypeParameterSymbol) -> MentionsTypeParameter(effectiveReturn, tp)
                        ) {
                        return nil
                    }
                    let bindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](
                        containingBindings,
                        SymbolEqualityComparer.Default
                    )
                    let objectType ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Object)
                    for var i = 0;
                        i < method.OriginalDefinition.TypeParameters.Length && i < method.TypeArguments.Length;
                        i++ {
                        let methodTp = method.OriginalDefinition.TypeParameters[i].OriginalDefinition
                        let actualArg = method.TypeArguments[i]
                        bindings[methodTp] = if MentionsTypeParameter(actualArg, projectedTypeParameter) {
                            objectType
                        } else {
                            actualArg
                        }
                    }
                    let composed = this.SubstituteTypeParameters(effectiveReturn, bindings)
                    if NullabilityImportAdapter.IsDeclaredNullable(composed) ||
                        !MentionsTypeParameter(composed, projectedTypeParameter) {
                        return nil
                    }
                    if SymbolEqualityComparer.Default.Equals(composed, projectedTypeParameter) {
                        return (nextExpr, nil, nil)
                    }
                    return (nextExpr, composed, projectedTypeParameter)
                }
            }
            return nil
        }

        private func AddContainingTypeBindings(
            callee IMethodSymbol,
            trackedTypeParameter ITypeParameterSymbol,
            bindings Dictionary[ITypeParameterSymbol, ITypeSymbol]
        ) {
            let objectType ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Object)
            var currentType = callee.ContainingType
            var originalType = callee.OriginalDefinition.ContainingType
            while currentType != nil && originalType != nil {
                for var i = 0; i < originalType.TypeParameters.Length && i < currentType.TypeArguments.Length; i++ {
                    let tp = originalType.TypeParameters[i].OriginalDefinition
                    if !bindings.ContainsKey(tp) {
                        let actualArg = currentType.TypeArguments[i]
                        bindings[tp] = if MentionsTypeParameter(actualArg, trackedTypeParameter) {
                            objectType
                        } else {
                            actualArg
                        }
                    }
                }
                currentType = currentType.ContainingType
                originalType = originalType.ContainingType
            }
        }

        private func TryProjectInferredCallResult(
            expr ExpressionSyntax,
            parameter IParameterSymbol,
            sourceType ITypeSymbol,
            projectedPattern ITypeSymbol?,
            projectedTypeParameter ITypeParameterSymbol?,
            collectedBindings Dictionary[ITypeParameterSymbol, ITypeSymbol]?
        )(NextExpr ExpressionSyntax, Pattern ITypeSymbol?, TypeParameter ITypeParameterSymbol?)? {
            if parameter.ContainingSymbol is not IMethodSymbol callee || ValueFeedsExplicitTypeArguments(expr) {
                return nil
            }
            let invocation = this.EnclosingInferredCallForArgument(expr, parameter)
            if invocation == nil {
                return nil
            }
            let (nextExpr, isAwaited) = this.AwaitAwareExpression(invocation)
            // Unwrap an async return only when awaited; unawaited calls produce `Task<U>` / `ValueTask<U>`.
            let calleeReturn = GetEffectiveReturnType(
                TranslationContext.GetRawCSharpReturnType(
                    callee.OriginalDefinition,
                    RawRoslynTypeReason.SyntaxDispatch
                ),
                isAwaited
            )
            if calleeReturn == nil {
                return nil
            }
            if projectedPattern == nil {
                let typeParameter = this.InferredGenericParameterTypeParameter(parameter, expr)
                if typeParameter == nil ||
                    !IsBareTypeParameter(typeParameter) ||
                    !MentionsTypeParameter(calleeReturn, typeParameter) {
                    return nil
                }
                if SymbolEqualityComparer.Default.Equals(calleeReturn, typeParameter) {
                    return (nextExpr, nil, nil)
                }
                let substitutionBindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                this.AddContainingTypeBindings(callee, typeParameter, substitutionBindings)
                let composedReturn = if substitutionBindings.Count > 0 {
                    this.SubstituteTypeParameters(calleeReturn, substitutionBindings)
                } else {
                    calleeReturn
                }
                return (nextExpr, composedReturn, typeParameter)
            }
            if projectedTypeParameter == nil {
                return nil
            }
            let bindings = collectedBindings ??
                Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            if this.InferredGenericParameterTypeParameter(parameter, expr) is {} directTp &&
                IsBareTypeParameter(directTp) {
                bindings[directTp.OriginalDefinition] = projectedPattern
            } else {
                this.CollectProjectedTypeParameterBindings(
                    TranslationContext.GetRawCSharpParameterType(
                        parameter.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    ),
                    projectedPattern,
                    projectedTypeParameter,
                    bindings
                )
            }
            if bindings.Count == 0 {
                return nil
            }
            let substitutionBindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](
                bindings,
                SymbolEqualityComparer.Default
            )
            this.AddContainingTypeBindings(callee, projectedTypeParameter, substitutionBindings)
            let composed = this.SubstituteTypeParameters(calleeReturn, substitutionBindings)
            if !MentionsTypeParameter(composed, projectedTypeParameter) {
                return nil
            }
            if SymbolEqualityComparer.Default.Equals(composed, projectedTypeParameter) {
                return (nextExpr, nil, nil)
            }
            return (nextExpr, composed, projectedTypeParameter)
        }

        private func CollectProjectedTypeParameterBindings(
            declaredType ITypeSymbol,
            actualType ITypeSymbol,
            targetTp ITypeParameterSymbol,
            bindings Dictionary[ITypeParameterSymbol, ITypeSymbol],
            includeTypeParameters bool = false
        ) {
            if declaredType is ITypeParameterSymbol tp &&
                (
                    tp.TypeParameterKind == TypeParameterKind.Method ||
                        (includeTypeParameters && tp.TypeParameterKind == TypeParameterKind.Type)
                ) {
                if MentionsTypeParameter(actualType, targetTp) && !bindings.ContainsKey(tp.OriginalDefinition) {
                    bindings[tp.OriginalDefinition] = actualType
                }
                return
            }
            if declaredType is IArrayTypeSymbol declaredArray &&
                actualType is IArrayTypeSymbol actualArray &&
                declaredArray.Rank == actualArray.Rank {
                this.CollectProjectedTypeParameterBindings(
                    declaredArray.ElementType,
                    actualArray.ElementType,
                    targetTp,
                    bindings,
                    includeTypeParameters
                )
                return
            }
            if declaredType is INamedTypeSymbol{IsTupleType: true} declaredTuple &&
                actualType is INamedTypeSymbol{IsTupleType: true} actualTuple &&
                declaredTuple.TupleElements.Length == actualTuple.TupleElements.Length {
                for var i = 0; i < declaredTuple.TupleElements.Length; i++ {
                    this.CollectProjectedTypeParameterBindings(
                        TranslationContext.GetRawCSharpFieldType(
                            declaredTuple.TupleElements[i],
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        TranslationContext.GetRawCSharpFieldType(
                            actualTuple.TupleElements[i],
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        targetTp,
                        bindings,
                        includeTypeParameters
                    )
                }
                return
            }
            if declaredType is INamedTypeSymbol{IsGenericType: true} declaredNamed &&
                FindMatchingNamedTypeInHierarchy(actualType, declaredNamed.OriginalDefinition) is {} actualNamed {
                if declaredNamed.ContainingType != nil && actualNamed.ContainingType != nil {
                    this.CollectProjectedTypeParameterBindings(
                        declaredNamed.ContainingType,
                        actualNamed.ContainingType,
                        targetTp,
                        bindings,
                        includeTypeParameters
                    )
                }
                if declaredNamed.TypeArguments.Length == actualNamed.TypeArguments.Length {
                    for var i = 0; i < declaredNamed.TypeArguments.Length; i++ {
                        this.CollectProjectedTypeParameterBindings(
                            declaredNamed.TypeArguments[i],
                            actualNamed.TypeArguments[i],
                            targetTp,
                            bindings,
                            includeTypeParameters
                        )
                    }
                }
            }
        }

        private func HasErasingProjectionConversion(expr ExpressionSyntax, projectedPattern ITypeSymbol?) bool {
            if projectedPattern == nil {
                return false
            }
            let stopNode = OutermostTransparentNode(expr, stopAtAssignment: true)
            var current SyntaxNode? = expr
            while current != nil {
                if current is CastExpressionSyntax castExpression {
                    let targetType = this.context.GetRawCSharpExpressionType(
                        castExpression.Type,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    if targetType == nil || !MentionsTypeParameter(targetType) {
                        return true
                    }
                    if this.context.SemanticModel.GetOperation(castExpression) is IConversionOperation conv &&
                        conv.OperatorMethod != nil {
                        return true
                    }
                } else if current is BinaryExpressionSyntax binary && binary.IsKind(SyntaxKind.AsExpression) {
                    let targetType = this.context.GetRawCSharpExpressionType(
                        binary.Right,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    if targetType == nil || !MentionsTypeParameter(targetType) {
                        return true
                    }
                }
                if object.ReferenceEquals(current, stopNode) {
                    break
                }
                current = current.Parent
            }
            return false
        }

        private func ProjectedTypeDepth(type ITypeSymbol?) int32 {
            if type is IArrayTypeSymbol array {
                return 1 + ProjectedTypeDepth(array.ElementType)
            }
            if type is INamedTypeSymbol{IsGenericType: true} named {
                var maxChild int32 = 0
                if named.ContainingType != nil {
                    maxChild = Math.Max(maxChild, ProjectedTypeDepth(named.ContainingType))
                }
                for argument in named.TypeArguments {
                    maxChild = Math.Max(maxChild, ProjectedTypeDepth(argument))
                }
                return 1 + maxChild
            }
            return 0
        }

        private func TryResolveReducedExtensionReceiverParameter(expr ExpressionSyntax) IParameterSymbol? {
            let parentNode = OutermostTransparentNode(expr, stopAtAssignment: true)
            if parentNode?.Parent is MemberAccessExpressionSyntax memberAccess &&
                memberAccess.Expression == parentNode &&
                memberAccess.Parent is InvocationExpressionSyntax invocation &&
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol{ReducedFrom: {} unreducedMethod} &&
                unreducedMethod.Parameters.Length > 0 {
                return unreducedMethod.Parameters[0]
            }
            return nil
        }

        private func TryGetReducedExtensionReceiverInvocation(
            expr ExpressionSyntax,
            parameter IParameterSymbol
        ) InvocationExpressionSyntax? {
            let parentNode = OutermostTransparentNode(expr, stopAtAssignment: true)
            if parentNode?.Parent is MemberAccessExpressionSyntax memberAccess &&
                memberAccess.Expression == parentNode &&
                memberAccess.Parent is InvocationExpressionSyntax invocation &&
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol{ReducedFrom: {} unreducedMethod} &&
                unreducedMethod.Parameters.Length > 0 &&
                SymbolEqualityComparer.Default.Equals(unreducedMethod.Parameters[0], parameter) {
                return invocation
            }
            return nil
        }

        private func EnclosingInferredCallForArgument(
            expr ExpressionSyntax,
            parameter IParameterSymbol
        ) InvocationExpressionSyntax? {
            if OutermostTransparentNode(expr, stopAtAssignment: true)?.Parent is ArgumentSyntax argument &&
                argument.Parent is BaseArgumentListSyntax{Parent: InvocationExpressionSyntax invocation} &&
                SymbolEqualityComparer.Default.Equals(this.GetArgumentParameter(argument), parameter) {
                return invocation
            }
            return this.TryGetReducedExtensionReceiverInvocation(expr, parameter)
        }

        private func DeclaredGenericLocalConsumerSlotType(sink ISymbol?) ITypeSymbol? -> switch sink {
            case method is IMethodSymbol: GetEffectiveReturnType(
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.SyntaxDispatch),
                method.IsAsync
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property,
                RawRoslynTypeReason.SyntaxDispatch
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field,
                RawRoslynTypeReason.SyntaxDispatch
            )
            case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.SyntaxDispatch
            )
            case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                local,
                RawRoslynTypeReason.SyntaxDispatch
            )
            default: default(ITypeSymbol?)
        }

        private func InferredLocalDefaultRequiresTypedDeclaration(local ILocalSymbol?) bool {
            if local != nil && this.GenericLocalStorageIsFixed(local) {
                return false
            }
            if this.genericLocalStorageEvaluation == nil &&
                this.state.InferredLocalDefaultTypedDeclarations.TryGetValue(local!!, out var cached) {
                return cached
            }
            let result = this.InferredLocalDefaultRequiresTypedDeclarationCore(local)
            if this.genericLocalStorageEvaluation == nil {
                this.state.InferredLocalDefaultTypedDeclarations.Add(local!!, result)
            }
            return result
        }

        private func InferredLocalDefaultRequiresTypedDeclarationCore(local ILocalSymbol?) bool {
            if !IsAnnotatedNullableReference(
                TranslationContext.GetRawCSharpLocalType(local!!, RawRoslynTypeReason.SyntaxDispatch)
            ) {
                return false
            }
            let initializer ExpressionSyntax? = this.GetInferredLocalInitializer(
                local,
                out var flowExpression,
                out var flowPosition
            )
            if initializer == nil {
                // A non-literal tuple/Deconstruct source has no per-leaf flow
                // API. Preserve the pre-#4445 inference instead of treating
                // Roslyn's declaration annotation as a maybe-null result.
                return false
            }
            // Roslyn also reports MaybeNull for ordinary unconstrained-T
            // expressions such as `await Func<Task<T>>()`. Issue #4445 is the
            // narrower default-value rule: follow aliases and branch expressions
            // back to a written default, then let Roslyn's flow state decide
            // whether that default still reaches this declaration.
            if this.FindDefaultOrigin(initializer, Array.Empty[int32]()) == nil {
                return false
            }
            let initializerInActiveTree = initializer.SyntaxTree == this.context.SemanticModel.SyntaxTree
            let initializerType = if initializerInActiveTree {
                this.context.GetRawCSharpExpressionType(initializer, RawRoslynTypeReason.PrePassAnalysis)
            } else {
                default(ITypeSymbol?)
            }
            let initializerConvertedType = if initializerInActiveTree {
                this.context.GetRawCSharpConvertedType(initializer, RawRoslynTypeReason.PrePassAnalysis)
            } else {
                default(ITypeSymbol?)
            }
            let isWholeTupleDefault = IsNullOrDefaultLiteral(initializer) && initializerType is {IsTupleType: true}
            if flowExpression == initializer {
                if initializerInActiveTree && this.context.HasFlowState(initializer) {
                    return this.context.IsFlowMaybeNull(initializer)
                }
                let speculativeFlow = this
                    .context
                    .SemanticModel
                    .GetSpeculativeTypeInfo(
                        initializer.SpanStart,
                        initializer,
                        SpeculativeBindingOption.BindAsExpression
                    )
                if NullabilityImportAdapter.HasFlowState(speculativeFlow) {
                    return NullabilityImportAdapter.IsFlowMaybeNull(speculativeFlow)
                }
            } else {
                var flowTypeInfo = this
                    .context
                    .SemanticModel
                    .GetSpeculativeTypeInfo(flowPosition, flowExpression!!, SpeculativeBindingOption.BindAsExpression)
                if !NullabilityImportAdapter.HasFlowState(flowTypeInfo) {
                    // Roslyn omits element flow in a deconstruction RHS, but
                    // speculative binding at that exact position preserves it.
                    flowTypeInfo = this
                        .context
                        .SemanticModel
                        .GetSpeculativeTypeInfo(
                            initializer.SpanStart,
                            initializer,
                            SpeculativeBindingOption.BindAsExpression
                        )
                }
                if NullabilityImportAdapter.HasFlowState(flowTypeInfo) {
                    return NullabilityImportAdapter.IsFlowMaybeNull(flowTypeInfo)
                }
            }
            if isWholeTupleDefault {
                // `default((T, T))` is a non-null ValueTuple as a whole. Use
                // this fallback only when Roslyn has no projected element flow;
                // a stable alias may have narrowed that element at the use site.
                return true
            }
            if IsNullForgiven(initializer) {
                return false
            }
            if !IsNullOrDefaultLiteral(initializer) &&
                (initializerType ?? initializerConvertedType) is {} resolvedInitializerType &&
                !IsAnnotatedNullableReference(resolvedInitializerType) &&
                !(resolvedInitializerType is ITypeParameterSymbol) {
                return false
            }
            // Roslyn reports FlowState.None for individual tuple RHS leaves in
            // deconstruction, while preserving the inferred annotation here.
            return NullabilityImportAdapter.IsLocalDeclaredNullable(local)
        }

        private func GetDefaultOriginQuery(source ExpressionSyntax) DefaultOriginQuery {
            if !this.defaultOriginQueries.TryGetValue(source, out var query) {
                query = DefaultOriginQuery(source)
                this.defaultOriginQueries.Add(source, query)
                this.defaultOriginPending.Enqueue(query)
            }
            return query
        }

        private func PreserveDefaultOriginProjection(
            source ExpressionSyntax,
            path IReadOnlyList[int32]
        ) ExpressionSyntax {
            let key = (source, FormatTupleProjection(path.ToList()))
            // Recursive callback fixed points require stable syntax identities, including projected deconstruction leaves.
            if !this.defaultOriginProjections.TryGetValue(key, out var projected) {
                projected = if path.Count == 0 { source } else { this.PreserveReachingTupleProjection(source, path)!! }
                this.defaultOriginProjections.Add(key, projected)
            }
            return projected
        }

        private func FindDefaultOrigin(source ExpressionSyntax?, path IReadOnlyList[int32]) ExpressionSyntax? {
            if source == nil {
                return nil
            }
            let root = this.GetDefaultOriginQuery(source)
            for index in path {
                this.AddDefaultOriginIndex(index)
            }
            while this.defaultOriginPending.TryDequeue(out var query) {
                this.ExpandDefaultOriginQuery(query)
            }
            // Keep aliases sparse. Only consuming transitions propagate through epsilon dependencies.
            while this.defaultOriginEdges.Count > 0 || this.defaultOriginPositive.Count > 0 {
                if this.defaultOriginEdges.TryDequeue(out var edge) {
                    if edge.Index < 0 {
                        for suffix in edge.To.ConsumingOutgoing.ToArray() {
                            this.defaultOriginOperations++
                            this.AddDefaultOriginEdge(
                                edge.From,
                                suffix.To,
                                suffix.Index,
                                edge.Witness ?? suffix.Witness
                            )
                        }
                    } else {
                        for prefix in edge.From.EpsilonIncoming.ToArray() {
                            this.defaultOriginOperations++
                            this.AddDefaultOriginEdge(prefix.From, edge.To, edge.Index, prefix.Witness ?? edge.Witness)
                        }
                        // Matching summaries represent unbounded projection depth without enumerating concrete paths.
                        if edge.From.PushParents.TryGetValue(edge.Index, out var parents) {
                            for parent in parents.ToArray() {
                                this.defaultOriginOperations++
                                this.AddDefaultOriginEdge(parent, edge.To, -1, edge.Witness)
                            }
                        }
                    }
                } else if this.defaultOriginPositive.TryDequeue(out var positive) {
                    for incoming in positive.EpsilonIncoming {
                        this.defaultOriginOperations++
                        this.MarkDefaultOrigin(incoming.From, incoming.Witness ?? positive.Witness)
                    }
                }
            }
            if path.Count == 0 {
                return root.Witness
            }
            let states = Dictionary[DefaultOriginQuery, ExpressionSyntax?]()
            states.Add(root, nil)
            for index in path {
                let next = Dictionary[DefaultOriginQuery, ExpressionSyntax?]()
                for state in states {
                    if state.Key.ConsumingByIndex.TryGetValue(index, out var matching) {
                        for edge in matching {
                            this.defaultOriginOperations++
                            next.TryAdd(edge.To, state.Value ?? edge.Witness)
                        }
                    }
                }
                states.Clear()
                for state in next {
                    states.Add(state.Key, state.Value)
                }
            }
            for state in states {
                let witness = state.Value ?? state.Key.Witness
                if witness != nil {
                    return witness
                }
            }
            return nil
        }

        private func AddDefaultOriginEdge(
            from DefaultOriginQuery,
            to DefaultOriginQuery,
            index int32,
            witness ExpressionSyntax?
        ) {
            this.defaultOriginOperations++
            if !this.defaultOriginEdgeKeys.Add((from, to, index)) {
                return
            }
            let edge = DefaultOriginEdge(from, to, index, witness)
            if index < 0 {
                to.EpsilonIncoming.Add(edge)
            } else {
                from.ConsumingOutgoing.Add(edge)
                if !from.ConsumingByIndex.TryGetValue(index, out var matching) {
                    matching = List[DefaultOriginEdge]()
                    from.ConsumingByIndex.Add(index, matching)
                }
                matching.Add(edge)
            }
            this.defaultOriginEdges.Enqueue(edge)
            if index < 0 {
                this.MarkDefaultOrigin(from, witness ?? to.Witness)
            }
        }

        private func MarkDefaultOrigin(query DefaultOriginQuery, witness ExpressionSyntax?) {
            this.defaultOriginOperations++
            if witness != nil && query.Witness == nil {
                query.Witness = witness
                this.defaultOriginPositive.Enqueue(query)
            }
        }

        private func AddDefaultOriginIndex(index int32) {
            if !this.defaultOriginIndices.Add(index) {
                return
            }
            this.AddDefaultOriginEdge(this.defaultOriginFinal, this.defaultOriginFinal, index, nil)
            for query in this.defaultOriginNulls {
                this.AddDefaultOriginEdge(query, this.defaultOriginFinal, index, query.ProjectedNullDefault)
            }
            for guarded in this.defaultOriginGuards.ToArray() {
                this.AddDefaultOriginGuard(guarded.Item1, guarded.Item2, index)
            }
        }

        private func AddDefaultOriginPush(from DefaultOriginQuery, to DefaultOriginQuery, index int32) {
            this.AddDefaultOriginIndex(index)
            if !to.PushParents.TryGetValue(index, out var parents) {
                parents = List[DefaultOriginQuery]()
                to.PushParents.Add(index, parents)
            }
            parents.Add(from)
            if to.ConsumingByIndex.TryGetValue(index, out var matching) {
                for edge in matching.ToArray() {
                    this.defaultOriginOperations++
                    this.AddDefaultOriginEdge(from, edge.To, -1, edge.Witness)
                }
            }
        }

        private func AddDefaultOriginProjection(
            from DefaultOriginQuery,
            source ExpressionSyntax,
            path IReadOnlyList[int32]
        ) {
            var current = from
            for var i = path.Count - 1; i >= 0; i-- {
                let next = if i == 0 { this.GetDefaultOriginQuery(source) } else { DefaultOriginQuery(nil) }
                this.AddDefaultOriginPush(current, next, path[i])
                current = next
            }
            if path.Count == 0 {
                this.AddDefaultOriginEdge(from, this.GetDefaultOriginQuery(source), -1, nil)
            }
        }

        private func AddDefaultOriginGuard(from DefaultOriginQuery, to DefaultOriginQuery, index int32) {
            let projected = DefaultOriginQuery(nil)
            this.AddDefaultOriginEdge(from, projected, index, nil)
            this.AddDefaultOriginPush(projected, to, index)
        }

        private func ExpandDefaultOriginQuery(query DefaultOriginQuery) {
            let source = query.Source!!
            if this.TryGetReachingTupleProjection(source, out var origin, out var projection) {
                this.AddDefaultOriginProjection(query, origin!!, projection!!)
                return
            }
            if source is DefaultExpressionSyntax || source.IsKind(SyntaxKind.DefaultLiteralExpression) {
                this.AddDefaultOriginEdge(query, this.defaultOriginFinal, -1, source)
                return
            }
            if source.IsKind(SyntaxKind.NullLiteralExpression) {
                query.ProjectedNullDefault = SyntaxFactory.LiteralExpression(SyntaxKind.DefaultLiteralExpression)
                this.defaultOriginNulls.Add(query)
                for index in this.defaultOriginIndices.OrderBy((index int32) -> index) {
                    this.AddDefaultOriginEdge(query, this.defaultOriginFinal, index, query.ProjectedNullDefault)
                }
                return
            }
            switch source {
                case parenthesized is ParenthesizedExpressionSyntax {
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(parenthesized.Expression), -1, nil)
                    return
                }
                case suppression is PostfixUnaryExpressionSyntax when suppression.IsKind(
                    SyntaxKind.SuppressNullableWarningExpression
                ) {
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(suppression.Operand), -1, nil)
                    return
                }
                case cast is CastExpressionSyntax {
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(cast.Expression), -1, nil)
                    return
                }
                case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                    SyntaxKind.SimpleAssignmentExpression
                ) ||
                    assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                    let right = this.GetDefaultOriginQuery(assignment.Right)
                    if assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) &&
                        this.CoalesceAssignmentResultIsStaticallyNonNull(assignment) {
                        this.defaultOriginGuards.Add((query, right))
                        for index in this.defaultOriginIndices.OrderBy((index int32) -> index).ToArray() {
                            this.AddDefaultOriginGuard(query, right, index)
                        }
                    } else {
                        this.AddDefaultOriginEdge(query, right, -1, nil)
                    }
                    return
                }
                case conditional is ConditionalExpressionSyntax {
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(conditional.WhenTrue), -1, nil)
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(conditional.WhenFalse), -1, nil)
                    return
                }
                case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(coalesce.Left), -1, nil)
                    this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(coalesce.Right), -1, nil)
                    return
                }
                case switchExpression is SwitchExpressionSyntax {
                    for arm in switchExpression.Arms {
                        this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(arm.Expression), -1, nil)
                    }
                    return
                }
                case tuple is TupleExpressionSyntax {
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        this.AddDefaultOriginIndex(i)
                        this.AddDefaultOriginEdge(
                            query,
                            this.GetDefaultOriginQuery(tuple.Arguments[i].Expression),
                            i,
                            nil
                        )
                    }
                    return
                }
                case member is MemberAccessExpressionSyntax when member.SyntaxTree == this
                    .context
                    .SemanticModel
                    .SyntaxTree &&
                    this.TryGetTupleElementAccess(member, out var receiver, out var projection) {
                    this.AddDefaultOriginProjection(query, receiver!!, projection!!)
                    return
                }
            }
            if source.SyntaxTree != this.context.SemanticModel.SyntaxTree ||
                this.context.GetSymbolInfo(source).Symbol is not ILocalSymbol local ||
                local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is not{} declaration {
                return
            }
            let key = (declaration, source.SpanStart)
            if !this.defaultOriginReachingValues.TryGetValue(key, out var reaching) {
                // A never-written, non-ref local has exactly its initializer at every valid read, including captures.
                reaching = if local.RefKind == RefKind.None &&
                    declaration is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} &&
                    FindEnclosingExecutable(declaration) is {} executable &&
                    !this.IsSymbolReassigned(local, executable) {
                    []ExpressionSyntax{initializer}
                } else {
                    this.GetReachingLocalValues(local, source.SpanStart, preserveProvenance: true)
                }
                this.defaultOriginReachingValues.Add(key, reaching)
            }
            for value in reaching
                .OrderBy((value ExpressionSyntax) -> value.SpanStart)
                .ThenBy(this.TupleReachingStateKey, StringComparer.Ordinal) {
                this.AddDefaultOriginEdge(query, this.GetDefaultOriginQuery(value), -1, nil)
            }
        }

        private func TryGetTupleElementAccess(
            member MemberAccessExpressionSyntax,
            out receiver ExpressionSyntax?,
            out path IReadOnlyList[int32]?
        ) bool {
            let indices = List[int32]()
            var expression ExpressionSyntax = member
            while expression is MemberAccessExpressionSyntax access &&
                this
                    .context
                    .GetSymbolInfo(access.Name)
                    .Symbol is IFieldSymbol{ContainingType: {IsTupleType: true}} field &&
                this.context.GetRawCSharpExpressionType(
                    access.Expression,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is INamedTypeSymbol{IsTupleType: true} tupleType {
                let index = TupleElementIndex(tupleType, field)
                if index < 0 {
                    receiver = nil
                    path = nil
                    return false
                }
                indices.Insert(0, index)
                expression = access.Expression
                while expression is ParenthesizedExpressionSyntax parenthesized {
                    expression = parenthesized.Expression
                }
            }
            receiver = expression
            path = indices
            return indices.Count > 0
        }

        private func GetInferredLocalInitializer(
            local ILocalSymbol?,
            out flowExpression ExpressionSyntax?,
            out flowPosition int32
        ) ExpressionSyntax? {
            flowExpression = nil
            flowPosition = 0
            let declaration SyntaxNode? = local!!.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            if declaration is VariableDeclaratorSyntax declarator {
                flowExpression = declarator.Initializer?.Value
                flowPosition = flowExpression?.SpanStart ?? 0
                return flowExpression
            }
            if declaration is not SingleVariableDesignationSyntax designation ||
                !(
                    designation
                        .Ancestors()
                        .OfType[AssignmentExpressionSyntax]()
                        .FirstOrDefault() is {Left: {} left, Right: {} right}
                ) {
                return nil
            }
            if TryFindDeconstructionPath(designation, left, List[int32](), out var path) {
                flowExpression = ProjectTupleElement(right, path)
                flowPosition = right.SpanStart
            }
            return FindDeconstructionInitializer(designation, left, right)
        }

        private func FindDeconstructionInitializer(
            target SingleVariableDesignationSyntax,
            left ExpressionSyntax?,
            right ExpressionSyntax?,
            visited HashSet[ISymbol]? = nil,
            resolveDefaultOrigin bool = true
        ) ExpressionSyntax? {
            if left == nil || right == nil || !TryFindDeconstructionPath(target, left, List[int32](), out var path) {
                return nil
            }
            if resolveDefaultOrigin {
                let witness = this.FindDefaultOrigin(right, path!!)
                if witness != nil {
                    return witness
                }
            }
            // Non-default tuple leaves also supply delegate and ref-alias provenance to reaching-value callers.
            let aliases = visited ?? HashSet[ISymbol](SymbolEqualityComparer.Default)
            var value = this.ResolveStableTupleAlias(right, aliases)
            for index in path!! {
                if value is not TupleExpressionSyntax tuple || index >= tuple.Arguments.Count {
                    return nil
                }
                value = this.ResolveStableTupleAlias(tuple.Arguments[index].Expression, aliases)
            }
            return value
        }

        private func ResolveStableTupleAlias(
            expression ExpressionSyntax?,
            visited HashSet[ISymbol]? = nil
        ) ExpressionSyntax? {
            var expression = expression
            var visited = visited
            if expression!!.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return expression
            }
            visited ??= HashSet[ISymbol](SymbolEqualityComparer.Default)
            var usePosition = expression!!.SpanStart
            expression = this.UnwrapTuplePreservingCasts(expression)
            while this.context.GetSymbolInfo(expression).Symbol is ILocalSymbol local {
                if !visited.Add(local) {
                    break
                }
                let reaching = this.GetReachingLocalValues(local, usePosition, visited)
                if reaching.Count == 0 {
                    break
                }
                if reaching.Count != 1 {
                    break
                }
                expression = reaching[0]
                usePosition = reaching[0].SpanStart
                if expression.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                    break
                }
                expression = this.UnwrapTuplePreservingCasts(expression)
            }
            return expression
        }

        private func GetReachingLocalValues(
            local ILocalSymbol,
            usePosition int32,
            visited HashSet[ISymbol]? = nil,
            executableOverride SyntaxNode? = nil,
            entryValues IReadOnlyList[ExpressionSyntax]? = nil,
            preserveDelegateCompoundAssignments bool = false,
            preserveProvenance bool = false
        ) IReadOnlyList[ExpressionSyntax] {
            let declaration SyntaxNode? = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            var initializer ExpressionSyntax? = nil
            let declarator VariableDeclaratorSyntax? = declaration as VariableDeclaratorSyntax
            if declarator?.Initializer?.Value is {} declaratorInitializer {
                initializer = declaratorInitializer
            } else if declaration is SingleVariableDesignationSyntax designation &&
                designation
                    .Ancestors()
                    .OfType[AssignmentExpressionSyntax]()
                    .FirstOrDefault() is {Left: {} left, Right: {} right} {
                initializer = if preserveProvenance &&
                    TryFindDeconstructionPath(designation, left, List[int32](), out var path) {
                    this.PreserveDefaultOriginProjection(right, path!!)
                } else {
                    FindDeconstructionInitializer(designation, left, right, visited, resolveDefaultOrigin: false)
                }
            }
            var declarationExecutable SyntaxNode? = declaration!!
                .AncestorsAndSelf()
                .FirstOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                )
            declarationExecutable ??= declaration!!.AncestorsAndSelf().OfType[CompilationUnitSyntax]().FirstOrDefault()
            var executable SyntaxNode? = executableOverride ?? declarationExecutable
            if executable == nil {
                return Array.Empty[ExpressionSyntax]()
            }
            var initialValues = entryValues ?? Array.Empty[ExpressionSyntax]()
            if executableOverride == nil &&
                declarationExecutable != nil &&
                declaration!!.SyntaxTree.GetRoot().FindToken(usePosition).Parent is {} useNode {
                let nestedExecutables = useNode
                    .AncestorsAndSelf()
                    .TakeWhile((node SyntaxNode) -> node.Span != declarationExecutable!!.Span)
                    .Where(
                        (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                            node is AccessorDeclarationSyntax ||
                            node is LocalFunctionStatementSyntax ||
                            node is AnonymousFunctionExpressionSyntax
                    )
                    .Reverse()
                    .ToList()
                for nestedExecutable in nestedExecutables {
                    let declarationVisited HashSet[ISymbol]? = if visited == nil {
                        default(HashSet[ISymbol]?)
                    } else {
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                    }
                    let nestedInitialValues = HashSet[ExpressionSyntax](
                        this.GetReachingLocalValues(
                            local,
                            nestedExecutable.SpanStart,
                            declarationVisited,
                            executable,
                            initialValues,
                            preserveDelegateCompoundAssignments,
                            preserveProvenance
                        )
                    )
                    for invocationPosition in this.GetInvocationPositions(nestedExecutable, executable) {
                        let invocationVisited HashSet[ISymbol]? = if visited == nil {
                            default(HashSet[ISymbol]?)
                        } else {
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                        }
                        nestedInitialValues.UnionWith(
                            this.GetReachingLocalValues(
                                local,
                                invocationPosition,
                                invocationVisited,
                                executable,
                                initialValues,
                                preserveDelegateCompoundAssignments,
                                preserveProvenance
                            )
                        )
                    }
                    var recursiveChanged bool
                    do {
                        recursiveChanged = false
                        for invocationPosition in this.GetInvocationPositions(nestedExecutable, nestedExecutable) {
                            let before = nestedInitialValues.Count
                            let invocationVisited HashSet[ISymbol]? = if visited == nil {
                                default(HashSet[ISymbol]?)
                            } else {
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                            }
                            nestedInitialValues.UnionWith(
                                this.GetReachingLocalValues(
                                    local,
                                    invocationPosition,
                                    invocationVisited,
                                    nestedExecutable,
                                    nestedInitialValues.ToList(),
                                    preserveDelegateCompoundAssignments,
                                    preserveProvenance
                                )
                            )
                            recursiveChanged |= nestedInitialValues.Count != before
                        }
                    } while recursiveChanged
                    initialValues = nestedInitialValues.ToList()
                    executable = nestedExecutable
                }
            }
            var graph ControlFlowGraph?
            try {
                graph = this.CreateControlFlowGraph(executable)
            } catch (ArgumentException) {
                return Array.Empty[ExpressionSyntax]()
            }
            var useBlock BasicBlock? = nil
            var useOperationIndex = -1
            for block in graph!!.Blocks {
                for var i = 0; i < block.Operations.Length; i++ {
                    if block.Operations[i].Syntax.FullSpan.Contains(usePosition) {
                        useBlock = block
                        useOperationIndex = i
                        break
                    }
                }
                if useBlock == nil && block.BranchValue?.Syntax.FullSpan.Contains(usePosition) == true {
                    useBlock = block
                    useOperationIndex = block.Operations.Length
                }
                if useBlock != nil {
                    break
                }
            }
            if useBlock?.IsReachable != true {
                return Array.Empty[ExpressionSyntax]()
            }
            // Backedges retain the read's block; acyclic reads evaluate only its prefix below.
            let predecessorBlocks = GetPredecessorClosure(graph!!, useBlock)
            let outputs = Dictionary[BasicBlock, HashSet[ExpressionSyntax]]()
            let assignedValues = Dictionary[AssignmentExpressionSyntax, ExpressionSyntax]()
            let elementAssignedValues = Dictionary[(Write string, Previous string), ExpressionSyntax]()
            let unknownTuple = CreateUnknownTuple(
                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
            )
            var changed bool
            do {
                changed = false
                for block in graph!!.Blocks {
                    if !block.IsReachable || !predecessorBlocks.Contains(block) {
                        continue
                    }
                    let values = HashSet[ExpressionSyntax]()
                    if block.Kind == BasicBlockKind.Entry {
                        values.UnionWith(initialValues)
                    }
                    for predecessor in block.Predecessors {
                        if outputs.TryGetValue(predecessor.Source, out var predecessorValues) {
                            values.UnionWith(predecessorValues)
                        }
                    }
                    for operation in block.Operations {
                        this.ApplyReachingOperation(
                            operation,
                            declaration,
                            initializer,
                            local,
                            values,
                            assignedValues,
                            elementAssignedValues,
                            visited,
                            unknownTuple,
                            preserveDelegateCompoundAssignments,
                            preserveProvenance: preserveProvenance
                        )
                    }
                    if block.BranchValue is {} branchValue {
                        this.ApplyReachingOperation(
                            branchValue,
                            declaration,
                            initializer,
                            local,
                            values,
                            assignedValues,
                            elementAssignedValues,
                            visited,
                            unknownTuple,
                            preserveDelegateCompoundAssignments,
                            preserveProvenance: preserveProvenance
                        )
                    }
                    if !outputs.TryGetValue(block, out var previous) || !previous.SetEquals(values) {
                        outputs[block] = values
                        changed = true
                    }
                }
            } while changed
            let reaching = HashSet[ExpressionSyntax]()
            for predecessor in useBlock.Predecessors {
                if outputs.TryGetValue(predecessor.Source, out var predecessorValues) {
                    reaching.UnionWith(predecessorValues)
                }
            }
            for var i = 0; i < useOperationIndex; i++ {
                this.ApplyReachingOperation(
                    useBlock.Operations[i],
                    declaration,
                    initializer,
                    local,
                    reaching,
                    assignedValues,
                    elementAssignedValues,
                    visited,
                    unknownTuple,
                    preserveDelegateCompoundAssignments,
                    preserveProvenance: preserveProvenance
                )
            }
            if useOperationIndex < useBlock.Operations.Length {
                this.ApplyReachingOperation(
                    useBlock.Operations[useOperationIndex],
                    declaration,
                    initializer,
                    local,
                    reaching,
                    assignedValues,
                    elementAssignedValues,
                    visited,
                    unknownTuple,
                    preserveDelegateCompoundAssignments,
                    usePosition,
                    preserveProvenance
                )
            } else if useBlock.BranchValue is {} branchValue {
                this.ApplyReachingOperation(
                    branchValue,
                    declaration,
                    initializer,
                    local,
                    reaching,
                    assignedValues,
                    elementAssignedValues,
                    visited,
                    unknownTuple,
                    preserveDelegateCompoundAssignments,
                    usePosition,
                    preserveProvenance
                )
            }
            return reaching.ToList()
        }

        private func GetInvocationPositions(nestedExecutable SyntaxNode, enclosingExecutable SyntaxNode?) sequence[
            int32
        ] {
            var callable ISymbol? = nil
            var anonymousFunction AnonymousFunctionExpressionSyntax? = nil
            if nestedExecutable is LocalFunctionStatementSyntax localFunction {
                callable = this.context.SemanticModel.GetDeclaredSymbol(localFunction)
            } else if nestedExecutable is AnonymousFunctionExpressionSyntax nestedAnonymousFunction {
                anonymousFunction = nestedAnonymousFunction
                var owner SyntaxNode? = anonymousFunction
                while switch owner!!.Parent {
                    case parenthesized is ParenthesizedExpressionSyntax when parenthesized.Expression == owner: true
                    case cast is CastExpressionSyntax when cast.Expression == owner: true
                    case suppression is PostfixUnaryExpressionSyntax when suppression.IsKind(
                        SyntaxKind.SuppressNullableWarningExpression
                    ) &&
                        suppression.Operand == owner: true
                    default: false
                } {
                    owner = owner!!.Parent
                }
                if owner!!.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                    callable = this.context.SemanticModel.GetDeclaredSymbol(declarator)
                } else if owner!!.Parent is AssignmentExpressionSyntax assignment {
                    callable = this.context.GetSymbolInfo(assignment.Left).Symbol
                }
            }
            if callable == nil && anonymousFunction == nil {
                yield break
            }
            let executionBody SyntaxNode? = switch enclosingExecutable {
                case anonymous is AnonymousFunctionExpressionSyntax: cast[SyntaxNode](anonymous.Body)
                case LocalFunctionStatementSyntax{Body: {} body}: cast[SyntaxNode](body)
                case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} expression}}: cast[SyntaxNode](
                    expression
                )
                default: enclosingExecutable
            }
            let completedQueries = Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
            for invocation in EagerExecutionNodes(executionBody).OfType[InvocationExpressionSyntax]() {
                let invokedMethod IMethodSymbol? = this.context.GetSymbolInfo(invocation).Symbol as IMethodSymbol
                if anonymousFunction != nil && invokedMethod?.MethodKind != MethodKind.DelegateInvoke {
                    continue
                }
                if anonymousFunction == nil &&
                    (
                        invokedMethod == nil ||
                            (
                                invokedMethod.MethodKind != MethodKind.LocalFunction &&
                                    invokedMethod.MethodKind != MethodKind.DelegateInvoke
                            )
                    ) {
                    continue
                }
                var target = invocation.Expression
                if target is MemberAccessExpressionSyntax invoke && invoke.Name.Identifier.ValueText == "Invoke" {
                    target = invoke.Expression
                } else if target is MemberBindingExpressionSyntax binding &&
                    binding.Name.Identifier.ValueText == "Invoke" &&
                    invocation.Parent is ConditionalAccessExpressionSyntax conditional {
                    target = conditional.Expression
                }
                if anonymousFunction == nil {
                    if callable is not IMethodSymbol callableLocalFunction ||
                        !this.DelegateExpressionReachesLocalFunction(
                            target,
                            invocation.SpanStart,
                            callableLocalFunction,
                            HashSet[ISymbol](SymbolEqualityComparer.Default),
                            enclosingExecutable,
                            completedQueries: completedQueries
                        ) {
                        continue
                    }
                } else if !this.DelegateExpressionReachesAnonymousFunction(
                    target,
                    invocation.SpanStart,
                    anonymousFunction,
                    enclosingExecutable,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    completedQueries: completedQueries
                ) {
                    continue
                }
                yield invocation.ArgumentList.CloseParenToken.SpanStart
            }
            for escape in EagerExecutionNodes(executionBody) {
                var value ExpressionSyntax?
                var position int32
                var includeLaterStates bool
                switch escape {
                    case returnedStatement is ReturnStatementSyntax {
                        let returned ExpressionSyntax? = returnedStatement.Expression
                        if returned == nil {
                            continue
                        }
                        value = returned
                        position = returned.Span.End - 1
                        includeLaterStates = true
                    }
                    case yieldedStatement is YieldStatementSyntax when yieldedStatement.IsKind(
                        SyntaxKind.YieldReturnStatement
                    ) {
                        let yielded ExpressionSyntax? = yieldedStatement.Expression
                        if yielded == nil {
                            continue
                        }
                        value = yielded
                        position = yielded.Span.End - 1
                        includeLaterStates = true
                    }
                    case argument is ArgumentSyntax when !argument.RefOrOutKeyword.IsKind(SyntaxKind.OutKeyword) &&
                        (
                            this.context.GetRawCSharpConvertedType(
                                argument.Expression,
                                RawRoslynTypeReason.CSharpConversionClassification
                            ) ??
                                this.context.GetRawCSharpExpressionType(
                                    argument.Expression,
                                    RawRoslynTypeReason.SyntaxDispatch
                                )
                        )?.TypeKind == TypeKind
                            .Delegate {
                        let behavior = this.GetDelegateArgumentBehavior(argument)
                        if behavior == DelegateArgumentBehavior.NotObserved {
                            continue
                        }
                        value = argument.Expression
                        position = if argument.Parent?.Parent is InvocationExpressionSyntax escapedInvocation {
                            escapedInvocation.ArgumentList.CloseParenToken.SpanStart
                        } else {
                            argument.Span.End
                        }
                        includeLaterStates = behavior == DelegateArgumentBehavior.Escapes
                    }
                    default {
                        continue
                    }
                }
                let reachesCallable = if anonymousFunction != nil {
                    this.DelegateExpressionReachesAnonymousFunction(
                        value,
                        value.SpanStart,
                        anonymousFunction,
                        enclosingExecutable,
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        completedQueries: completedQueries
                    )
                } else {
                    callable is IMethodSymbol escapedLocalFunction &&
                        this.DelegateExpressionReachesLocalFunction(
                            value,
                            value.SpanStart,
                            escapedLocalFunction,
                            HashSet[ISymbol](SymbolEqualityComparer.Default),
                            enclosingExecutable,
                            completedQueries: completedQueries
                        )
                }
                if reachesCallable {
                    yield position
                    if includeLaterStates {
                        for later in EagerExecutionNodes(executionBody)
                            .OfType[StatementSyntax]()
                            .Where((statement StatementSyntax) -> statement.SpanStart > escape!!.SpanStart) {
                            yield later.Span.End - 1
                        }
                    }
                }
            }
            let trackedLocalFunction IMethodSymbol? = if anonymousFunction == nil {
                callable as IMethodSymbol
            } else {
                default(IMethodSymbol?)
            }
            if anonymousFunction == nil && trackedLocalFunction == nil {
                yield break
            }
            let eagerAssignments = EagerExecutionNodes(executionBody)
                .OfType[AssignmentExpressionSyntax]()
                .Select((candidate AssignmentExpressionSyntax) -> candidate.SpanStart)
                .ToHashSet()
            for assignment in executionBody!!
                .DescendantNodes()
                .OfType[AssignmentExpressionSyntax]()
                .Where((candidate AssignmentExpressionSyntax) -> this.IsNonLocalDelegateStorage(candidate.Left)) {
                let assignmentExecutable = FindEnclosingExecutable(assignment) ?? enclosingExecutable
                let reachesAssignedCallable = if anonymousFunction != nil {
                    this.DelegateExpressionReachesAnonymousFunction(
                        assignment.Right,
                        assignment.Right.SpanStart,
                        anonymousFunction,
                        assignmentExecutable,
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        completedQueries: completedQueries
                    )
                } else {
                    this.DelegateExpressionReachesLocalFunction(
                        assignment.Right,
                        assignment.Right.SpanStart,
                        trackedLocalFunction!!,
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        assignmentExecutable,
                        completedQueries: completedQueries
                    )
                }
                if !reachesAssignedCallable {
                    continue
                }
                let isDirectEagerAssignment = eagerAssignments.Contains(assignment.SpanStart)
                for later in EagerExecutionNodes(executionBody)
                    .OfType[StatementSyntax]()
                    .Where(
                        (statement StatementSyntax) -> !isDirectEagerAssignment ||
                            statement.SpanStart >= assignment.Span.End
                    ) {
                    let position = later.Span.End - 1
                    if this.NonLocalDelegateMayReferenceAnonymousFunction(
                        assignment.Left,
                        position,
                        anonymousFunction,
                        enclosingExecutable,
                        trackedLocalFunction,
                        completedQueries: completedQueries
                    ) {
                        yield position
                    }
                }
            }
        }

        private func GetDelegateArgumentBehavior(argument ArgumentSyntax) DelegateArgumentBehavior {
            let parameter IParameterSymbol? = DetermineParameter(argument, this.context)
            if parameter == nil || parameter.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return DelegateArgumentBehavior.Escapes
            }
            if DelegateCalleeMayDispatchDynamically(argument, parameter) {
                return DelegateArgumentBehavior.Escapes
            }
            var invoked = false
            for reference in parameter.DeclaringSyntaxReferences {
                if reference.GetSyntax() is not ParameterSyntax declaration {
                    return DelegateArgumentBehavior.Escapes
                }
                let model = if declaration.SyntaxTree == this.context.SemanticModel.SyntaxTree {
                    this.context.SemanticModel
                } else {
                    this.context.GetOwnedSemanticModel(declaration.SyntaxTree, this.context.Compilation)
                }
                let executable SyntaxNode? = declaration
                    .Ancestors()
                    .FirstOrDefault(
                        (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                            node is LocalFunctionStatementSyntax ||
                            node is AnonymousFunctionExpressionSyntax
                    )
                if executable == nil {
                    return DelegateArgumentBehavior.Escapes
                }
                let body SyntaxNode? = switch executable {
                    case LocalFunctionStatementSyntax{Body: {} block}: cast[SyntaxNode](block)
                    case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} expression}}: cast[SyntaxNode](
                        expression
                    )
                    case anonymous is AnonymousFunctionExpressionSyntax: cast[SyntaxNode](anonymous.Body)
                    default: executable
                }
                let eagerUses = EagerExecutionNodes(body)
                    .OfType[IdentifierNameSyntax]()
                    .Where(
                        (identifier IdentifierNameSyntax) -> SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(identifier).Symbol,
                            parameter
                        )
                    )
                    .ToList()
                for use in eagerUses {
                    if DelegateParameterUseIsInvocation(use) {
                        invoked = true
                        continue
                    }
                    if DelegateParameterUseIsNonEscapingObservation(use, model) {
                        continue
                    }
                    let aliasBehavior = GetSourceDelegateAliasBehavior(
                        use,
                        body,
                        model,
                        HashSet[ISymbol](SymbolEqualityComparer.Default)
                    )
                    if aliasBehavior == DelegateArgumentBehavior.Escapes {
                        return DelegateArgumentBehavior.Escapes
                    }
                    invoked |= aliasBehavior == DelegateArgumentBehavior.InvokedDuringCall
                }
                let eagerUseStarts = eagerUses.Select((use IdentifierNameSyntax) -> use.SpanStart).ToHashSet()
                let capturedByNestedExecutable = body!!
                    .DescendantNodes()
                    .OfType[IdentifierNameSyntax]()
                    .Any(
                        (identifier IdentifierNameSyntax) -> !eagerUseStarts.Contains(identifier.SpanStart) &&
                            SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(identifier).Symbol, parameter)
                    )
                if capturedByNestedExecutable {
                    return DelegateArgumentBehavior.Escapes
                }
            }
            return if invoked {
                DelegateArgumentBehavior.InvokedDuringCall
            } else {
                DelegateArgumentBehavior.NotObserved
            }
        }

        private func DelegateExpressionReachesLocalFunction(
            expression ExpressionSyntax?,
            usePosition int32,
            localFunction IMethodSymbol,
            visited HashSet[ISymbol],
            enclosingExecutable SyntaxNode? = nil,
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) bool {
            let activeStorage = visitedStorage ?? HashSet[string](StringComparer.Ordinal)
            for candidate in expression!!.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                if candidate.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                    continue
                }
                let symbol ISymbol? = this.context.GetSymbolInfo(candidate).Symbol
                if LocalFunctionMatches(symbol, localFunction) {
                    return true
                }
                if symbol is ILocalSymbol delegateLocal &&
                    TranslationContext
                        .GetRawCSharpLocalType(delegateLocal, RawRoslynTypeReason.SyntaxDispatch)
                        .TypeKind == TypeKind.Delegate &&
                    this.DelegateLocalReachesLocalFunction(
                        delegateLocal,
                        usePosition,
                        localFunction,
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                        activeStorage,
                        callerChain,
                        completedQueries,
                        cycleFlags
                    ) {
                    return true
                }
                if (
                    symbol is IFieldSymbol ||
                        symbol is IPropertySymbol ||
                        symbol is IEventSymbol ||
                        (candidate is ElementAccessExpressionSyntax && this.IsNonLocalDelegateStorage(candidate))
                ) &&
                    this.NonLocalDelegateMayReferenceAnonymousFunction(
                        candidate,
                        usePosition,
                        anonymousFunction: nil,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        localFunction,
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                        HashSet[string](activeStorage, StringComparer.Ordinal),
                        callerChain,
                        completedQueries: completedQueries,
                        cycleFlags: cycleFlags
                    ) {
                    return true
                }
                if symbol is IPropertySymbol{GetMethod: {} getter} property &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(getter, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(property.OriginalDefinition) {
                    let nextCallerChain = AppendDelegateCaller(
                        callerChain,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        candidate.SpanStart,
                        candidate
                    )
                    for returned in this.GetSourceCallableReturnExpressions(getter) {
                        if this.DelegateExpressionReachesLocalFunction(
                            returned,
                            returned!!.SpanStart,
                            localFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            FindEnclosingExecutable(returned),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            nextCallerChain,
                            completedQueries,
                            cycleFlags
                        ) {
                            return true
                        }
                    }
                }
                if candidate is InvocationExpressionSyntax candidateInvocation &&
                    symbol is IMethodSymbol factory &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(factory.OriginalDefinition) {
                    let nextCallerChain = AppendDelegateCaller(
                        callerChain,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        candidate.SpanStart,
                        candidateInvocation
                    )
                    for returned in this.GetSourceCallableReturnExpressions(factory) {
                        if this.DelegateExpressionReachesLocalFunction(
                            returned,
                            returned!!.SpanStart,
                            localFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            FindEnclosingExecutable(returned),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            nextCallerChain,
                            completedQueries,
                            cycleFlags
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func DelegateLocalReachesLocalFunction(
            local ILocalSymbol,
            usePosition int32,
            localFunction IMethodSymbol,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) bool {
            let decl = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            let declExec = if decl != nil { FindEnclosingExecutable(decl) } else { default(SyntaxNode?) }
            if decl is VariableDeclaratorSyntax && !this.LocalHasNonDirectWrite(local, declExec) {
                return this
                    .DelegateLocalReachingStates(
                        local,
                        usePosition,
                        anonymousFunction: nil,
                        declExec,
                        localFunction,
                        visited,
                        visitedStorage ?? HashSet[string](StringComparer.Ordinal),
                        callerChain,
                        completedQueries: completedQueries,
                        cycleFlags: cycleFlags
                    )
                    .Any((count int32) -> count > 0)
            }
            if !visited.Add(local) {
                return false
            }
            let activeStorage = visitedStorage ?? HashSet[string](StringComparer.Ordinal)
            for value in this.GetReachingLocalValues(local, usePosition, preserveDelegateCompoundAssignments: true) {
                for expression in value.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                    if expression.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                        continue
                    }
                    let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
                    if LocalFunctionMatches(symbol, localFunction) {
                        return true
                    }
                    if symbol is ILocalSymbol alias &&
                        TranslationContext
                            .GetRawCSharpLocalType(alias, RawRoslynTypeReason.SyntaxDispatch)
                            .TypeKind == TypeKind.Delegate &&
                        this.DelegateLocalReachesLocalFunction(
                            alias,
                            expression.SpanStart,
                            localFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            callerChain,
                            completedQueries,
                            cycleFlags
                        ) {
                        return true
                    }
                    if (
                        symbol is IFieldSymbol ||
                            symbol is IPropertySymbol ||
                            symbol is IEventSymbol ||
                            (expression is ElementAccessExpressionSyntax && this.IsNonLocalDelegateStorage(expression))
                    ) &&
                        this.NonLocalDelegateMayReferenceAnonymousFunction(
                            expression,
                            expression.SpanStart,
                            anonymousFunction: nil,
                            FindEnclosingExecutable(expression),
                            localFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            callerChain,
                            completedQueries: completedQueries,
                            cycleFlags: cycleFlags
                        ) {
                        return true
                    }
                    if symbol is IPropertySymbol{GetMethod: {} getter} property &&
                        IsDelegateLikeStorageType(
                            TranslationContext.GetRawCSharpReturnType(getter, RawRoslynTypeReason.SyntaxDispatch)
                        ) &&
                        visited.Add(property.OriginalDefinition) {
                        let nextCallerChain = AppendDelegateCaller(
                            callerChain,
                            FindEnclosingExecutable(expression),
                            expression.SpanStart,
                            expression
                        )
                        for returned in this.GetSourceCallableReturnExpressions(getter) {
                            if this.DelegateExpressionReachesLocalFunction(
                                returned,
                                returned!!.SpanStart,
                                localFunction,
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                                FindEnclosingExecutable(returned),
                                HashSet[string](activeStorage, StringComparer.Ordinal),
                                nextCallerChain,
                                completedQueries,
                                cycleFlags
                            ) {
                                return true
                            }
                        }
                    }
                    if expression is InvocationExpressionSyntax expressionInvocation &&
                        symbol is IMethodSymbol factory &&
                        IsDelegateLikeStorageType(
                            TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                        ) &&
                        visited.Add(factory.OriginalDefinition) {
                        let nextCallerChain = AppendDelegateCaller(
                            callerChain,
                            FindEnclosingExecutable(expression),
                            expression.SpanStart,
                            expressionInvocation
                        )
                        for returned in this.GetSourceCallableReturnExpressions(factory) {
                            if this.DelegateExpressionReachesLocalFunction(
                                returned,
                                returned!!.SpanStart,
                                localFunction,
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                                FindEnclosingExecutable(returned),
                                HashSet[string](activeStorage, StringComparer.Ordinal),
                                nextCallerChain,
                                completedQueries,
                                cycleFlags
                            ) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }

        private func DelegateExpressionReachesAnonymousFunction(
            expression ExpressionSyntax?,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            enclosingExecutable SyntaxNode?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) bool {
            let activeStorage = visitedStorage ?? HashSet[string](StringComparer.Ordinal)
            if expression!!
                .DescendantNodesAndSelf()
                .Any(
                    (node SyntaxNode) -> node.SyntaxTree == anonymousFunction!!.SyntaxTree &&
                        node.Span == anonymousFunction!!.Span
                ) {
                return true
            }
            for candidate in expression!!.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                if candidate.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                    continue
                }
                let symbol ISymbol? = this.context.GetSymbolInfo(candidate).Symbol
                if symbol is ILocalSymbol local &&
                    TranslationContext
                        .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                        .TypeKind == TypeKind.Delegate &&
                    this.DelegateLocalReachesAnonymousFunction(
                        local,
                        usePosition,
                        anonymousFunction,
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                    ) {
                    return true
                }
                if (symbol is IFieldSymbol || symbol is IPropertySymbol || symbol is IEventSymbol) &&
                    this.NonLocalDelegateMayReferenceAnonymousFunction(
                        candidate,
                        usePosition,
                        anonymousFunction,
                        enclosingExecutable,
                        localFunction: nil,
                        visited: HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                        visitedStorage: HashSet[string](activeStorage, StringComparer.Ordinal),
                        callerChain: callerChain,
                        completedQueries: completedQueries,
                        cycleFlags: cycleFlags
                    ) {
                    return true
                }
                if symbol is IPropertySymbol{GetMethod: {} getter} property &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(getter, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(property.OriginalDefinition) {
                    let nextCallerChain = AppendDelegateCaller(
                        callerChain,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        candidate.SpanStart,
                        candidate
                    )
                    for returned in this.GetSourceCallableReturnExpressions(getter) {
                        if this.DelegateExpressionReachesAnonymousFunction(
                            returned,
                            returned!!.SpanStart,
                            anonymousFunction,
                            FindEnclosingExecutable(returned),
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            nextCallerChain,
                            completedQueries,
                            cycleFlags
                        ) {
                            return true
                        }
                    }
                }
                if candidate is InvocationExpressionSyntax candidateInvocation &&
                    symbol is IMethodSymbol factory &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(factory.OriginalDefinition) {
                    let nextCallerChain = AppendDelegateCaller(
                        callerChain,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        candidate.SpanStart,
                        candidateInvocation
                    )
                    for returned in this.GetSourceCallableReturnExpressions(factory) {
                        if this.DelegateExpressionReachesAnonymousFunction(
                            returned,
                            returned!!.SpanStart,
                            anonymousFunction,
                            FindEnclosingExecutable(returned),
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            HashSet[string](activeStorage, StringComparer.Ordinal),
                            nextCallerChain,
                            completedQueries,
                            cycleFlags
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func GetSourceCallableReturnExpressions(method IMethodSymbol?) sequence[ExpressionSyntax?] {
            if method == nil {
                yield break
            }
            for reference in method.OriginalDefinition.DeclaringSyntaxReferences {
                let declaration = reference.GetSyntax()
                if !this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                    continue
                }
                switch declaration {
                    case MethodDeclarationSyntax{ExpressionBody: {Expression: {} expression}} {
                        yield expression
                        continue
                    }
                    case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} expression}} {
                        yield expression
                        continue
                    }
                    case PropertyDeclarationSyntax{ExpressionBody: {Expression: {} expression}} {
                        yield expression
                        continue
                    }
                    case AccessorDeclarationSyntax{ExpressionBody: {Expression: {} expression}} {
                        yield expression
                        continue
                    }
                    case ArrowExpressionClauseSyntax{Expression: {} expression} {
                        yield expression
                        continue
                    }
                }
                let body SyntaxNode? = switch declaration {
                    case BaseMethodDeclarationSyntax{Body: {} block}: block
                    case LocalFunctionStatementSyntax{Body: {} block}: block
                    case AccessorDeclarationSyntax{Body: {} block}: block
                    default: default(BlockSyntax?)
                }
                if body == nil {
                    continue
                }
                for returned in EagerExecutionNodes(body)
                    .OfType[ReturnStatementSyntax]()
                    .Where((statement ReturnStatementSyntax) -> statement.Expression != nil) {
                    yield returned.Expression
                }
            }
        }

        private let cachedDelegateBlockOutputs Dictionary[string, Dictionary[BasicBlock, HashSet[int32]]] = Dictionary[
            string,
            Dictionary[BasicBlock, HashSet[int32]]
        ](StringComparer.Ordinal)

        private let syntaxTreeCacheIds Dictionary[SyntaxTree, int32] = Dictionary[SyntaxTree, int32]()

        private func GetSyntaxTreeCacheId(tree SyntaxTree?) int32 {
            if tree == nil {
                return -1
            }
            if this.syntaxTreeCacheIds.TryGetValue(tree, out var id) {
                return id
            }
            let nextId = this.syntaxTreeCacheIds.Count
            this.syntaxTreeCacheIds[tree] = nextId
            return nextId
        }

        private func NonLocalDelegateMayReferenceAnonymousFunction(
            storage ExpressionSyntax,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol? = nil,
            visited HashSet[ISymbol]? = nil,
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            receiverOverride ExpressionSyntax? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) bool -> this
            .NonLocalDelegateReachingStates(
                storage,
                usePosition,
                anonymousFunction,
                enclosingExecutable,
                localFunction,
                visited ?? HashSet[ISymbol](SymbolEqualityComparer.Default),
                visitedStorage ?? HashSet[string](StringComparer.Ordinal),
                callerChain,
                isConstructedTarget: false,
                receiverOverride: receiverOverride,
                completedQueries: completedQueries ?? Dictionary[string, HashSet[int32]](StringComparer.Ordinal),
                cycleFlags: cycleFlags ?? List[bool]()
            )
            .Any((count int32) -> count > 0)

        private func NonLocalDelegateReachingStates(
            storage ExpressionSyntax,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            isConstructedTarget bool = false,
            receiverOverride ExpressionSyntax? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) HashSet[int32] {
            if !this.IsNonLocalDelegateStorage(storage) {
                return HashSet[int32]{0}
            }
            using let _ = this.context.UseSemanticModelFor((enclosingExecutable ?? storage).SyntaxTree)
            let activeCompleted = completedQueries ?? Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
            let activeCycleFlags = cycleFlags ?? List[bool]()
            if !isConstructedTarget && localFunction != nil && localFunction.IsGenericMethod {
                let targets = this.GetConstructedLocalFunctionTargets(localFunction, enclosingExecutable)
                let combinedStates = HashSet[int32]()
                for target in targets {
                    combinedStates.UnionWith(
                        this.NonLocalDelegateReachingStates(
                            storage,
                            usePosition,
                            anonymousFunction,
                            enclosingExecutable,
                            target,
                            visited,
                            visitedStorage,
                            callerChain,
                            isConstructedTarget: true,
                            receiverOverride: receiverOverride,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    )
                }
                return combinedStates
            }
            let scopedStorageKey = this.GetDelegateStorageCycleKey(
                storage,
                enclosingExecutable,
                receiverOverride,
                usePosition
            )
            let cacheKey = this.BuildDelegateQueryCacheKey(
                scopedStorageKey,
                usePosition,
                anonymousFunction,
                localFunction,
                callerChain
            )
            if cacheKey.Length > 0 && activeCompleted.TryGetValue(cacheKey, out var cachedResult) {
                return HashSet[int32](cachedResult)
            }
            var graph ControlFlowGraph?
            try {
                graph = this.CreateControlFlowGraph(enclosingExecutable)
            } catch (ArgumentException) {
                return HashSet[int32]{0}
            }
            var useBlock BasicBlock? = nil
            var useOperationIndex = -1
            for block in graph!!.Blocks {
                for var i = 0; i < block.Operations.Length; i++ {
                    if block.Operations[i].Syntax.FullSpan.Contains(usePosition) {
                        useBlock = block
                        useOperationIndex = i
                        break
                    }
                }
                if useBlock == nil && block.BranchValue?.Syntax.FullSpan.Contains(usePosition) == true {
                    useBlock = block
                    useOperationIndex = block.Operations.Length
                }
                if useBlock != nil {
                    break
                }
            }
            if useBlock?.IsReachable != true {
                return HashSet[int32]{0}
            }
            let predecessorBlocks = GetPredecessorClosure(graph!!, useBlock)
            let cycleStorageKey = if predecessorBlocks.Contains(useBlock) || scopedStorageKey.Length == 0 {
                scopedStorageKey
            } else {
                "$scopedStorageKey@$usePosition"
            }
            let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
            let nextVisitedStorage = HashSet[string](visitedStorage, StringComparer.Ordinal)
            if cycleStorageKey.Length > 0 && !nextVisitedStorage.Add(cycleStorageKey) {
                activeCycleFlags.Add(true)
                return if this.StorageMayEverReachTarget(
                    storage,
                    enclosingExecutable,
                    anonymousFunction,
                    localFunction,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    HashSet[string](StringComparer.Ordinal),
                    receiverOverride
                ) {
                    HashSet[int32]{0, 1, 2}
                } else {
                    HashSet[int32]{0}
                }
            }
            let cycleCountBefore = activeCycleFlags.Count
            let blockCachePosition = if this.CanShareDelegateBlockOutputsAcrossPositions(storage, receiverOverride) {
                -1 - useBlock.Ordinal
            } else {
                usePosition
            }
            let blockCacheKey = this.BuildDelegateQueryCacheKey(
                scopedStorageKey,
                blockCachePosition,
                anonymousFunction,
                localFunction,
                callerChain
            )
            var outputs Dictionary[BasicBlock, HashSet[int32]]? = nil
            if visitedStorage.Count == 0 &&
                blockCacheKey.Length > 0 &&
                this.cachedDelegateBlockOutputs.TryGetValue(blockCacheKey, out var cachedOutputs) {
                outputs = cachedOutputs
            }
            if outputs == nil {
                let entryStates = if callerChain == nil || callerChain.Count == 0 {
                    HashSet[int32]{0}
                } else {
                    let lastCaller = callerChain[callerChain.Count - 1]
                    let remainingChain = callerChain.Take(callerChain.Count - 1).ToArray()
                    if lastCaller.Executable != nil &&
                        lastCaller.Executable != enclosingExecutable &&
                        this.TryMapStorageReceiverToCallSite(
                            storage,
                            receiverOverride,
                            enclosingExecutable,
                            lastCaller.CallSite,
                            out var mappedReceiverOverride
                        ) {
                        this.NonLocalDelegateReachingStates(
                            storage,
                            lastCaller.CallPosition,
                            anonymousFunction,
                            lastCaller.Executable,
                            localFunction,
                            nextVisited,
                            nextVisitedStorage,
                            remainingChain,
                            isConstructedTarget: true,
                            receiverOverride: mappedReceiverOverride,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    } else {
                        HashSet[int32]{0, 1, 2}
                    }
                }
                let computedOutputs = Dictionary[BasicBlock, HashSet[int32]]()
                var changed bool
                do {
                    changed = false
                    for block in graph!!.Blocks {
                        if !block.IsReachable || !predecessorBlocks.Contains(block) {
                            continue
                        }
                        var states = AccumulateBlockInputStates(graph!!, block, entryStates, computedOutputs)
                        for operation in block.Operations {
                            states = this.ApplyDelegateReachingOperation(
                                operation,
                                storage,
                                states,
                                anonymousFunction,
                                usePosition,
                                enclosingExecutable: enclosingExecutable,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: callerChain,
                                receiverOverride: receiverOverride,
                                completedQueries: activeCompleted,
                                cycleFlags: activeCycleFlags
                            )
                        }
                        if block.BranchValue is {} branchValue {
                            states = this.ApplyDelegateReachingOperation(
                                branchValue,
                                storage,
                                states,
                                anonymousFunction,
                                usePosition,
                                enclosingExecutable: enclosingExecutable,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: callerChain,
                                receiverOverride: receiverOverride,
                                completedQueries: activeCompleted,
                                cycleFlags: activeCycleFlags
                            )
                        }
                        if !computedOutputs.TryGetValue(block, out var previous) || !previous.SetEquals(states) {
                            computedOutputs[block] = states
                            changed = true
                        }
                    }
                } while changed
                outputs = computedOutputs
                if visitedStorage.Count == 0 && blockCacheKey.Length > 0 {
                    this.cachedDelegateBlockOutputs[blockCacheKey] = computedOutputs
                }
            }
            var reaching = HashSet[int32]()
            let useEntryStates = if useBlock.Kind == BasicBlockKind.Entry {
                if callerChain == nil || callerChain.Count == 0 {
                    HashSet[int32]{0}
                } else {
                    let lastCaller = callerChain[callerChain.Count - 1]
                    let remainingChain = callerChain.Take(callerChain.Count - 1).ToArray()
                    if lastCaller.Executable != nil &&
                        lastCaller.Executable != enclosingExecutable &&
                        this.TryMapStorageReceiverToCallSite(
                            storage,
                            receiverOverride,
                            enclosingExecutable,
                            lastCaller.CallSite,
                            out var mappedReceiverOverride
                        ) {
                        this.NonLocalDelegateReachingStates(
                            storage,
                            lastCaller.CallPosition,
                            anonymousFunction,
                            lastCaller.Executable,
                            localFunction,
                            nextVisited,
                            nextVisitedStorage,
                            remainingChain,
                            isConstructedTarget: true,
                            receiverOverride: mappedReceiverOverride,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    } else {
                        HashSet[int32]{0, 1, 2}
                    }
                }
            } else {
                HashSet[int32]()
            }
            reaching.UnionWith(AccumulateBlockInputStates(graph!!, useBlock, useEntryStates, outputs))
            for var i = 0; i < useOperationIndex; i++ {
                reaching = this.ApplyDelegateReachingOperation(
                    useBlock.Operations[i],
                    storage,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    enclosingExecutable: enclosingExecutable,
                    localFunction: localFunction,
                    visited: nextVisited,
                    visitedStorage: nextVisitedStorage,
                    callerChain: callerChain,
                    receiverOverride: receiverOverride,
                    completedQueries: activeCompleted,
                    cycleFlags: activeCycleFlags
                )
            }
            if useOperationIndex < useBlock.Operations.Length {
                reaching = this.ApplyDelegateReachingOperation(
                    useBlock.Operations[useOperationIndex],
                    storage,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    usePosition,
                    enclosingExecutable,
                    localFunction,
                    nextVisited,
                    nextVisitedStorage,
                    callerChain,
                    receiverOverride,
                    activeCompleted,
                    activeCycleFlags
                )
            } else if useBlock.BranchValue is {} branchValue {
                reaching = this.ApplyDelegateReachingOperation(
                    branchValue,
                    storage,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    usePosition,
                    enclosingExecutable,
                    localFunction,
                    nextVisited,
                    nextVisitedStorage,
                    callerChain,
                    receiverOverride,
                    activeCompleted,
                    activeCycleFlags
                )
            }
            if cacheKey.Length > 0 && (visitedStorage.Count == 0 || activeCycleFlags.Count == cycleCountBefore) {
                activeCompleted[cacheKey] = HashSet[int32](reaching)
            }
            return reaching
        }

        private func DelegateLocalReachingStates(
            local ILocalSymbol,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            isConstructedTarget bool = false,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) HashSet[int32] {
            let activeCompleted = completedQueries ?? Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
            let activeCycleFlags = cycleFlags ?? List[bool]()
            using let _ = this.context.UseSemanticModelFor(enclosingExecutable?.SyntaxTree)
            if !isConstructedTarget && localFunction != nil && localFunction.IsGenericMethod {
                let targets = this.GetConstructedLocalFunctionTargets(localFunction, enclosingExecutable)
                let combinedStates = HashSet[int32]()
                for target in targets {
                    combinedStates.UnionWith(
                        this.DelegateLocalReachingStates(
                            local,
                            usePosition,
                            anonymousFunction,
                            enclosingExecutable,
                            target,
                            visited,
                            visitedStorage,
                            callerChain,
                            isConstructedTarget: true,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    )
                }
                return combinedStates
            }
            let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
            let localLocation = local.Locations.FirstOrDefault()
            let localTreeId = this.GetSyntaxTreeCacheId(enclosingExecutable?.SyntaxTree ?? localLocation?.SourceTree)
            let localStorageKey = "$localTreeId:${enclosingExecutable?.SpanStart ?? -1}:local:${local.Name}:${localLocation?.SourceSpan.Start ?? -1}"
            let cacheKey = this.BuildDelegateQueryCacheKey(
                localStorageKey,
                usePosition,
                anonymousFunction,
                localFunction,
                callerChain
            )
            if cacheKey.Length > 0 && activeCompleted.TryGetValue(cacheKey, out var cachedResult) {
                return HashSet[int32](cachedResult)
            }
            let cycleLocalKey = "$localStorageKey@$usePosition"
            let nextVisitedStorage = HashSet[string](visitedStorage, StringComparer.Ordinal)
            if !nextVisitedStorage.Add(cycleLocalKey) {
                activeCycleFlags.Add(true)
                return HashSet[int32]{0, 1, 2}
            }
            let cycleCountBefore = activeCycleFlags.Count
            if (callerChain == nil || callerChain.Count == 0) &&
                local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {} singleInitializer} singleDeclarator &&
                singleDeclarator.Span.End <= usePosition &&
                enclosingExecutable != nil &&
                !this.LocalHasNonDirectWrite(local, enclosingExecutable) &&
                !enclosingExecutable
                    .DescendantNodes()
                    .OfType[AssignmentExpressionSyntax]()
                    .Any((assignment AssignmentExpressionSyntax) -> this.BindsTo(assignment.Left, local)) {
                let singleReaching = this.DelegateAssignmentValueAnonymousFunctionCounts(
                    singleInitializer.Value,
                    0,
                    nil,
                    anonymousFunction,
                    usePosition,
                    enclosingExecutable,
                    localFunction,
                    nextVisited,
                    nextVisitedStorage,
                    trackedLocal: local,
                    callerChain: callerChain,
                    completedQueries: activeCompleted,
                    cycleFlags: activeCycleFlags
                )
                if cacheKey.Length > 0 && (visitedStorage.Count == 0 || activeCycleFlags.Count == cycleCountBefore) {
                    activeCompleted[cacheKey] = HashSet[int32](singleReaching)
                }
                return singleReaching
            }
            var graph ControlFlowGraph?
            try {
                graph = this.CreateControlFlowGraph(enclosingExecutable)
            } catch (ArgumentException) {
                return HashSet[int32]{0, 1, 2}
            }
            var useBlock BasicBlock? = nil
            var useOperationIndex = -1
            for block in graph!!.Blocks {
                for var i = 0; i < block.Operations.Length; i++ {
                    if block.Operations[i].Syntax.FullSpan.Contains(usePosition) {
                        useBlock = block
                        useOperationIndex = i
                        break
                    }
                }
                if useBlock == nil && block.BranchValue?.Syntax.FullSpan.Contains(usePosition) == true {
                    useBlock = block
                    useOperationIndex = block.Operations.Length
                }
                if useBlock != nil {
                    break
                }
            }
            if useBlock?.IsReachable != true {
                return HashSet[int32]{0}
            }
            let predecessorBlocks = GetPredecessorClosure(graph!!, useBlock)
            let entryStates = if callerChain == nil || callerChain.Count == 0 {
                HashSet[int32]{0}
            } else {
                let lastCaller = callerChain[callerChain.Count - 1]
                let remainingChain = callerChain.Take(callerChain.Count - 1).ToArray()
                if lastCaller.Executable != nil && lastCaller.Executable != enclosingExecutable {
                    this.DelegateLocalReachingStates(
                        local,
                        lastCaller.CallPosition,
                        anonymousFunction,
                        lastCaller.Executable,
                        localFunction,
                        nextVisited,
                        nextVisitedStorage,
                        remainingChain,
                        isConstructedTarget: true,
                        completedQueries: activeCompleted,
                        cycleFlags: activeCycleFlags
                    )
                } else {
                    HashSet[int32]{0, 1, 2}
                }
            }
            let outputs = Dictionary[BasicBlock, HashSet[int32]]()
            var changed bool
            do {
                changed = false
                for block in graph!!.Blocks {
                    if !block.IsReachable || !predecessorBlocks.Contains(block) {
                        continue
                    }
                    var states = AccumulateBlockInputStates(graph!!, block, entryStates, outputs)
                    for operation in block.Operations {
                        states = this.ApplyLocalDelegateReachingOperation(
                            operation,
                            local,
                            states,
                            anonymousFunction,
                            usePosition,
                            enclosingExecutable: enclosingExecutable,
                            localFunction: localFunction,
                            visited: nextVisited,
                            visitedStorage: nextVisitedStorage,
                            callerChain: callerChain,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    }
                    if block.BranchValue is {} branchValue {
                        states = this.ApplyLocalDelegateReachingOperation(
                            branchValue,
                            local,
                            states,
                            anonymousFunction,
                            usePosition,
                            enclosingExecutable: enclosingExecutable,
                            localFunction: localFunction,
                            visited: nextVisited,
                            visitedStorage: nextVisitedStorage,
                            callerChain: callerChain,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    }
                    if !outputs.TryGetValue(block, out var previous) || !previous.SetEquals(states) {
                        outputs[block] = states
                        changed = true
                    }
                }
            } while changed
            var reaching = AccumulateBlockInputStates(graph!!, useBlock, entryStates, outputs)
            for var i = 0; i < useOperationIndex; i++ {
                reaching = this.ApplyLocalDelegateReachingOperation(
                    useBlock.Operations[i],
                    local,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    enclosingExecutable: enclosingExecutable,
                    localFunction: localFunction,
                    visited: nextVisited,
                    visitedStorage: nextVisitedStorage,
                    callerChain: callerChain,
                    completedQueries: activeCompleted,
                    cycleFlags: activeCycleFlags
                )
            }
            if useOperationIndex < useBlock.Operations.Length {
                reaching = this.ApplyLocalDelegateReachingOperation(
                    useBlock.Operations[useOperationIndex],
                    local,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    usePosition,
                    enclosingExecutable,
                    localFunction,
                    nextVisited,
                    nextVisitedStorage,
                    callerChain,
                    activeCompleted,
                    activeCycleFlags
                )
            } else if useBlock.BranchValue is {} branchValue {
                reaching = this.ApplyLocalDelegateReachingOperation(
                    branchValue,
                    local,
                    reaching,
                    anonymousFunction,
                    usePosition,
                    usePosition,
                    enclosingExecutable,
                    localFunction,
                    nextVisited,
                    nextVisitedStorage,
                    callerChain,
                    activeCompleted,
                    activeCycleFlags
                )
            }
            if !reaching.Any((count int32) -> count > 0) && this.LocalHasNonDirectWrite(local, enclosingExecutable) {
                let fallbackReaches = if anonymousFunction != nil {
                    this.DelegateLocalReachesAnonymousFunction(
                        local,
                        usePosition,
                        anonymousFunction,
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                    )
                } else {
                    localFunction != nil &&
                        this.DelegateLocalReachesLocalFunction(
                            local,
                            usePosition,
                            localFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                            nextVisitedStorage,
                            callerChain,
                            activeCompleted,
                            activeCycleFlags
                        )
                }
                if fallbackReaches {
                    reaching = HashSet[int32]{1, 2}
                }
            }
            if cacheKey.Length > 0 && (visitedStorage.Count == 0 || activeCycleFlags.Count == cycleCountBefore) {
                activeCompleted[cacheKey] = HashSet[int32](reaching)
            }
            return reaching
        }

        private func NearestEnclosingFinallyRegion(region ControlFlowRegion?) ControlFlowRegion? {
            var current = region
            while current != nil {
                if current.Kind == ControlFlowRegionKind.Finally {
                    return current
                }
                current = current.EnclosingRegion
            }
            return nil
        }

        private func GetFinallyRegionOutputStates(
            graph ControlFlowGraph,
            finallyRegion ControlFlowRegion,
            computedOutputs Dictionary[BasicBlock, HashSet[int32]]
        ) HashSet[int32] {
            let states = HashSet[int32]()
            for var ordinal = finallyRegion.FirstBlockOrdinal; ordinal <= finallyRegion.LastBlockOrdinal; ordinal++ {
                let candidate = graph.Blocks[ordinal]
                if !candidate.IsReachable || NearestEnclosingFinallyRegion(candidate.EnclosingRegion) != finallyRegion {
                    continue
                }
                let exitsFinally = (
                    candidate.FallThroughSuccessor is {} fallThrough &&
                        fallThrough.Destination == nil &&
                        fallThrough.Semantics == ControlFlowBranchSemantics.StructuredExceptionHandling
                ) ||
                    (
                        candidate.ConditionalSuccessor is {} conditional &&
                            conditional.Destination == nil &&
                            conditional.Semantics == ControlFlowBranchSemantics.StructuredExceptionHandling
                    )
                if exitsFinally && computedOutputs.TryGetValue(candidate, out var candidateStates) {
                    states.UnionWith(candidateStates)
                }
            }
            return states
        }

        private func AccumulateBlockInputStates(
            graph ControlFlowGraph,
            block BasicBlock,
            entryStates HashSet[int32],
            computedOutputs Dictionary[BasicBlock, HashSet[int32]]
        ) HashSet[int32] {
            let states = HashSet[int32]()
            if block.Kind == BasicBlockKind.Entry {
                states.UnionWith(entryStates)
            }
            if block.EnclosingRegion.Kind == ControlFlowRegionKind.Finally &&
                block.Ordinal == block.EnclosingRegion.FirstBlockOrdinal {
                let finallyRegion = block.EnclosingRegion
                for sourceBlock in graph.Blocks {
                    if !sourceBlock.IsReachable {
                        continue
                    }
                    for branch in[]ControlFlowBranch? {
                        sourceBlock.FallThroughSuccessor,
                        sourceBlock.ConditionalSuccessor
                    } {
                        if branch == nil || branch.FinallyRegions.IsEmpty {
                            continue
                        }
                        for var i = 0; i < branch.FinallyRegions.Length; i++ {
                            if branch.FinallyRegions[i] != finallyRegion {
                                continue
                            }
                            if i == 0 {
                                if computedOutputs.TryGetValue(branch.Source, out var sourceStates) {
                                    states.UnionWith(sourceStates)
                                }
                            } else {
                                states.UnionWith(
                                    GetFinallyRegionOutputStates(graph, branch.FinallyRegions[i - 1], computedOutputs)
                                )
                            }
                        }
                    }
                }
            }
            for predecessor in block.Predecessors {
                if predecessor.FinallyRegions.IsEmpty {
                    if computedOutputs.TryGetValue(predecessor.Source, out var predecessorStates) {
                        states.UnionWith(predecessorStates)
                    }
                } else {
                    let lastFinally = predecessor.FinallyRegions[predecessor.FinallyRegions.Length - 1]
                    states.UnionWith(GetFinallyRegionOutputStates(graph, lastFinally, computedOutputs))
                }
            }
            return states
        }

        private func EnqueueBranchPredecessors(
            graph ControlFlowGraph,
            block BasicBlock,
            closure HashSet[BasicBlock],
            worklist Queue[BasicBlock]
        ) {
            if block.EnclosingRegion.Kind == ControlFlowRegionKind.Finally &&
                block.Ordinal == block.EnclosingRegion.FirstBlockOrdinal {
                let finallyRegion = block.EnclosingRegion
                for sourceBlock in graph.Blocks {
                    if !sourceBlock.IsReachable {
                        continue
                    }
                    for branch in[]ControlFlowBranch? {
                        sourceBlock.FallThroughSuccessor,
                        sourceBlock.ConditionalSuccessor
                    } {
                        if branch == nil || branch.FinallyRegions.IsEmpty {
                            continue
                        }
                        for var i = 0; i < branch.FinallyRegions.Length; i++ {
                            if branch.FinallyRegions[i] != finallyRegion {
                                continue
                            }
                            if closure.Add(branch.Source) {
                                worklist.Enqueue(branch.Source)
                            }
                            for var j = 0; j < i; j++ {
                                let priorFinally = branch.FinallyRegions[j]
                                for var ord = priorFinally.FirstBlockOrdinal;
                                    ord <= priorFinally.LastBlockOrdinal;
                                    ord++ {
                                    let finallyBlock = graph.Blocks[ord]
                                    if closure.Add(finallyBlock) {
                                        worklist.Enqueue(finallyBlock)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            for predecessor in block.Predecessors {
                if closure.Add(predecessor.Source) {
                    worklist.Enqueue(predecessor.Source)
                }
                for finallyRegion in predecessor.FinallyRegions {
                    for var ord = finallyRegion.FirstBlockOrdinal; ord <= finallyRegion.LastBlockOrdinal; ord++ {
                        let finallyBlock = graph.Blocks[ord]
                        if closure.Add(finallyBlock) {
                            worklist.Enqueue(finallyBlock)
                        }
                    }
                }
            }
        }

        private func GetPredecessorClosure(graph ControlFlowGraph, targetBlock BasicBlock) HashSet[BasicBlock] {
            let closure = HashSet[BasicBlock]()
            let worklist = Queue[BasicBlock]()
            EnqueueBranchPredecessors(graph, targetBlock, closure, worklist)
            while worklist.Count > 0 {
                let current = worklist.Dequeue()
                EnqueueBranchPredecessors(graph, current, closure, worklist)
            }
            return closure
        }

        private func LocalHasNonDirectWrite(local ILocalSymbol, enclosingExecutable SyntaxNode?) bool {
            let decl = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            if decl is not VariableDeclaratorSyntax {
                return true
            }
            if enclosingExecutable == nil {
                return false
            }
            for node in enclosingExecutable.DescendantNodes() {
                if node is TupleExpressionSyntax tuple &&
                    tuple.Parent is AssignmentExpressionSyntax tupleAssign &&
                    tupleAssign.Left == tuple &&
                    tuple
                        .DescendantNodes()
                        .OfType[IdentifierNameSyntax]()
                        .Any((id IdentifierNameSyntax) -> this.BindsTo(id, local)) {
                    return true
                }
                if node is ArgumentSyntax arg &&
                    !arg.RefOrOutKeyword.IsKind(SyntaxKind.None) &&
                    this.BindsTo(arg.Expression, local) {
                    return true
                }
            }
            return false
        }

        private func SerializeDelegateStatesKey(states HashSet[int32]) string -> string.Join(
            ",",
            states.OrderBy((s int32) -> s)
        )

        private func DelegateStorageSymbolMatches(left ExpressionSyntax?, right ExpressionSyntax?) bool {
            let unwrappedLeft = Unwrap(left)
            let unwrappedRight = Unwrap(right)
            if unwrappedLeft is ElementAccessExpressionSyntax || unwrappedRight is ElementAccessExpressionSyntax {
                return unwrappedLeft is ElementAccessExpressionSyntax && unwrappedRight is ElementAccessExpressionSyntax
            }
            let leftSymbol = this.GetNormalizedDelegateStorageSymbol(unwrappedLeft)
            let rightSymbol = this.GetNormalizedDelegateStorageSymbol(unwrappedRight)
            return leftSymbol != nil && SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol)
        }

        private func ApplyLocalDelegateReachingOperation(
            operation IOperation,
            local ILocalSymbol,
            states HashSet[int32],
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            storageUsePosition int32,
            beforePosition int32 = 2147483647,
            enclosingExecutable SyntaxNode? = nil,
            localFunction IMethodSymbol? = nil,
            visited HashSet[ISymbol]? = nil,
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil,
            usedCallerContextFlags List[bool]? = nil
        ) HashSet[int32] {
            var states = states
            let activeVisited = visited ?? HashSet[ISymbol](SymbolEqualityComparer.Default)
            let activeStorage = visitedStorage ?? HashSet[string](StringComparer.Ordinal)
            let activeCompleted = completedQueries ?? Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
            let activeCycleFlags = cycleFlags ?? List[bool]()
            let activeCallerContextFlags = usedCallerContextFlags ?? List[bool]()
            for node in EagerExecutionNodes(operation.Syntax)
                .Where(
                    (candidate SyntaxNode) -> (
                        candidate is VariableDeclaratorSyntax ||
                            candidate is AssignmentExpressionSyntax ||
                            candidate is InvocationExpressionSyntax
                    ) &&
                        candidate.Span.End <= beforePosition
                )
                .OrderBy((candidate SyntaxNode) -> candidate.Span.End)
                .ThenByDescending((candidate SyntaxNode) -> candidate.SpanStart) {
                if node is VariableDeclaratorSyntax declarator &&
                    declarator.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                    SymbolEqualityComparer.Default.Equals(
                        this.context.SemanticModel.GetDeclaredSymbol(declarator),
                        local
                    ) {
                    activeCallerContextFlags.Add(true)
                    states = if declarator.Initializer is not{} initializer {
                        HashSet[int32]{0}
                    } else {
                        this.DelegateAssignmentValueAnonymousFunctionCounts(
                            initializer.Value,
                            0,
                            nil,
                            anonymousFunction,
                            storageUsePosition,
                            enclosingExecutable,
                            localFunction,
                            activeVisited,
                            activeStorage,
                            trackedLocal: local,
                            callerChain: callerChain,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        )
                    }
                    continue
                }
                if node is AssignmentExpressionSyntax assignment && this.BindsTo(assignment.Left, local) {
                    activeCallerContextFlags.Add(true)
                    let next = HashSet[int32]()
                    for state in states {
                        for rightCount in this.DelegateAssignmentValueAnonymousFunctionCounts(
                            assignment.Right,
                            state,
                            nil,
                            anonymousFunction,
                            storageUsePosition,
                            enclosingExecutable,
                            localFunction,
                            activeVisited,
                            activeStorage,
                            trackedLocal: local,
                            callerChain: callerChain,
                            completedQueries: activeCompleted,
                            cycleFlags: activeCycleFlags
                        ) {
                            next.Add(
                                switch assignment.Kind() {
                                    case SyntaxKind.AddAssignmentExpression: CombineDelegateStates(state, rightCount)
                                    case SyntaxKind.SubtractAssignmentExpression: SubtractDelegateStates(
                                        state,
                                        rightCount
                                    )
                                    case SyntaxKind.CoalesceAssignmentExpression: if state == 0 {
                                        rightCount
                                    } else {
                                        state
                                    }
                                    default: rightCount
                                }
                            )
                        }
                    }
                    states = next
                    continue
                }
                if node is InvocationExpressionSyntax invocation {
                    states = this.ApplyInvocationLocalDelegateWrites(
                        invocation,
                        local,
                        states,
                        anonymousFunction,
                        storageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        activeVisited,
                        activeStorage,
                        callerChain,
                        activeCompleted,
                        activeCycleFlags,
                        activeCallerContextFlags
                    )
                }
            }
            return states
        }

        private func ResolveDelegateLocalCallableTargets(
            delegateLocal ILocalSymbol,
            usePosition int32,
            enclosingExecutable SyntaxNode?,
            visitedLocals HashSet[ISymbol],
            resolvedDeclarations List[SyntaxNode],
            ref allDefinite bool,
            ref mayDispatchDynamically bool
        ) {
            if !visitedLocals.Add(delegateLocal) {
                allDefinite = false
                return
            }
            let reachingValues = this.GetReachingLocalValues(
                delegateLocal,
                usePosition,
                preserveDelegateCompoundAssignments: true
            )
            if reachingValues.Count != 1 || this.LocalHasNonDirectWrite(delegateLocal, enclosingExecutable) {
                allDefinite = false
            }
            for value in reachingValues {
                let unwrappedValue = Unwrap(value)
                if unwrappedValue is AnonymousFunctionExpressionSyntax anonValue {
                    resolvedDeclarations.Add(anonValue)
                    continue
                }
                if unwrappedValue != nil && this.context.Compilation.ContainsSyntaxTree(unwrappedValue.SyntaxTree) {
                    using let _ = this.context.UseSemanticModelFor(unwrappedValue.SyntaxTree)
                    let valueSymbol = this.context.GetSymbolInfo(unwrappedValue).Symbol
                    if valueSymbol is IMethodSymbol methodValue {
                        if DelegateCalleeMayDispatchDynamically(nil, methodValue) {
                            allDefinite = false
                            mayDispatchDynamically = true
                        }
                        for reference in methodValue.OriginalDefinition.DeclaringSyntaxReferences {
                            let declaration = reference.GetSyntax()
                            if this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                                resolvedDeclarations.Add(declaration)
                            }
                        }
                        continue
                    }
                    if valueSymbol is ILocalSymbol aliasedLocal {
                        this.ResolveDelegateLocalCallableTargets(
                            aliasedLocal,
                            unwrappedValue.SpanStart,
                            enclosingExecutable ?? FindEnclosingExecutable(unwrappedValue),
                            HashSet[ISymbol](visitedLocals, SymbolEqualityComparer.Default),
                            resolvedDeclarations,
                            ref allDefinite,
                            ref mayDispatchDynamically
                        )
                        continue
                    }
                }
                allDefinite = false
                for subNode in value.DescendantNodesAndSelf() {
                    if subNode is AnonymousFunctionExpressionSyntax subAnon {
                        resolvedDeclarations.Add(subAnon)
                    } else if subNode is ExpressionSyntax subExpr &&
                        this.context.Compilation.ContainsSyntaxTree(subExpr.SyntaxTree) {
                        using let _ = this.context.UseSemanticModelFor(subExpr.SyntaxTree)
                        let subSymbol = this.context.GetSymbolInfo(subExpr).Symbol
                        if subSymbol is IMethodSymbol subMethod {
                            if DelegateCalleeMayDispatchDynamically(nil, subMethod) {
                                mayDispatchDynamically = true
                            }
                            for reference in subMethod.OriginalDefinition.DeclaringSyntaxReferences {
                                let declaration = reference.GetSyntax()
                                if this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                                    resolvedDeclarations.Add(declaration)
                                }
                            }
                        } else if subSymbol is ILocalSymbol subLocal && subExpr != unwrappedValue {
                            this.ResolveDelegateLocalCallableTargets(
                                subLocal,
                                subExpr.SpanStart,
                                enclosingExecutable ?? FindEnclosingExecutable(subExpr),
                                HashSet[ISymbol](visitedLocals, SymbolEqualityComparer.Default),
                                resolvedDeclarations,
                                ref allDefinite,
                                ref mayDispatchDynamically
                            )
                        }
                    }
                }
            }
        }

        private func GetInvokedCallableTargets(
            invocation InvocationExpressionSyntax,
            enclosingExecutable SyntaxNode?,
            out isDynamicOrAmbiguous bool,
            out mayDispatchDynamically bool,
            usedCallerContextFlags List[bool]? = nil
        ) IReadOnlyList[SyntaxNode] {
            isDynamicOrAmbiguous = true
            mayDispatchDynamically = false
            if !this.context.Compilation.ContainsSyntaxTree(invocation.SyntaxTree) {
                return Array.Empty[SyntaxNode]()
            }
            using let _ = this.context.UseSemanticModelFor(invocation.SyntaxTree)
            if this.context.GetSymbolInfo(invocation).Symbol is not IMethodSymbol callee {
                return Array.Empty[SyntaxNode]()
            }
            if callee.MethodKind != MethodKind.DelegateInvoke {
                mayDispatchDynamically = DelegateCalleeMayDispatchDynamically(invocation, callee)
                isDynamicOrAmbiguous = mayDispatchDynamically
                let directDeclarations = List[SyntaxNode]()
                for reference in callee.OriginalDefinition.DeclaringSyntaxReferences {
                    let declaration = reference.GetSyntax()
                    if this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                        directDeclarations.Add(declaration)
                    }
                }
                return directDeclarations
            }
            usedCallerContextFlags?.Add(true)
            var target ExpressionSyntax? = invocation.Expression
            if target is MemberAccessExpressionSyntax invoke && invoke.Name.Identifier.ValueText == "Invoke" {
                target = invoke.Expression
            } else if target is MemberBindingExpressionSyntax binding &&
                binding.Name.Identifier.ValueText == "Invoke" &&
                invocation.Parent is ConditionalAccessExpressionSyntax conditional {
                target = conditional.Expression
            }
            target = Unwrap(target)
            if target is AnonymousFunctionExpressionSyntax directAnon {
                isDynamicOrAmbiguous = false
                return []SyntaxNode{directAnon}
            }
            if target != nil && this.context.Compilation.ContainsSyntaxTree(target.SyntaxTree) {
                let targetSymbol = this.context.GetSymbolInfo(target).Symbol
                if targetSymbol is IMethodSymbol directMethod {
                    mayDispatchDynamically = DelegateCalleeMayDispatchDynamically(nil, directMethod)
                    isDynamicOrAmbiguous = mayDispatchDynamically
                    let directMethodDeclarations = List[SyntaxNode]()
                    for reference in directMethod.OriginalDefinition.DeclaringSyntaxReferences {
                        let declaration = reference.GetSyntax()
                        if this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                            directMethodDeclarations.Add(declaration)
                        }
                    }
                    return directMethodDeclarations
                }
                if targetSymbol is ILocalSymbol delegateLocal {
                    let resolvedDeclarations = List[SyntaxNode]()
                    var allDefinite = true
                    this.ResolveDelegateLocalCallableTargets(
                        delegateLocal,
                        invocation.SpanStart,
                        enclosingExecutable ?? FindEnclosingExecutable(invocation),
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        resolvedDeclarations,
                        ref allDefinite,
                        ref mayDispatchDynamically
                    )
                    isDynamicOrAmbiguous = !allDefinite || resolvedDeclarations.Count != 1
                    if resolvedDeclarations.Count > 0 {
                        return resolvedDeclarations
                    }
                }
            }
            return Array.Empty[SyntaxNode]()
        }

        private func ApplyInvocationLocalDelegateWrites(
            invocation InvocationExpressionSyntax,
            local ILocalSymbol,
            states HashSet[int32],
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            storageUsePosition int32,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]?,
            completedQueries Dictionary[string, HashSet[int32]],
            cycleFlags List[bool],
            usedCallerContextFlags List[bool]? = nil
        ) HashSet[int32] {
            let activeCallerContextFlags = usedCallerContextFlags ?? List[bool]()
            let localSyntaxTree = local.DeclaringSyntaxReferences.FirstOrDefault()?.SyntaxTree
            if localSyntaxTree == nil || !this.context.Compilation.ContainsSyntaxTree(localSyntaxTree) {
                return states
            }
            let targets = this.GetInvokedCallableTargets(
                invocation,
                enclosingExecutable,
                out var isDynamicOrAmbiguous,
                out _,
                activeCallerContextFlags
            )
            if targets.Count == 0 {
                return states
            }
            var currentStates = states
            let nextCallerChain = AppendDelegateCaller(
                callerChain,
                enclosingExecutable ?? FindEnclosingExecutable(invocation),
                invocation.SpanStart,
                invocation
            )
            if nextCallerChain.Count > 6 {
                activeCallerContextFlags.Add(true)
                return HashSet[int32]{0, 1, 2}
            }
            let localLocation = local.Locations.FirstOrDefault()?.SourceSpan.Start ?? -1
            for declaration in targets {
                if (
                    declaration is not LocalFunctionStatementSyntax &&
                        declaration is not AnonymousFunctionExpressionSyntax
                ) ||
                    declaration.SyntaxTree != localSyntaxTree {
                    continue
                }
                using let _ = this.context.UseSemanticModelFor(declaration.SyntaxTree)
                let declCallKey = "${this.GetSyntaxTreeCacheId(declaration.SyntaxTree)}:localcall:${declaration.SpanStart}"
                let nextVisitedStorage = HashSet[string](visitedStorage, StringComparer.Ordinal)
                if !nextVisitedStorage.Add(declCallKey) {
                    cycleFlags.Add(true)
                    continue
                }
                let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                if this.context.SemanticModel.GetDeclaredSymbol(declaration) is IMethodSymbol declaredMethod &&
                    !nextVisited.Add(declaredMethod.OriginalDefinition) {
                    cycleFlags.Add(true)
                    continue
                }
                let statesKey = SerializeDelegateStatesKey(currentStates)
                let callerIndependentKey = "$declCallKey:local:$localLocation:$statesKey:$isDynamicOrAmbiguous"
                if completedQueries.TryGetValue(callerIndependentKey, out var memoizedStates) {
                    currentStates = HashSet[int32](memoizedStates)
                    continue
                }
                let exactKey = this.BuildDelegateQueryCacheKey(
                    callerIndependentKey,
                    storageUsePosition,
                    anonymousFunction,
                    localFunction,
                    nextCallerChain
                )
                if exactKey.Length > 0 && completedQueries.TryGetValue(exactKey, out var exactStates) {
                    activeCallerContextFlags.Add(true)
                    currentStates = HashSet[int32](exactStates)
                    continue
                }
                let cycleCountBefore = cycleFlags.Count
                let callerContextCountBefore = activeCallerContextFlags.Count
                let body SyntaxNode? = switch declaration {
                    case LocalFunctionStatementSyntax{Body: {} b}: cast[SyntaxNode](b)
                    case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} e}}: cast[SyntaxNode](e)
                    case AnonymousFunctionExpressionSyntax{Body: {} b}: cast[SyntaxNode](b)
                    default: declaration
                }
                if body == nil ||
                    !body
                        .DescendantNodesAndSelf()
                        .Any(
                            (candidate SyntaxNode) -> (
                                candidate is AssignmentExpressionSyntax assign && this.BindsTo(assign.Left, local)
                            ) ||
                                candidate is InvocationExpressionSyntax
                        ) {
                    completedQueries[callerIndependentKey] = HashSet[int32](currentStates)
                    continue
                }
                var calleeGraph ControlFlowGraph?
                try {
                    calleeGraph = this.CreateControlFlowGraph(declaration)
                } catch (ArgumentException) {
                    continue
                }
                let computedOutputs = Dictionary[BasicBlock, HashSet[int32]]()
                var changed bool
                do {
                    changed = false
                    for block in calleeGraph!!.Blocks {
                        if !block.IsReachable {
                            continue
                        }
                        var blockStates = AccumulateBlockInputStates(
                            calleeGraph!!,
                            block,
                            currentStates,
                            computedOutputs
                        )
                        for operation in block.Operations {
                            blockStates = this.ApplyLocalDelegateReachingOperation(
                                operation,
                                local,
                                blockStates,
                                anonymousFunction,
                                storageUsePosition,
                                enclosingExecutable: declaration,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: nextCallerChain,
                                completedQueries: completedQueries,
                                cycleFlags: cycleFlags,
                                usedCallerContextFlags: activeCallerContextFlags
                            )
                        }
                        if block.BranchValue is {} branchValue {
                            blockStates = this.ApplyLocalDelegateReachingOperation(
                                branchValue,
                                local,
                                blockStates,
                                anonymousFunction,
                                storageUsePosition,
                                enclosingExecutable: declaration,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: nextCallerChain,
                                completedQueries: completedQueries,
                                cycleFlags: cycleFlags,
                                usedCallerContextFlags: activeCallerContextFlags
                            )
                        }
                        if !computedOutputs.TryGetValue(block, out var previous) || !previous.SetEquals(blockStates) {
                            computedOutputs[block] = blockStates
                            changed = true
                        }
                    }
                } while changed
                let exitBlock = calleeGraph!!.Blocks.FirstOrDefault(
                    (block BasicBlock) -> block.Kind == BasicBlockKind.Exit
                )
                if exitBlock != nil &&
                    computedOutputs.TryGetValue(exitBlock, out var exitStates) &&
                    exitStates.Count > 0 {
                    if isDynamicOrAmbiguous || DeclarationMaySuspendAsync(declaration) {
                        let mergedStates = HashSet[int32](currentStates)
                        mergedStates.UnionWith(exitStates)
                        currentStates = mergedStates
                    } else {
                        currentStates = exitStates
                    }
                }
                if cycleFlags.Count == cycleCountBefore {
                    if activeCallerContextFlags.Count == callerContextCountBefore {
                        completedQueries[callerIndependentKey] = HashSet[int32](currentStates)
                    } else if exactKey.Length > 0 {
                        completedQueries[exactKey] = HashSet[int32](currentStates)
                    }
                }
            }
            return currentStates
        }

        private func DeclarationMaySuspendAsync(source SyntaxNode) bool {
            let declaration = TranslationContext.GetEffectiveDeclaration(source, this.context.Compilation)
            let isAsync = switch declaration {
                case localFn is LocalFunctionStatementSyntax: localFn.Modifiers.Any(SyntaxKind.AsyncKeyword)
                case methodDecl is BaseMethodDeclarationSyntax: methodDecl.Modifiers.Any(SyntaxKind.AsyncKeyword)
                case anonFn is AnonymousFunctionExpressionSyntax: anonFn.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
                default: false
            }
            if isAsync {
                return true
            }
            let body SyntaxNode = switch declaration {
                case LocalFunctionStatementSyntax{Body: {} b}: b
                case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} e}}: e
                case AnonymousFunctionExpressionSyntax{Body: {} b}: b
                default: declaration
            }
            return EagerExecutionNodes(body).Any(
                (node SyntaxNode?) -> node is AwaitExpressionSyntax || node is YieldStatementSyntax
            )
        }

        private func IsDelegateLikeStorageType(typeSymbol ITypeSymbol?) bool {
            if typeSymbol == nil {
                return false
            }
            if typeSymbol.TypeKind == TypeKind.Delegate || typeSymbol.TypeKind == TypeKind.TypeParameter {
                return true
            }
            return typeSymbol.SpecialType == SpecialType.System_Object ||
                typeSymbol.SpecialType == SpecialType.System_Delegate ||
                typeSymbol.SpecialType == SpecialType.System_MulticastDelegate
        }

        private func IsNonLocalDelegateStorage(expression ExpressionSyntax?) bool {
            var expression = expression
            expression = Unwrap(expression)
            if expression == nil || !this.context.Compilation.ContainsSyntaxTree(expression.SyntaxTree) {
                return false
            }
            using let _ = this.context.UseSemanticModelFor(expression.SyntaxTree)
            return switch this.context.GetSymbolInfo(expression).Symbol {
                case IEventSymbol: true
                case field is IFieldSymbol: IsDelegateLikeStorageType(
                    TranslationContext.GetRawCSharpFieldType(field, RawRoslynTypeReason.SyntaxDispatch)
                )
                case property is IPropertySymbol: IsDelegateLikeStorageType(
                    TranslationContext.GetRawCSharpPropertyType(property, RawRoslynTypeReason.SyntaxDispatch)
                )
                default: expression is ElementAccessExpressionSyntax &&
                    IsDelegateLikeStorageType(
                        this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
                    )
            }
        }

        private func ApplyDelegateReachingOperation(
            operation IOperation,
            storage ExpressionSyntax,
            states HashSet[int32],
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            storageUsePosition int32,
            beforePosition int32 = 2147483647,
            enclosingExecutable SyntaxNode? = nil,
            localFunction IMethodSymbol? = nil,
            visited HashSet[ISymbol]? = nil,
            visitedStorage HashSet[string]? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            receiverOverride ExpressionSyntax? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil,
            calleeContext(Declaration SyntaxNode, CallSite InvocationExpressionSyntax)? = nil,
            usedCallerContextFlags List[bool]? = nil
        ) HashSet[int32] {
            var states = states
            let activeVisited = visited ?? HashSet[ISymbol](SymbolEqualityComparer.Default)
            let activeStorage = visitedStorage ?? HashSet[string](StringComparer.Ordinal)
            let activeCompleted = completedQueries ?? Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
            let activeCycleFlags = cycleFlags ?? List[bool]()
            let activeCallerContextFlags = usedCallerContextFlags ?? List[bool]()
            let opaqueStorage = this.IsOpaqueDelegateStorage(storage)
            for node in EagerExecutionNodes(operation.Syntax)
                .Where(
                    (candidate SyntaxNode) -> (
                        candidate is AssignmentExpressionSyntax || candidate is InvocationExpressionSyntax
                    ) &&
                        candidate.Span.End <= beforePosition
                )
                .OrderBy((candidate SyntaxNode) -> candidate.Span.End)
                .ThenByDescending((candidate SyntaxNode) -> candidate.SpanStart) {
                if node is AssignmentExpressionSyntax assignment {
                    if !this.DelegateStorageSymbolMatches(assignment.Left, storage) {
                        continue
                    }
                    activeCallerContextFlags.Add(true)
                    var leftReceiverOverride ExpressionSyntax? = nil
                    let matchesStorage = if calleeContext is {} activeCallee {
                        this.TryMapStorageReceiverToCallSite(
                            assignment.Left,
                            nil,
                            activeCallee.Declaration,
                            activeCallee.CallSite,
                            out leftReceiverOverride
                        ) &&
                            this.DelegateStorageMatches(
                                assignment.Left,
                                storage,
                                storageUsePosition,
                                rightReceiverOverride: receiverOverride,
                                leftReceiverOverride: leftReceiverOverride
                            )
                    } else {
                        this.DelegateStorageMatches(assignment.Left, storage, storageUsePosition, receiverOverride)
                    }
                    if matchesStorage {
                        let definiteMatch = !opaqueStorage && if calleeContext is {} activeCalleeForDefinite {
                            this.DelegateStorageMatches(
                                assignment.Left,
                                storage,
                                storageUsePosition,
                                rightReceiverOverride: receiverOverride,
                                leftReceiverOverride: leftReceiverOverride,
                                requireDefinite: true
                            )
                        } else {
                            this.DelegateStorageMatches(
                                assignment.Left,
                                storage,
                                storageUsePosition,
                                receiverOverride,
                                requireDefinite: true
                            )
                        }
                        let next = HashSet[int32]()
                        for state in states {
                            for rightCount in this.DelegateAssignmentValueAnonymousFunctionCounts(
                                assignment.Right,
                                state,
                                storage,
                                anonymousFunction,
                                if calleeContext != nil { assignment.SpanStart } else { storageUsePosition },
                                enclosingExecutable,
                                localFunction,
                                activeVisited,
                                activeStorage,
                                callerChain: callerChain,
                                trackedStorageReceiverOverride: receiverOverride,
                                completedQueries: activeCompleted,
                                cycleFlags: activeCycleFlags
                            ) {
                                if !definiteMatch {
                                    // A property's or custom event's accessors, or a write through a receiver
                                    // that may alias another instance, never proves the earlier delegate
                                    // is gone: keep the prior state beside the written one.
                                    next.Add(state)
                                }
                                next.Add(
                                    switch assignment.Kind() {
                                        case SyntaxKind.AddAssignmentExpression: CombineDelegateStates(
                                            state,
                                            rightCount
                                        )
                                        case SyntaxKind.SubtractAssignmentExpression: SubtractDelegateStates(
                                            state,
                                            rightCount
                                        )
                                        case SyntaxKind.CoalesceAssignmentExpression: if state == 0 {
                                            rightCount
                                        } else {
                                            state
                                        }
                                        default: rightCount
                                    }
                                )
                            }
                        }
                        states = next
                        continue
                    }
                }
                if node is InvocationExpressionSyntax invocation {
                    states = this.ApplyInvocationDelegateStorageWrites(
                        invocation,
                        storage,
                        states,
                        anonymousFunction,
                        storageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        activeVisited,
                        activeStorage,
                        callerChain,
                        receiverOverride,
                        activeCompleted,
                        activeCycleFlags,
                        activeCallerContextFlags
                    )
                }
            }
            return states
        }

        private func ApplyInvocationDelegateStorageWrites(
            invocation InvocationExpressionSyntax,
            storage ExpressionSyntax,
            states HashSet[int32],
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            storageUsePosition int32,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]?,
            receiverOverride ExpressionSyntax?,
            completedQueries Dictionary[string, HashSet[int32]],
            cycleFlags List[bool],
            usedCallerContextFlags List[bool]? = nil
        ) HashSet[int32] {
            let activeCallerContextFlags = usedCallerContextFlags ?? List[bool]()
            let targets = this.GetInvokedCallableTargets(
                invocation,
                enclosingExecutable,
                out var isDynamicOrAmbiguous,
                out var mayDispatchDynamically,
                activeCallerContextFlags
            )
            if mayDispatchDynamically {
                return HashSet[int32]{0, 1, 2}
            }
            if targets.Count == 0 {
                return states
            }
            var currentStates = states
            let nextCallerChain = AppendDelegateCaller(
                callerChain,
                enclosingExecutable ?? FindEnclosingExecutable(invocation),
                invocation.SpanStart,
                invocation
            )
            if nextCallerChain.Count > 6 {
                activeCallerContextFlags.Add(true)
                return HashSet[int32]{0, 1, 2}
            }
            let receiverKey = this.GetDelegateReceiverCycleKey(receiverOverride, storageUsePosition)
            let storageKey = this.GetDelegateStorageCycleKey(
                storage,
                FindEnclosingExecutable(storage),
                receiverOverride,
                storageUsePosition
            )
            for declaration in targets {
                if !this.context.Compilation.ContainsSyntaxTree(declaration.SyntaxTree) {
                    continue
                }
                using let _ = this.context.UseSemanticModelFor(declaration.SyntaxTree)
                let declCallKey = "${this.GetSyntaxTreeCacheId(declaration.SyntaxTree)}:storagecall:${declaration.SpanStart}"
                let nextVisitedStorage = HashSet[string](visitedStorage, StringComparer.Ordinal)
                if !nextVisitedStorage.Add(declCallKey) {
                    cycleFlags.Add(true)
                    continue
                }
                let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                if this.context.SemanticModel.GetDeclaredSymbol(declaration) is IMethodSymbol declaredMethod &&
                    !nextVisited.Add(declaredMethod.OriginalDefinition) {
                    cycleFlags.Add(true)
                    continue
                }
                let statesKey = SerializeDelegateStatesKey(currentStates)
                let callerIndependentKey = "$declCallKey:$storageKey:$receiverKey:$statesKey:$isDynamicOrAmbiguous"
                if completedQueries.TryGetValue(callerIndependentKey, out var memoizedStates) {
                    currentStates = HashSet[int32](memoizedStates)
                    continue
                }
                let exactKey = this.BuildDelegateQueryCacheKey(
                    callerIndependentKey,
                    storageUsePosition,
                    anonymousFunction,
                    localFunction,
                    nextCallerChain
                )
                if exactKey.Length > 0 && completedQueries.TryGetValue(exactKey, out var exactStates) {
                    activeCallerContextFlags.Add(true)
                    currentStates = HashSet[int32](exactStates)
                    continue
                }
                let cycleCountBefore = cycleFlags.Count
                let callerContextCountBefore = activeCallerContextFlags.Count
                let body SyntaxNode? = switch declaration {
                    case LocalFunctionStatementSyntax{Body: {} b}: cast[SyntaxNode](b)
                    case LocalFunctionStatementSyntax{ExpressionBody: {Expression: {} e}}: cast[SyntaxNode](e)
                    case BaseMethodDeclarationSyntax{Body: {} b}: cast[SyntaxNode](b)
                    case MethodDeclarationSyntax{ExpressionBody: {Expression: {} e}}: cast[SyntaxNode](e)
                    case AnonymousFunctionExpressionSyntax{Body: {} b}: cast[SyntaxNode](b)
                    default: declaration
                }
                if body == nil ||
                    !body
                        .DescendantNodesAndSelf()
                        .Any(
                            (candidate SyntaxNode) -> candidate is AssignmentExpressionSyntax ||
                                candidate is InvocationExpressionSyntax
                        ) {
                    completedQueries[callerIndependentKey] = HashSet[int32](currentStates)
                    continue
                }
                var calleeGraph ControlFlowGraph?
                try {
                    calleeGraph = this.CreateControlFlowGraph(declaration)
                } catch (ArgumentException) {
                    continue
                }
                let computedOutputs = Dictionary[BasicBlock, HashSet[int32]]()
                var changed bool
                do {
                    changed = false
                    for block in calleeGraph!!.Blocks {
                        if !block.IsReachable {
                            continue
                        }
                        var blockStates = AccumulateBlockInputStates(
                            calleeGraph!!,
                            block,
                            currentStates,
                            computedOutputs
                        )
                        for operation in block.Operations {
                            blockStates = this.ApplyDelegateReachingOperation(
                                operation,
                                storage,
                                blockStates,
                                anonymousFunction,
                                storageUsePosition,
                                enclosingExecutable: declaration,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: nextCallerChain,
                                receiverOverride: receiverOverride,
                                completedQueries: completedQueries,
                                cycleFlags: cycleFlags,
                                calleeContext: (declaration, invocation),
                                usedCallerContextFlags: activeCallerContextFlags
                            )
                        }
                        if block.BranchValue is {} branchValue {
                            blockStates = this.ApplyDelegateReachingOperation(
                                branchValue,
                                storage,
                                blockStates,
                                anonymousFunction,
                                storageUsePosition,
                                enclosingExecutable: declaration,
                                localFunction: localFunction,
                                visited: nextVisited,
                                visitedStorage: nextVisitedStorage,
                                callerChain: nextCallerChain,
                                receiverOverride: receiverOverride,
                                completedQueries: completedQueries,
                                cycleFlags: cycleFlags,
                                calleeContext: (declaration, invocation),
                                usedCallerContextFlags: activeCallerContextFlags
                            )
                        }
                        if !computedOutputs.TryGetValue(block, out var previous) || !previous.SetEquals(blockStates) {
                            computedOutputs[block] = blockStates
                            changed = true
                        }
                    }
                } while changed
                let exitBlock = calleeGraph!!.Blocks.FirstOrDefault(
                    (block BasicBlock) -> block.Kind == BasicBlockKind.Exit
                )
                if exitBlock != nil &&
                    computedOutputs.TryGetValue(exitBlock, out var exitStates) &&
                    exitStates.Count > 0 {
                    if isDynamicOrAmbiguous || DeclarationMaySuspendAsync(declaration) {
                        let mergedStates = HashSet[int32](currentStates)
                        mergedStates.UnionWith(exitStates)
                        currentStates = mergedStates
                    } else {
                        currentStates = exitStates
                    }
                }
                if cycleFlags.Count == cycleCountBefore {
                    if activeCallerContextFlags.Count == callerContextCountBefore {
                        completedQueries[callerIndependentKey] = HashSet[int32](currentStates)
                    } else if exactKey.Length > 0 {
                        completedQueries[exactKey] = HashSet[int32](currentStates)
                    }
                }
            }
            return currentStates
        }

        private func DelegateAssignmentValueAnonymousFunctionCounts(
            expression ExpressionSyntax?,
            currentState int32,
            trackedStorage ExpressionSyntax?,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            trackedStorageUsePosition int32,
            enclosingExecutable SyntaxNode?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            trackedLocal ILocalSymbol? = nil,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]? = nil,
            trackedStorageReceiverOverride ExpressionSyntax? = nil,
            completedQueries Dictionary[string, HashSet[int32]]? = nil,
            cycleFlags List[bool]? = nil
        ) HashSet[int32] {
            using let _ = this.context.UseSemanticModelFor(expression?.SyntaxTree)
            var expression = expression
            while expression != nil {
                if expression is ParenthesizedExpressionSyntax paren {
                    expression = paren.Expression
                    continue
                }
                if expression is CastExpressionSyntax castExpression {
                    expression = castExpression.Expression
                    continue
                }
                if expression is PostfixUnaryExpressionSyntax suppression &&
                    suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    expression = suppression.Operand
                    continue
                }
                if expression is BaseObjectCreationExpressionSyntax{
                    ArgumentList: {Arguments: {Count: 1} creationArguments}
                } &&
                    expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                    this
                        .context
                        .GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
                        ?.TypeKind == TypeKind.Delegate {
                    expression = creationArguments[0].Expression
                    continue
                }
                break
            }
            if expression == nil ||
                expression.IsKind(SyntaxKind.NullLiteralExpression) ||
                expression.IsKind(SyntaxKind.DefaultLiteralExpression) ||
                expression is DefaultExpressionSyntax {
                return HashSet[int32]{0}
            }
            if trackedStorage != nil &&
                this.DelegateStorageMatches(
                    expression,
                    trackedStorage,
                    trackedStorageUsePosition,
                    trackedStorageReceiverOverride,
                    requireDefinite: true
                ) {
                return HashSet[int32]{currentState}
            }
            if trackedLocal != nil &&
                expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(expression).Symbol, trackedLocal) {
                return HashSet[int32]{currentState}
            }
            if anonymousFunction != nil &&
                expression.SyntaxTree == anonymousFunction.SyntaxTree &&
                expression.Span == anonymousFunction.Span {
                return HashSet[int32]{1}
            }
            if localFunction != nil &&
                expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                ExactLocalFunctionMatches(this.context.GetSymbolInfo(expression).Symbol, localFunction) {
                return HashSet[int32]{1}
            }
            switch expression {
                case conditional is ConditionalExpressionSyntax {
                    let counts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        conditional.WhenTrue,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    counts.UnionWith(
                        this.DelegateAssignmentValueAnonymousFunctionCounts(
                            conditional.WhenFalse,
                            currentState,
                            trackedStorage,
                            anonymousFunction,
                            trackedStorageUsePosition,
                            enclosingExecutable,
                            localFunction,
                            visited,
                            visitedStorage,
                            trackedLocal,
                            callerChain,
                            trackedStorageReceiverOverride,
                            completedQueries,
                            cycleFlags
                        )
                    )
                    return counts
                }
                case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.AddExpression) {
                    let leftCounts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        binary.Left,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    let rightCounts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        binary.Right,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    let combined = HashSet[int32]()
                    for leftCount in leftCounts {
                        for rightCount in rightCounts {
                            combined.Add(CombineDelegateStates(leftCount, rightCount))
                        }
                    }
                    return combined
                }
                case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.SubtractExpression) {
                    let leftCounts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        binary.Left,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    let rightCounts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        binary.Right,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    let subtracted = HashSet[int32]()
                    for leftCount in leftCounts {
                        for rightCount in rightCounts {
                            subtracted.Add(SubtractDelegateStates(leftCount, rightCount))
                        }
                    }
                    return subtracted
                }
                case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.CoalesceExpression) {
                    let counts = this.DelegateAssignmentValueAnonymousFunctionCounts(
                        binary.Left,
                        currentState,
                        trackedStorage,
                        anonymousFunction,
                        trackedStorageUsePosition,
                        enclosingExecutable,
                        localFunction,
                        visited,
                        visitedStorage,
                        trackedLocal,
                        callerChain,
                        trackedStorageReceiverOverride,
                        completedQueries,
                        cycleFlags
                    )
                    counts.UnionWith(
                        this.DelegateAssignmentValueAnonymousFunctionCounts(
                            binary.Right,
                            currentState,
                            trackedStorage,
                            anonymousFunction,
                            trackedStorageUsePosition,
                            enclosingExecutable,
                            localFunction,
                            visited,
                            visitedStorage,
                            trackedLocal,
                            callerChain,
                            trackedStorageReceiverOverride,
                            completedQueries,
                            cycleFlags
                        )
                    )
                    return counts
                }
            }
            if this.IsNonLocalDelegateStorage(expression) {
                let counts = this.NonLocalDelegateReachingStates(
                    expression,
                    expression.SpanStart,
                    anonymousFunction,
                    enclosingExecutable ?? FindEnclosingExecutable(expression),
                    localFunction,
                    visited,
                    visitedStorage,
                    callerChain,
                    isConstructedTarget: true,
                    completedQueries: completedQueries,
                    cycleFlags: cycleFlags
                )
                if expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                    this
                        .context
                        .GetSymbolInfo(Unwrap(expression))
                        .Symbol is IPropertySymbol{GetMethod: {} getter} property &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(getter, RawRoslynTypeReason.SyntaxDispatch)
                    ) {
                    if DelegateCalleeMayDispatchDynamically(expression, getter) {
                        return HashSet[int32]{0, 1, 2}
                    }
                    let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                    if !nextVisited.Add(property.OriginalDefinition) {
                        cycleFlags?.Add(true)
                        return HashSet[int32]{0, 1, 2}
                    }
                    let nextCallerChain = AppendDelegateCaller(
                        callerChain,
                        enclosingExecutable ?? FindEnclosingExecutable(expression),
                        expression.SpanStart,
                        expression
                    )
                    for returned in this.GetSourceCallableReturnExpressions(getter) {
                        counts.UnionWith(
                            this.DelegateAssignmentValueAnonymousFunctionCounts(
                                returned,
                                0,
                                nil,
                                anonymousFunction,
                                returned!!.SpanStart,
                                FindEnclosingExecutable(returned),
                                localFunction,
                                nextVisited,
                                visitedStorage,
                                callerChain: nextCallerChain,
                                completedQueries: completedQueries,
                                cycleFlags: cycleFlags
                            )
                        )
                    }
                }
                return counts
            }
            if expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                this.context.GetSymbolInfo(expression).Symbol is ILocalSymbol local &&
                TranslationContext
                    .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                    .TypeKind == TypeKind
                    .Delegate {
                return this.DelegateLocalReachingStates(
                    local,
                    expression.SpanStart,
                    anonymousFunction,
                    enclosingExecutable ?? FindEnclosingExecutable(expression),
                    localFunction,
                    visited,
                    visitedStorage,
                    callerChain,
                    isConstructedTarget: true,
                    completedQueries: completedQueries,
                    cycleFlags: cycleFlags
                )
            }
            if expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                expression is InvocationExpressionSyntax invocationExpr &&
                this.context.GetSymbolInfo(expression).Symbol is IMethodSymbol factory &&
                IsDelegateLikeStorageType(
                    TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                ) {
                if DelegateCalleeMayDispatchDynamically(invocationExpr, factory) {
                    return HashSet[int32]{0, 1, 2}
                }
                let nextVisited = HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                if !nextVisited.Add(factory.OriginalDefinition) {
                    cycleFlags?.Add(true)
                    return HashSet[int32]{0, 1, 2}
                }
                let nextCallerChain = AppendDelegateCaller(
                    callerChain,
                    enclosingExecutable ?? FindEnclosingExecutable(expression),
                    expression.SpanStart,
                    invocationExpr
                )
                let counts = HashSet[int32]()
                var anyReturn = false
                for returned in this.GetSourceCallableReturnExpressions(factory) {
                    anyReturn = true
                    counts.UnionWith(
                        this.DelegateAssignmentValueAnonymousFunctionCounts(
                            returned,
                            0,
                            nil,
                            anonymousFunction,
                            returned!!.SpanStart,
                            FindEnclosingExecutable(returned),
                            localFunction,
                            nextVisited,
                            visitedStorage,
                            callerChain: nextCallerChain,
                            completedQueries: completedQueries,
                            cycleFlags: cycleFlags
                        )
                    )
                }
                if anyReturn {
                    return counts
                }
            }
            if anonymousFunction != nil &&
                this.DelegateExpressionReachesAnonymousFunction(
                    expression,
                    expression.SpanStart,
                    anonymousFunction,
                    enclosingExecutable ?? FindEnclosingExecutable(expression),
                    HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                    HashSet[string](visitedStorage, StringComparer.Ordinal),
                    callerChain,
                    completedQueries,
                    cycleFlags
                ) {
                return HashSet[int32]{1, 2}
            }
            if localFunction != nil &&
                this.DelegateExpressionReachesLocalFunction(
                    expression,
                    expression.SpanStart,
                    localFunction,
                    HashSet[ISymbol](visited, SymbolEqualityComparer.Default),
                    enclosingExecutable ?? FindEnclosingExecutable(expression),
                    HashSet[string](visitedStorage, StringComparer.Ordinal),
                    callerChain,
                    completedQueries,
                    cycleFlags
                ) {
                return HashSet[int32]{1, 2}
            }
            return HashSet[int32]{-1}
        }

        private func BuildDelegateQueryCacheKey(
            storageKey string,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            localFunction IMethodSymbol?,
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]?
        ) string {
            if storageKey.Length == 0 {
                return string.Empty
            }
            let targetKey = if anonymousFunction != nil {
                let anonTreeId = this.GetSyntaxTreeCacheId(anonymousFunction.SyntaxTree)
                "anon:$anonTreeId:${anonymousFunction.SpanStart}"
            } else if localFunction != nil {
                let declLocation = localFunction.OriginalDefinition.Locations.FirstOrDefault()
                let declTreeId = this.GetSyntaxTreeCacheId(declLocation?.SourceTree)
                let declSpan = declLocation?.SourceSpan.Start ?? -1
                "localfn:$declTreeId:$declSpan:${localFunction.ToDisplayString()}"
            } else {
                "none"
            }
            let callerKey = if callerChain == nil || callerChain.Count == 0 {
                string.Empty
            } else {
                string.Join(
                    ">",
                    callerChain.Select(
                        (
                            entry(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)
                        ) -> "${this.GetSyntaxTreeCacheId(entry.Executable?.SyntaxTree)}:${entry.Executable?.SpanStart ?? -1}@${entry.CallPosition}"
                    )
                )
            }
            return "$storageKey@$usePosition#$targetKey#$callerKey"
        }

        private func GetConstructedLocalFunctionTargets(
            localFunction IMethodSymbol,
            enclosingExecutable SyntaxNode?
        ) IReadOnlyList[IMethodSymbol] {
            let searchRoot = if !localFunction.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                FindEnclosingExecutable(localFunction.DeclaringSyntaxReferences[0].GetSyntax()) ?? enclosingExecutable
            } else {
                enclosingExecutable
            }
            if !localFunction.IsGenericMethod || searchRoot == nil {
                return []IMethodSymbol{localFunction}
            }
            let targets = List[IMethodSymbol]()
            for node in searchRoot.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                if node.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                    continue
                }
                if this.context.GetSymbolInfo(node).Symbol is IMethodSymbol candidate &&
                    LocalFunctionMatches(candidate, localFunction) &&
                    !targets.Any((existing IMethodSymbol) -> ExactLocalFunctionMatches(candidate, existing)) {
                    targets.Add(candidate)
                }
            }
            return if targets.Count > 0 { targets } else { []IMethodSymbol{localFunction} }
        }

        private func CanShareDelegateBlockOutputsAcrossPositions(
            storage ExpressionSyntax,
            receiverOverride ExpressionSyntax?
        ) bool {
            let unwrapped = Unwrap(storage)
            if unwrapped is ElementAccessExpressionSyntax {
                return false
            }
            let receiver = Unwrap(receiverOverride ?? (unwrapped as MemberAccessExpressionSyntax)?.Expression)
            if receiver == nil || receiver is ThisExpressionSyntax {
                return true
            }
            if receiver.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                this.context.GetSymbolInfo(receiver).Symbol is ILocalSymbol receiverLocal {
                return !this.IsLocalReassigned(receiverLocal)
            }
            return false
        }

        private func GetDelegateStorageCycleKey(
            storage ExpressionSyntax,
            enclosingExecutable SyntaxNode?,
            receiverOverride ExpressionSyntax? = nil,
            usePosition int32? = nil
        ) string {
            let treeId = this.GetSyntaxTreeCacheId((enclosingExecutable ?? storage).SyntaxTree)
            let unwrappedStorage = Unwrap(storage)
            if unwrappedStorage is ElementAccessExpressionSyntax elementAccess {
                let receiverKey = this.GetDelegateReceiverCycleKey(elementAccess.Expression, usePosition)
                let indexKeys = string.Join(
                    ",",
                    elementAccess
                        .ArgumentList
                        .Arguments
                        .Select((arg ArgumentSyntax) -> this.GetDelegateReceiverCycleKey(arg.Expression, usePosition))
                )
                return "$treeId:${enclosingExecutable?.SpanStart ?? -1}:elem:$receiverKey:[$indexKeys]"
            }
            let storageSymbol ISymbol? = this.GetNormalizedDelegateStorageSymbol(unwrappedStorage)
            let symbolKey = if storageSymbol != nil {
                storageSymbol.ToDisplayString()
            } else {
                unwrappedStorage?.ToString() ?? string.Empty
            }
            if symbolKey.Length == 0 {
                return string.Empty
            }
            let receiverKey = if storageSymbol?.IsStatic == true {
                "static"
            } else {
                this.GetDelegateReceiverCycleKey(
                    receiverOverride ?? (unwrappedStorage as MemberAccessExpressionSyntax)?.Expression,
                    usePosition
                )
            }
            return "$treeId:${enclosingExecutable?.SpanStart ?? -1}:$receiverKey:$symbolKey"
        }

        private func GetDelegateReceiverCycleKey(receiver ExpressionSyntax?, usePosition int32? = nil) string {
            let unwrapped = Unwrap(receiver)
            if unwrapped == nil || unwrapped is ThisExpressionSyntax {
                return "this"
            }
            if this.context.Compilation.ContainsSyntaxTree(unwrapped.SyntaxTree) {
                using let _ = this.context.UseSemanticModelFor(unwrapped.SyntaxTree)
                if this.context.GetSymbolInfo(unwrapped).Symbol is {} symbol {
                    if symbol is ILocalSymbol || symbol is IParameterSymbol {
                        let symbolLocation = symbol.Locations.FirstOrDefault()
                        let treeId = this.GetSyntaxTreeCacheId(symbolLocation?.SourceTree ?? unwrapped.SyntaxTree)
                        let loc = symbolLocation?.SourceSpan.Start ?? -1
                        if symbol is ILocalSymbol receiverLocal &&
                            this.IsLocalReassigned(receiverLocal) &&
                            usePosition != nil {
                            let origins = this.GetIndexedDelegateReceiverOrigins(
                                unwrapped,
                                HashSet[ISymbol](SymbolEqualityComparer.Default),
                                usePosition
                            )
                            if origins.Count > 0 {
                                let originKey = string.Join(
                                    ",",
                                    origins
                                        .Select(
                                            (
                                                origin ExpressionSyntax
                                            ) -> "${this.GetSyntaxTreeCacheId(origin.SyntaxTree)}:${origin.SpanStart}:${origin.Span.Length}"
                                        )
                                        .OrderBy((key string) -> key, StringComparer.Ordinal)
                                )
                                return "${symbol.Kind.ToString()}:$treeId:${symbol.Name}:$loc[$originKey]"
                            }
                            return "${symbol.Kind.ToString()}:$treeId:${symbol.Name}:$loc@$usePosition"
                        }
                        return "${symbol.Kind.ToString()}:$treeId:${symbol.Name}:$loc"
                    }
                    if symbol is IFieldSymbol || symbol is IPropertySymbol {
                        let prefix = if symbol.IsStatic {
                            "static"
                        } else {
                            this.GetDelegateReceiverCycleKey(
                                (unwrapped as MemberAccessExpressionSyntax)?.Expression,
                                usePosition
                            )
                        }
                        return "$prefix.${symbol.Name}"
                    }
                }
            }
            return unwrapped.ToString()
        }

        private func TryMapStorageReceiverToCallSite(
            storage ExpressionSyntax,
            receiverOverride ExpressionSyntax?,
            calleeExecutable SyntaxNode?,
            callSite ExpressionSyntax?,
            out mappedReceiverOverride ExpressionSyntax?
        ) bool {
            mappedReceiverOverride = receiverOverride
            let unwrappedStorage = Unwrap(storage)
            if unwrappedStorage is ElementAccessExpressionSyntax {
                return false
            }
            let storageSymbol = this.GetNormalizedDelegateStorageSymbol(unwrappedStorage)
            if storageSymbol == nil {
                return false
            }
            if storageSymbol.IsStatic {
                mappedReceiverOverride = nil
                return true
            }
            let effectiveReceiver = Unwrap(
                receiverOverride ?? (unwrappedStorage as MemberAccessExpressionSyntax)?.Expression
            )
            if effectiveReceiver == nil || effectiveReceiver is ThisExpressionSyntax {
                if calleeExecutable is LocalFunctionStatementSyntax ||
                    calleeExecutable is AnonymousFunctionExpressionSyntax {
                    return true
                }
                if callSite == nil {
                    return false
                }
                let callTarget = if callSite is InvocationExpressionSyntax callInvocation {
                    Unwrap(callInvocation.Expression)
                } else {
                    Unwrap(callSite)
                }
                if callTarget is MemberAccessExpressionSyntax memberCall {
                    mappedReceiverOverride = memberCall.Expression
                    return true
                }
                mappedReceiverOverride = nil
                return true
            }
            if !this.context.Compilation.ContainsSyntaxTree(effectiveReceiver.SyntaxTree) {
                return false
            }
            using let _ = this.context.UseSemanticModelFor(effectiveReceiver.SyntaxTree)
            let receiverSymbol = this.context.GetSymbolInfo(effectiveReceiver).Symbol
            if receiverSymbol is IParameterSymbol parameter {
                if callSite is not InvocationExpressionSyntax invocationCallSite ||
                    !this.context.Compilation.ContainsSyntaxTree(invocationCallSite.SyntaxTree) {
                    return false
                }
                using let _ = this.context.UseSemanticModelFor(invocationCallSite.SyntaxTree)
                if this
                    .context
                    .SemanticModel
                    .GetOperation(invocationCallSite) is not IInvocationOperation invocationOp {
                    return false
                }
                for argumentOp in invocationOp.Arguments {
                    if !SymbolEqualityComparer.Default.Equals(
                        argumentOp.Parameter?.OriginalDefinition,
                        parameter.OriginalDefinition
                    ) {
                        continue
                    }
                    if argumentOp.Syntax is ArgumentSyntax argSyntax {
                        if argSyntax.RefOrOutKeyword.IsKind(SyntaxKind.OutKeyword) {
                            return false
                        }
                        mappedReceiverOverride = argSyntax.Expression
                        return true
                    }
                    if argumentOp.Syntax is ExpressionSyntax receiverArgSyntax {
                        mappedReceiverOverride = receiverArgSyntax
                        return true
                    }
                }
                return false
            }
            if receiverSymbol is ILocalSymbol local {
                let decl = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                let declExec = if decl != nil { FindEnclosingExecutable(decl) } else { default(SyntaxNode?) }
                if declExec != nil && declExec != calleeExecutable {
                    mappedReceiverOverride = effectiveReceiver
                    return true
                }
                return false
            }
            if receiverSymbol is IFieldSymbol field && field.IsStatic {
                mappedReceiverOverride = effectiveReceiver
                return true
            }
            return false
        }

        private func StorageMayEverReachTarget(
            storage ExpressionSyntax,
            enclosingExecutable SyntaxNode?,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string],
            receiverOverride ExpressionSyntax? = nil
        ) bool {
            if enclosingExecutable == nil {
                return false
            }
            let scopedKey = this.GetDelegateStorageCycleKey(storage, enclosingExecutable, receiverOverride)
            if scopedKey.Length == 0 || !visitedStorage.Add(scopedKey) {
                return false
            }
            for assignment in enclosingExecutable.DescendantNodes().OfType[AssignmentExpressionSyntax]() {
                if !this.DelegateStorageMatches(assignment.Left, storage, rightReceiverOverride: receiverOverride) {
                    continue
                }
                if this.ExpressionMayEverReachTarget(
                    assignment.Right,
                    enclosingExecutable,
                    anonymousFunction,
                    localFunction,
                    visited,
                    visitedStorage
                ) {
                    return true
                }
            }
            return false
        }

        private func ExpressionMayEverReachTarget(
            expression ExpressionSyntax?,
            enclosingExecutable SyntaxNode?,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            localFunction IMethodSymbol?,
            visited HashSet[ISymbol],
            visitedStorage HashSet[string]
        ) bool {
            if expression == nil {
                return false
            }
            if anonymousFunction != nil &&
                expression
                    .DescendantNodesAndSelf()
                    .Any(
                        (node SyntaxNode) -> node.SyntaxTree == anonymousFunction.SyntaxTree &&
                            node.Span == anonymousFunction.Span
                    ) {
                return true
            }
            for candidate in expression.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                if candidate.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                    continue
                }
                let symbol ISymbol? = this.context.GetSymbolInfo(candidate).Symbol
                if localFunction != nil && ExactLocalFunctionMatches(symbol, localFunction) {
                    return true
                }
                if symbol is ILocalSymbol local &&
                    TranslationContext
                        .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                        .TypeKind == TypeKind.Delegate &&
                    visited.Add(local) {
                    for declRef in local.DeclaringSyntaxReferences {
                        if declRef.GetSyntax() is VariableDeclaratorSyntax{Initializer: {} initializer} &&
                            this.ExpressionMayEverReachTarget(
                                initializer.Value,
                                enclosingExecutable,
                                anonymousFunction,
                                localFunction,
                                visited,
                                visitedStorage
                            ) {
                            return true
                        }
                    }
                    for assignment in(enclosingExecutable ?? candidate.SyntaxTree.GetRoot())
                        .DescendantNodes()
                        .OfType[AssignmentExpressionSyntax]() {
                        if this.BindsTo(assignment.Left, local) &&
                            this.ExpressionMayEverReachTarget(
                                assignment.Right,
                                enclosingExecutable,
                                anonymousFunction,
                                localFunction,
                                visited,
                                visitedStorage
                            ) {
                            return true
                        }
                    }
                }
                if this.IsNonLocalDelegateStorage(candidate) &&
                    this.StorageMayEverReachTarget(
                        candidate,
                        enclosingExecutable ?? FindEnclosingExecutable(candidate),
                        anonymousFunction,
                        localFunction,
                        visited,
                        visitedStorage
                    ) {
                    return true
                }
                if symbol is IPropertySymbol{GetMethod: {} getter} property &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(getter, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(property.OriginalDefinition) {
                    for returned in this.GetSourceCallableReturnExpressions(getter) {
                        if this.ExpressionMayEverReachTarget(
                            returned,
                            enclosingExecutable ?? FindEnclosingExecutable(returned),
                            anonymousFunction,
                            localFunction,
                            visited,
                            visitedStorage
                        ) {
                            return true
                        }
                    }
                }
                if candidate is InvocationExpressionSyntax &&
                    symbol is IMethodSymbol factory &&
                    IsDelegateLikeStorageType(
                        TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    visited.Add(factory.OriginalDefinition) {
                    for returned in this.GetSourceCallableReturnExpressions(factory) {
                        if this.ExpressionMayEverReachTarget(
                            returned,
                            enclosingExecutable ?? FindEnclosingExecutable(returned),
                            anonymousFunction,
                            localFunction,
                            visited,
                            visitedStorage
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func ExactLocalFunctionMatches(symbol ISymbol?, localFunction IMethodSymbol) bool {
            if symbol is not IMethodSymbol method || !LocalFunctionMatches(method, localFunction) {
                return false
            }
            if !localFunction.IsGenericMethod || method.TypeArguments.Length != localFunction.TypeArguments.Length {
                return !localFunction.IsGenericMethod
            }
            for var i = 0; i < method.TypeArguments.Length; i++ {
                if !SymbolEqualityComparer.Default.Equals(method.TypeArguments[i], localFunction.TypeArguments[i]) {
                    return false
                }
            }
            return true
        }

        private func AppendDelegateCaller(
            callerChain IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]?,
            executable SyntaxNode?,
            callPosition int32,
            callSite ExpressionSyntax? = nil
        ) IReadOnlyList[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)] {
            let next = if callerChain == nil {
                List[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)]()
            } else {
                List[(Executable SyntaxNode?, CallPosition int32, CallSite ExpressionSyntax?)](callerChain)
            }
            let effectivePosition = if callSite is InvocationExpressionSyntax{
                ArgumentList: {CloseParenToken: var closeParen}
            } &&
                !closeParen.IsMissing {
                closeParen.SpanStart
            } else {
                callPosition
            }
            next.Add((executable, effectivePosition, callSite))
            return next
        }

        private func CombineDelegateStates(left int32, right int32) int32 {
            if left == 0 {
                return right
            }
            if right == 0 {
                return left
            }
            let leftTargets = if left <= 0 { 0 } else if left == 3 { 1 } else { left }
            let rightTargets = if right <= 0 { 0 } else if right == 3 { 1 } else { right }
            let totalTargets = leftTargets + rightTargets
            if totalTargets == 0 {
                return -1
            }
            if totalTargets == 1 {
                return 3
            }
            return 2
        }

        private func SubtractDelegateStates(left int32, right int32) int32 {
            if left <= 0 {
                return left
            }
            if left == 1 {
                return if right == 1 { 0 } else { 1 }
            }
            if left == 3 {
                return if right == 1 { -1 } else { 3 }
            }
            return 2
        }

        // Field-like storage (fields, source field-like events, array elements) holds
        // what was written; a property or custom/virtual event does not. Anything whose
        // writes cannot be proven to replace the stored delegate is opaque and only ever widens.
        private func IsOpaqueDelegateStorage(storage ExpressionSyntax) bool {
            let unwrapped = Unwrap(storage)
            if unwrapped == nil || !this.context.Compilation.ContainsSyntaxTree(unwrapped.SyntaxTree) {
                return true
            }
            using let _ = this.context.UseSemanticModelFor(unwrapped.SyntaxTree)
            let symbol ISymbol? = this.context.GetSymbolInfo(unwrapped).Symbol
            if symbol is IPropertySymbol {
                return true
            }
            if symbol is IEventSymbol eventSymbol {
                return eventSymbol.IsVirtual ||
                    eventSymbol.IsAbstract ||
                    eventSymbol.IsOverride ||
                    eventSymbol.AddMethod?.IsImplicitlyDeclared != true ||
                    eventSymbol.RemoveMethod?.IsImplicitlyDeclared != true ||
                    eventSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                    !eventSymbol.DeclaringSyntaxReferences.All(
                        (reference SyntaxReference) -> reference.GetSyntax() is VariableDeclaratorSyntax
                    )
            }
            return false
        }

        private func GetNormalizedDelegateStorageSymbol(expression ExpressionSyntax?) ISymbol? {
            if expression == nil || !this.context.Compilation.ContainsSyntaxTree(expression.SyntaxTree) {
                return nil
            }
            using let _ = this.context.UseSemanticModelFor(expression.SyntaxTree)
            let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            if symbol is IFieldSymbol{AssociatedSymbol: IEventSymbol associatedEvent} {
                return associatedEvent
            }
            return symbol
        }

        private func DelegateStorageMatches(
            left ExpressionSyntax?,
            right ExpressionSyntax?,
            rightUsePosition int32? = nil,
            rightReceiverOverride ExpressionSyntax? = nil,
            leftReceiverOverride ExpressionSyntax? = nil,
            requireDefinite bool = false
        ) bool {
            var left = left
            var right = right
            left = Unwrap(left)
            right = Unwrap(right)
            if left is ElementAccessExpressionSyntax || right is ElementAccessExpressionSyntax {
                if left is not ElementAccessExpressionSyntax leftElement ||
                    right is not ElementAccessExpressionSyntax rightElement {
                    return false
                }
                return this.IndexedDelegateStorageMatches(leftElement, rightElement, rightUsePosition, requireDefinite)
            }
            let leftSymbol ISymbol? = this.GetNormalizedDelegateStorageSymbol(left)
            let rightSymbol ISymbol? = this.GetNormalizedDelegateStorageSymbol(right)
            if !SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol) {
                return false
            }
            if leftSymbol?.IsStatic == true {
                return true
            }
            let leftReceiver ExpressionSyntax? = leftReceiverOverride ??
                (left as MemberAccessExpressionSyntax)?.Expression
            let rightReceiver ExpressionSyntax? = rightReceiverOverride ??
                (right as MemberAccessExpressionSyntax)?.Expression
            if leftReceiver == nil || rightReceiver == nil {
                let explicitReceiver ExpressionSyntax? = leftReceiver ?? rightReceiver
                return explicitReceiver == nil || explicitReceiver is ThisExpressionSyntax
            }
            if leftReceiver is ThisExpressionSyntax || rightReceiver is ThisExpressionSyntax {
                return leftReceiver is ThisExpressionSyntax && rightReceiver is ThisExpressionSyntax
            }
            return this.DelegateReceiverMatches(leftReceiver, rightReceiver, rightUsePosition, requireDefinite)
        }

        private func DelegateReceiverMatches(
            left ExpressionSyntax?,
            right ExpressionSyntax?,
            rightUsePosition int32? = nil,
            requireDefinite bool = false
        ) bool {
            var left = left
            var right = right
            left = Unwrap(left)
            right = Unwrap(right)
            let leftSymbol ISymbol? = this.context.GetSymbolInfo(left).Symbol
            let rightSymbol ISymbol? = this.context.GetSymbolInfo(right).Symbol
            if leftSymbol is ILocalSymbol ||
                leftSymbol is IParameterSymbol ||
                rightSymbol is ILocalSymbol ||
                rightSymbol is IParameterSymbol {
                let leftOrigins = this.GetIndexedDelegateReceiverOrigins(
                    left,
                    HashSet[ISymbol](SymbolEqualityComparer.Default)
                )
                let rightOrigins = this.GetIndexedDelegateReceiverOrigins(
                    right,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    rightUsePosition
                )
                if leftOrigins.Count == 0 || rightOrigins.Count == 0 {
                    if !SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol) {
                        return false
                    }
                    if requireDefinite &&
                        leftSymbol is ILocalSymbol localReceiver &&
                        this.IsLocalReassigned(localReceiver) {
                        return false
                    }
                    return true
                }
                return this.DelegateOriginSetsMatch(leftOrigins, rightOrigins, requireDefinite)
            }
            if left is ThisExpressionSyntax || right is ThisExpressionSyntax {
                return left is ThisExpressionSyntax && right is ThisExpressionSyntax
            }
            if left is MemberAccessExpressionSyntax leftMember && right is MemberAccessExpressionSyntax rightMember {
                return SymbolEqualityComparer.Default.Equals(
                    this.context.GetSymbolInfo(leftMember).Symbol,
                    this.context.GetSymbolInfo(rightMember).Symbol
                ) &&
                    this.DelegateReceiverMatches(
                        leftMember.Expression,
                        rightMember.Expression,
                        rightUsePosition,
                        requireDefinite
                    )
            }
            if left is ElementAccessExpressionSyntax leftElement &&
                right is ElementAccessExpressionSyntax rightElement {
                return this.IndexedDelegateStorageMatches(leftElement, rightElement, rightUsePosition, requireDefinite)
            }
            return leftSymbol != nil && SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol)
        }

        private func IndexedDelegateStorageMatches(
            left ElementAccessExpressionSyntax,
            right ElementAccessExpressionSyntax,
            rightUsePosition int32? = nil,
            requireDefinite bool = false
        ) bool {
            if left.ArgumentList.Arguments.Count != right.ArgumentList.Arguments.Count {
                return false
            }
            for var i = 0; i < left.ArgumentList.Arguments.Count; i++ {
                let leftIndex = this.context.SemanticModel.GetConstantValue(left.ArgumentList.Arguments[i].Expression)
                let rightIndex = this.context.SemanticModel.GetConstantValue(right.ArgumentList.Arguments[i].Expression)
                let leftIndexSymbol ISymbol? = this
                    .context
                    .GetSymbolInfo(left.ArgumentList.Arguments[i].Expression)
                    .Symbol
                let rightIndexSymbol ISymbol? = this
                    .context
                    .GetSymbolInfo(right.ArgumentList.Arguments[i].Expression)
                    .Symbol
                if !((leftIndexSymbol is ILocalSymbol || leftIndexSymbol is IParameterSymbol)) &&
                    !((rightIndexSymbol is ILocalSymbol || rightIndexSymbol is IParameterSymbol)) &&
                    leftIndex.HasValue &&
                    rightIndex.HasValue {
                    if !object.Equals(leftIndex.Value, rightIndex.Value) {
                        return false
                    }
                    continue
                }
                let leftIndexOrigins = this.GetIndexedDelegateReceiverOrigins(
                    left.ArgumentList.Arguments[i].Expression,
                    HashSet[ISymbol](SymbolEqualityComparer.Default)
                )
                let rightIndexOrigins = this.GetIndexedDelegateReceiverOrigins(
                    right.ArgumentList.Arguments[i].Expression,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    rightUsePosition
                )
                if !this.DelegateOriginSetsMatch(leftIndexOrigins, rightIndexOrigins, requireDefinite) {
                    return false
                }
            }
            let leftOrigins = this.GetIndexedDelegateReceiverOrigins(
                left.Expression,
                HashSet[ISymbol](SymbolEqualityComparer.Default)
            )
            let rightOrigins = this.GetIndexedDelegateReceiverOrigins(
                right.Expression,
                HashSet[ISymbol](SymbolEqualityComparer.Default),
                rightUsePosition
            )
            return this.DelegateOriginSetsMatch(leftOrigins, rightOrigins, requireDefinite)
        }

        private func DelegateOriginSetsMatch(
            left IReadOnlyList[ExpressionSyntax],
            right IReadOnlyList[ExpressionSyntax],
            requireDefinite bool = false
        ) bool {
            if left.Count == 0 || right.Count == 0 {
                return false
            }
            if requireDefinite {
                return left.All(
                    (leftOrigin ExpressionSyntax) -> right.All(
                        (rightOrigin ExpressionSyntax) -> this.IndexedDelegateReceiverOriginMatches(
                            leftOrigin,
                            rightOrigin
                        )
                    )
                )
            }
            return left.Any(
                (leftOrigin ExpressionSyntax) -> right.Any(
                    (rightOrigin ExpressionSyntax) -> this.IndexedDelegateReceiverOriginMatches(leftOrigin, rightOrigin)
                )
            )
        }

        private func GetIndexedDelegateReceiverOrigins(
            expression ExpressionSyntax?,
            visited HashSet[ISymbol],
            usePosition int32? = nil
        ) IReadOnlyList[ExpressionSyntax] {
            var expression = expression
            expression = Unwrap(expression)
            if expression!!.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return Array.Empty[ExpressionSyntax]()
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            if symbol is ILocalSymbol local {
                if !visited.Add(local) {
                    return Array.Empty[ExpressionSyntax]()
                }
                let reaching = this.GetReachingLocalValues(
                    local,
                    usePosition ?? expression!!.SpanStart,
                    HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                )
                if reaching.Count == 0 {
                    return []ExpressionSyntax{expression!!}
                }
                return reaching
                    .SelectMany(
                        func(value ExpressionSyntax) IEnumerable[ExpressionSyntax] {
                            return this.GetIndexedDelegateReceiverOrigins(
                                value,
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                            )
                        }
                    )
                    .ToList()
            }
            if usePosition is int32 observationPosition &&
                (symbol is IParameterSymbol || symbol is IFieldSymbol) &&
                this.TryGetDefiniteAssignmentsBetween(symbol, expression, observationPosition, out var assignedValues) {
                return assignedValues!!
                    .SelectMany(
                        func(assignedValue ExpressionSyntax) IEnumerable[ExpressionSyntax] {
                            return this.GetIndexedDelegateReceiverOrigins(
                                assignedValue,
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                            )
                        }
                    )
                    .ToList()
            }
            if symbol is IPropertySymbol ||
                (symbol is IMethodSymbol methodSymbol && methodSymbol.MethodKind != MethodKind.Constructor) ||
                expression is InvocationExpressionSyntax {
                return Array.Empty[ExpressionSyntax]()
            }
            return []ExpressionSyntax{expression!!}
        }

        private func TryGetDefiniteAssignmentsBetween(
            symbol ISymbol?,
            start ExpressionSyntax?,
            usePosition int32,
            out assignedValues IReadOnlyList[ExpressionSyntax]?
        ) bool {
            assignedValues = nil
            let startStatement StatementSyntax? = start!!.AncestorsAndSelf().OfType[StatementSyntax]().FirstOrDefault()
            let useStatement StatementSyntax? = start!!
                .SyntaxTree
                .GetRoot()
                .FindToken(usePosition)
                .Parent
                ?.AncestorsAndSelf()
                .OfType[StatementSyntax]()
                .FirstOrDefault()
            if startStatement?.Parent is not BlockSyntax block || useStatement?.Parent != block {
                return false
            }
            let startIndex = block.Statements.IndexOf(startStatement)
            let useIndex = block.Statements.IndexOf(useStatement!!)
            if startIndex < 0 || useIndex <= startIndex {
                return false
            }
            for statement in block.Statements.Skip(startIndex + 1).Take(useIndex - startIndex - 1) {
                if statement is ExpressionStatementSyntax expressionStatement &&
                    expressionStatement.Expression is AssignmentExpressionSyntax assignment &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    this.BindsTo(assignment.Left, symbol) {
                    assignedValues = []ExpressionSyntax{assignment.Right}
                    continue
                }
                let flow DataFlowAnalysis? = this.context.SemanticModel.AnalyzeDataFlow(statement)
                if flow!!.Succeeded &&
                    flow!!.AlwaysAssigned.Any(
                        (assigned ISymbol) -> SymbolEqualityComparer.Default.Equals(assigned, symbol)
                    ) {
                    let values = statement
                        .DescendantNodes()
                        .OfType[AssignmentExpressionSyntax]()
                        .Where(
                            (candidate AssignmentExpressionSyntax) -> candidate.IsKind(
                                SyntaxKind.SimpleAssignmentExpression
                            ) &&
                                this.BindsTo(candidate.Left, symbol)
                        )
                        .Select((candidate AssignmentExpressionSyntax) -> candidate.Right)
                        .ToList()
                    if values.Count > 0 {
                        assignedValues = values
                    }
                }
                if symbol is IFieldSymbol &&
                    this.TryGetDefinitelyAssignedValues(statement, symbol, out var fieldValues) {
                    assignedValues = fieldValues
                }
            }
            return assignedValues != nil
        }

        private func TryGetDefinitelyAssignedValues(
            statement StatementSyntax,
            symbol ISymbol?,
            out values IReadOnlyList[ExpressionSyntax]?
        ) bool {
            if statement is ExpressionStatementSyntax expressionStatement &&
                expressionStatement.Expression is AssignmentExpressionSyntax assignment &&
                assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                this.BindsTo(assignment.Left, symbol) {
                values = []ExpressionSyntax{assignment.Right}
                return true
            }
            if statement is BlockSyntax block {
                for nested in block.Statements.Reverse() {
                    if this.TryGetDefinitelyAssignedValues(nested, symbol, out values) {
                        return true
                    }
                }
            }
            if statement is IfStatementSyntax conditional &&
                conditional.Else?.Statement is {} whenFalse &&
                this.TryGetDefinitelyAssignedValues(conditional.Statement, symbol, out var whenTrueValues) &&
                this.TryGetDefinitelyAssignedValues(whenFalse, symbol, out var whenFalseValues) {
                values = whenTrueValues!!.Concat(whenFalseValues!!).ToList()
                return true
            }
            values = nil
            return false
        }

        private func IndexedDelegateReceiverOriginMatches(left ExpressionSyntax?, right ExpressionSyntax?) bool {
            var left = left
            var right = right
            left = Unwrap(left)
            right = Unwrap(right)
            if left!!.SyntaxTree == right!!.SyntaxTree && left!!.Span == right!!.Span {
                return true
            }
            // Equivalent constants at different syntax locations (`0` in
            // `xs[0]` and in `var i = 0; xs[i]`) are the same origin.
            let leftConstant = this.context.SemanticModel.GetConstantValue(left!!)
            let rightConstant = this.context.SemanticModel.GetConstantValue(right!!)
            if leftConstant.HasValue && rightConstant.HasValue {
                return object.Equals(leftConstant.Value, rightConstant.Value)
            }
            let leftSymbol ISymbol? = this.context.GetSymbolInfo(left).Symbol
            let rightSymbol ISymbol? = this.context.GetSymbolInfo(right).Symbol
            if leftSymbol is IParameterSymbol || leftSymbol is ILocalSymbol {
                return SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol)
            }
            if !(leftSymbol is IFieldSymbol) || !SymbolEqualityComparer.Default.Equals(leftSymbol, rightSymbol) {
                return left is ThisExpressionSyntax && right is ThisExpressionSyntax
            }
            let leftReceiver ExpressionSyntax? = (left as MemberAccessExpressionSyntax)?.Expression
            let rightReceiver ExpressionSyntax? = (right as MemberAccessExpressionSyntax)?.Expression
            if leftReceiver == nil || rightReceiver == nil {
                return leftReceiver == nil && rightReceiver == nil
            }
            let leftOrigins = this.GetIndexedDelegateReceiverOrigins(
                leftReceiver,
                HashSet[ISymbol](SymbolEqualityComparer.Default)
            )
            let rightOrigins = this.GetIndexedDelegateReceiverOrigins(
                rightReceiver,
                HashSet[ISymbol](SymbolEqualityComparer.Default)
            )
            return this.DelegateOriginSetsMatch(leftOrigins, rightOrigins)
        }

        private func DelegateLocalReachesAnonymousFunction(
            local ILocalSymbol,
            usePosition int32,
            anonymousFunction AnonymousFunctionExpressionSyntax?,
            visited HashSet[ISymbol]
        ) bool {
            if !visited.Add(local) {
                return false
            }
            for value in this.GetReachingLocalValues(local, usePosition, preserveDelegateCompoundAssignments: true) {
                if value
                    .DescendantNodesAndSelf()
                    .Any(
                        (node SyntaxNode) -> node.SyntaxTree == anonymousFunction!!.SyntaxTree &&
                            node.Span == anonymousFunction!!.Span
                    ) {
                    return true
                }
                for expression in value.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                    if expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                        this.context.GetSymbolInfo(expression).Symbol is ILocalSymbol alias &&
                        TranslationContext
                            .GetRawCSharpLocalType(alias, RawRoslynTypeReason.SyntaxDispatch)
                            .TypeKind == TypeKind.Delegate &&
                        this.DelegateLocalReachesAnonymousFunction(
                            alias,
                            expression.SpanStart,
                            anonymousFunction,
                            HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                        ) {
                        return true
                    }
                    if expression.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                        expression is InvocationExpressionSyntax &&
                        this.context.GetSymbolInfo(expression).Symbol is IMethodSymbol factory &&
                        IsDelegateLikeStorageType(
                            TranslationContext.GetRawCSharpReturnType(factory, RawRoslynTypeReason.SyntaxDispatch)
                        ) &&
                        visited.Add(factory.OriginalDefinition) {
                        for returned in this.GetSourceCallableReturnExpressions(factory) {
                            if this.DelegateExpressionReachesAnonymousFunction(
                                returned,
                                returned!!.SpanStart,
                                anonymousFunction,
                                FindEnclosingExecutable(returned),
                                HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                            ) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }

        private let cachedControlFlowGraphs Dictionary[SyntaxNode, ControlFlowGraph?] = Dictionary[
            SyntaxNode,
            ControlFlowGraph?
        ]()

        private func CreateControlFlowGraph(executable SyntaxNode?) ControlFlowGraph? {
            if executable == nil {
                throw ArgumentException("The executable syntax node cannot be null.", "executable")
            }
            if this.cachedControlFlowGraphs.TryGetValue(executable, out var cachedGraph) {
                if cachedGraph == nil {
                    throw ArgumentException("The expression does not have a control-flow root.", "executable")
                }
                return cachedGraph
            }
            var created ControlFlowGraph? = nil
            try {
                created = this.CreateControlFlowGraphCore(executable)
            } catch (ex ArgumentException) {
                this.cachedControlFlowGraphs[executable] = nil
                throw ex
            }
            this.cachedControlFlowGraphs[executable] = created
            return created
        }

        private func CreateControlFlowGraphCore(executable SyntaxNode?) ControlFlowGraph? {
            using let _ = this.context.UseSemanticModelFor(executable?.SyntaxTree)
            if executable is LocalFunctionStatementSyntax localFunction {
                let parent ControlFlowGraph? = this.CreateControlFlowGraph(FindEnclosingExecutable(executable))
                let symbol IMethodSymbol? = this.context.SemanticModel.GetDeclaredSymbol(localFunction)
                return ControlFlowGraphExtensions.GetLocalFunctionControlFlowGraphInScope(parent!!, symbol!!)
            }
            if executable is AnonymousFunctionExpressionSyntax anonymousFunction {
                let parent ControlFlowGraph? = this.CreateControlFlowGraph(FindEnclosingExecutable(executable))
                let operation = parent!!
                    .Blocks
                    .SelectMany(BlockOperationsAndBranchValue)
                    .SelectMany(
                        func(operation IOperation) IEnumerable[IOperation] {
                            return operation.DescendantsAndSelf()
                        }
                    )
                    .OfType[IFlowAnonymousFunctionOperation]()
                    .First(
                        (candidate IFlowAnonymousFunctionOperation) -> candidate
                            .Syntax
                            .SyntaxTree == anonymousFunction.SyntaxTree &&
                            candidate.Syntax.Span == anonymousFunction.Span
                    )
                return ControlFlowGraphExtensions.GetAnonymousFunctionControlFlowGraphInScope(parent!!, operation)
            }
            if executable is EqualsValueClauseSyntax || executable is ArrowExpressionClauseSyntax {
                let expression = switch executable {
                    case initializer is EqualsValueClauseSyntax: initializer.Value
                    case arrow is ArrowExpressionClauseSyntax: arrow.Expression
                    default: throw InvalidOperationException()
                }
                var operation IOperation? = this.context.SemanticModel.GetOperation(expression)
                while operation?.Parent != nil {
                    operation = operation.Parent
                }
                return switch operation {
                    case block is IBlockOperation: ControlFlowGraph.Create(block)
                    case field is IFieldInitializerOperation: ControlFlowGraph.Create(field)
                    case property is IPropertyInitializerOperation: ControlFlowGraph.Create(property)
                    case body is IMethodBodyOperation: ControlFlowGraph.Create(body)
                    default: throw ArgumentException("The expression does not have a control-flow root.", "executable")
                }
            }
            if executable is PrimaryConstructorBaseTypeSyntax primaryBase {
                let expression = primaryBase.ArgumentList.Arguments.First().Expression
                var operation IOperation? = this.context.SemanticModel.GetOperation(expression)
                while operation?.Parent != nil {
                    operation = operation.Parent
                }
                return switch operation {
                    case body is IConstructorBodyOperation: ControlFlowGraph.Create(body)
                    case block is IBlockOperation: ControlFlowGraph.Create(block)
                    default: throw ArgumentException(
                        "The base initializer does not have a control-flow root.",
                        "executable"
                    )
                }
            }
            return ControlFlowGraph.Create(executable!!, this.context.SemanticModel)
        }

        private func ApplyReachingOperation(
            operation IOperation,
            declaration SyntaxNode?,
            initializer ExpressionSyntax?,
            local ILocalSymbol,
            values HashSet[ExpressionSyntax],
            assignedValues Dictionary[AssignmentExpressionSyntax, ExpressionSyntax],
            elementAssignedValues Dictionary[(Write string, Previous string), ExpressionSyntax],
            visited HashSet[ISymbol]?,
            unknownTuple ExpressionSyntax,
            preserveDelegateCompoundAssignments bool,
            beforePosition int32 = 2147483647,
            preserveProvenance bool = false
        ) {
            if declaration!!.SpanStart < beforePosition && operation.Syntax.FullSpan.Contains(declaration!!.Span) {
                values.Clear()
                if initializer != nil {
                    values.Add(initializer)
                }
            }
            for writeNode in EagerExecutionNodes(operation.Syntax)
                .Where((node SyntaxNode) -> EvaluationEffectEnd(node) <= beforePosition)
                .Where(
                    (node SyntaxNode) -> node is AssignmentExpressionSyntax ||
                        this.ReachingWriteTargetsLocal(node, local)
                )
                .OrderBy(EvaluationEffectEnd)
                .ThenBy((node SyntaxNode) -> node.SpanStart) {
                if local.RefKind != RefKind.None &&
                    (
                        writeNode is not AssignmentExpressionSyntax refAssignment ||
                            !this.BindsTo(refAssignment.Left, local) ||
                            !(refAssignment.Right is RefExpressionSyntax)
                    ) {
                    continue
                }
                let elementWrites = List[(Path IReadOnlyList[int32]?, Value ExpressionSyntax?)]()
                if writeNode is ArgumentSyntax argument &&
                    this.TryFindTupleElementWritePath(argument.Expression, local, List[int32](), out var argumentPath) {
                    elementWrites.Add((argumentPath, SyntaxFactory.IdentifierName("__unknown")))
                }
                if writeNode is not AssignmentExpressionSyntax assignment {
                    if elementWrites.Count > 0 {
                        // Roslyn yields concrete nodes; self-migration imports LINQ elements as platform-typed.
                        this.ApplyTupleElementWrites(
                            writeNode!!,
                            elementWrites,
                            local,
                            values,
                            elementAssignedValues,
                            visited,
                            unknownTuple,
                            preserveProvenance
                        )
                        continue
                    }
                    if writeNode is ArgumentSyntax refOrOutArgument {
                        if !refOrOutArgument.RefOrOutKeyword.IsKind(SyntaxKind.RefKeyword) {
                            values.Clear()
                        }
                        values.Add(unknownTuple)
                        continue
                    }
                    if writeNode is RefExpressionSyntax {
                        continue
                    }
                    values.Clear()
                    continue
                }
                this.CollectTupleElementWrites(assignment.Left, assignment.Right, local, elementWrites)
                if !elementWrites.Any(
                    (write(Path IReadOnlyList[int32]?, Value ExpressionSyntax?)) -> write.Path!!.Count > 0
                ) {
                    elementWrites.Clear()
                }
                if elementWrites.Count > 0 {
                    // Roslyn yields concrete nodes; self-migration imports LINQ elements as platform-typed.
                    this.ApplyTupleElementWrites(
                        writeNode,
                        elementWrites,
                        local,
                        values,
                        elementAssignedValues,
                        visited,
                        unknownTuple,
                        preserveProvenance
                    )
                    continue
                }
                if !TryFindAssignedValuePath(assignment.Left, local, List[int32](), out var path) {
                    continue
                }
                let preserveExistingValues = preserveDelegateCompoundAssignments &&
                    (
                        assignment.IsKind(SyntaxKind.AddAssignmentExpression) ||
                            assignment.IsKind(SyntaxKind.SubtractAssignmentExpression)
                    )
                if !preserveExistingValues {
                    values.Clear()
                }
                var value ExpressionSyntax?
                if !assignedValues.TryGetValue(assignment, out value) {
                    let aliasPath HashSet[ISymbol]? = if visited == nil {
                        default(HashSet[ISymbol]?)
                    } else {
                        HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                    }
                    let source ExpressionSyntax? = if preserveProvenance {
                        assignment.Right
                    } else {
                        this.ResolveStableTupleAlias(assignment.Right, aliasPath)
                    }
                    value = if preserveProvenance {
                        this.PreserveDefaultOriginProjection(source!!, path!!)
                    } else {
                        ProjectTupleElement(source, path)
                    }
                    assignedValues.Add(assignment, value!!)
                }
                if preserveDelegateCompoundAssignments && assignment.IsKind(SyntaxKind.SubtractAssignmentExpression) {
                    let priorAddition = FindEnclosingExecutable(assignment)
                        .DescendantNodes()
                        .OfType[AssignmentExpressionSyntax]()
                        .Any(
                            (candidate AssignmentExpressionSyntax) -> candidate.SpanStart < assignment.SpanStart &&
                                candidate.IsKind(SyntaxKind.AddAssignmentExpression) &&
                                this.BindsTo(candidate.Left, local)
                        )
                    if !priorAddition && values.Count == 1 {
                        let existing = this.ResolveStableTupleAlias(values.Single()) ?? values.Single()
                        if SyntaxFactory.AreEquivalent(existing, value!!) {
                            values.Clear()
                        }
                    }
                    continue
                }
                values.Add(value!!)
            }
        }

        private func ReachingWriteTargetsLocal(node SyntaxNode, local ILocalSymbol) bool {
            if node is ArgumentSyntax && node.RefOrOutKeyword.RawKind == int32(SyntaxKind.InKeyword) {
                return false
            }
            if this.SyntaxNodeWritesSymbol(node, local) {
                return true
            }
            return node is ArgumentSyntax{RefOrOutKeyword: {RawKind: not int32(SyntaxKind.None)}} argument &&
                (
                    this.ReachingBindsTo(argument.Expression, local) ||
                        this.TryFindTupleElementWritePath(argument.Expression, local, List[int32](), out _)
                )
        }

        private func ApplyTupleElementWrites(
            writeNode SyntaxNode,
            writes IReadOnlyList[(Path IReadOnlyList[int32]?, Value ExpressionSyntax?)],
            local ILocalSymbol,
            values HashSet[ExpressionSyntax],
            elementAssignedValues Dictionary[(Write string, Previous string), ExpressionSyntax],
            visited HashSet[ISymbol]?,
            unknownTuple ExpressionSyntax,
            preserveProvenance bool = false
        ) {
            for var writeOrdinal = 0; writeOrdinal < writes.Count; writeOrdinal++ {
                let elementWrite = writes[writeOrdinal]
                let elementPath = elementWrite.Path!!
                let writtenValue = elementWrite.Value
                let write = writeNode.SpanStart.ToString() +
                    ":" +
                    string.Join(".", elementPath) +
                    ":" +
                    writeOrdinal.ToString()
                let aliasPath HashSet[ISymbol]? = if visited == nil {
                    default(HashSet[ISymbol]?)
                } else {
                    HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
                }
                let source ExpressionSyntax? = if preserveProvenance {
                    writtenValue
                } else {
                    this.ResolveStableTupleAlias(writtenValue, aliasPath)
                }
                if elementPath.Count == 0 {
                    values.Clear()
                    values.Add(source!!)
                    continue
                }
                var previousValues = values.ToArray()
                if previousValues.Length == 0 {
                    previousValues = []ExpressionSyntax{unknownTuple}
                }
                values.Clear()
                if writeNode is ArgumentSyntax && writeNode.RefOrOutKeyword.RawKind == int32(SyntaxKind.RefKeyword) {
                    values.UnionWith(previousValues)
                }
                for previous in previousValues {
                    let key = (write, this.TupleReachingStateKey(previous))
                    var updated ExpressionSyntax?
                    if !elementAssignedValues.TryGetValue(key, out updated) {
                        updated = this.ReplaceTupleElement(
                            previous,
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                            elementPath,
                            0,
                            source!!
                        )
                        elementAssignedValues.Add(key, updated!!)
                    }
                    values.Add(updated!!)
                }
            }
        }

        private func CollectTupleElementWrites(
            left ExpressionSyntax?,
            right ExpressionSyntax?,
            local ILocalSymbol,
            writes List[(Path IReadOnlyList[int32]?, Value ExpressionSyntax?)],
            includeWholeTuple bool = false
        ) {
            var left = left
            left = Unwrap(left)
            if includeWholeTuple && this.ReachingBindsTo(left, local) {
                writes.Add((Array.Empty[int32](), right))
                return
            }
            if this.TryFindTupleElementWritePath(left, local, List[int32](), out var path) {
                writes.Add((path, right))
                return
            }
            if left is not TupleExpressionSyntax tuple {
                return
            }
            for var i = 0; i < tuple.Arguments.Count; i++ {
                this.CollectTupleElementWrites(
                    tuple.Arguments[i].Expression,
                    ProjectTupleElement(right, []int32{i}),
                    local,
                    writes,
                    includeWholeTuple: true
                )
            }
        }

        private func TryFindTupleElementWritePath(
            expression ExpressionSyntax?,
            local ILocalSymbol,
            path List[int32],
            out found IReadOnlyList[int32]?
        ) bool {
            var expression = expression
            expression = Unwrap(expression)
            if this.ReachingBindsTo(expression, local) {
                found = List[int32](path)
                return path.Count > 0
            }
            for aliasTarget in this.GetRefAliasTargets(expression) {
                if this.TryFindTupleElementWritePath(aliasTarget, local, path, out found) {
                    return true
                }
            }
            if expression is MemberAccessExpressionSyntax member &&
                this.context.GetRawCSharpExpressionType(
                    member.Expression,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is INamedTypeSymbol{IsTupleType: true} tupleType &&
                this.context.GetSymbolInfo(member.Name).Symbol is IFieldSymbol field {
                let index = TupleElementIndex(tupleType, field)
                if index >= 0 {
                    path.Insert(0, index)
                    if this.TryFindTupleElementWritePath(member.Expression, local, path, out found) {
                        return true
                    }
                    path.RemoveAt(0)
                }
            }
            found = nil
            return false
        }

        private func ReplaceTupleElement(
            expression ExpressionSyntax?,
            type ITypeSymbol?,
            path IReadOnlyList[int32],
            depth int32,
            replacement ExpressionSyntax
        ) ExpressionSyntax? {
            if depth == path.Count {
                return this.PreserveReachingTupleProjection(replacement, Array.Empty[int32]())
            }
            if type is not INamedTypeSymbol{IsTupleType: true} tupleType {
                return expression
            }
            let replacedIndex = path[depth]
            return SyntaxFactory.TupleExpression(
                SyntaxFactory.SeparatedList(
                    tupleType.TupleElements.Select(
                        (element IFieldSymbol, index int32) -> {
                            let projected ExpressionSyntax? = this.PreserveReachingTupleProjection(
                                expression,
                                []int32{index}
                            )
                            return SyntaxFactory.Argument(
                                if index == replacedIndex {
                                    this.ReplaceTupleElement(
                                        projected,
                                        TranslationContext.GetRawCSharpFieldType(
                                            element,
                                            RawRoslynTypeReason.SyntaxDispatch
                                        ),
                                        path,
                                        depth + 1,
                                        replacement
                                    )
                                } else {
                                    projected
                                }
                            )
                        }
                    )
                )
            )
        }

        private func PreserveReachingTupleProjection(
            source ExpressionSyntax?,
            path IReadOnlyList[int32]
        ) ExpressionSyntax? {
            var path = path
            let projected ExpressionSyntax? = ProjectTupleElement(source, path)
            if projected!!.GetAnnotations(ReachingTupleProjectionAnnotation).Any() {
                return projected
            }
            var origin ExpressionSyntax? = source
            let annotation SyntaxAnnotation? = source!!
                .GetAnnotations(ReachingTupleProjectionAnnotation)
                .FirstOrDefault()
            if annotation != nil &&
                this.reachingTupleProjections.TryGetValue(annotation.Data!!, out var sourceProjection) {
                origin = sourceProjection.Source
                path = sourceProjection.Path.Concat(path).ToArray()
            } else if source!!.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return projected
            }
            let data = origin!!.SpanStart.ToString(CultureInfo.InvariantCulture) +
                ":" +
                origin!!.Span.Length.ToString(CultureInfo.InvariantCulture) +
                ":" +
                string.Join(".", path)
            this.reachingTupleProjections.TryAdd(data, (origin, path))
            return projected!!.WithAdditionalAnnotations(SyntaxAnnotation(ReachingTupleProjectionAnnotation, data))
        }

        private func TryGetReachingTupleProjection(
            expression ExpressionSyntax?,
            out source ExpressionSyntax?,
            out path IReadOnlyList[int32]?
        ) bool {
            let annotation SyntaxAnnotation? = expression!!
                .GetAnnotations(ReachingTupleProjectionAnnotation)
                .FirstOrDefault()
            if annotation == nil || !this.reachingTupleProjections.TryGetValue(annotation.Data!!, out var projection) {
                source = nil
                path = nil
                return false
            }
            source = projection.Source
            path = projection.Path
            return true
        }

        private func TryFindAssignedValuePath(
            left ExpressionSyntax?,
            local ILocalSymbol,
            path List[int32],
            out found IReadOnlyList[int32]?
        ) bool {
            var left = left
            left = Unwrap(left)
            if this.ReachingBindsTo(left, local) {
                found = List[int32](path)
                return true
            }
            for aliasTarget in this.GetRefAliasTargets(left) {
                if this.TryFindAssignedValuePath(aliasTarget, local, path, out found) {
                    return true
                }
            }
            if left is DeclarationExpressionSyntax declaration {
                return this.TryFindAssignedValuePath(declaration.Designation, local, path, out found)
            }
            if left is TupleExpressionSyntax tuple {
                for var i = tuple.Arguments.Count - 1; i >= 0; i-- {
                    path.Add(i)
                    if this.TryFindAssignedValuePath(tuple.Arguments[i].Expression, local, path, out found) {
                        return true
                    }
                    path.RemoveAt(path.Count - 1)
                }
            }
            found = nil
            return false
        }

        private func ReachingBindsTo(
            expression ExpressionSyntax?,
            local ILocalSymbol,
            visited HashSet[ISymbol]? = nil
        ) bool {
            var expression = expression
            var visited = visited
            expression = Unwrap(expression)
            if this.BindsTo(expression, local) {
                return true
            }
            visited ??= HashSet[ISymbol](SymbolEqualityComparer.Default)
            return this
                .GetRefAliasTargets(expression, visited)
                .Any((aliasTarget ExpressionSyntax) -> this.ReachingBindsTo(aliasTarget, local, visited))
        }

        private func GetRefAliasTargets(expression ExpressionSyntax?, visited HashSet[ISymbol]? = nil) IEnumerable[
            ExpressionSyntax
        ] {
            if expression!!.SyntaxTree != this.context.SemanticModel.SyntaxTree ||
                this.context.GetSymbolInfo(expression).Symbol is not ILocalSymbol alias ||
                alias.RefKind == RefKind.None ||
                (visited != nil && !visited.Add(alias)) {
                return Array.Empty[ExpressionSyntax]()
            }
            let reachingVisited HashSet[ISymbol]? = if visited == nil {
                default(HashSet[ISymbol]?)
            } else {
                HashSet[ISymbol](visited, SymbolEqualityComparer.Default)
            }
            return this
                .GetReachingLocalValues(alias, expression!!.SpanStart, reachingVisited)
                .OfType[RefExpressionSyntax]()
                .Select((target RefExpressionSyntax) -> UnwrapParenthesesAndSuppressions(target.Expression)!!)
                .ToList()
        }

        private func TryFindAssignedValuePath(
            designation VariableDesignationSyntax,
            local ILocalSymbol,
            path List[int32],
            out found IReadOnlyList[int32]?
        ) bool {
            if designation is SingleVariableDesignationSyntax single &&
                SymbolEqualityComparer.Default.Equals(this.context.SemanticModel.GetDeclaredSymbol(single), local) {
                found = List[int32](path)
                return true
            }
            if designation is ParenthesizedVariableDesignationSyntax tuple {
                for var i = tuple.Variables.Count - 1; i >= 0; i-- {
                    path.Add(i)
                    if this.TryFindAssignedValuePath(tuple.Variables[i], local, path, out found) {
                        return true
                    }
                    path.RemoveAt(path.Count - 1)
                }
            }
            found = nil
            return false
        }

        private func UnwrapTuplePreservingCasts(expression ExpressionSyntax?) ExpressionSyntax? {
            var expression = expression
            expression = Unwrap(expression)
            while this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch) is {
                IsTupleType: true
            } {
                if expression is CastExpressionSyntax cast {
                    expression = Unwrap(cast.Expression)
                    continue
                }
                if expression is PostfixUnaryExpressionSyntax suppression &&
                    suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    expression = Unwrap(suppression.Operand)
                    continue
                }
                break
            }
            return expression
        }

        /// Translates every declarator of a ref-local declaration (`ref int r =
        /// ref xs[1];`, issue #1900) into G#'s native ref-aliasing local
        /// (`let ref name T = lvalue` / `var ref name T = lvalue`,
        /// issue #491/ADR-0060 §follow-up). Unlike C#, the RHS carries no second
        /// `ref` keyword — the `ref` modifier on the binding itself is what marks
        /// the local as an alias. Reads and writes of the local afterward are
        /// ordinary identifier references; gsc routes them through the alias
        /// transparently, so — unlike a hand-rolled pointer lowering — no
        /// rewriting of later usages is needed here.
        private func TranslateRefLocalDeclaration(declaration VariableDeclarationSyntax?, isScoped bool) IEnumerable[
            GStatement
        ] {
            let results = List[GStatement]()
            for declarator in declaration!!.Variables {
                if this.context.GetDeclaredSymbol(declarator) is not ILocalSymbol localSymbol {
                    continue
                }
                let name string? = this.EmittedName(localSymbol, declarator.Identifier.ValueText)
                let initializer GExpression? = if UnwrapParenthesesAndSuppressions(
                    declarator.Initializer?.Value
                ) is RefExpressionSyntax refInit {
                    this.TranslateRefExpression(refInit)
                } else {
                    default(GExpression?)
                }
                if initializer == nil {
                    let message = "ref local '${declarator.Identifier.Text}' has no `ref` initializer expression; a ref local must be aliased at declaration (issue #1900)."
                    this.context.ReportUnsupported(declarator, message)
                    continue
                }
                let pointeeType GTypeReference? = this.PromoteIfUsedAsNullable(
                    this.typeMapper.Map(
                        TranslationContext.GetRawCSharpLocalType(localSymbol, RawRoslynTypeReason.SyntaxDispatch),
                        this.context,
                        declaration!!.Type.GetLocation()
                    ),
                    localSymbol
                )
                // The alias is written through by a plain `name = value` in the
                // original C# (e.g. `r = 20;`) exactly like a normal local, so the
                // existing reassignment heuristic decides `let ref` vs `var ref`
                // the same way it decides `let` vs `var` for any other local.
                let binding = if this.IsLocalReassigned(localSymbol) { BindingKind.Var } else { BindingKind.Let }
                results.Add(
                    LocalDeclarationStatement(
                        binding,
                        name,
                        pointeeType,
                        initializer,
                        isRefAlias: true,
                        isReadOnlyRefAlias: localSymbol.RefKind == RefKind.RefReadOnly
                    ){IsScoped = isScoped}
                )
            }
            return results
        }

        /// Translates a C# binary expression, inserting an explicit numeric
        /// conversion when C#'s implicit numeric promotion bridged two operands of
        /// different numeric types. G# has no implicit cross-type numeric promotion:
        /// an operator such as `==`/`<`/`+` is per-primitive-type,
        /// so `uint16 == int32` (and the lifted `uint16? == int32`) is
        /// `GS0129`. The faithful fix mirrors C#: when one operand is a constant
        /// literal, retype the literal to the other operand's G# type; otherwise
        /// convert each C#-promoted operand to the common (promoted) type.
        private func TranslateBinaryExpression(binary BinaryExpressionSyntax) GExpression? {
            if this
                .context
                .GetSymbolInfo(binary)
                .Symbol is IMethodSymbol{IsStatic: true, ContainingType: {TypeKind: TypeKind.Interface}} selected &&
                (selected.IsAbstract || selected.IsVirtual) &&
                selected.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                this.context.ReportUnsupported(
                    binary,
                    "static interface 'operator ${binary.OperatorToken.Text}' has no G# constraint dispatch (issue #6926).",
                    CSharpToGSharpTranslator.UnsupportedOperatorDeclarationDiagnosticId
                )
            }
            if this.TryGetInterpolatedStringHandlerCreation(binary, out var handlerOp) {
                return this.TranslateInterpolatedStringHandlerCreation(handlerOp!!)
            }
            // ADR-0169 analyzer mode: the assignment-LHS conjunction idiom
            // rewrites to a write-node parent-kind check; standalone
            // comparisons against Roslyn members with no G# counterpart lower
            // to a boolean constant. Both carry CS2GS-ANALYZER-SHAPE review
            // warnings.
            if this.InAnalyzerApiMode && this.TryLowerAssignmentLeftConjunction(binary, out var loweredConjunction) {
                return loweredConjunction
            }
            if this.InAnalyzerApiMode && this.TryLowerAnalyzerComparison(binary, out var loweredComparison) {
                return loweredComparison
            }
            if binary.IsKind(SyntaxKind.LogicalAndExpression) &&
                !this.ConditionUsesNativePatternVariables(GetConditionRoot(binary)) &&
                this.TryTranslateIfLetBooleanExpression(binary, out var ifLet) {
                return ifLet
            }
            // External CLR callers can supply a null params carrier. Retain its identity check without GS0523.
            if this.TryTranslateParamsArrayNullCheck(binary, out var paramsCheck) {
                return paramsCheck
            }
            // C# suppression is erased. Normalize null before preserving the selected comparison operator.
            let equality = binary.IsKind(SyntaxKind.EqualsExpression) || binary.IsKind(SyntaxKind.NotEqualsExpression)
            var left GExpression? = if equality && IsNullOrSuppressedNull(binary.Left) {
                LiteralExpression.Null()
            } else {
                this.TranslateExpression(binary.Left)
            }
            let op = binary.OperatorToken.Text
            var right GExpression? = if equality && IsNullOrSuppressedNull(binary.Right) {
                LiteralExpression.Null()
            } else {
                this.TranslateBinaryRightOperand(binary)
            }
            if equality &&
                !IsNullOrSuppressedNull(binary.Left) &&
                !IsNullOrSuppressedNull(binary.Right) &&
                (
                    this.context.GetRawCSharpExpressionType(binary.Left, RawRoslynTypeReason.SyntaxDispatch)
                    is INamedTypeSymbol{IsAnonymousType: true} ||
                        this.context.GetRawCSharpExpressionType(binary.Right, RawRoslynTypeReason.SyntaxDispatch)
                    is INamedTypeSymbol{IsAnonymousType: true}
                ) &&
                this.context.SemanticModel.GetOperation(binary) is IBinaryOperation{OperatorMethod: nil} &&
                !this.IsWithinExpressionTreeLambda(binary) &&
                !this.IsWithinQuotedQueryClause(binary) {
                let identity = InvocationExpression(
                    MemberAccessExpression(TypeExpression(NamedTypeReference("object")), "ReferenceEquals"),
                    []GExpression{left!!, right!!}
                )
                return if op == "==" { cast[GExpression](identity) } else { UnaryExpression("!", identity) }
            }
            if this.NullComparisonUsesUserOperator(binary) {
                // Preserve C#'s selected operator. An untyped G# nil comparison uses the built-in null test.
                left = this.PreserveUserOperatorNullOperand(binary.Left, left)
                right = this.PreserveUserOperatorNullOperand(binary.Right, right)
            }
            if this
                .context
                .SemanticModel
                .GetOperation(binary) is IBinaryOperation{OperatorMethod: {} selected} operation {
                let lhs = this.PreserveWideOperatorOperand(binary.Left, binary.Right, left, selected, 0)
                let rhs = this.PreserveWideOperatorOperand(binary.Right, binary.Left, right, selected, 1)
                if !object.ReferenceEquals(lhs, left) || !object.ReferenceEquals(rhs, right) {
                    if !operation.IsLifted {
                        // An explicit static call resolves overloads. Operator syntax picks the first source operator.
                        return if OperatorHasCallableOwner(selected) {
                            this.BuildExactWideOperatorCall(binary, selected, lhs, rhs)
                        } else {
                            cast[GExpression](BinaryExpression(lhs, op, rhs))
                        }
                    }
                    this.context.ReportUnsupported(
                        binary,
                        "a lifted operator needs exact wide constant overload selection (issue #6986)."
                    )
                }
            }
            if op == "&&" && (left is LiteralExpression && left.Kind == LiteralKind.Bool && left.Value == "true") {
                return right
            }
            if op == "||" && (left is LiteralExpression && left.Kind == LiteralKind.Bool && left.Value == "false") {
                return right
            }
            // G# handles string and char directly, but has no string + object operator.
            if this.IsBuiltInStringConcatenation(binary) {
                left = this.CoerceConcatOperand(binary.Left, left)
                right = this.CoerceConcatOperand(binary.Right, right)
                return BinaryExpression(left, op, right)
            }
            // C# null-coalescing `a ?? b`: the left is a nullable numeric, the
            // right must match the left's *underlying* (non-nullable) numeric type
            // (a `??` is not a symmetric arithmetic promotion of both sides). Only
            // apply this when both sides are numeric; mixed reference cases such as
            // `Task<T>? ?? Task` flow through unchanged.
            if op == "??" {
                return this.TranslateNullCoalescing(binary, left, right)
            }
            if !equality &&
                (IsNullOrSuppressedNull(binary.Left) || IsNullOrSuppressedNull(binary.Right)) &&
                this.context.SemanticModel.GetOperation(binary) is IBinaryOperation{OperatorMethod: nil} lifted &&
                lifted.IsLifted {
                left = this.TypeLiftedNullOperand(binary.Left, left, lifted.LeftOperand)
                right = this.TypeLiftedNullOperand(binary.Right, right, lifted.RightOperand)
            }
            if this.TranslatePromotedBinary(binary, left, right) is {} promoted {
                return promoted
            }
            // Nonconstant shifts already accept narrow counts. The literal case is handled above.
            if !IsNumericPromotionOperator(op) {
                return BinaryExpression(left, op, right)
            }
            let leftType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                binary.Left,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let rightType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                binary.Right,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if !TryGetNumericKind(leftType, out var leftUnderlying) ||
                !TryGetNumericKind(rightType, out var rightUnderlying) {
                return BinaryExpression(left, op, right)
            }
            // Operand types already share an underlying numeric type (only the
            // nullability may differ, e.g. `int32? == 2`); G# accepts those directly,
            // so leave the expression untouched.
            if leftUnderlying == rightUnderlying {
                return BinaryExpression(left, op, right)
            }
            let leftConst = this.context.SemanticModel.GetConstantValue(binary.Left).HasValue
            let rightConst = this.context.SemanticModel.GetConstantValue(binary.Right).HasValue
            // Prefer the minimal, faithful form: a constant expression is retyped to
            // the other (non-constant) operand's G# type so both operands share a
            // type (e.g. `channelCount == uint16?(2)`). This mirrors C#'s
            // constant-expression narrowing conversions (C# §10.2.11), which are
            // defined ONLY between integral types (int/long constants narrowing to
            // a smaller/differently-signed integral type) — never between a
            // floating-point/decimal type and an integral type. Issue #2352: a
            // `double`/`float`/`decimal` constant (including one folded from a
            // compile-time-constant sub-expression, e.g. `1.0 * 2.0`) must NEVER be
            // narrowed down to the other operand's integral type this way — nor may
            // a floating-point/decimal non-constant operand's declared type be used
            // to narrow an integral constant, since C# binary numeric promotion
            // always widens the integral side to match float/double/decimal,
            // regardless of which side happens to be a constant. Restricting this
            // branch to "both operands are integral" routes every
            // floating-point/decimal combination through the converted-type-driven
            // logic below instead, which always follows Roslyn's own promotion
            // direction.
            let leftIsIntegral = IsIntegralNumericKind(leftUnderlying)
            let rightIsIntegral = IsIntegralNumericKind(rightUnderlying)
            // Issue #4350: retyping the constant is faithful for a comparison
            // (the result is `bool` either way), but NOT for an arithmetic or
            // bitwise operator whose C# operation type is the constant's own
            // wider type: `2L * capacity` multiplies in `long`, so narrowing the
            // literal to `int32(2L)` would silently change it into an `int`
            // multiplication that overflows. Those operators take the
            // converted-type path below, which widens the non-constant side.
            let isComparison = IsComparisonOperator(op)
            if rightConst &&
                !leftConst &&
                leftIsIntegral &&
                rightIsIntegral &&
                (isComparison || !this.OperandWidenedToConstantType(binary.Left, rightUnderlying)) &&
                this.IntegralConstantFits(binary.Right, leftUnderlying) {
                right = this.CoerceOperandTo(right, leftType, binary.Right.GetLocation())
                return BinaryExpression(left, op, right)
            }
            if leftConst &&
                !rightConst &&
                leftIsIntegral &&
                rightIsIntegral &&
                (isComparison || !this.OperandWidenedToConstantType(binary.Right, leftUnderlying)) &&
                this.IntegralConstantFits(binary.Left, rightUnderlying) {
                left = this.CoerceOperandTo(left, rightType, binary.Left.GetLocation())
                return BinaryExpression(left, op, right)
            }
            // Neither (or both) operand is a constant expression, or one side is a
            // floating-point/decimal type: convert each operand that C# promoted
            // (its declared type differs from the common converted type) to that
            // common type. Roslyn's `ConvertedType` always reflects the correct C#
            // binary numeric promotion direction here — including widening an
            // integral non-constant operand up to a constant's floating-point type
            // (issue #2352) — independent of which side is a compile-time constant.
            let leftConverted ITypeSymbol? = this.context.GetRawCSharpConvertedType(
                binary.Left,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            let rightConverted ITypeSymbol? = this.context.GetRawCSharpConvertedType(
                binary.Right,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            if TryGetNumericKind(leftConverted, out var leftConvUnderlying) && leftConvUnderlying != leftUnderlying {
                left = this.CoerceOperandTo(left, leftConverted, binary.Left.GetLocation())
            }
            if TryGetNumericKind(rightConverted, out var rightConvUnderlying) &&
                rightConvUnderlying != rightUnderlying {
                right = this.CoerceOperandTo(right, rightConverted, binary.Right.GetLocation())
            }
            return BinaryExpression(left, op, right)
        }

        private func PreserveUserOperatorNullOperand(value ExpressionSyntax, translated GExpression?) GExpression? ->
        if IsNullOrSuppressedNull(value) {
            cast[GExpression](
                ConversionExpression(
                    MakeNullable(
                        this.typeMapper.Map(
                            this.context.GetRawCSharpConvertedType(
                                value,
                                RawRoslynTypeReason.CSharpConversionClassification
                            ),
                            this.context,
                            value.GetLocation()
                        )
                    ),
                    translated,
                    isCheckedReferenceCast: true
                )
            )
        } else {
            translated
        }

        // Issue #4350: whether C# binary numeric promotion widened the
        // non-constant operand to the constant's own type, i.e. the operation
        // itself runs in the constant's (wider) type.
        private func OperandWidenedToConstantType(nonConstant ExpressionSyntax, constantUnderlying SpecialType) bool {
            let infoType = this.context.GetRawCSharpExpressionType(nonConstant, RawRoslynTypeReason.SyntaxDispatch)
            let infoConvertedType = this.context.GetRawCSharpConvertedType(
                nonConstant,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            return TryGetNumericKind(infoType, out var own) &&
                TryGetNumericKind(infoConvertedType, out var converted) &&
                own != converted &&
                converted == constantUnderlying
        }

        private func TranslateBinaryRightOperand(binary BinaryExpressionSyntax) GExpression? {
            // A fallback pattern in a right operand may spill its scrutinee.
            // A deconstruction assignment also needs statements. Host either in
            // the operand itself so `&&`/`||`/`??` still decide whether it runs.
            if !IsShortCircuitOperator(binary) ||
                (
                    !this.RequiresLocalAssignmentSeam(binary.Right) &&
                        (this.state.PendingSpillPrologue == nil || !this.ContainsFallbackPatternSpill(binary.Right))
                ) {
                return this.TranslateExpression(binary.Right)
            }
            let previousDeclarations List[GStatement]? = this.state.ShortCircuitSpillDeclarations
            let previousScope SyntaxNode? = this.state.ShortCircuitSpillScope
            this.state.ShortCircuitSpillDeclarations ??= this.state.PendingSpillPrologue
            this.state.ShortCircuitSpillScope ??= binary.Right
            try {
                return this.TranslateWithLocalAssignmentSeam(
                    binary.Right,
                    () -> this.TranslateExpression(binary.Right)!!
                )
            } finally {
                this.state.ShortCircuitSpillDeclarations = previousDeclarations
                this.state.ShortCircuitSpillScope = previousScope
            }
        }

        private func ContainsFallbackPatternSpill(expression ExpressionSyntax) bool {
            for isPattern in expression
                .DescendantNodesAndSelf(
                    descendIntoChildren: (node SyntaxNode) -> !(
                        (node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax)
                    )
                )
                .OfType[IsPatternExpressionSyntax]() {
                if PatternIntroducesBinding(isPattern.Pattern) &&
                    !PatternReadsScrutineeAtMostOnce(isPattern.Pattern) &&
                    !this.PatternReceiverCanBeDuplicated(isPattern.Expression) &&
                    !(
                        PatternUsesNativeVariableSyntax(isPattern.Pattern) &&
                            this.ConditionUsesNativePatternVariables(GetConditionRoot(isPattern))
                    ) {
                    return true
                }
            }
            return false
        }

        private func PatternReceiverCanBeDuplicated(expression ExpressionSyntax, translated GExpression? = nil) bool {
            if expression.Parent is IsPatternExpressionSyntax decision &&
                (
                    (
                        this.RecordPatternRunsUserCode(decision.Pattern) &&
                            !this.OwnerHasMixedRecordPositionalAndPropertyPatterns(decision)
                    ) ||
                        (
                            UnwrapParenthesesAndSuppressions(expression) is IdentifierNameSyntax identifier &&
                                this.IsByReferenceVariable(this.context.GetSymbolInfo(identifier).Symbol) &&
                                decision.Pattern.DescendantNodesAndSelf().Any(this.PatternNodeRunsUserCode)
                        )
                ) {
                return false
            }
            if !this.IsSmartCastableScrutinee(expression) || !IsTrivialPatternReceiver(expression) {
                return false
            }
            // Both the spill emitter and its short-circuit scope detector use this decision.
            var candidate GExpression = translated ?? this.TranslateExpression(expression)!!
            while candidate is ParenthesizedExpression parenthesized {
                candidate = parenthesized.Inner
            }
            return IsTrivialOperand(candidate)
        }

        private func IsBuiltInStringConcatenation(node SyntaxNode?) bool -> switch node {
            case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.AddExpression):
            this
                .context
                .GetRawCSharpExpressionType(binary, RawRoslynTypeReason.SyntaxDispatch)
                ?.SpecialType == SpecialType.System_String &&
                this.context.SemanticModel.GetOperation(binary) is IBinaryOperation{OperatorMethod: nil}
            case assignment is AssignmentExpressionSyntax when assignment.IsKind(SyntaxKind.AddAssignmentExpression):
            this
                .context
                .GetRawCSharpExpressionType(assignment.Left, RawRoslynTypeReason.SyntaxDispatch)
                ?.SpecialType == SpecialType.System_String &&
                this.context.SemanticModel.GetOperation(assignment) is ICompoundAssignmentOperation{OperatorMethod: nil}
            default: false
        }

        // Use the CLR object concatenation rule when an operand can be null.
        private func CoerceConcatOperand(operandSyntax ExpressionSyntax, translated GExpression?) GExpression? {
            let operandType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                operandSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let specialType = operandType?.SpecialType ?? SpecialType.None
            if specialType == SpecialType.System_String || specialType == SpecialType.System_Char {
                return translated
            }
            if IsNullOrSuppressedNull(operandSyntax) {
                return translated
            }
            if this
                .context
                .SemanticModel
                .GetConversion(operandSyntax) is {IsUserDefined: true, MethodSymbol: {} conversion} {
                let convertedType = this.MapDelegateLikeReturnType(
                    conversion,
                    isAsync: false,
                    operandSyntax.GetLocation()
                )
                return ConversionExpression(convertedType, translated, isCheckedReferenceCast: true)
            }
            if !IsNonNullableValueType(operandType) || this.IsGSharpNullableAnalyzerExpression(operandSyntax) {
                return this.ConcatObjectOperand(translated)
            }
            let receiver GExpression? = if translated is BinaryExpression ||
                translated is IfExpression ||
                IsBareNumericLiteral(translated) {
                cast[GExpression](ParenthesizedExpression(translated))
            } else {
                translated
            }
            return InvocationExpression(MemberAccessExpression(receiver, "ToString"))
        }

        // Issue #1960 item 2: true when `assignment` is a `+=`/`-=` whose LEFT
        // side is delegate-typed (TypeKind.Delegate covers both a named delegate
        // and Action/Func-shaped BCL delegates) but is NOT a declared C# event —
        // i.e. a raw delegate multicast combine/remove, which has no G# form.
        // A real event access (`obj.Ticked += handler`) resolves to an
        // IEventSymbol and is excluded so it keeps flowing through the normal
        // compound-assignment path (G#'s event-subscription `+=`/`-=`).
        private func IsDelegateMulticastCombine(assignment AssignmentExpressionSyntax, out op string) bool {
            op = assignment.OperatorToken.Text
            if !assignment.IsKind(SyntaxKind.AddAssignmentExpression) &&
                !assignment.IsKind(SyntaxKind.SubtractAssignmentExpression) {
                return false
            }
            if this.context.GetSymbolInfo(assignment.Left).Symbol is IEventSymbol {
                return false
            }
            return this
                .context
                .GetRawCSharpExpressionType(assignment.Left, RawRoslynTypeReason.SyntaxDispatch)
                ?.TypeKind == TypeKind.Delegate
        }

        // Issue #2259 (oblivious sink): an ELEMENT-access assignment target
        // (`arr[i] = …`, a `Dictionary`/user-indexer write, …) whose RHS is a
        // null-conditional access result (`x?[i]` / `x?.Member`) or any other
        // promoted-nullable value trips a `T? -> T` GS0156 once gsc's strict
        // nullability sees the RHS's true `T?` type. A field/property/local/
        // parameter assignment TARGET is instead widened to `T?` at its own
        // declaration by the whole-program taint analysis (see
        // ObliviousNullabilityAnalyzer's SimpleAssignmentExpression edge in
        // CollectEdges), but an element-access target has no single declaration
        // to widen — promoting the whole array/collection's element type would
        // ripple to every other read of it — so the minimal, generalized fix is
        // a `!!` assertion at the RHS use site instead, exactly like every other
        // promoted-nullable-into-non-nullable sink (return/argument/tuple/event).
        // Gated to an oblivious compilation and skipped when the resolved LHS
        // indexer is itself declared or promoted nullable (nothing to forgive),
        // so a nullable-enabled compilation and an already-nullable sink are
        // byte-identical.
        private func ForgiveElementAccessAssignmentRhs(
            assignment AssignmentExpressionSyntax,
            translatedRhs GExpression?
        ) GExpression? {
            if !this.IsObliviousCompilation() ||
                translatedRhs is NonNullAssertionExpression ||
                IsNullOrSuppressedNull(assignment.Right) ||
                !this.ElementAccessAssignmentRequiresNonNullReference(assignment) ||
                !this.IsNullablePromotedValue(assignment.Right) {
                return translatedRhs
            }
            // An array element write has no symbol; the array is the target.
            let storeTarget ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol ??
                (
                    if assignment.Left is ElementAccessExpressionSyntax elementAccess {
                        this.context.GetRawCSharpExpressionType(
                            elementAccess.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) as IArrayTypeSymbol
                    } else {
                        default(IArrayTypeSymbol?)
                    }
                )
            return this.ReportStoreBridge(
                assignment.Right,
                translatedRhs,
                EnsureNonNullAssertion(translatedRhs),
                storeTarget
            )
        }

        // Issue #4211: the SINK half of the #2259 rule above, factored out so the
        // whole-RHS rule and its per-ARM sibling
        // (<see cref="IsNullableTaintedArmOfElementAccessAssignment"/>) share a
        // single definition of "this element-access write genuinely demands a
        // non-null reference": a SIMPLE assignment into an element-access target
        // whose own type is a non-annotated reference type and whose resolved
        // indexer (arrays resolve to no symbol at all) is not itself promoted to
        // `T?` by the taint fixpoint. An already-nullable sink has nothing to
        // forgive, and a compound assignment is a different shape entirely.
        private func ElementAccessAssignmentRequiresNonNullReference(
            assignment AssignmentExpressionSyntax?
        ) bool -> assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
            this.ElementAccessStoreRequiresNonNullReference(assignment!!.Left)

        // Issue #5595: the target half of the rule above. A deconstruction into an
        // element-access target (`(arr[0], i) = entry`) has no right-hand side per
        // element, so its store bridge asks this with the target alone.
        private func ElementAccessStoreRequiresNonNullReference(target ExpressionSyntax) bool {
            if !(target is ElementAccessExpressionSyntax) ||
                this.ElementStoreSlotAcceptsNil(target) ||
                // Issue #5537: the element of oblivious container storage is `T?`.
            this.StoreTargetIsObliviousContainerElement(target) {
                return false
            }
            let leftSymbol ISymbol? = this.GetProjectedAssignmentTarget(
                target,
                this.context.GetSymbolInfo(target).Symbol
            )
            let leftType ITypeSymbol? = this.GetAssignmentTargetType(target, leftSymbol)
            if !(leftType != nil && leftType.IsReferenceType == true) ||
                NullabilityImportAdapter.IsDeclaredNullable(leftType) {
                return false
            }
            // An `[AllowNull]` indexer, also one that another project of the run
            // emits (#4356), is promoted, so it takes a nullable value.
            return leftSymbol is not IPropertySymbol indexer || !this.ShouldPromoteToNullableReference(indexer)
        }

        // Issues #4500, #4525 and #5595: whether the slot that an element-access
        // store target writes accepts nil: an array element that cs2gs emits `T?`,
        // or a slot that a prebuilt oblivious library declares. No bridge asserts a
        // value stored there, in a plain assignment or in a deconstruction.
        private func ElementStoreSlotAcceptsNil(target ExpressionSyntax?) bool {
            if this.IsNullableArrayElementAccess(target) {
                return true
            }
            if target is not ElementAccessExpressionSyntax access {
                return false
            }
            return this.ElementStoreSlotIsImportedOblivious(
                access,
                this.GetProjectedAssignmentTarget(access, this.context.GetSymbolInfo(access).Symbol)
            )
        }

        // Issue #3865: gsc imports the value of an oblivious indexer, and the
        // element of an oblivious array, that a prebuilt library declares as a
        // platform type, which takes a nullable value. An array element has no
        // symbol: its contract is the position of the declaration that
        // `ArrayElementStorage` resolves, read on the original definition, so a
        // `T[]` whose `T` the consumer substitutes keeps that type argument's
        // contract, and an annotated position keeps its annotation.
        private func ElementStoreSlotIsImportedOblivious(target ElementAccessExpressionSyntax, slot ISymbol?) bool {
            if slot != nil {
                return this.IsImportedObliviousNullableTarget(slot)
            }
            let (root, depth) = this.ArrayElementStorage(target)
            if root == nil || !this.TargetContractIsFrozenInMetadata(root) {
                return false
            }
            var position ITypeSymbol? = switch root.OriginalDefinition {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                default: default(ITypeSymbol?)
            }
            for var level = 0; level < depth; level++ {
                position = (position as IArrayTypeSymbol)?.ElementType
            }
            return ObliviousNullabilityAnalyzer.IsObliviousConcreteReferencePosition(position)
        }

        /// Issue #5595: the declaration whose declared type holds the slot of an array
        /// element store, and the number of array levels from that type to the slot.
        /// The walk goes through parentheses, nested array accesses (`grid[0][1]`),
        /// slices (`grid[1..]`), `var` locals that G# infers from their initializer
        /// (`var row = grid[0]`), and loop variables that G# infers from an array
        /// (`foreach (var row in grid)`).
        /// @param target The array element store target.
        /// @returns The field, property, method, parameter, indexer or explicitly typed
        /// local, or a nil root when the storage is not a declaration (a cast, a
        /// conditional receiver, or a `foreach` or pattern variable that G# infers).
        private func ArrayElementStorage(target ElementAccessExpressionSyntax)(Root ISymbol?, Depth int32) {
            var receiver ExpressionSyntax? = target.Expression
            var depth = 1
            for var step = 0; step < 16; step++ {
                receiver = Unparenthesize(receiver)
                let symbol ISymbol? = this.context.GetSymbolInfo(receiver).Symbol
                if receiver is ElementAccessExpressionSyntax inner && symbol == nil {
                    // A `System.Range` access is a slice of the same array type.
                    if !this.IsRangeElementAccess(inner) {
                        depth++
                    }
                    receiver = inner.Expression
                    continue
                }
                if symbol is ILocalSymbol local {
                    let initializer ExpressionSyntax? = this.InferredLocalInitializer(local)
                    if initializer != nil {
                        receiver = initializer
                        continue
                    }
                    // A loop variable without a type clause is an element of its array.
                    let collection ExpressionSyntax? = this.InferredForEachArray(local)
                    if collection != nil {
                        receiver = collection
                        depth++
                        continue
                    }
                    return if this.LocalDeclarationHasTypeClause(local) {
                        (cast[ISymbol](local), depth)
                    } else {
                        (default(ISymbol?), 0)
                    }
                }
                if symbol is IFieldSymbol ||
                    symbol is IPropertySymbol ||
                    symbol is IMethodSymbol ||
                    symbol is IParameterSymbol {
                    return (symbol, depth)
                }
                return (nil, 0)
            }
            return (nil, 0)
        }

        // Whether the emitted declaration of a local states its type: a C# type clause,
        // or the `T?` clause that `InferredLocalDeclarationIsNullable` adds to a `var` local.
        private func LocalDeclarationHasTypeClause(local ILocalSymbol) bool {
            return switch local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() {
                case declarator is VariableDeclaratorSyntax: declarator.Parent is VariableDeclarationSyntax{
                    Type: {IsVar: false}
                } ||
                    this.InferredLocalDeclarationIsNullable(local)
                case single is SingleVariableDesignationSyntax: this.OutDeclarationRequiresPredeclaration(single, local)
                case forEach is ForEachStatementSyntax: this.ForEachHasTypeClause(forEach)
                default: false
            }
        }

        // The loop emitter states the loop variable's type only for a non-identity
        // element conversion (#3935); otherwise G# infers it from the sequence.
        private func ForEachHasTypeClause(forEach ForEachStatementSyntax) bool {
            let conversion = this.context.SemanticModel.GetForEachStatementInfo(forEach).ElementConversion
            return !forEach.Type.IsVar && !conversion.IsIdentity
        }

        // The array that a loop variable without a type clause iterates.
        private func InferredForEachArray(local ILocalSymbol) ExpressionSyntax? {
            return if local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is ForEachStatementSyntax forEach &&
                !this.ForEachHasTypeClause(forEach) &&
                this.context.GetRawCSharpExpressionType(
                    forEach.Expression,
                    RawRoslynTypeReason.SyntaxDispatch
                ) is IArrayTypeSymbol {
                forEach.Expression
            } else {
                nil
            }
        }

        private func IsRangeElementAccess(
            access ElementAccessExpressionSyntax
        ) bool -> ObliviousNullabilityAnalyzer.IsRangeElementAccess(access, this.context.SemanticModel)

        // The initializer of a `var` local whose emitted declaration has no type
        // clause (see `InferredLocalDeclarationIsNullable`), so G# infers the local
        // from that initializer.
        private func InferredLocalInitializer(local ILocalSymbol) ExpressionSyntax? {
            if this.InferredLocalDeclarationIsNullable(local) {
                return nil
            }
            if local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} declarator &&
                declarator.Parent is VariableDeclarationSyntax{Type: {IsVar: true}} {
                return initializer
            }
            return nil
        }

        // Issue #2427 (oblivious sink): a plain REASSIGNMENT (`path = (pathStub +
        // ext).AsUncIfLong();`, the exact Oahu.Core BookLibrary.gs:469 shape) to an
        // already-declared non-null local/parameter/field/property/indexer whose
        // RHS reads an oblivious EXTERNAL (metadata, no nullable context) member
        // trips the same `T? -> T` GS0156 that issue #2202's direct-return
        // forgiveness (`ReceiverNeedsNullForgiveness`) and issue #2425's
        // explicit-local-initializer forgiveness (`TranslateLocalDeclaration`)
        // already apply for THEIR OWN value-read shapes (`return
        // ext.Combine(...)`; `T x = ext.Combine(...);`) — gsc maps every such
        // oblivious external reference read to `T?` regardless of where the value
        // is consumed. Neither of those fixes reaches a subsequent bare assignment
        // STATEMENT: `TranslateExpressionStatement`'s assignment case translates
        // the RHS via plain `TranslateExpression` with no external-oblivious
        // forgiveness of its own. This reuses the SAME `IsImportedObliviousNullableMember`
        // detection those two fixes already use, applied at the assignment RHS use
        // site instead. Gated to a target whose OWN type is a non-annotated,
        // non-promoted reference type — i.e., one that genuinely expects
        // non-null — so a target that is itself declared/promoted nullable (which
        // already accepts a `T?` RHS unchanged) and a nullable-enabled compilation
        // (whose external annotations are real) are both left byte-identical.
        // Scoped to SIMPLE assignment: a compound assignment (`path +=
        // ext.Combine(...)`) is a distinct shape (its RHS also flows through
        // numeric-coercion logic) and is deliberately left untouched here.
        private func ForgiveObliviousExternalAssignmentRhs(
            assignment AssignmentExpressionSyntax,
            translatedRhs GExpression?
        ) GExpression? {
            if !this.IsObliviousCompilation() ||
                !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                translatedRhs is NonNullAssertionExpression ||
                !this.IsImportedObliviousNullableMember(this.context.GetSymbolInfo(assignment.Right).Symbol) ||
                this.PlatformTypedImportNeedsNoBridge(assignment.Right) {
                return translatedRhs
            }
            let leftSymbol ISymbol? = this.GetProjectedAssignmentTarget(
                assignment.Left,
                this.context.GetSymbolInfo(assignment.Left).Symbol
            )
            let leftType ITypeSymbol? = this.GetAssignmentTargetType(assignment.Left, leftSymbol)
            if !(leftType != nil && leftType.IsReferenceType == true) ||
                NullabilityImportAdapter.IsDeclaredNullable(leftType) {
                return translatedRhs
            }
            if leftSymbol != nil && this.ShouldPromoteToNullableReference(leftSymbol) {
                return translatedRhs
            }
            return this.ReportStoreBridge(
                assignment.Right,
                translatedRhs,
                EnsureNonNullAssertion(translatedRhs),
                leftSymbol
            )
        }

        // For a compound numeric assignment `x OP= y` (`+= -= *= /= %= &= |= ^=`),
        // G# requires the RHS to share the LHS's numeric type; a mismatched RHS is
        // coerced to the LHS type via the conversion-call form (e.g. `x += int64(y)`).
        // A nullable RHS is coerced through the LHS's underlying numeric type.
        private func CoerceCompoundAssignmentRhs(assignment AssignmentExpressionSyntax, rhs GExpression?) GExpression? {
            if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return rhs
            }
            // Issue #1232: compound shift (`<<=` / `>>=`). The RHS is a shift
            // count, NOT the LHS numeric type — gsc now implicitly widens a
            // narrower-order integer count to int32, so the count needs no
            // coercion. Return it unchanged (and, crucially, skip the LHS-type
            // numeric promotion below, which would wrongly coerce the count to
            // the LHS type, e.g. `uint32(count)` → GS0129).
            if assignment.IsKind(SyntaxKind.LeftShiftAssignmentExpression) ||
                assignment.IsKind(SyntaxKind.RightShiftAssignmentExpression) ||
                assignment.IsKind(SyntaxKind.UnsignedRightShiftAssignmentExpression) {
                return rhs
            }
            let leftType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                assignment.Left,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let rightType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                assignment.Right,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if leftType?.SpecialType == SpecialType.System_String && this.IsBuiltInStringConcatenation(assignment) {
                if IsNullOrSuppressedNull(assignment.Right) {
                    return LiteralExpression.String("")
                }
                if this
                    .context
                    .SemanticModel
                    .GetConversion(assignment.Right) is {IsUserDefined: true, MethodSymbol: {} conversion} {
                    let convertedType = this.MapDelegateLikeReturnType(
                        conversion,
                        isAsync: false,
                        assignment.Right.GetLocation()
                    )
                    return ConversionExpression(convertedType, rhs, isCheckedReferenceCast: true)
                }
                if rightType?.SpecialType == SpecialType.System_String ||
                    rightType?.SpecialType == SpecialType.System_Char {
                    return rhs
                }
                return this.ConcatObjectOperand(rhs)
            }
            if TryGetNumericKind(leftType, out var leftUnderlying) &&
                TryGetNumericKind(rightType, out var rightUnderlying) &&
                leftUnderlying != rightUnderlying {
                return this.CoerceOperandTo(rhs, UnwrapNullable(leftType), assignment.Right.GetLocation())
            }
            return rhs
        }

        private func ConcatObjectOperand(value GExpression?) GExpression -> InvocationExpression(
            MemberAccessExpression(TypeExpression(NamedTypeReference("string")), "Concat"),
            []GExpression{ConversionExpression(MakeNullable(NamedTypeReference("object")), value)}
        )

        // C# array-creation lengths accept any integral type (`new T[uint]`,
        // `new T[long]`, …), but the native G# allocation form `[n]T` (issue
        // #1272) takes an `int32`. Coerce a non-`int32` numeric length to int32
        // via the conversion-call form so the allocation binds. A nullable or
        // non-numeric length is left unchanged.
        private func CoerceLengthToInt32(lengthSyntax ExpressionSyntax, length GExpression?) GExpression? {
            let lengthType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                lengthSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if lengthType != nil &&
                IsNonNullableValueType(lengthType) &&
                TryGetNumericKind(lengthType, out var underlying) &&
                underlying != SpecialType.System_Int32 {
                let int32Type ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Int32)
                return this.CoerceOperandTo(length, int32Type, lengthSyntax.GetLocation())
            }
            return length
        }

        // G# array/indexer element access. Issue #1279: gsc now accepts ANY
        // C#-supported integer type as an array/slice element index (it converts
        // the wider/unsigned kinds — `uint`, `long`, `ulong`, `nint`, `nuint` —
        // to native int), so an ARRAY index needs no `int32(...)` coercion and is
        // emitted idiomatically. A user/CLR indexer (`List<T>`, `Span<T>`,
        // `IReadOnlyList<T>`, ...) whose single parameter is `int32` still binds
        // its argument to `int32` via normal conversion rules in gsc, so a wide
        // index against such an indexer is still wrapped in `int32(<index>)`.
        // Dictionary/other indexers keyed by a non-`int32` type, `System.Index`/
        // `System.Range` indices, and indices already `int`/narrower are left
        // untouched.
        private func CoerceIndexToInt32(elementAccess ElementAccessExpressionSyntax, index GExpression?) GExpression? {
            if elementAccess.ArgumentList.Arguments.Count != 1 {
                return index
            }
            // Issue #1279: arrays accept any integer index in gsc — no coercion.
            if this.context.GetRawCSharpExpressionType(
                elementAccess.Expression,
                RawRoslynTypeReason.SyntaxDispatch
            ) is IArrayTypeSymbol {
                return index
            }
            if !this.IndexerTargetTypeIsInt32(elementAccess) {
                return index
            }
            let indexSyntax = elementAccess.ArgumentList.Arguments[0].Expression
            let indexType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                indexSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if indexType != nil && IsNonNullableValueType(indexType) && IsIntegerNotWideningToInt32(indexType) {
                let int32Type ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Int32)
                return this.CoerceOperandTo(index, int32Type, indexSyntax.GetLocation())
            }
            return index
        }

        // CLR rectangular-array Get/Set pseudo-methods take int32 indices.
        // Preserve C#'s unchecked integral narrowing for wide index kinds
        // (`long`/`ulong`/`nint`/`nuint`) with an explicit G# int32 conversion.
        private func CoerceMultiDimIndexToInt32(indexSyntax ExpressionSyntax, index GExpression?) GExpression? {
            let indexType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                indexSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if indexType != nil && IsNonNullableValueType(indexType) && IsIntegerNotWideningToInt32(indexType) {
                let int32Type ITypeSymbol = this.context.Compilation.GetSpecialType(SpecialType.System_Int32)
                return this.CoerceOperandTo(index, int32Type, indexSyntax.GetLocation())
            }
            return index
        }

        private func TranslateOutVarDesignation(single SingleVariableDesignationSyntax) GExpression {
            let name = this.EmittedName(single, single.Identifier)!!
            if this.state.PredeclaredOutDesignations.Contains(single) {
                return OutArgumentExpression("out", name)
            }
            if this.context.GetDeclaredSymbol(single) is ILocalSymbol local &&
                this.OutDeclarationRequiresNullablePredeclaration(single, local) {
                let ctorInit = single.Ancestors().OfType[ConstructorInitializerSyntax]().FirstOrDefault()
                let escapesCtorInit = ctorInit?.Parent is ConstructorDeclarationSyntax ctor &&
                    (
                        this.ScopeReferencesLocal(ctor.Body, local) ||
                            this.ScopeReferencesLocal(ctor.ExpressionBody, local)
                    )
                if (
                    this.state.FunctionArgumentOutDeclarations ?? this.state.PendingSpillPrologue
                ) is not{} declarations ||
                    escapesCtorInit {
                    this.context.ReportUnsupported(
                        single,
                        "a constructor-initializer 'out' variable requiring nullable pre-declaration has no enclosing declaration seam in G# (issue #4598)."
                    )
                    return OutArgumentExpression("out var", name)
                }
                if !(
                    single.Parent is DeclarationExpressionSyntax{
                        Parent: ArgumentSyntax{
                            Parent: ArgumentListSyntax{Parent: InvocationExpressionSyntax invocation}
                        }
                    } &&
                        this.RequiresFunctionArgumentSpillSeam(invocation)
                ) {
                    let type = this.PromoteIfUsedAsNullable(
                        this.typeMapper.MapExplicitType(
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch),
                            this.context,
                            single.GetLocation()
                        ),
                        local
                    )
                    this.InvalidateLocalPromotedValue(local)
                    if type != nil {
                        this.state.EmittedLocalTypeClauses.Add(local)
                    }
                    this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(local, type != nil && type.IsNullable)
                    this.RecordEmittedLocalNullability(local, type, nil, nil)
                    if !declarations.Any(
                        (statement GStatement) -> statement is LocalDeclarationStatement existing &&
                            existing.Name == name
                    ) {
                        declarations.Add(LocalDeclarationStatement(BindingKind.Var, name, type))
                    }
                }
                return OutArgumentExpression("out", name)
            }
            if single.Parent is DeclarationExpressionSyntax{
                Type: NullableTypeSyntax,
                Parent: ArgumentSyntax argument
            } &&
                this.context.GetDeclaredSymbol(single) is ILocalSymbol declaredLocal &&
                TranslationContext.GetRawCSharpLocalType(declaredLocal, RawRoslynTypeReason.SyntaxDispatch)
            is {IsReferenceType: true} && this.ExplicitOutParameter(argument) is {} parameter {
                let (requiresNullableStorage, hasValueWrite) = this.ClassifyOutLocalWrites(single, declaredLocal)
                let parameterType = TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                let originalType = TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                if this.IsSourceSymbol(parameter) &&
                    (
                        originalType is not ITypeParameterSymbol typeParameter ||
                            CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(typeParameter)
                    ) &&
                    (
                        NullabilityImportAdapter.IsDeclaredNullable(originalType) ||
                            this.ShouldPromoteToNullableReference(parameter.OriginalDefinition)
                    ) {
                    return OutArgumentExpression("out var", name)
                }
                if !requiresNullableStorage {
                    if !hasValueWrite && NullabilityImportAdapter.IsDeclaredNonNull(parameterType) {
                        this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(declaredLocal, false)
                    }
                    return OutArgumentExpression("out var", name)
                }
                let type = this.typeMapper.MapExplicitType(
                    TranslationContext.GetRawCSharpLocalType(declaredLocal, RawRoslynTypeReason.SyntaxDispatch),
                    this.context,
                    single.GetLocation()
                )
                this.state.EmittedLocalTypeClauses.Add(declaredLocal)
                this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(declaredLocal, type?.IsNullable == true)
                this.RecordEmittedLocalNullability(declaredLocal, type, nil, nil)
                return OutArgumentExpression("out var", name){DeclaredType = type}
            }
            return OutArgumentExpression("out var", name)
        }

        private func ExplicitOutLocalStorageAcceptsNil(expression ExpressionSyntax?, inferredOnly bool = false) bool? {
            if Unparenthesize(expression) is IdentifierNameSyntax identifier &&
                this.context.GetSymbolInfo(identifier).Symbol is ILocalSymbol local &&
                local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is SingleVariableDesignationSyntax{
                        Parent: DeclarationExpressionSyntax{Type: NullableTypeSyntax, Parent: ArgumentSyntax argument}
                    } single {
                if this.state.OutLocalStorageInProgress.Contains(local) {
                    return false
                }
                if this.effectiveTypes.TryGetEmittedLocalStorageAcceptsNil(local, out var acceptsNil) {
                    if inferredOnly && acceptsNil {
                        return nil
                    }
                    return acceptsNil || this.InferredOutReadMayBeNil(identifier, argument, local, single)
                }
                if this.context.IsFlowNonNull(identifier) &&
                    this.ExplicitOutParameter(argument) is {} parameter &&
                    !this.ShouldPromoteToNullableReference(parameter) &&
                    !this.OutDeclarationRequiresNullablePredeclaration(single, local) {
                    let (requiresNullableStorage, hasValueWrite) = this.ClassifyOutLocalWrites(single, local)
                    if requiresNullableStorage {
                        return if inferredOnly { default(bool?) } else { true }
                    }
                    if !hasValueWrite &&
                        NullabilityImportAdapter.IsDeclaredNonNull(
                            TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.SyntaxDispatch)
                        ) {
                        return this.InferredOutReadMayBeNil(identifier, argument, local, single)
                    }
                }
            }
            return nil
        }

        private func InferredOutReadMayBeNil(
            read IdentifierNameSyntax,
            argument ArgumentSyntax,
            local ILocalSymbol,
            declaration SingleVariableDesignationSyntax
        ) bool {
            let attributeType = this
                .context
                .Compilation
                .GetTypeByMetadataName("System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute")
            let parameter = this.ExplicitOutParameter(argument)
            if attributeType == nil || parameter == nil {
                return false
            }
            for attribute in parameter.GetAttributes() {
                if !SymbolEqualityComparer.Default.Equals(attribute.AttributeClass, attributeType) ||
                    attribute.ConstructorArguments.Length != 1 ||
                    attribute.ConstructorArguments[0].Value is not bool maybeNullWhen {
                    continue
                }
                let scope_ = this.GetNullabilityScope(local) ?? this.GetPredeclaredOutBodyScope(declaration)
                // A capture has the declared type, not the call's flow-dependent type.
                if !this.IsEmittedScopeCandidate(read, scope_, excludeNested: true) {
                    return false
                }
                let gotoIndex = this.GetScopeGotoIndex(scope_)
                if argument.Parent?.Parent is not InvocationExpressionSyntax invocation ||
                    gotoIndex.HasLabels ||
                    gotoIndex.Jumps.Count > 0 {
                    return true
                }
                if this.InferredOutJoinProvesNonNull(invocation, !maybeNullWhen, local, read, scope_) {
                    return false
                }
                // A fixed declared type does not establish the postcondition of the call.
                // Reuse the same guard regions and invalidation as ordinary smart casts.
                return !this
                    .ComputeBooleanFlowRegions(invocation, !maybeNullWhen)
                    .Any((region SyntaxNode) -> region.Span.Contains(read.Span)) ||
                    this.ClosureAssignedLocalLosesNarrowing(local, invocation, read, scope_) ||
                    this.SymbolIsWrittenBetween(local, invocation, read, scope_) ||
                    this.HasLoopCarriedWrite(read, local, scope_, invocation)
            }
            return false
        }

        private func InferredOutJoinProvesNonNull(
            invocation InvocationExpressionSyntax,
            nonNullWhen bool,
            local ILocalSymbol,
            read IdentifierNameSyntax,
            $scope SyntaxNode
        ) bool {
            var condition = WalkUpParentheses(invocation)
            var nonNullOnTrue = nonNullWhen
            while condition.Parent is PrefixUnaryExpressionSyntax negation &&
                negation.IsKind(SyntaxKind.LogicalNotExpression) {
                condition = WalkUpParentheses(negation)
                nonNullOnTrue = !nonNullOnTrue
            }
            if condition.Parent is not IfStatementSyntax conditional ||
                conditional.Condition != condition ||
                conditional.Span.End > read.SpanStart {
                return false
            }
            let following = List[SyntaxNode]()
            AddFollowingStatements(conditional, following)
            if !following.Any((region SyntaxNode) -> region.Span.Contains(read.Span)) {
                return false
            }
            // Seed only the arm where the out call guarantees a non-null result.
            let proof = this.GetGSharpAssignmentNarrowingProof(
                conditional,
                local,
                read,
                $scope,
                nil,
                requireRuntimeNonNullProof: false,
                outConditionNonNullOnTrue: nonNullOnTrue
            )
            return proof != nil && this.AssignmentNarrowingSurvivesToRead(local, proof, read, read, $scope)
        }

        private func ExplicitOutParameter(argument ArgumentSyntax) IParameterSymbol? ->
        (this.context.SemanticModel.GetOperation(argument) as IArgumentOperation)?.Parameter ??
            this.GetArgumentParameter(argument)

        private func ClassifyOutLocalWrites(single SingleVariableDesignationSyntax, local ILocalSymbol)(
            Nullable bool,
            ValueWrite bool
        ) {
            if this.state.OutLocalStorageWrites.TryGetValue(local, out var cached) {
                return cached
            }
            if !this.state.OutLocalStorageInProgress.Add(local) {
                return (false, false)
            }
            try {
                let result = this.ComputeOutLocalWrites(single, local)
                this.state.OutLocalStorageWrites[local] = result
                return result
            } finally {
                this.state.OutLocalStorageInProgress.Remove(local)
            }
        }

        private func ComputeOutLocalWrites(single SingleVariableDesignationSyntax, local ILocalSymbol)(
            Nullable bool,
            ValueWrite bool
        ) {
            let scope_ = this.GetNullabilityScope(local) ?? this.GetPredeclaredOutBodyScope(single)
            var hasValueWrite = false
            for node in this.ScopeSymbolWriteCandidates(scope_, local) {
                if node is not AssignmentExpressionSyntax assignment || assignment.SpanStart <= single.SpanStart {
                    continue
                }
                if this.BindsTo(assignment.Left, local) {
                    if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                        assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                        if this.ExplicitOutWriteMayBeNull(assignment.Right) {
                            return (true, hasValueWrite)
                        }
                        hasValueWrite = hasValueWrite ||
                            SkipValuePreservingParents(assignment)?.Parent is not ExpressionStatementSyntax
                    }
                } else if assignment.Left is TupleExpressionSyntax &&
                    this
                        .context
                        .SemanticModel
                        .GetOperation(assignment) is IDeconstructionAssignmentOperation deconstruction {
                    var storesNull = false
                    this.ForEachDeconstructionPair(
                        deconstruction.Target,
                        deconstruction.Value,
                        (target IOperation, value IOperation?, type ITypeSymbol?) -> {
                            if this.DeconstructionElementMatchesSymbol(target, local, ownReceiverOnly: false) {
                                storesNull = storesNull ||
                                    (
                                        value?.Syntax is ExpressionSyntax expression &&
                                            this.ExplicitOutWriteMayBeNull(expression)
                                    ) ||
                                    NullabilityImportAdapter.IsDeclaredNullable(type)
                            }
                        }
                    )
                    if storesNull {
                        return (true, hasValueWrite)
                    }
                }
            }
            return (false, hasValueWrite)
        }

        private func ExplicitOutWriteMayBeNull(value ExpressionSyntax) bool ->
        IsNullOrSuppressedNull(value) || this.NullableReferenceValueMayBeNull(value, respectDeclaredCallResults: true)

        private func ScopeReferencesLocal(scope_ SyntaxNode?, local ILocalSymbol) bool {
            if scope_ == nil {
                return false
            }
            for identifier in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if identifier.Identifier.ValueText == local.Name &&
                    SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(identifier).Symbol, local) {
                    return true
                }
            }
            return false
        }

        private func OutDeclarationRequiresPredeclaration(
            single SingleVariableDesignationSyntax,
            local ILocalSymbol
        ) bool {
            if this.state.PredeclaredOutDesignations.Contains(single) {
                return true
            }
            if single.Parent is DeclarationExpressionSyntax{Parent: ArgumentSyntax argument} &&
                argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) {
                if argument.Parent is BaseArgumentListSyntax{Parent: {} parent} &&
                    (
                        (
                            parent is InvocationExpressionSyntax invocation &&
                                this.RequiresFunctionArgumentSpillSeam(invocation)
                        ) ||
                            this.CallRequiresHandlerBlockForSyntax(parent)
                    ) {
                    return true
                }
                return this.OutDeclarationRequiresNullablePredeclaration(single, local)
            }
            return false
        }

        // Issue #4598: G# types `out var x` from the callee's `out` parameter.
        // When the local is promoted to `T?` and that parameter does not
        // already supply `T?` in this compilation, pre-declare `var x T?` and
        // pass `out x` so a nullable write to `x` binds without a throwing `!!`.
        private func OutDeclarationRequiresNullablePredeclaration(
            single SingleVariableDesignationSyntax,
            local ILocalSymbol
        ) bool {
            if single.Parent is DeclarationExpressionSyntax{Parent: ArgumentSyntax argument} &&
                argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) &&
                this.ShouldPromoteToNullableReference(local) {
                return !(
                    this.context.SemanticModel.GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} &&
                        parameter
                            .OriginalDefinition
                            .DeclaringSyntaxReferences
                            .Any(
                                (reference SyntaxReference) -> this
                                    .context
                                    .Compilation
                                    .ContainsSyntaxTree(reference.SyntaxTree)
                            ) &&
                        this.ShouldPromoteToNullableReference(parameter.OriginalDefinition)
                )
            }
            return false
        }

        private func GetPredeclaredOutBodyScope(node SyntaxNode) SyntaxNode -> node
            .Ancestors()
            .FirstOrDefault(
                (ancestor SyntaxNode) -> ancestor is BaseMethodDeclarationSyntax ||
                    ancestor is AccessorDeclarationSyntax ||
                    ancestor is BasePropertyDeclarationSyntax ||
                    ancestor is LocalFunctionStatementSyntax ||
                    ancestor is AnonymousFunctionExpressionSyntax
            ) ??
            this.state.CurrentBodyScope ??
            node.SyntaxTree.GetRoot()

        private func GetPredeclaredOutLocalName(
            single SingleVariableDesignationSyntax,
            local ILocalSymbol,
            context GSharp.Core.CodeAnalysis.Syntax.IdentifierNameContext
        ) string {
            if this.predeclaredOutLocalNames.TryGetValue(local, out var existing) {
                return existing
            }
            let body SyntaxNode = this.GetPredeclaredOutBodyScope(single)
            if !this.claimedPredeclaredOutNamesByBody.TryGetValue(body, out var claimed) {
                claimed = HashSet[string](StringComparer.Ordinal)
                this.claimedPredeclaredOutNamesByBody.Add(body, claimed)
            }
            let stem = this.nameAllocator.GetName(local, context)!!
            if !this.predeclaredOutLocalInProgress.Add(local) {
                return stem
            }
            try {
                let occupied = this.CollectOccupiedSynthesizedLocalNames(body)
                var candidate = stem
                for var suffix = 2;
                    claimed.Contains(candidate) ||
                        this.BodyHasConflictingLocalName(body, local, candidate, isOriginalStem: candidate == stem) ||
                        (candidate != stem && !this.TryClaimSynthesizedLocalName(candidate, single));
                    suffix++ {
                    candidate = "${stem}_$suffix"
                }
                if candidate == stem {
                    this.ReserveSynthesizedLocalName(candidate, single)
                }
                claimed.Add(candidate)
                occupied.Add(candidate)
                this.predeclaredOutLocalNames.Add(local, candidate)
                return candidate
            } finally {
                this.predeclaredOutLocalInProgress.Remove(local)
            }
        }

        private func BodyHasConflictingLocalName(
            body SyntaxNode,
            local ILocalSymbol,
            candidate string,
            isOriginalStem bool
        ) bool {
            using let modelScope = this.context.UseSemanticModelForSymbol(body.SyntaxTree, local)
            if modelScope == nil {
                return true
            }
            for token in body.DescendantTokens() {
                if !token.IsKind(SyntaxKind.IdentifierToken) {
                    continue
                }
                if !isOriginalStem &&
                    (token.ValueText == candidate || this.nameAllocator.GetName(token.ValueText) == candidate) {
                    return true
                }
                if token.Parent == nil {
                    continue
                }
                let symbol ISymbol? = this.context.GetDeclaredSymbol(token.Parent) ??
                    this.context.GetSymbolInfo(token.Parent).Symbol
                if symbol == nil || SymbolEqualityComparer.Default.Equals(symbol, local) {
                    continue
                }
                let isLocalScopeSymbol = symbol is ILocalSymbol ||
                    symbol is IParameterSymbol ||
                    symbol is IRangeVariableSymbol ||
                    symbol is ILabelSymbol ||
                    (symbol is IMethodSymbol method && method.MethodKind == MethodKind.LocalFunction)
                let isUnqualifiedMemberReference = !isLocalScopeSymbol &&
                    token.Parent is SimpleNameSyntax simple &&
                    (simple.Parent is not MemberAccessExpressionSyntax access || access.Name != simple) &&
                    !(simple.Parent is MemberBindingExpressionSyntax)
                if !isLocalScopeSymbol && !isUnqualifiedMemberReference {
                    continue
                }
                if symbol is ILocalSymbol otherLocal &&
                    otherLocal
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax() is SingleVariableDesignationSyntax otherSingle &&
                    this.OutDeclarationRequiresPredeclaration(otherSingle, otherLocal) {
                    if !object.ReferenceEquals(this.GetPredeclaredOutBodyScope(otherSingle), body) &&
                        !body.Span.Contains(otherSingle.Span) &&
                        this.GetPredeclaredOutLocalName(
                            otherSingle,
                            otherLocal,
                            GSharp.Core.CodeAnalysis.Syntax.IdentifierNameContext.General
                        ) == candidate {
                        return true
                    }
                    continue
                }
                if this.nameAllocator.GetName(symbol) == candidate {
                    return true
                }
            }
            return false
        }

        // Reports whether the element-access target indexes by `int32`: a C# array,
        // or a type whose bound indexer takes a single `int32` parameter (such as
        // `List<T>`, `Span<T>`, `IReadOnlyList<T>`). A `Dictionary<TKey, T>` or any
        // other indexer keyed by a non-`int32` type returns false.
        private func IndexerTargetTypeIsInt32(elementAccess ElementAccessExpressionSyntax) bool {
            let receiverType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                elementAccess.Expression,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if receiverType is IArrayTypeSymbol {
                return true
            }
            if this
                .context
                .GetSymbolInfo(elementAccess)
                .Symbol is IPropertySymbol{IsIndexer: true, Parameters: {Length: 1}} indexer {
                return TranslationContext
                    .GetRawCSharpParameterType(indexer.Parameters[0], RawRoslynTypeReason.SyntaxDispatch)
                    .SpecialType == SpecialType.System_Int32
            }
            return false
        }

        // C# `a ?? b` where `a` is a nullable numeric and the operands' numeric
        // kinds differ: the coercion target is the *result* type of the whole
        // `??` expression — C#'s best-common-type computation (§12.15), exactly
        // as `GetTypeInfo(binary).Type` already reports it — not unconditionally
        // the left operand's type (issue #1725). When the right operand is
        // *wider* than the left (e.g. `long r = nullableInt ?? longDefault;`),
        // C# types the whole expression as the right operand's (wider) type and
        // converts the LEFT's non-null value instead; the old code coerced the
        // right operand DOWN to the left's narrower type, silently truncating
        // it (or truncating a `double` fallback to the left's integral type).
        //
        // gsc's own `??` binder (issue #1239) already performs this same
        // C#-faithful best-common-type widening and auto-converts the left
        // operand's non-null value whenever the left is the narrower side —
        // verified directly against gsc for int32?/int64, int32?/double,
        // int64?/int32 (left wider), float?/double, uint32?/int64, and
        // int32?/decimal (see Issue1725NullCoalescingNumericWideningEmitTests
        // for the runtime locks of each combo). The one gap gsc does not
        // fill on its own is a *constant* right operand whose natural
        // numeric kind differs
        // from the result (e.g. `x ?? 0` for `uint32? x`: the literal `0`'s
        // natural type `int32` differs from the `uint32` result C# computed
        // via its constant-literal conversion rule, which gsc's type-only
        // conversion lattice does not special-case) — only in that direction
        // is an explicit coercion required, and it always targets the
        // *result* type, never the left type. Coercing the right operand when
        // it already matches the result type is a no-op (skipped below), so
        // this also covers left-wider-than-right (right coerced up, as
        // before) and equal-kind operands (no coercion, unchanged).
        // Reference arrays need the same explicit covariance spelling as
        // argument/return conversions because G# slices remain invariant.
        private func TranslateNullCoalescing(
            binary BinaryExpressionSyntax,
            left GExpression?,
            right GExpression?
        ) GExpression {
            var left = left
            var right = right
            let leftType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                binary.Left,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let rightType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                binary.Right,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let resultType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                binary,
                RawRoslynTypeReason.SyntaxDispatch
            )
            // The left conversion occurs BEFORE the nil probe, so its target
            // must still admit nil even when the coalesce result is non-null.
            left = this.CoerceCovariantArrayConversion(
                binary.Left,
                left,
                if resultType is {} __nonNullType {
                    NullabilityImportAdapter.WithDeclaredNullable(__nonNullType)
                } else {
                    default(ITypeSymbol?)
                }
            )
            right = this.CoerceCovariantArrayConversion(binary.Right, right, resultType)
            if TryGetNumericKind(leftType, out var leftUnderlying) &&
                TryGetNumericKind(rightType, out var rightUnderlying) &&
                leftUnderlying != rightUnderlying {
                // `.Type` (not `.ConvertedType`) is the `??` expression's own
                // best-common-type per C# §12.15 — the value we need here.
                // `.ConvertedType` instead reflects an ENCLOSING conversion
                // (e.g. an assignment's target type), which would let an
                // outer context over-coerce this operand to the wrong type
                // (S1). `.Type` is only null for an unresolved/erroneous
                // expression; both operands already passed `TryGetNumericKind`
                // above, meaning the semantic model fully resolved this `??`,
                // so `.Type` is guaranteed non-null here.
                if TryGetNumericKind(resultType, out var resultUnderlying) && rightUnderlying != resultUnderlying {
                    right = this.CoerceOperandTo(right, UnwrapNullable(resultType), binary.Right.GetLocation())
                }
            }
            return BinaryExpression(left, "??", right)
        }

        // C# ternary `cond ? a : b` lowers to the G# value-position `if` expression.
        // Issue #1232: gsc now matches C#'s numeric ergonomics for conditional arms
        // — it adapts an in-range constant integer literal arm and implicitly widens
        // a narrower typed arm to the other arm's type. So a coercion is only needed
        // for the residual case G# still cannot unify on its own: when C#'s common
        // result type is STRICTLY WIDER than BOTH arm types (e.g. `cond ? u16 : i16`
        // whose C# common type is `int`, which equals neither arm). There we coerce
        // both diverging arms to the result type via the conversion-call form. The
        // idiomatic `cond ? 1u : 0` now translates to `if cond { 1u } else { 0 }`
        // (no cast on the `0`), letting gsc adapt the literal.
        private func TranslateConditionalExpression(conditional ConditionalExpressionSyntax) GExpression? {
            // ADR-0151: `receiver is { } name [&& predicate] ? a : b` has a
            // canonical G# form — the value-position `if let` — which needs
            // neither a single-evaluation spill temp nor a `!!` at each binder
            // reference. Attempt it before the general lowering; the helper is
            // conservative and leaves everything untranslated when it bails.
            if !this.ConditionUsesNativePatternVariables(conditional.Condition) &&
                this.TryTranslateIfLetConditional(conditional, out var ifLet) {
                return ifLet
            }
            let condition GExpression? = this.TranslateExpression(conditional.Condition)
            var (whenTrue, thenStatements) = this.TranslateConditionalValueBranch(conditional.WhenTrue)
            var (whenFalse, elseStatements) = this.TranslateConditionalValueBranch(conditional.WhenFalse)
            whenTrue, whenFalse = this.CoerceConditionalArms(conditional, whenTrue, whenFalse)
            return IfExpression(condition, whenTrue, whenFalse, thenStatements, elseStatements)
        }

        // G# conditional/switch arms can use block expressions: run arm-local
        // spills/writes there so only the selected C# arm executes them.
        private func TranslateConditionalValueBranch(branch ExpressionSyntax, translateValue(() -> GExpression)? = nil)(
            Value GExpression?,
            Statements List[GStatement]
        ) {
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            let statements = List[GStatement]()
            this.state.PendingSpillPrologue = statements
            try {
                let replacements = List[ExpressionSyntax]()
                let embedded = this.HoistAssignmentsInOrder(branch, includeSelf: true, statements, replacements)
                try {
                    let value GExpression? = if translateValue != nil {
                        translateValue()
                    } else {
                        this.TranslateValueWithNullForgiveness(branch)
                    }
                    return (value, statements)
                } finally {
                    this.ReleaseHoistedAssignments(embedded, replacements)
                }
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
            }
        }

        // Shared by the general `IfExpression` lowering above and the ADR-0151
        // `if let` rewrite: aligns the two translated arms with C#'s computed
        // conditional result type (numeric widening that gsc will not infer on
        // its own, and a bare `null` arm re-spelled as `default(T?)`).
        private func CoerceConditionalArms(
            conditional ConditionalExpressionSyntax,
            whenTrue GExpression?,
            whenFalse GExpression?
        )(WhenTrue GExpression?, WhenFalse GExpression?) {
            var whenTrue = whenTrue
            var whenFalse = whenFalse
            let conditionalTypeInfoType = this.context.GetRawCSharpExpressionType(
                conditional,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let conditionalTypeInfoConvertedType = this.context.GetRawCSharpConvertedType(
                conditional,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            let resultType ITypeSymbol? = conditionalTypeInfoType ?? conditionalTypeInfoConvertedType
            let trueType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                conditional.WhenTrue,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let falseType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                conditional.WhenFalse,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let bothNumeric = TryGetNumericKind(trueType, out var trueNumeric) &&
                TryGetNumericKind(falseType, out var falseNumeric)
            if bothNumeric &&
                trueNumeric != falseNumeric &&
                (IsNarrowInteger(trueNumeric) || IsNarrowInteger(falseNumeric)) {
                if conditionalTypeInfoType == nil && resultType?.IsReferenceType == true {
                    // Box each arm before G# can unify their numeric types.
                    let mapped = this.typeMapper.Map(resultType, this.context, conditional.GetLocation())
                    return (ConversionExpression(mapped, whenTrue), ConversionExpression(mapped, whenFalse))
                }
                if TryGetNumericKind(resultType, out _) && !IsNonNullableValueType(resultType) {
                    return (
                        this.CoerceOperandTo(whenTrue, resultType, conditional.WhenTrue.GetLocation()),
                        this.CoerceOperandTo(whenFalse, resultType, conditional.WhenFalse.GetLocation())
                    )
                }
            }
            // When C# computed a single numeric conditional type but an arm has a
            // different numeric type (e.g. `cond ? 1u : 0`, whose `0` is `int32`
            // while the result is `uint32`), coerce each mismatched arm to the
            // result type: G# requires both arms to share a type (GS0263) and does
            // no implicit promotion. Each arm is coerced independently so a ternary
            // with only one mismatched arm is still aligned.
            if resultType != nil &&
                IsNonNullableValueType(resultType) &&
                TryGetNumericKind(resultType, out var resultUnderlying) {
                if TryGetNumericKind(trueType, out var trueUnderlying) && trueUnderlying != resultUnderlying {
                    whenTrue = this.CoerceOperandTo(whenTrue, resultType, conditional.WhenTrue.GetLocation())
                }
                if TryGetNumericKind(falseType, out var falseUnderlying) && falseUnderlying != resultUnderlying {
                    whenFalse = this.CoerceOperandTo(whenFalse, resultType, conditional.WhenFalse.GetLocation())
                }
            }
            // Issue #3553: C# also target-types REFERENCE arms to the
            // conditional's common type (`cond ? new NonNullAssertionExpression(…)
            // : new IdentifierExpression(…)` converts both to the shared base),
            // while gsc requires a common result type outright (GS0263). When an
            // arm's own reference type differs from the common reference type by
            // more than a nullable annotation, spell the upcast (`arm as T`).
            // Mirrors CoerceSwitchArmValue's reference rule for switch
            // arms; each arm is coerced independently.
            let typing = this.MultiArmResultTyping(conditional, resultType)
            let projectedResultType = typing.Projected
            if resultType?.IsReferenceType == true && resultType.TypeKind != TypeKind.Error {
                let effectiveResultType = projectedResultType ?? resultType
                let preserveProjectedNestedArrays = projectedResultType != nil
                let armContract = typing.ArmContract
                if trueType?.IsReferenceType == true &&
                    trueType.TypeKind != TypeKind.Error &&
                    !SymbolEqualityComparer.Default.Equals(trueType, resultType) {
                    whenTrue = this.CoerceReferenceValueTo(
                        conditional.WhenTrue,
                        whenTrue,
                        effectiveResultType,
                        preserveProjectedNestedArrays,
                        armContract
                    )
                }
                if falseType?.IsReferenceType == true &&
                    falseType.TypeKind != TypeKind.Error &&
                    !SymbolEqualityComparer.Default.Equals(falseType, resultType) {
                    whenFalse = this.CoerceReferenceValueTo(
                        conditional.WhenFalse,
                        whenFalse,
                        effectiveResultType,
                        preserveProjectedNestedArrays,
                        armContract
                    )
                }
            }
            // A `null` arm (`cond ? value : null`) carries no type of its own, so
            // G# infers the conditional's type purely from the non-null arm — the
            // bare `nil` then fails to unify (GS0155 "cannot convert nil to T", and
            // the surrounding call cascades GS0159). C#'s common type already
            // records the nullable union (e.g. `IEnumerator<T>?`); re-emit the null
            // arm as `default(T?)` carrying that mapped nullable type so gsc unifies
            // the branches into the nullable type instead of guessing the non-null
            // one. Restricted to reference-type results (a `Nullable<V>` value
            // result is handled by C#'s own lifting / numeric paths above).
            whenTrue = this.SharedNullArm(conditional.WhenTrue, whenTrue, typing, resultType) ?? whenTrue
            whenFalse = this.SharedNullArm(conditional.WhenFalse, whenFalse, typing, resultType) ?? whenFalse
            // Issue #6447: align a null arm (`default([]?T)`) with a sibling 1D
            // reference-array arm whose emitted element type is nullable (`[]T?`),
            // so G# unifies both conditional arms to `[]?T?` instead of failing
            // overload resolution (GS0159) inside an enclosing `Unsafe.As` bridge.
            let unwrappedTrueNull = UnwrapTranslatedValue(whenTrue)
            let unwrappedFalseNull = UnwrapTranslatedValue(whenFalse)
            if unwrappedTrueNull is DefaultValueExpression{
                Type: ArrayTypeReference{Rank: 1, ElementType: {IsNullable: false}} trueDefaultArr
            } {
                if unwrappedFalseNull is ArrayLiteralExpression{ElementType: {IsNullable: true} falseNullElem} {
                    whenTrue = DefaultValueExpression(
                        ArrayTypeReference(falseNullElem, 1){IsNullable = trueDefaultArr.IsNullable}
                    )
                } else if falseType is IArrayTypeSymbol{Rank: 1} falseArr &&
                    falseArr.ElementType.IsReferenceType &&
                    (
                        this.ArrayExpressionHasNullableElement(
                            Unparenthesize(conditional.WhenFalse) ?? conditional.WhenFalse
                        ) ||
                            this
                                .ObliviousPositionsOf(
                                    conditional.WhenFalse,
                                    this.context.SemanticModel,
                                    this.ObliviousContainerFlowState()
                                )
                                ?.Nullable
                                .Contains("0") == true
                    ) {
                    whenTrue = DefaultValueExpression(
                        ArrayTypeReference(MakeNullable(trueDefaultArr.ElementType)!!, 1){
                            IsNullable = trueDefaultArr.IsNullable
                        }
                    )
                }
            } else if unwrappedFalseNull is DefaultValueExpression{
                Type: ArrayTypeReference{Rank: 1, ElementType: {IsNullable: false}} falseDefaultArr
            } {
                if unwrappedTrueNull is ArrayLiteralExpression{ElementType: {IsNullable: true} trueNullElem} {
                    whenFalse = DefaultValueExpression(
                        ArrayTypeReference(trueNullElem, 1){IsNullable = falseDefaultArr.IsNullable}
                    )
                } else if trueType is IArrayTypeSymbol{Rank: 1} trueArr &&
                    trueArr.ElementType.IsReferenceType &&
                    (
                        this.ArrayExpressionHasNullableElement(
                            Unparenthesize(conditional.WhenTrue) ?? conditional.WhenTrue
                        ) ||
                            this
                                .ObliviousPositionsOf(
                                    conditional.WhenTrue,
                                    this.context.SemanticModel,
                                    this.ObliviousContainerFlowState()
                                )
                                ?.Nullable
                                .Contains("0") == true
                    ) {
                    whenFalse = DefaultValueExpression(
                        ArrayTypeReference(MakeNullable(falseDefaultArr.ElementType)!!, 1){
                            IsNullable = falseDefaultArr.IsNullable
                        }
                    )
                }
            }
            if this.IsObliviousCompilation() &&
                !this
                    .context
                    .SemanticModel
                    .GetNullableContext(conditional.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) &&
                !this.IsWithinExpressionTreeLambda(conditional) &&
                this
                    .context
                    .Compilation
                    .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") is {} unsafeType {
                let unwrappedTrue = UnwrapTranslatedValue(whenTrue)
                let unwrappedFalse = UnwrapTranslatedValue(whenFalse)
                if unwrappedFalse is ArrayLiteralExpression{ElementType: {IsNullable: true} falseElem} &&
                    whenTrue != nil &&
                    !(unwrappedTrue is ArrayLiteralExpression) &&
                    trueType is IArrayTypeSymbol{Rank: 1} trueArr &&
                    trueArr.ElementType.IsReferenceType &&
                    !NullabilityImportAdapter.IsElementDeclaredNullable(trueArr) &&
                    !NullabilityImportAdapter.IsDeclaredNullable(trueArr.ElementType) &&
                    !this.ArrayExpressionHasNullableElement(
                        Unparenthesize(conditional.WhenTrue) ?? conditional.WhenTrue
                    ) &&
                    this
                        .ObliviousPositionsOf(
                            conditional.WhenTrue,
                            this.context.SemanticModel,
                            this.ObliviousContainerFlowState()
                        )
                        ?.Nullable
                        .Contains("0") != true {
                    let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, conditional.WhenTrue.GetLocation())
                    let bridge = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{whenTrue},
                        []GTypeReference{ArrayTypeReference(falseElem, 1)}
                    )
                    this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                    whenTrue = bridge
                } else if unwrappedTrue is ArrayLiteralExpression{ElementType: {IsNullable: true} trueElem} &&
                    whenFalse != nil &&
                    !(unwrappedFalse is ArrayLiteralExpression) &&
                    falseType is IArrayTypeSymbol{Rank: 1} falseArr &&
                    falseArr.ElementType.IsReferenceType &&
                    !NullabilityImportAdapter.IsElementDeclaredNullable(falseArr) &&
                    !NullabilityImportAdapter.IsDeclaredNullable(falseArr.ElementType) &&
                    !this.ArrayExpressionHasNullableElement(
                        Unparenthesize(conditional.WhenFalse) ?? conditional.WhenFalse
                    ) &&
                    this
                        .ObliviousPositionsOf(
                            conditional.WhenFalse,
                            this.context.SemanticModel,
                            this.ObliviousContainerFlowState()
                        )
                        ?.Nullable
                        .Contains("0") != true {
                    let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, conditional.WhenFalse.GetLocation())
                    let bridge = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{whenFalse},
                        []GTypeReference{ArrayTypeReference(trueElem, 1)}
                    )
                    this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                    whenFalse = bridge
                }
            }
            return (whenTrue, whenFalse)
        }

        // Issue #4321: the one null-arm decision of conditional and switch arms. A constant
        // null arm without a user-defined conversion (`null`, `default`, `(T?)null`) takes
        // the shared null-arm type. An arm that already translated to a default keeps it
        // unless the shared typing adjusted the result. Nil keeps the translated arm.
        private func SharedNullArm(
            arm Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translated GExpression?,
            typing(Projected ITypeSymbol?, ArmContract GTypeReference?, NullArm GTypeReference?),
            resultType ITypeSymbol?
        ) GExpression? {
            if typing.NullArm == nil {
                return nil
            }
            let adjusted = typing.Projected != nil || typing.ArmContract != nil
            if (adjusted || !(translated is DefaultValueExpression)) &&
                this.IsNullPreservingConstantArm(arm, typing.Projected ?? resultType) {
                return DefaultValueExpression(typing.NullArm)
            }
            return nil
        }

        // Issue #4321: the one result typing that every arm of a conditional or switch
        // expression shares. Projected is the managed-reference array projection of the
        // result, when it applies. ArmContract is the sink-adjusted type of a coerced
        // reference arm, nil when the sink states no nested nullable position. NullArm is
        // the nullable type of a null or default arm, built from the same contract.
        private func MultiArmResultTyping(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            resultType ITypeSymbol?
        )(Projected ITypeSymbol?, ArmContract GTypeReference?, NullArm GTypeReference?) {
            if resultType == nil || resultType.TypeKind == TypeKind.Error {
                return (nil, nil, nil)
            }
            let isReference = resultType.IsReferenceType
            let projected = if isReference {
                this.effectiveTypes.GetExpressionType(value).StructuralProjectedRoslynType
            } else {
                default(ITypeSymbol?)
            }
            let canAnnotate = CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(resultType)
            if !isReference && !canAnnotate {
                return (projected, nil, nil)
            }
            let effective = projected ?? resultType
            var mapped GTypeReference? = if projected != nil {
                this.typeMapper.MapProjectedSignatureType(effective, this.context, value.GetLocation())
            } else {
                this.typeMapper.Map(effective, this.context, value.GetLocation())
            }
            let sinkPositions = this.SinkNullablePositions(value, resultType)
            var contract GTypeReference? = nil
            if sinkPositions.Count > 0 {
                mapped = PromoteNestedPositions(mapped, effective, sinkPositions, "")
                contract = if isReference { mapped } else { default(GTypeReference?) }
            }
            let nullArm = if canAnnotate { MakeNullable(mapped) } else { default(GTypeReference?) }
            return (projected, contract, nullArm)
        }

        private func IsNullPreservingConstantArm(
            arm Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            targetType ITypeSymbol?
        ) bool -> this.IsNullCompositeArm(arm) && !this.HasUserDefinedArmConversion(arm, targetType)

        private func HasUserDefinedArmConversion(
            arm Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            targetType ITypeSymbol?
        ) bool -> this
            .context
            .SemanticModel
            .GetConversion(arm)
            .IsUserDefined ||
            this.GetUserDefinedConversionInputOperator(arm, targetType, out _) != nil

        // Value targets need conversion calls, including lifted numeric conversions to `T?` (#5676).
        // `as T?` tests the boxed source type instead of converting its value.
        private func CoerceOperandTo(expression GExpression?, targetType ITypeSymbol?, location Location) GExpression {
            if targetType?.IsValueType == true {
                let conversionTarget GTypeReference? = this.typeMapper.Map(targetType, this.context, location)
                return ConversionExpression(conversionTarget, expression)
            }
            let target GTypeReference? = this.typeMapper.Map(targetType, this.context, location)
            return ParenthesizedExpression(BinaryExpression(expression, "as", TypeExpression(target)))
        }

        // Wraps a translated expression in an explicit G# pointer conversion-call
        // (`cast[*void](expr)`, `cast[*uint8](expr)`, ...) when C# performed an IMPLICIT
        // pointer→pointer conversion at this position. In C# a pointer→pointer
        // conversion between DIFFERENT pointee types (`byte* → void*`,
        // `void* → byte*`, `int* → void*`, ...) is implicit, but per ADR-0122 §6
        // G# requires it to be spelled explicitly as a pointer conversion;
        // the bare operand is rejected with GS0156
        // ("An explicit conversion exists"). Applied at argument, assignment,
        // return, and local-initializer positions (issue #914).
        //
        // No wrap is emitted when the pointee types are identical (no conversion
        // is needed) — this also naturally covers an already-explicit C# cast
        // `(void*)x` bound to a `void*` target (source == converted == `void*`),
        // which cs2gs already renders as `cast[*void](x)`, avoiding a double wrap. The
        // full target pointer type is mapped through the standard type mapper so
        // the pointee (`void`, `uint8`, `int32`, ...) is spelled with G# names.
        private func CoercePointerConversion(expression ExpressionSyntax?, translated GExpression?) GExpression? {
            if expression == nil {
                return translated
            }
            let infoType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
            let infoConvertedType = this.context.GetRawCSharpConvertedType(
                expression,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            if infoType is IPointerTypeSymbol source &&
                infoConvertedType is IPointerTypeSymbol target &&
                !SymbolEqualityComparer.Default.Equals(source.PointedAtType, target.PointedAtType) {
                let targetRef GTypeReference? = this.typeMapper.Map(target, this.context, expression.GetLocation())
                return ConversionExpression(targetRef, translated)
            }
            return translated
        }

        // Issue #3685: wraps a translated expression in the explicit checked
        // reference cast `cast[[]B](expr)` when C# performed an implicit ARRAY
        // COVARIANCE conversion at this position (`PortableExecutableReference[]`
        // returned as `MetadataReference[]`, the InternalAnalyzers.Tests wall).
        // C# widens `D[] -> B[]` implicitly; G# slices are invariant by design
        // (gsc issue #2516 — the ArrayTypeMismatchException hazard must be
        // announced), so the bare operand is rejected (GS0155/GS0156) and the
        // upcast has to be spelled. `cast[…]` is the identity-preserving
        // spelling: it is a reference-level no-op on the SAME array instance,
        // unlike a projecting `.Cast[B]().ToArray()` copy.
        //
        // Applied at the same argument / assignment / return / local-initializer
        // positions as CoercePointerConversion, and for the same reason: those
        // are the positions where C# inserts a target-typed conversion. Coalescing
        // supplies its own result type instead of an enclosing converted type. Rank and
        // element-kind guards keep it to the one-dimensional reference-element
        // case the CLR actually widens; an annotation-only element difference
        // compares equal under SymbolEqualityComparer.Default and is left bare.
        private func CoerceCovariantArrayConversion(
            expression ExpressionSyntax?,
            translated GExpression?
        ) GExpression? {
            if expression == nil {
                return translated
            }
            let infoConvertedType = this.context.GetRawCSharpConvertedType(
                expression,
                RawRoslynTypeReason.CSharpConversionClassification
            )
            return this.CoerceCovariantArrayConversion(expression, translated, infoConvertedType)
        }

        private func CoerceCovariantArrayConversion(
            expression ExpressionSyntax,
            translated GExpression?,
            targetType ITypeSymbol?
        ) GExpression? {
            let infoType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
            if infoType is IArrayTypeSymbol source &&
                targetType is IArrayTypeSymbol target &&
                source.Rank == 1 &&
                target.Rank == 1 &&
                source.ElementType is {IsReferenceType: true} sourceElement &&
                target.ElementType is {IsReferenceType: true} targetElement &&
                sourceElement.TypeKind != TypeKind.Error &&
                targetElement.TypeKind != TypeKind.Error &&
                !SymbolEqualityComparer.Default.Equals(sourceElement, targetElement) &&
                this.context.Compilation.ClassifyConversion(source, target).IsImplicit {
                var effectiveTarget ITypeSymbol = target
                let sourceHasNullableElement = NullabilityImportAdapter.IsElementDeclaredNullable(source) ||
                    NullabilityImportAdapter.IsDeclaredNullable(sourceElement) ||
                    (
                        this.IsObliviousCompilation() &&
                            !this
                                .context
                                .SemanticModel
                                .GetNullableContext(expression.SpanStart)
                                .HasFlag(NullableContext.AnnotationsEnabled) &&
                            this.ExpressionIsObliviousWidenedArray(expression)
                    )
                if sourceHasNullableElement &&
                    !NullabilityImportAdapter.IsElementDeclaredNullable(target) &&
                    !NullabilityImportAdapter.IsDeclaredNullable(targetElement) {
                    effectiveTarget = NullabilityImportAdapter.WithAnnotationFrom(
                        NullabilityImportAdapter.CreateArrayTypeSymbolWithNullableElement(
                            this.context.Compilation,
                            NullabilityImportAdapter.WithDeclaredNullable(targetElement),
                            rank: 1
                        ),
                        target
                    )
                }
                let targetRef GTypeReference? = this.typeMapper.Map(
                    effectiveTarget,
                    this.context,
                    expression.GetLocation()
                )
                if sourceHasNullableElement &&
                    targetRef != nil &&
                    translated != nil &&
                    !this.IsWithinExpressionTreeLambda(expression) &&
                    this
                        .context
                        .Compilation
                        .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") is {} unsafeType {
                    let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, expression.GetLocation())
                    let bridge = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{translated},
                        []GTypeReference{targetRef}
                    )
                    this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                    return bridge
                }
                return ConversionExpression(targetRef, translated, isCheckedReferenceCast: true)
            }
            return translated
        }

        private func IntegralConstantFits(expression ExpressionSyntax, targetType SpecialType) bool {
            let constant = this.context.SemanticModel.GetConstantValue(expression)
            if !constant.HasValue || constant.Value == nil {
                return false
            }
            var value decimal
            try {
                value = if constant.Value is char character {
                    decimal(character)
                } else {
                    Convert.ToDecimal(constant.Value, CultureInfo.InvariantCulture)
                }
            } catch (Exception) {
                return false
            }
            return switch targetType {
                case SpecialType.System_SByte: value >= decimal(int8.MinValue) && value <= decimal(int8.MaxValue)
                case SpecialType.System_Byte: value >= decimal(uint8.MinValue) && value <= decimal(uint8.MaxValue)
                case SpecialType.System_Int16: value >= decimal(int16.MinValue) && value <= decimal(int16.MaxValue)
                case SpecialType.System_UInt16: value >= decimal(uint16.MinValue) && value <= decimal(uint16.MaxValue)
                case SpecialType.System_Char: value >= decimal(char.MinValue) && value <= decimal(char.MaxValue)
                case SpecialType.System_Int32: value >= decimal(int32.MinValue) && value <= decimal(int32.MaxValue)
                case SpecialType.System_UInt32: value >= decimal(uint32.MinValue) && value <= decimal(uint32.MaxValue)
                case SpecialType.System_Int64 or SpecialType.System_IntPtr:
                value >= decimal(int64.MinValue) && value <= decimal(int64.MaxValue)
                case SpecialType.System_UInt64 or SpecialType.System_UIntPtr:
                value >= decimal(uint64.MinValue) && value <= decimal(uint64.MaxValue)
                default: false
            }
        }

        private func TranslateLabeledStatement(labeledStatement LabeledStatementSyntax) IEnumerable[GStatement] {
            // C# `label: statement;` is a single statement wrapper; G# has the
            // identical `label: statement` form (ADR-0070, generalized by
            // ADR-0139 / issue #1884). The inner statement can expand into more
            // than one G# statement (e.g. a declaration that needs a spill
            // prologue); the label is attached to the FIRST emitted statement
            // only — C# source has no way to target a position mid-expansion,
            // so this is a faithful mapping.
            let label string? = this.EmittedName(labeledStatement, labeledStatement.Identifier)
            let inner = this.TranslateStatement(labeledStatement.Statement).ToList()
            if inner.Count == 0 {
                return []GStatement{cast[GStatement](LabeledStatement(label, BlockStatement(List[GStatement]())))}
            }
            let result = List[GStatement]{LabeledStatement(label, inner[0])}
            result.AddRange(inner.Skip(1))
            return result
        }

        private func TranslateGotoStatement(gotoStatement GotoStatementSyntax) IEnumerable[GStatement] {
            switch gotoStatement.Kind() {
                case SyntaxKind.GotoCaseStatement, SyntaxKind.GotoDefaultStatement {
                    // Issue #3501 A3: a trailing `goto case`/`goto default`
                    // that targets the LEXICALLY NEXT section is exactly Go's
                    // `fallthrough` — the native gsc statement replaces the
                    // synthesized-label lowering below.
                    if this.IsAdjacentFallthroughGoto(gotoStatement) {
                        return []GStatement{cast[GStatement](FallthroughStatement())}
                    }
                    // ADR-0139 / issue #1884: `goto case K;` jumps to the
                    // statement list of the case labeled with the constant K
                    // WITHOUT re-evaluating the switch subject; `goto default;`
                    // jumps to the default section. Neither re-enters the
                    // switch, so both lower to a plain `goto` targeting a
                    // synthesized label placed at the top of the target arm's
                    // body (see TranslateSwitchStatement).
                    let target SwitchLabelSyntax? = this.ResolveGotoCaseOrDefaultTarget(gotoStatement)
                    if target == nil {
                        this.context.ReportUnsupported(
                            gotoStatement,
                            "goto target case/default label could not be resolved."
                        )
                        return []GStatement{cast[GStatement](RawStatement("// unsupported: ${gotoStatement.Kind()}"))}
                    }
                    // Issue #3501: a goto whose target arm does nothing (an
                    // empty section or a bare `break;`) just exits the
                    // switch — G#'s break-in-arm (A3) says that directly, no
                    // synthesized label pair needed. Guarded against an
                    // intervening loop or nested switch, where a bare `break`
                    // would bind to the inner construct instead.
                    if TargetArmIsEmptyBreak(target) && !HasInterveningBreakTarget(gotoStatement) {
                        return []GStatement{cast[GStatement](BreakStatement())}
                    }
                    return []GStatement{cast[GStatement](GotoStatement(this.GotoCaseOrDefaultLabelName(target)))}
                }
                default {
                    // Plain `goto label;` — Expression is the label name as an
                    // IdentifierNameSyntax (verified against Roslyn 4.14).
                    let labelName IdentifierNameSyntax? = cast[IdentifierNameSyntax](gotoStatement.Expression)
                    let label string? = this.EmittedName(labelName, labelName!!.Identifier)
                    return []GStatement{cast[GStatement](GotoStatement(label))}
                }
            }
        }

        /// A CLR caller can pass a null params carrier. Test its identity without a bare-array GS0523 comparison.
        private func TryTranslateParamsArrayNullCheck(binary BinaryExpressionSyntax, out translated GExpression?) bool {
            translated = nil
            if !this.TryGetParamsArrayNullCheck(binary, out var operand, out var isEquals) {
                return false
            }
            translated = this.BuildParamsArrayNullTest(this.TranslateExpression(operand), !isEquals)
            return true
        }

        private func TryGetParamsArrayNullCheck(
            binary BinaryExpressionSyntax,
            out operand ExpressionSyntax?,
            out isEquals bool
        ) bool {
            operand = nil
            isEquals = binary.IsKind(SyntaxKind.EqualsExpression)
            if !isEquals && !binary.IsKind(SyntaxKind.NotEqualsExpression) {
                return false
            }
            operand = if IsNullOrSuppressedNull(binary.Right) {
                binary.Left
            } else {
                (if IsNullOrSuppressedNull(binary.Left) { binary.Right } else { default(ExpressionSyntax?) })
            }
            return this.IsParamsArrayOperand(operand) && !this.NullComparisonUsesUserOperator(binary)
        }

        private func BuildParamsArrayNullTest(receiver GExpression?, nonNull bool) GExpression ->
        BinaryExpression(
            ConversionExpression(NamedTypeReference("object"), receiver),
            if nonNull { "!=" } else { "==" },
            LiteralExpression.Null()
        )

        /// Identifies a params carrier, not a proof of its runtime value. External CLR callers can supply null.
        private func IsParamsArrayOperand(operand ExpressionSyntax?) bool {
            var operand = Unparenthesize(operand)
            while operand is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                operand = Unparenthesize(suppression.Operand)
            }
            return operand != nil && this.context.GetSymbolInfo(operand).Symbol is IParameterSymbol{IsParams: true}
        }

        /// Resolves the (cref:SwitchLabelSyntax) that a `goto case
        /// K;` / `goto default;` statement targets, by walking up to
        /// the nearest enclosing `switch` and matching on compile-time
        /// constant value (issue #1884). Returns `null` if the enclosing
        /// switch or matching label cannot be found (malformed input; the
        /// caller reports a translation gap).
        private func ResolveGotoCaseOrDefaultTarget(gotoStatement GotoStatementSyntax) SwitchLabelSyntax? {
            let enclosingSwitch SwitchStatementSyntax? = gotoStatement
                .Ancestors()
                .OfType[SwitchStatementSyntax]()
                .FirstOrDefault()
            if enclosingSwitch == nil {
                return nil
            }
            if gotoStatement.Kind() == SyntaxKind.GotoDefaultStatement {
                return enclosingSwitch
                    .Sections
                    .SelectMany(
                        func(section SwitchSectionSyntax) IEnumerable[SwitchLabelSyntax] {
                            return section.Labels
                        }
                    )
                    .OfType[DefaultSwitchLabelSyntax]()
                    .FirstOrDefault()
            }
            let targetValue = this.context.SemanticModel.GetConstantValue(gotoStatement.Expression!!)
            if !targetValue.HasValue {
                return nil
            }
            for section in enclosingSwitch.Sections {
                for label in section.Labels {
                    if label is CaseSwitchLabelSyntax caseLabel {
                        let caseValue = this.context.SemanticModel.GetConstantValue(caseLabel.Value)
                        if caseValue.HasValue && object.Equals(targetValue.Value, caseValue.Value) {
                            return caseLabel
                        }
                    }
                }
            }
            return nil
        }

        /// The synthesized G# label name for a `goto case`/`goto
        /// default` target (issue #1884). Keyed by the target label's own
        /// syntax node, which keeps the two independent call sites that must
        /// agree on the name — the arm that defines the label
        /// ((cref:TranslateSwitchStatement)) and the `goto` that
        /// targets it ((cref:ResolveGotoCaseOrDefaultTarget) callers) —
        /// consistent through the per-scope ordinal allocation (issue #3467).
        private func GotoCaseOrDefaultLabelName(label SwitchLabelSyntax?) string -> this.SyntheticLabelName(
            if label is DefaultSwitchLabelSyntax { "gotoDefault" } else { "gotoCase" },
            label
        )

        /// Issue #3501 A3: true when a `goto case`/`goto default`
        /// is exactly Go's `fallthrough`: it is the DIRECT last
        /// statement of a single-label section (so the section prints as one
        /// G# arm), and it targets a label of the LEXICALLY NEXT section
        /// whose labels are all binding-free (constants or `default` —
        /// gsc rejects fallthrough into an arm with pattern bindings or a
        /// guard). Such gotos print as the native `fallthrough`
        /// statement and need no synthesized arm-top label.
        private func IsAdjacentFallthroughGoto(gotoStatement GotoStatementSyntax) bool {
            if !gotoStatement.IsKind(SyntaxKind.GotoCaseStatement) &&
                !gotoStatement.IsKind(SyntaxKind.GotoDefaultStatement) {
                return false
            }
            let section SwitchSectionSyntax? = gotoStatement.Ancestors().OfType[SwitchSectionSyntax]().FirstOrDefault()
            if section == nil || section.Statements.LastOrDefault() != gotoStatement || section.Labels.Count != 1 {
                return false
            }
            if section.Parent is not SwitchStatementSyntax switchStatement ||
                gotoStatement.Ancestors().OfType[SwitchStatementSyntax]().FirstOrDefault() != switchStatement {
                return false
            }
            let sectionIndex = switchStatement.Sections.IndexOf(section)
            if sectionIndex < 0 || sectionIndex + 1 >= switchStatement.Sections.Count {
                return false
            }
            let nextSection = switchStatement.Sections[sectionIndex + 1]
            let resolvedTarget SwitchLabelSyntax? = this.ResolveGotoCaseOrDefaultTarget(gotoStatement)
            return resolvedTarget != nil &&
                nextSection.Labels.Contains(resolvedTarget) &&
                nextSection.Labels.All(
                    (l SwitchLabelSyntax) -> l is CaseSwitchLabelSyntax || l is DefaultSwitchLabelSyntax
                )
        }

        private func TranslateThrow(throwStatement ThrowStatementSyntax) GStatement {
            // ADR-0176 / issue #3897: C# `throw;` maps to G# `rethrow`, which
            // emits ILOpCode.Rethrow and preserves the original throw site.
            // The previous lowering re-threw the caught variable, which is the
            // same exception object but resets its StackTrace. A C# `throw;` is
            // only legal inside a catch handler, and cs2gs keeps it inside the
            // translated catch body, so `rethrow` is always legal here.
            let operand = throwStatement.Expression
            if operand == nil {
                return RethrowStatement()
            }
            return ThrowStatement(this.TranslateThrowOperand(operand))
        }

        private func TranslateThrowOperand(operand ExpressionSyntax) GExpression? {
            // The CLR throws NullReferenceException when the throw operand is null.
            if IsNullOrSuppressedNull(operand) {
                let exceptionType = this
                    .context
                    .Compilation
                    .GetSpecialType(SpecialType.System_Object)
                    .ContainingAssembly
                    ?.GetTypeByMetadataName("System.NullReferenceException")
                if exceptionType != nil &&
                    this.typeMapper.GetOrCreateImportedTypeAlias(
                        exceptionType,
                        this.context,
                        operand.GetLocation()
                    ) is {} alias {
                    return InvocationExpression(TypeExpression(NamedTypeReference(alias)))
                }
                this.context.ReportUnsupported(
                    operand,
                    "cannot resolve System.NullReferenceException for a null throw."
                )
            }
            return this.TranslateExpression(operand)
        }

        private func TranslateTry(node TryStatementSyntax) GStatement {
            let tryBlock = this.TranslateBlock(node.Block)
            let catches = List[CatchClause]()
            for catchClause in node.Catches {
                var variableName string? = nil
                var exceptionType GTypeReference? = nil
                if catchClause.Declaration != nil {
                    let typeSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        catchClause.Declaration!!.Type,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    exceptionType = if typeSymbol != nil {
                        this.typeMapper.Map(typeSymbol, this.context, catchClause.Declaration!!.Type.GetLocation())
                    } else {
                        cast[GTypeReference](NamedTypeReference(catchClause.Declaration!!.Type.ToString()))
                    }
                    variableName = this.EmittedName(catchClause.Declaration, catchClause.Declaration!!.Identifier)
                }
                let filter GExpression? = if catchClause.Filter == nil {
                    default(GExpression?)
                } else {
                    this.TranslateExpression(catchClause.Filter!!.FilterExpression)
                }
                catches.Add(CatchClause(variableName, exceptionType, this.TranslateBlock(catchClause.Block), filter))
            }
            let finallyBlock BlockStatement? = if node.Finally != nil {
                this.TranslateBlock(node.Finally!!.Block)
            } else {
                default(BlockStatement?)
            }
            return TryStatement(tryBlock, catches, finallyBlock)
        }

        private func TranslateUsingStatement(node UsingStatementSyntax) GStatement {
            // C# `using (var r = e) body` / `await using (var r = e) body` has
            // no `using (...)` block form in G# (it is GS0005); it maps to a
            // scoped block holding a `using let` / `await using let` resource
            // declaration followed by the body, so the resource is disposed at
            // the end of that block (sample Defer.gs; ADR-0115 §B; ADR-0030).
            // The C# `await` keyword (issue #1903) selects `DisposeAsync` over
            // `Dispose` — dropping it silently would compile a sync `using`
            // against an `IAsyncDisposable`-only type and gsc would reject it
            // (GS0119), so it must be threaded through, never elided.
            let isAwait = !node.AwaitKeyword.IsKind(SyntaxKind.None)
            let statements = List[GStatement]()
            if node.Declaration != nil {
                statements.AddRange(
                    this.TranslateLocalDeclaration(node.Declaration, isConst: false, isUsing: true, isAwait: isAwait)
                )
            } else if node.Expression != nil {
                // `using (expr) body` (no declaration): the resource is the
                // expression value; bind it to a fresh `using let` so disposal
                // is scoped to the block.
                statements.Add(
                    LocalDeclarationStatement(
                        BindingKind.Let,
                        "_",
                        type: nil,
                        initializer: this.TranslateExpression(node.Expression),
                        isUsing: true,
                        isAwait: isAwait
                    )
                )
            }
            let bodyBlock = this.TranslateStatementAsBlock(node.Statement)
            statements.AddRange(bodyBlock.Statements)
            return BlockStatement(statements)
        }

        /// ADR-0143 §D: whether [`expression`](paramref) is an invocation
        /// that binds to an ELIDED unimplemented C# partial method — a partial
        /// method DEFINITION with no implementation part. Such a call produces no
        /// runtime effect in C# and has no G# member to target (the declaration
        /// was elided in (cref:TranslateMethod)), so the enclosing
        /// expression statement is dropped.
        private func IsElidedPartialMethodInvocation(expression ExpressionSyntax) bool {
            if expression is not InvocationExpressionSyntax invocation {
                return false
            }
            // The bound target may resolve to either the defining or the
            // implementing part; normalize to the definition and check whether it
            // is an unimplemented partial definition.
            if this.context.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method {
                return false
            }
            // Issue #4370: a `[LibraryImport]` definition is never elided (it
            // translates to a native `@LibraryImport` func), even when the
            // compilation carries no generated implementation. Issue #4301: nor
            // is a `[GeneratedRegex]` one (it translates to a declaring part).
            let definition = method.PartialDefinitionPart ?? method
            return definition.IsPartialDefinition &&
                definition.PartialImplementationPart == nil &&
                !CSharpToGSharpTranslator.IsLibraryImportDefinition(definition) &&
                !CSharpToGSharpTranslator.IsGeneratedRegexDefinition(definition)
        }

        private func IsElidedInvocation(expression ExpressionSyntax) bool {
            var target = expression
            while target is ConditionalAccessExpressionSyntax access {
                target = access.WhenNotNull
            }
            if this.IsElidedPartialMethodInvocation(target) {
                return true
            }
            if target is not InvocationExpressionSyntax invocation ||
                this.context.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method {
                return false
            }
            if !method.IsConditional {
                return false
            }
            let tree = expression.SyntaxTree
            var hasCondition = false
            for name in CSharpToGSharpTranslator.GetConditionalMethodSymbols(method) {
                hasCondition = true
                if this.context.IsPreprocessorSymbolDefined(tree, expression.SpanStart, name) {
                    return false
                }
            }
            return hasCondition
        }

        private func TranslateExpressionStatement(expression ExpressionSyntax?) GStatement? {
            if expression is AssignmentExpressionSyntax refAssignment &&
                this.RejectRefReassignment(refAssignment) is {} rejection {
                return ThrowStatement(rejection)
            }
            if expression != nil && this.IsElidedInvocation(expression) {
                this.RecordConditionalInvocation(expression)
                return nil
            }
            if expression is ConditionalAccessExpressionSyntax conditionalAccess &&
                this.TryTranslateNullConditionalStaticExtensionHelperStatement(
                    conditionalAccess,
                    out var conditionalHelperStatement
                ) {
                return conditionalHelperStatement
            }
            if expression is ConditionalAccessExpressionSyntax voidConditionalAccess &&
                this
                    .context
                    .GetRawCSharpExpressionType(voidConditionalAccess, RawRoslynTypeReason.SyntaxDispatch)
                    ?.SpecialType == SpecialType.System_Void &&
                (
                    this.ConditionalContinuationNeedsReceiverCopy(voidConditionalAccess.WhenNotNull) ||
                        this.RequiresLocalAssignmentSeam(voidConditionalAccess.WhenNotNull) ||
                        this.ContainsFunctionArgumentSpillSeam(voidConditionalAccess.WhenNotNull) ||
                        this.ContainsCallCoupledInterpolatedStringHandler(voidConditionalAccess.WhenNotNull) ||
                        this.ConditionalIndexNeedsRuntimeGuard(voidConditionalAccess)
                ) {
                return this.TranslateVoidConditionalAccessWithLocalAssignmentSeam(voidConditionalAccess)
            }
            switch expression {
                case assignment is AssignmentExpressionSyntax when this.IsDelegateMulticastCombine(
                    assignment,
                    out var combineOp
                ) {
                    // Issue #1960 item 2: `handler += Second;` / `handler -= Second;`
                    // on a plain delegate-typed target (NOT a declared `event` —
                    // those already lower to G#'s dedicated event-subscription
                    // `+=`/`-=` form, ADR-0052/ADR-0036) has no G# equivalent.
                    // G#'s `+=`/`-=` syntax binds ONLY to an actual CLR event
                    // (Parser.cs's `EventSubscriptionExpressionSyntax`; the binder's
                    // general compound-assignment fallback has no `+`/`-` operator
                    // for delegate/function types, and `Delegate.Combine`/`Remove`
                    // are reachable only from the compiler's own synthesized event
                    // accessors, not from ordinary call-expression binding). Rather
                    // than emit `+=`/`-=` that fails to bind in gsc, gap loudly.
                    let combineMessage = "delegate multicast '$combineOp' on a non-event delegate-typed target has no G# equivalent: " +
                        "G#'s '+='/'-=' syntax binds only to a declared CLR event, and 'Delegate.Combine'/'Delegate.Remove' " +
                        "are reachable only from the compiler's own synthesized event accessors, not from ordinary call " +
                        "binding (issue #1960)."
                    this.context.ReportUnsupported(assignment, combineMessage)
                    return RawStatement("// unsupported: delegate multicast '$combineOp'")
                }
                case assignment is AssignmentExpressionSyntax {
                    if this.TranslatePromotedCompound(assignment) is {} lowered {
                        return NumericUpdateStatement(lowered, assignment)
                    }
                    let isEventSubscription = (
                        assignment.IsKind(SyntaxKind.AddAssignmentExpression) ||
                            assignment.IsKind(SyntaxKind.SubtractAssignmentExpression)
                    ) &&
                        this.context.GetSymbolInfo(assignment.Left).Symbol is IEventSymbol
                    let isVoidAssignment = this
                        .context
                        .GetRawCSharpExpressionType(assignment, RawRoslynTypeReason.SyntaxDispatch)
                        ?.SpecialType ==
                    SpecialType.System_Void || isEventSubscription
                    if Unparenthesize(assignment.Left) is ElementAccessExpressionSyntax leftElement &&
                        this.context.SemanticModel.GetOperation(leftElement) is IPropertyReferenceOperation propOp &&
                        this.CallRequiresHandlerBlock(leftElement, propOp.Arguments) {
                        this.PredeclareBlockCallOutVariables(leftElement.ArgumentList)
                        let statements = List[GStatement]()
                        let expr = this.BuildCoordinatedHandlerCall(
                            leftElement,
                            leftElement.Expression,
                            propOp.Arguments,
                            isExtensionReceiverInArgs: false,
                            nullableThisExtension: false,
                            statements,
                            () -> {
                                if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                                    if propOp.Property.ReturnsByRef {
                                        let slotTemp = this.NewHandlerTempName()
                                        statements.Add(
                                            LocalDeclarationStatement(
                                                BindingKind.Var,
                                                slotTemp,
                                                type: nil,
                                                this.TranslateAssignmentTarget(leftElement),
                                                isRefAlias: true
                                            )
                                        )
                                        let rhsExpr = this.TranslateWithPrologueAssignments(
                                            assignment.Right,
                                            statements,
                                            () -> this.TranslateAssignmentValue(assignment)
                                        )
                                        let rhsTemp = this.NewHandlerTempName()
                                        let rhsType = this.GetCoordinatedElementAssignmentRhsType(
                                            leftElement,
                                            assignment,
                                            rhsExpr
                                        )
                                        statements.Add(
                                            LocalDeclarationStatement(BindingKind.Let, rhsTemp, rhsType, rhsExpr)
                                        )
                                        statements.Add(
                                            AssignmentStatement(
                                                IdentifierExpression(slotTemp),
                                                IdentifierExpression(rhsTemp),
                                                assignment.OperatorToken.Text,
                                                isVoid: isVoidAssignment
                                            )
                                        )
                                        return LiteralExpression.Null()
                                    }
                                    let rhsExpr = this.TranslateWithPrologueAssignments(
                                        assignment.Right,
                                        statements,
                                        () -> this.TranslateAssignmentValue(assignment)
                                    )
                                    let rhsTemp = this.NewHandlerTempName()
                                    let rhsType = this.GetCoordinatedElementAssignmentRhsType(
                                        leftElement,
                                        assignment,
                                        rhsExpr
                                    )
                                    statements.Add(
                                        LocalDeclarationStatement(BindingKind.Let, rhsTemp, rhsType, rhsExpr)
                                    )
                                    statements.Add(
                                        AssignmentStatement(
                                            this.TranslateAssignmentTarget(leftElement),
                                            IdentifierExpression(rhsTemp),
                                            assignment.OperatorToken.Text,
                                            isVoid: isVoidAssignment
                                        )
                                    )
                                } else {
                                    statements.Add(
                                        AssignmentStatement(
                                            this.TranslateAssignmentTarget(leftElement),
                                            this.TranslateWithLocalAssignmentSeam(
                                                assignment.Right,
                                                () -> this.TranslateAssignmentValue(assignment)!!
                                            ),
                                            assignment.OperatorToken.Text,
                                            isVoid: isVoidAssignment
                                        )
                                    )
                                }
                                return LiteralExpression.Null()
                            }
                        )
                        let _ = expr
                        if this.IsTopLevelEntryPointCall(leftElement) &&
                            (
                                statements
                                    .OfType[LocalDeclarationStatement]()
                                    .Any((s LocalDeclarationStatement) -> s.IsRefAlias || s.IsReadOnlyRefAlias) ||
                                    this.CallContainsRefLikeHandler(propOp.Arguments)
                            ) {
                            return this.WrapBlockStatementsInTopLevelLambda(statements)
                        }
                        return BlockStatement(statements)
                    }
                    if !isEventSubscription &&
                        Unparenthesize(assignment.Left) is {} deferredTarget &&
                        this.DeferredReceiverCheckOperands(deferredTarget, assignment) is {} storeOperands {
                        let storeStatements = List[GStatement]()
                        let _ = this.TranslateWithDeferredReceiverCheck(
                            deferredTarget,
                            storeOperands,
                            storeStatements,
                            () -> {
                                storeStatements.Add(
                                    AssignmentStatement(
                                        this.TranslateAssignmentTarget(assignment.Left),
                                        this.TranslateAssignmentValue(assignment),
                                        assignment.OperatorToken.Text,
                                        isVoid: isVoidAssignment
                                    )
                                )
                                return LiteralExpression.Null()
                            }
                        )
                        return BlockStatement(storeStatements)
                    }
                    let target = this.TranslateAssignmentTarget(assignment.Left)
                    let value = this.TranslateAssignmentValue(assignment)
                    let op = assignment.OperatorToken.Text
                    return this.PreserveProjectCheckedStatement(
                        assignment,
                        AssignmentStatement(target, value, op, isVoid: isVoidAssignment),
                        () -> AssignmentExpression(target, value, op)
                    )
                }
                case postfix is PostfixUnaryExpressionSyntax when postfix.IsKind(SyntaxKind.PostIncrementExpression) ||
                    postfix.IsKind(SyntaxKind.PostDecrementExpression) {
                    if this.TranslatePromotedIncDec(
                        postfix,
                        postfix.Operand,
                        postfix.OperatorToken.Text,
                        isPostfix: false
                    ) is
                    {} lowered {
                        return NumericUpdateStatement(lowered, postfix)
                    }
                    if this.TryTranslateCoordinatedElementIncDecStatement(
                        postfix.Operand,
                        postfix.OperatorToken.Text,
                        out var coordinatedPostfix
                    ) {
                        return coordinatedPostfix
                    }
                    let target = this.TranslateExpression(postfix.Operand)
                    let op = postfix.OperatorToken.Text
                    return this.PreserveProjectCheckedStatement(
                        postfix,
                        IncrementDecrementStatement(target, op),
                        () -> IncrementDecrementExpression(target, op, isPrefix: false)
                    )
                }
                case prefix is PrefixUnaryExpressionSyntax when prefix.IsKind(SyntaxKind.PreIncrementExpression) ||
                    prefix.IsKind(SyntaxKind.PreDecrementExpression) {
                    if this.TranslatePromotedIncDec(
                        prefix,
                        prefix.Operand,
                        prefix.OperatorToken.Text,
                        isPostfix: false
                    ) is
                    {} lowered {
                        return NumericUpdateStatement(lowered, prefix)
                    }
                    if this.TryTranslateCoordinatedElementIncDecStatement(
                        prefix.Operand,
                        prefix.OperatorToken.Text,
                        out var coordinatedPrefix
                    ) {
                        return coordinatedPrefix
                    }
                    // Use the postfix form when the value is not used.
                    let target = this.TranslateExpression(prefix.Operand)
                    let op = prefix.OperatorToken.Text
                    return this.PreserveProjectCheckedStatement(
                        prefix,
                        IncrementDecrementStatement(target, op),
                        () -> IncrementDecrementExpression(target, op, isPrefix: false)
                    )
                }
                case switchExpression is SwitchExpressionSyntax {
                    // A C# switch EXPRESSION used in statement position — reached
                    // via a discard (`_ = x switch { ... };`, lowered by
                    // TranslateExpressionStatements) or any other expression-
                    // statement context. G#'s switch-EXPRESSION arm form uses
                    // `case P: expr` (an expression per arm) and is only valid in
                    // value position; a bare switch expression at statement
                    // position is parsed as a switch STATEMENT, whose arms require
                    // a `case P { block }` body — so emitting the expression form
                    // here produces invalid G# (GS0005 "expected OpenBraceToken").
                    // Lower to a genuine switch STATEMENT instead, running each
                    // arm's expression for its side effect (the value is discarded,
                    // exactly as in C#'s `_ = <switch expr>`); issue #914.
                    return this.TranslateSwitchExpressionAsStatement(switchExpression)
                }
                default {
                    let isVoid = expression != nil &&
                        this
                            .context
                            .GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
                            ?.SpecialType == SpecialType.System_Void
                    if expression != nil &&
                        this.IsTopLevelEntryPointCall(expression) &&
                        this.ContainsDirectStandaloneRefLikeHandler(expression, allowRefLikeRoot: true) {
                        this.PredeclareTopLevelFrameOutVariables(expression)
                        let frameStmts = List[GStatement]()
                        let outerSpillPrologue = this.state.PendingSpillPrologue
                        let prevFrame = this.state.InTopLevelLambdaFrame
                        this.state.PendingSpillPrologue = frameStmts
                        this.state.InTopLevelLambdaFrame = true
                        try {
                            frameStmts.Add(ExpressionStatement(this.TranslateExpression(expression), isVoid: isVoid))
                        } finally {
                            this.state.InTopLevelLambdaFrame = prevFrame
                            this.state.PendingSpillPrologue = outerSpillPrologue
                        }
                        return this.WrapBlockStatementsInTopLevelLambda(frameStmts)
                    }
                    return ExpressionStatement(this.TranslateExpression(expression), isVoid: isVoid)
                }
            }
        }

        private func TranslateVoidConditionalAccessWithLocalAssignmentSeam(
            conditionalAccess ConditionalAccessExpressionSyntax
        ) GStatement {
            let translatedReceiver = this.TranslateConditionalStorageReceiver(conditionalAccess.Expression)
            let staticallyNonNull = this.GSharpExpressionIsStaticallyNonNull(
                conditionalAccess.Expression,
                translatedReceiver
            )
            let receiver GExpression? = this.CaptureReceiverOnce(
                translatedReceiver,
                conditionalAccess.Expression,
                "a void conditional-access statement here has no enclosing evaluation seam to capture its receiver once."
            )
            let previousReceiver GExpression? = this.state.ConditionalReceiverReplacement
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            let statements = List[GStatement]()
            let replacements = List[ExpressionSyntax]()
            let guardedReceiver = this.ConditionalGuardedReceiver(conditionalAccess, receiver, staticallyNonNull)
            this.state.ConditionalReceiverReplacement = guardedReceiver
            this.state.PendingSpillPrologue = statements
            let embedded = this.HoistAssignmentsInOrder(
                conditionalAccess.WhenNotNull,
                includeSelf: true,
                statements,
                replacements
            )
            try {
                statements.Add(
                    ExpressionStatement(
                        this.TranslateNonNullableConditionalIndex(
                            conditionalAccess.WhenNotNull,
                            FindLeadingElementBinding(conditionalAccess.WhenNotNull),
                            guardedReceiver
                        ),
                        isVoid: true
                    )
                )
            } finally {
                this.ReleaseHoistedAssignments(embedded, replacements)
                this.state.PendingSpillPrologue = outerSpillPrologue
                this.state.ConditionalReceiverReplacement = previousReceiver
            }
            return IfStatement(
                this.BuildConditionalReceiverGuard(receiver, staticallyNonNull),
                BlockStatement(statements)
            )
        }

        private func RejectRefReassignment(assignment AssignmentExpressionSyntax) GExpression? {
            if assignment.Right is not RefExpressionSyntax reference {
                return nil
            }
            return this.RejectRefOperation(reference, "G# cannot reassign a CLR reference to a different location.")
        }

        private func RejectRefOperation(node SyntaxNode, reason string) GExpression {
            this.context.ReportUnsupported(node, reason)
            return InvocationExpression(
                TypeExpression(NamedTypeReference("System.NotSupportedException")),
                []GExpression{LiteralExpression.String(reason)}
            )
        }

        private func TranslateAssignmentValue(assignment AssignmentExpressionSyntax) GExpression? {
            if this.ImportedIndexerLiteralStoreType(assignment) is {} fixedType {
                return DefaultValueExpression(
                    this.typeMapper.Map(fixedType, this.context, assignment.Right.GetLocation())
                )
            }
            var value GExpression? = this.CoerceConstantToUnsigned(
                assignment.Right,
                this.TranslateExpression(assignment.Right)
            )
            value = this.CoerceCompoundAssignmentRhs(assignment, value)
            let repairedAssignmentTarget ITypeSymbol? = if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                this.GetEnumerateOnlyNullableElementArrayTargetType(
                    this.context.GetSymbolInfo(assignment.Left).Symbol as ILocalSymbol
                )
            } else {
                nil
            }
            value = this.CoerceCovariantArrayConversion(
                assignment.Right,
                this.CoercePointerConversion(assignment.Right, value),
                repairedAssignmentTarget ??
                    this.context.GetRawCSharpConvertedType(
                        assignment.Right,
                        RawRoslynTypeReason.CSharpConversionClassification
                    )
            )
            // Issues #4500 and #4525: a write into an element of an array
            // cs2gs emits as `T?` accepts nil, so none of the null-forgiveness
            // bridges below may assert the value. The coercions above still apply.
            // Issue #5595: the same holds for a slot of a prebuilt oblivious library,
            // unless a user-defined conversion converts the value: the bridges below
            // decide the operator's input.
            if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                (
                    this.IsNullableArrayElementAccess(assignment.Left) ||
                        (
                            this.ElementStoreSlotAcceptsNil(assignment.Left) &&
                                !this.FlowsThroughUserDefinedConversion(assignment.Right)
                        )
                ) {
                return value
            }
            value = this.ForgiveElementAccessAssignmentRhs(assignment, value)
            value = this.ForgiveObliviousExternalAssignmentRhs(assignment, value)
            if assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                let coalesceTarget ISymbol? = this.GetProjectedAssignmentTarget(
                    assignment.Left,
                    this.context.GetSymbolInfo(assignment.Left).Symbol
                )
                let coalesceTargetType ITypeSymbol? = this.GetAssignmentTargetType(assignment.Left, coalesceTarget)
                if this.TryGetEmittedNonNullGenericSlotType(coalesceTarget, assignment.Right.GetLocation(), out _) {
                    return this.ForgiveNullableReferenceValue(
                        assignment.Right,
                        value,
                        coalesceTargetType,
                        coalesceTarget,
                        includePromotedValue: true
                    )
                }
                return value
            }
            if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return value
            }
            let assignmentTarget ISymbol? = this.GetProjectedAssignmentTarget(
                assignment.Left,
                this.context.GetSymbolInfo(assignment.Left).Symbol
            )
            var assignmentTargetType ITypeSymbol? = this.GetAssignmentTargetType(assignment.Left, assignmentTarget)
            let projectedValue ITypeSymbol? = this
                .effectiveTypes
                .GetArgumentType(assignment.Right)
                .StructuralProjectedRoslynType
            // The rejectability check passes no destination: the generic
            // member's fixed receiver type can never adopt the projection.
            if (
                assignmentTarget is IFieldSymbol &&
                    assignmentTarget.ContainingType.IsGenericType == true ||
                    assignmentTarget is IPropertySymbol &&
                    assignmentTarget.ContainingType.IsGenericType == true
            ) &&
                assignmentTargetType != nil &&
                projectedValue != nil &&
                SymbolEqualityComparer.Default.Equals(assignmentTargetType, projectedValue) &&
                !SymbolEqualityComparer.IncludeNullability.Equals(assignmentTargetType, projectedValue) &&
                this.IsRejectableManagedReferenceProjection(assignment.Right, projectedValue, nil) {
                this.context.ReportUnsupported(
                    assignment,
                    "managed-reference array widening cannot change a generic member's fixed receiver type; no exact G# translation exists."
                )
                return value
            }
            var promotionTarget ISymbol? = assignmentTarget
            // Issue #5516: G# infers a `var` local from its initializer, so the storage is fixed
            // non-null only when that initializer is not nullable by declaration.
            var inferredStorageIsNonNull = false
            if this.LocalStoreAcceptsNil(assignmentTarget) {
                assignmentTargetType = if assignmentTargetType is {} __nonNullType {
                    NullabilityImportAdapter.WithDeclaredNullable(__nonNullType)
                } else {
                    default(ITypeSymbol?)
                }
            } else if assignmentTarget is ILocalSymbol inferredAssignmentLocal &&
                inferredAssignmentLocal
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} declarator &&
                declarator.Ancestors().OfType[VariableDeclarationSyntax]().FirstOrDefault()?.Type.IsVar == true {
                // Issue #3771: substituting the INITIALIZER's type for the
                // target's and dropping `promotionTarget` also drops the #1072
                // promotion check, so a `var` local whose emitted G# declaration
                // was widened to `T?` (TranslateLocalDeclaration's inferred-type
                // branch) still looks like a non-nullable sink here and the RHS
                // gets a `!!`. C#'s `!` is erased at compile time; G#'s `!!` is a
                // CHECKED assertion that THROWS on nil, so the assertion turns
                // `for (var c = x; c != null; c = Parent(c))` into a guaranteed
                // NullReferenceException at the loop's normal exit — compiling
                // and ILVerifying clean the whole way. Keep the promotion target
                // so a widened declaration vetoes the assertion.
                if this.InferredLocalDeclarationIsNullable(inferredAssignmentLocal) {
                    return this.TryBridgeNonNullMetadataArrayToWidenedArrayTarget(
                        assignment.Right,
                        value,
                        assignmentTargetType,
                        assignmentTarget
                    )
                }
                assignmentTargetType = this.context.GetRawCSharpExpressionType(
                    initializer,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                promotionTarget = nil
                inferredStorageIsNonNull = !this.IsNullableInitializer(initializer)
            }
            return this.ForgiveNullableReferenceValue(
                assignment.Right,
                value,
                assignmentTargetType,
                promotionTarget,
                includePromotedValue: true,
                reportedTarget: assignmentTarget,
                fixedSink: inferredStorageIsNonNull
            )
        }

        private func ImportedIndexerLiteralStoreType(assignment AssignmentExpressionSyntax) ITypeSymbol? {
            if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                !IsNullOrSuppressedNull(assignment.Right) ||
                this
                    .context
                    .SemanticModel
                    .GetNullableContext(assignment.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) ||
                Unparenthesize(assignment.Left) is not ElementAccessExpressionSyntax access ||
                this.context.GetSymbolInfo(access).Symbol is not IPropertySymbol indexer ||
                !this.TargetContractIsFrozenInMetadata(indexer) {
                return nil
            }
            return this.FixedReferenceIndexerStoreType(access, indexer, assignment.Right)
        }

        private func FixedReferenceIndexerStoreType(
            access ElementAccessExpressionSyntax,
            indexer IPropertySymbol,
            written ExpressionSyntax? = nil
        ) ITypeSymbol? {
            if indexer.SetMethod == nil ||
                this.ElementStoreSlotAcceptsNil(access) ||
                this.StoreTargetIsObliviousContainerElement(access) ||
                this.CallSlotIsNullable(
                    access,
                    TranslationContext.GetRawCSharpPropertyType(
                        indexer.OriginalDefinition,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                ) {
                return nil
            }
            let type = this.GetAssignmentTargetType(access, indexer)
            return if this.TargetWillRemainNonNullableReference(type, indexer, written) { type } else { nil }
        }

        // Expression nullability is absent when warnings are disabled, even
        // when the declared indexer or array element explicitly permits null.
        private func GetAssignmentTargetType(left ExpressionSyntax, target ISymbol?) ITypeSymbol? {
            let type = switch target {
                case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case _ when left is ElementAccessExpressionSyntax element &&
                    this.context.GetRawCSharpExpressionType(
                        element.Expression,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is IArrayTypeSymbol array: array.ElementType
                default: this.context.GetRawCSharpExpressionType(left, RawRoslynTypeReason.SyntaxDispatch)
            }
            return if type?.IsReferenceType == true &&
                ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                    this.context.Compilation,
                    left,
                    this.context.SemanticModel,
                    this.context.SiblingCompilations
                ) {
                NullabilityImportAdapter.WithDeclaredNullable(type)
            } else {
                type
            }
        }

        private func GetProjectedAssignmentTarget(left ExpressionSyntax, target ISymbol?) ISymbol? {
            var target = target
            target ??= switch this.context.SemanticModel.GetOperation(left) {
                case field is IFieldReferenceOperation: cast[ISymbol](field.Field)
                case property is IPropertyReferenceOperation: cast[ISymbol](property.Property)
                default: nil
            }
            let receiver ExpressionSyntax? = switch left {
                case member is MemberAccessExpressionSyntax: member.Expression
                case element is ElementAccessExpressionSyntax: element.Expression
                default: default(ExpressionSyntax?)
            }
            return if receiver != nil &&
                target != nil &&
                this.GetProjectedReceiverType(receiver) is INamedTypeSymbol projectedReceiver {
                this.GetProjectedMember(projectedReceiver, target) ?? target
            } else if receiver == nil &&
                left is IdentifierNameSyntax &&
                target is {IsStatic: false} &&
                this
                    .context
                    .SemanticModel
                    .GetEnclosingSymbol(left.SpanStart)
                    ?.ContainingType is INamedTypeSymbol enclosingType &&
                this.HasProjectedBaseType(enclosingType) {
                this.GetProjectedMember(enclosingType, target) ?? target
            } else {
                target
            }
        }

        // Translates the target (left-hand side) of an assignment. Two member-access
        // LHS shapes that gsc cannot bind through the usual receiver path are fixed
        // up here:
        //
        //   • `Prop.Member = v` where `Prop` is an *implicit-this* instance
        //     property/field of the enclosing type. gsc resolves a bare-identifier
        //     assignment receiver as a variable/parameter; an implicit-this property
        //     receiver has no local slot, so the member write fails (GS0158 /
        //     GS9998). Qualifying it as `this.Prop.Member = v` routes the write
        //     through the expression-receiver path, which binds correctly.
        //     When `Prop` is itself declared-nullable (or promoted, issue #1072),
        //     the same `!!` the read path applies is inserted on the qualified
        //     receiver (`this.Prop!!.Member = v`) — the qualification and the
        //     null-forgiveness are independent fixes and compose.
        //
        //   • `recv.Member = v` where `recv` is a declared-nullable receiver that
        //     Roslyn flow-proved non-null (or was promoted to nullable, #1072).
        //     gsc does not flow-narrow an *assignment* receiver (only reads), so the
        //     bare nullable receiver fails to bind the setter (GS0158). A
        //     `recv!!.Member = v` re-establishes the non-null fact (mirrors the
        //     read-side <see cref="TranslateReceiverWithNullForgiveness"/> and its
        //     flow-independent <see cref="ReceiverIsNullableReferenceFieldOrProperty"/>
        //     companion, so nullable-oblivious corpora get the same assertion the
        //     read path does).
        private func TranslateAssignmentTarget(left ExpressionSyntax) GExpression? {
            let left = Unparenthesize(left) ?? left
            if left is MemberAccessExpressionSyntax member {
                let emittedName = if this.context.GetSymbolInfo(member).Symbol is IEventSymbol event_ &&
                    this.EventValueBackingName(member, event_) is {} backing {
                    backing
                } else {
                    this.EmittedName(member, member.Name.Identifier)
                }
                if this.TryTranslateConstrainedReceiver(member.Expression, out var constrainedReceiver) {
                    return MemberAccessExpression(constrainedReceiver, emittedName)
                }
                if member.Expression is IdentifierNameSyntax receiverId &&
                    this.context.GetSymbolInfo(receiverId).Symbol is {IsStatic: false} receiverSymbol &&
                    (receiverSymbol.Kind == SymbolKind.Property || receiverSymbol.Kind == SymbolKind.Field) {
                    var qualifiedReceiver GExpression? = MemberAccessExpression(
                        ThisExpression(),
                        this.EmittedName(receiverId, receiverId.Identifier)
                    )
                    // ADR-0186 step 6 (PR 0): an inherited oblivious-metadata
                    // member is `T!`, which gsc checks itself.
                    if !this.PlatformTypedImportNeedsNoBridge(receiverId) &&
                        (
                            this.ReceiverNeedsNullForgiveness(receiverId, isDereferenceReceiver: true) ||
                                this.ReceiverIsNullableReferenceFieldOrProperty(receiverId)
                        ) {
                        qualifiedReceiver = EnsureNonNullAssertion(qualifiedReceiver)
                    }
                    return MemberAccessExpression(qualifiedReceiver, emittedName)
                }
                // ADR-0186 step 6 (PR 0): an oblivious-metadata receiver is
                // `T!`, which gsc checks itself.
                if !this.PlatformTypedImportNeedsNoBridge(member.Expression) &&
                    (
                        this.ReceiverNeedsNullForgiveness(member.Expression, isDereferenceReceiver: true) ||
                            this.ReceiverIsNullableReferenceFieldOrProperty(member.Expression) ||
                            (
                                member.Expression is IdentifierNameSyntax hoistedId &&
                                    this.context.GetSymbolInfo(hoistedId).Symbol is {} hoistedSymbol &&
                                    this.state.HoistedNullableGuardLocals.Contains(hoistedSymbol)
                            )
                    ) {
                    return MemberAccessExpression(
                        EnsureNonNullAssertion(this.TranslateExpression(member.Expression)),
                        emittedName
                    )
                }
            }
            return this.TranslateExpression(left)
        }

        /// Issue #1741: whether an identifier named `_` is a true C# discard
        /// ((cref:IDiscardSymbol)) rather than a real variable/field named
        /// `_` that happens to be in scope. A real `_` binding is a normal
        /// assignment target, not a discard, and must not be dropped.
        /// @param identifier The `_` identifier to classify.
        /// @returns `true` when [`identifier`](paramref) is a genuine discard.
        private func IsTrueDiscard(identifier IdentifierNameSyntax) bool {
            let symbol ISymbol? = this.context.GetSymbolInfo(identifier).Symbol
            // No symbol at all means there is no real `_` binding in scope, so this
            // is a genuine discard; fall back to the name-based check.
            return symbol is IDiscardSymbol || symbol == nil
        }

        private func CanDropDiscardedExpression(expression ExpressionSyntax?) bool {
            var expression = expression
            expression = Unwrap(expression)
            switch expression {
                case LiteralExpressionSyntax,
                ThisExpressionSyntax,
                BaseExpressionSyntax,
                DefaultExpressionSyntax,
                TypeOfExpressionSyntax {
                    return true
                }
                case identifier is IdentifierNameSyntax {
                    let symbol ISymbol? = this.context.GetSymbolInfo(identifier).Symbol
                    return symbol is IRangeVariableSymbol ||
                        (symbol is ILocalSymbol local && local.RefKind == RefKind.None) ||
                        (symbol is IParameterSymbol parameter && parameter.RefKind == RefKind.None)
                }
                case suppressed is PostfixUnaryExpressionSyntax when suppressed.IsKind(
                    SyntaxKind.SuppressNullableWarningExpression
                ) {
                    return this.CanDropDiscardedExpression(suppressed.Operand)
                }
                case tuple is TupleExpressionSyntax {
                    return tuple.Arguments.All(
                        (argument ArgumentSyntax) -> this.CanDropDiscardedExpression(argument.Expression)
                    )
                }
                default {
                    return false
                }
            }
        }

        /// Translates an expression-statement that may expand into several G#
        /// statements: tuple declaration/deconstruction forms may expand, while
        /// ordinary chained assignments remain native nested expressions.
        private func TranslateExpressionStatements(expression ExpressionSyntax?) IEnumerable[GStatement]? {
            if expression != nil && this.IsElidedInvocation(expression) {
                this.RecordConditionalInvocation(expression)
                return Array.Empty[GStatement]()
            }
            if expression is AssignmentExpressionSyntax assignment &&
                assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                if assignment.Left is IdentifierNameSyntax{Identifier: {ValueText: "_"}} discardCandidate &&
                    this.IsTrueDiscard(discardCandidate) {
                    // Drop only reads that cannot run code or throw.
                    if this.CanDropDiscardedExpression(assignment.Right) {
                        return Array.Empty[GStatement]()
                    }
                    let discardedValue ExpressionSyntax? = Unwrap(assignment.Right)
                    if (discardedValue is AssignmentExpressionSyntax || discardedValue is SwitchExpressionSyntax) ||
                        (
                            discardedValue is PrefixUnaryExpressionSyntax prefix &&
                                (
                                    prefix.IsKind(SyntaxKind.PreIncrementExpression) ||
                                        prefix.IsKind(SyntaxKind.PreDecrementExpression)
                                )
                        ) ||
                        (
                            discardedValue is PostfixUnaryExpressionSyntax postfix &&
                                (
                                    postfix.IsKind(SyntaxKind.PostIncrementExpression) ||
                                        postfix.IsKind(SyntaxKind.PostDecrementExpression)
                                )
                        ) {
                        return this.TranslateExpressionStatements(discardedValue)
                    }
                    return this.WithHoistedAssignments(
                        assignment.Right,
                        includeSelf: true,
                        () -> List[GStatement]{
                            AssignmentStatement(IdentifierExpression("_"), this.TranslateExpression(assignment.Right))
                        }
                    )
                }
                if !this.HasPointerDeconstructTupleCarrier(
                    this.context.SemanticModel.GetDeconstructionInfo(assignment).Method,
                    this.context.GetRawCSharpExpressionType(assignment.Right, RawRoslynTypeReason.SyntaxDispatch)
                ) &&
                    this.TryGetDeconstructionTargets(assignment.Left, out var binding, out var names) {
                    this.RegisterProjectedDeconstructionBindings(assignment.Left, assignment.Right)
                    return []GStatement{
                        cast[GStatement](
                            TupleDeconstructionStatement(
                                binding,
                                names,
                                this.RewriteRecordDeconstruction(
                                    this.TranslateExpression(assignment.Right),
                                    this.context.SemanticModel.GetDeconstructionInfo(assignment).Method,
                                    assignment.Right,
                                    assignment.Right
                                )
                            )
                        )
                    }
                }
                // `(a, b) = (x, y)` deconstruction *assignment*. Flat existing
                // targets now use G# native multi-assignment (issues #3353/#3358),
                // including storage targets and tuple-valued calls. Mixed
                // declarations, nested targets, expression-position forms, and
                // non-tuple Deconstruct sources use the recursive fallback below.
                // That fallback captures the whole RHS ONCE via G#'s native
                // `let (t0, t1, ...) = rhs` deconstruction-declaration form —
                // this already handles every RHS shape the declaration path
                // does (a tuple literal, a tuple-returning call, a
                // Deconstruct-method type) and, being a single statement,
                // preserves C#'s evaluate-then-assign-all semantics (handles
                // aliasing such as the swap `(a, b) = (b, a)`); issue #1895,
                // ADR-0115 §B. A NESTED target (`((a, b), c) = ...`) has no
                // flat `t0, t1, ...` shape at the top level, but is lowered by
                // recursing: the nested arm gets its own temp, which is then
                // deconstructed by a SECOND `let (...) = temp` statement
                // (issue #1974) — G#'s grammar only needs a flat name list per
                // statement, and nothing stops chaining several of them. A
                // storage target inside a fallback shape is captured before the
                // RHS by `LowerTupleAssignment`, preserving issue #2234 order.
                if assignment.Left is DeclarationExpressionSyntax nestedDeclarationExpression &&
                    nestedDeclarationExpression.Designation is ParenthesizedVariableDesignationSyntax nestedDeclaration {
                    this.RegisterProjectedDeconstructionBindings(assignment.Left, assignment.Right)
                    return this.LowerTupleDeclaration(
                        nestedDeclaration,
                        assignment.Right,
                        nestedDeclarationExpression.Type.IsVar
                    )
                }
                if assignment.Left is TupleExpressionSyntax leftTuple {
                    this.RegisterProjectedDeconstructionBindings(assignment.Left, assignment.Right)
                    return this.LowerTupleAssignment(leftTuple, assignment.Right)
                }
            }
            // Ordinary chains, including `??=`, are native G# assignment
            // expressions. Keep legacy flattening only when a link is
            // tuple-valued and still needs statement-hosting lowering.
            if expression is AssignmentExpressionSyntax outerAssignment &&
                AssignmentChainRequiresStatementLowering(outerAssignment) {
                return this.FlattenChainedAssignment(outerAssignment, preserveValue: false)
            }
            return this.WithHoistedAssignments(
                expression,
                includeSelf: false,
                () -> if expression is AssignmentExpressionSyntax coalesceStmt &&
                    coalesceStmt.IsKind(SyntaxKind.CoalesceAssignmentExpression) &&
                    this.CoalesceAssignmentTargetIsNonNullInGSharp(coalesceStmt) {
                    let statements = List[GStatement]()
                    let target GExpression? = this.MakeDuplicationSafeTarget(
                        this.TranslateAssignmentTarget(coalesceStmt.Left)!!,
                        statements,
                        coalesceStmt.Left
                    )
                    let isUnqualifiedProperty = target is IdentifierExpression &&
                        this.context.GetSymbolInfo(Unparenthesize(coalesceStmt.Left)).Symbol is IPropertySymbol
                    let current GExpression? = this.SpillOperand(
                        target!!,
                        statements,
                        forceNonTrivial: isUnqualifiedProperty
                    )
                    statements.Add(
                        IfStatement(
                            BinaryExpression(current, "==", LiteralExpression.Null()),
                            BlockStatement(
                                List[GStatement]{
                                    AssignmentStatement(
                                        target,
                                        this.TranslateAssignmentValue(coalesceStmt),
                                        isVoid: true
                                    )
                                }
                            )
                        )
                    )
                    statements
                } else {
                    List[GStatement]{this.TranslateExpressionStatement(expression)!!}
                }
            )
        }

        shared {
            private const ReachingTupleProjectionAnnotation string = "cs2gs-reaching-tuple-projection"

            private func IsNullForgiven(expression ExpressionSyntax) bool {
                var expression = expression
                while expression is ParenthesizedExpressionSyntax parenthesized {
                    expression = parenthesized.Expression
                }
                return expression is PostfixUnaryExpressionSyntax &&
                    expression.RawKind == int32(SyntaxKind.SuppressNullableWarningExpression)
            }

            private func TryFindDeconstructionPath(
                target SingleVariableDesignationSyntax,
                left ExpressionSyntax?,
                path List[int32],
                out found List[int32]?
            ) bool {
                var left = left
                left = Unwrap(left)
                if left is DeclarationExpressionSyntax declaration {
                    return TryFindDeconstructionPath(target, declaration.Designation, path, out found)
                }
                if left is TupleExpressionSyntax tuple {
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        path.Add(i)
                        if TryFindDeconstructionPath(target, tuple.Arguments[i].Expression, path, out found) {
                            return true
                        }
                        path.RemoveAt(path.Count - 1)
                    }
                }
                found = nil
                return false
            }

            private func TryFindDeconstructionPath(
                target SingleVariableDesignationSyntax,
                designation VariableDesignationSyntax,
                path List[int32],
                out found List[int32]?
            ) bool {
                if designation.SyntaxTree == target.SyntaxTree && designation.Span == target.Span {
                    found = List[int32](path)
                    return true
                }
                if designation is ParenthesizedVariableDesignationSyntax parenthesized {
                    for var i = 0; i < parenthesized.Variables.Count; i++ {
                        path.Add(i)
                        if TryFindDeconstructionPath(target, parenthesized.Variables[i], path, out found) {
                            return true
                        }
                        path.RemoveAt(path.Count - 1)
                    }
                }
                found = nil
                return false
            }

            private func ProjectTupleElement(
                expression ExpressionSyntax?,
                path IReadOnlyList[int32]?
            ) ExpressionSyntax? {
                return ProjectTupleElement(expression, path, 0)
            }

            private func ProjectTupleElement(
                expression ExpressionSyntax?,
                path IReadOnlyList[int32]?,
                depth int32
            ) ExpressionSyntax? {
                var expression = expression
                if depth == path!!.Count {
                    return expression
                }
                expression = Unwrap(expression)
                if IsNullOrDefaultLiteral(expression) {
                    return SyntaxFactory.LiteralExpression(SyntaxKind.DefaultLiteralExpression)
                }
                let index = path!![depth]
                if expression is TupleExpressionSyntax tuple && index < tuple.Arguments.Count {
                    return ProjectTupleElement(tuple.Arguments[index].Expression, path, depth + 1)
                }
                if expression is ConditionalExpressionSyntax conditional {
                    return conditional
                        .WithWhenTrue(ProjectTupleElement(conditional.WhenTrue, path, depth)!!)
                        .WithWhenFalse(ProjectTupleElement(conditional.WhenFalse, path, depth)!!)
                }
                if expression is SwitchExpressionSyntax switchExpression {
                    return switchExpression.WithArms(
                        SyntaxFactory.SeparatedList(
                            switchExpression.Arms.Select(
                                (arm SwitchExpressionArmSyntax) -> arm.WithExpression(
                                    ProjectTupleElement(arm.Expression, path, depth)!!
                                )
                            )
                        )
                    )
                }
                let member ExpressionSyntax = SyntaxFactory.MemberAccessExpression(
                    SyntaxKind.SimpleMemberAccessExpression,
                    SyntaxFactory.ParenthesizedExpression(expression!!),
                    SyntaxFactory.IdentifierName("Item${index + 1}")
                )
                return ProjectTupleElement(member, path, depth + 1)
            }

            private func GetSourceDelegateAliasBehavior(
                use IdentifierNameSyntax,
                body SyntaxNode?,
                model SemanticModel,
                visited HashSet[ISymbol]
            ) DelegateArgumentBehavior {
                var alias ILocalSymbol? = nil
                if use
                    .Ancestors()
                    .OfType[VariableDeclaratorSyntax]()
                    .FirstOrDefault() is {Initializer: {Value: {} initializer}} declarator &&
                    initializer.Span.Contains(use.Span) {
                    alias = model.GetDeclaredSymbol(declarator) as ILocalSymbol
                } else if use
                    .Ancestors()
                    .OfType[AssignmentExpressionSyntax]()
                    .FirstOrDefault(
                        (assignment AssignmentExpressionSyntax) -> assignment.Right.Span.Contains(use.Span)
                    ) is {Left: {} left} {
                    alias = model.GetSymbolInfo(left).Symbol as ILocalSymbol
                }
                if TranslationContext
                    .GetRawCSharpSymbolType(alias, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Delegate ||
                    !visited.Add(alias!!) {
                    return DelegateArgumentBehavior.Escapes
                }
                var invoked = false
                let eagerUses = EagerExecutionNodes(body)
                    .OfType[IdentifierNameSyntax]()
                    .Where(
                        (identifier IdentifierNameSyntax) -> SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(identifier).Symbol,
                            alias
                        )
                    )
                    .ToList()
                for aliasUse in eagerUses {
                    if DelegateParameterUseIsInvocation(aliasUse) {
                        invoked = true
                        continue
                    }
                    if DelegateParameterUseIsNonEscapingObservation(aliasUse, model) {
                        continue
                    }
                    let behavior = GetSourceDelegateAliasBehavior(aliasUse, body, model, visited)
                    if behavior == DelegateArgumentBehavior.Escapes {
                        return behavior
                    }
                    invoked |= behavior == DelegateArgumentBehavior.InvokedDuringCall
                }
                let eagerUseStarts = eagerUses.Select((eagerUse IdentifierNameSyntax) -> eagerUse.SpanStart).ToHashSet()
                let capturedByNestedExecutable = body!!
                    .DescendantNodes()
                    .OfType[IdentifierNameSyntax]()
                    .Any(
                        (identifier IdentifierNameSyntax) -> SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(identifier).Symbol,
                            alias
                        ) &&
                            !eagerUseStarts.Contains(identifier.SpanStart)
                    )
                if capturedByNestedExecutable {
                    return DelegateArgumentBehavior.Escapes
                }
                return if invoked {
                    DelegateArgumentBehavior.InvokedDuringCall
                } else {
                    DelegateArgumentBehavior.NotObserved
                }
            }

            private func DelegateCalleeMayDispatchDynamically(
                argument ArgumentSyntax,
                parameter IParameterSymbol?
            ) bool -> DelegateCalleeMayDispatchDynamically(
                argument.Parent?.Parent as InvocationExpressionSyntax,
                parameter?.ContainingSymbol as IMethodSymbol
            )

            private func DelegateCalleeMayDispatchDynamically(
                callOrMemberAccess ExpressionSyntax?,
                method IMethodSymbol?
            ) bool {
                if method == nil ||
                    method.IsStatic ||
                    method.MethodKind == MethodKind.LocalFunction ||
                    method.IsSealed ||
                    method.ContainingType?.IsSealed == true ||
                    (method.IsAbstract == false && method.IsVirtual == false && method.IsOverride == false) {
                    return false
                }
                let unwrapped = Unwrap(callOrMemberAccess)
                if unwrapped is InvocationExpressionSyntax{
                    Expression: MemberAccessExpressionSyntax and {Expression: BaseExpressionSyntax}
                } {
                    return false
                }
                if unwrapped is MemberAccessExpressionSyntax and {Expression: BaseExpressionSyntax} {
                    return false
                }
                return true
            }

            private func DelegateParameterUseIsInvocation(use IdentifierNameSyntax) bool {
                if use.Parent is InvocationExpressionSyntax direct && direct.Expression == use {
                    return true
                }
                if use.Parent is MemberAccessExpressionSyntax member &&
                    member.Expression == use &&
                    member.Name.Identifier.ValueText == "Invoke" &&
                    member.Parent is InvocationExpressionSyntax {
                    return true
                }
                return use.Parent is ConditionalAccessExpressionSyntax conditional &&
                    conditional.Expression == use &&
                    conditional.WhenNotNull is InvocationExpressionSyntax invocation &&
                    invocation.Expression is MemberBindingExpressionSyntax binding &&
                    binding.Name.Identifier.ValueText == "Invoke"
            }

            private func DelegateParameterUseIsNonEscapingObservation(
                use IdentifierNameSyntax,
                model SemanticModel
            ) bool {
                let memberName SimpleNameSyntax? = switch use.Parent {
                    case member is MemberAccessExpressionSyntax when member.Expression == use: member.Name
                    case conditional is ConditionalAccessExpressionSyntax when conditional.Expression == use &&
                        conditional.WhenNotNull is MemberBindingExpressionSyntax binding: binding.Name
                    default: default(SimpleNameSyntax?)
                }
                if memberName == nil {
                    return false
                }
                let observedMember ISymbol? = model.GetSymbolInfo(memberName).Symbol
                let containingType INamedTypeSymbol? = observedMember?.ContainingType
                let isObjectOrDelegate = containingType?.SpecialType == SpecialType.System_Object ||
                    (containingType?.ToDisplayString() is "System.Delegate" or "System.MulticastDelegate")
                let isTerminalObservation = switch observedMember {
                    case method is IMethodSymbol when(
                        method.Name is "GetHashCode" or "ToString" or "GetType" or "Equals"
                    ): true
                    case property is IPropertySymbol when(property.Name is "Method" or "Target"): true
                    default: false
                }
                return isObjectOrDelegate && isTerminalObservation
            }

            private func LocalFunctionMatches(
                symbol ISymbol?,
                localFunction IMethodSymbol
            ) bool -> symbol is IMethodSymbol method &&
                SymbolEqualityComparer.Default.Equals(method.OriginalDefinition, localFunction.OriginalDefinition)

            private func AddDelegateCounts(left int32, right int32) int32 -> Math.Min(2, left + right)

            // Issue #4611: yield a block's operations followed by its branch value,
            // only when it has one. Appending the possibly-null BranchValue and
            // filtering it afterwards stores a null in a sequence of IOperation;
            // the migration bridges that argument with a fail-fast `!!` (the
            // settled policy for nil entering generic storage), so the migrated
            // translator threw on the first block without a branch value.
            private func BlockOperationsAndBranchValue(block BasicBlock) sequence[IOperation] {
                for operation in block.Operations {
                    yield operation
                }
                if block.BranchValue is {} branchValue {
                    yield branchValue
                }
            }

            private func FindEnclosingExecutable(nested SyntaxNode?) SyntaxNode -> nested!!
                .Ancestors()
                .First(
                    (node SyntaxNode) -> (
                        node is BaseMethodDeclarationSyntax ||
                            node is AccessorDeclarationSyntax ||
                            node is LocalFunctionStatementSyntax ||
                            node is AnonymousFunctionExpressionSyntax ||
                            node is CompilationUnitSyntax
                    ) ||
                        node is PrimaryConstructorBaseTypeSyntax ||
                        (
                            node is ArrowExpressionClauseSyntax arrow &&
                                (arrow.Parent is PropertyDeclarationSyntax or IndexerDeclarationSyntax)
                        ) ||
                        (
                            node is EqualsValueClauseSyntax initializer &&
                                (
                                    initializer.Parent is PropertyDeclarationSyntax ||
                                        initializer.Parent?.Parent?.Parent is FieldDeclarationSyntax
                                )
                        )
                )

            // Constructor writes precede initializers. Reference arguments write only when their call completes.
            private func EvaluationEffectEnd(node SyntaxNode) int32 {
                if node is ArgumentSyntax{RefOrOutKeyword: {RawKind: not int32(SyntaxKind.None)}} argument &&
                    argument.Parent?.Parent is {} call {
                    return EvaluationEffectEnd(call)
                }
                if node is BaseObjectCreationExpressionSyntax creation && creation.Initializer is {} initializer {
                    return creation.ArgumentList?.Span.End ?? initializer.SpanStart
                }
                return node.Span.End
            }

            private func CreateUnknownTuple(type ITypeSymbol?) ExpressionSyntax {
                if type is not INamedTypeSymbol{IsTupleType: true} tuple {
                    return SyntaxFactory.IdentifierName("__unknown")
                }
                return SyntaxFactory.TupleExpression(
                    SyntaxFactory.SeparatedList(
                        tuple.TupleElements.Select(
                            (element IFieldSymbol) -> SyntaxFactory.Argument(
                                CreateUnknownTuple(
                                    TranslationContext.GetRawCSharpFieldType(
                                        element,
                                        RawRoslynTypeReason.SyntaxDispatch
                                    )
                                )
                            )
                        )
                    )
                )
            }

            private func TupleElementIndex(tupleType INamedTypeSymbol, field IFieldSymbol) int32 {
                let canonical = field.CorrespondingTupleField ?? field
                for var i = 0; i < tupleType.TupleElements.Length; i++ {
                    let candidate = tupleType.TupleElements[i].CorrespondingTupleField ?? tupleType.TupleElements[i]
                    if SymbolEqualityComparer.Default.Equals(candidate, canonical) ||
                        tupleType.TupleElements[i].Name == field.Name {
                        return i
                    }
                }
                return -1
            }

            private func ComputeTupleReachingStateKey(expression ExpressionSyntax) string {
                let projections = expression
                    .DescendantNodesAndSelf()
                    .SelectMany(
                        func(node SyntaxNode) IEnumerable[SyntaxAnnotation] {
                            CompilationMeasurements.Count("translation.tuple_state_key_node_visits")
                            return node.GetAnnotations(ReachingTupleProjectionAnnotation)
                        }
                    )
                    .Select((annotation SyntaxAnnotation) -> annotation.Data!!)
                let sourceNodes = expression
                    .DescendantNodesAndSelf()
                    .Where(
                        func(node SyntaxNode) bool {
                            CompilationMeasurements.Count("translation.tuple_state_key_node_visits")
                            return node.SyntaxTree != nil
                        }
                    )
                    .Select(
                        (node SyntaxNode) -> (
                            node.RawKind.ToString(CultureInfo.InvariantCulture) +
                                ":" +
                                node.SpanStart.ToString(CultureInfo.InvariantCulture) +
                                ":" +
                                node.Span.Length.ToString(CultureInfo.InvariantCulture)
                        )
                    )
                return expression.ToString() + "|" + string.Join(";", sourceNodes) + "|" + string.Join(";", projections)
            }

            private func IsComparisonOperator(op string) bool -> op == "==" ||
                op == "!=" ||
                op == "<" ||
                op == "<=" ||
                op == ">" ||
                op == ">="

            private func IsShortCircuitOperator(binary BinaryExpressionSyntax) bool -> binary.IsKind(
                SyntaxKind.LogicalAndExpression
            ) ||
                binary.IsKind(SyntaxKind.LogicalOrExpression) ||
                binary.IsKind(SyntaxKind.CoalesceExpression)

            // Reports whether `type` is an integral type that does NOT implicitly widen
            // to `int32` in C# — `uint`/`uint32`, `long`/`int64`, `ulong`/`uint64`,
            // `nint`, and `nuint`. The narrow integrals (`byte`, `sbyte`, `short`,
            // `ushort`, `char`) and `int` itself widen to/are `int32` and return false.
            private func IsIntegerNotWideningToInt32(type ITypeSymbol?) bool {
                switch type!!.SpecialType {
                    case SpecialType.System_UInt32,
                    SpecialType.System_Int64,
                    SpecialType.System_UInt64,
                    SpecialType.System_IntPtr,
                    SpecialType.System_UIntPtr {
                        return true
                    }
                    default {
                        return false
                    }
                }
            }

            // Unwraps `System.Nullable<T>` to its underlying `T`; other types pass
            // through unchanged.
            private func UnwrapNullable(type ITypeSymbol?) ITypeSymbol? {
                if type is INamedTypeSymbol named &&
                    named.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    named.TypeArguments.Length == 1 {
                    return named.TypeArguments[0]
                }
                return type
            }

            // Reports whether `type` is a value type that is not `System.Nullable<T>`,
            // i.e. a target for which G#'s `as` operator is invalid (GS0270) and the
            // conversion-call form must be used instead.
            private func IsNonNullableValueType(type ITypeSymbol?) bool {
                if type == nil || !type.IsValueType {
                    return false
                }
                if type is INamedTypeSymbol named &&
                    named.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T {
                    return false
                }
                return true
            }

            private func IsNumericPromotionOperator(op string) bool {
                switch op {
                    case "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "&", "|", "^" {
                        return true
                    }
                    default {
                        return false
                    }
                }
            }

            // Reports whether `type` is a numeric primitive (unwrapping Nullable<T>) and
            // yields its underlying special type. `char` is included because C# promotes
            // it to `int` in arithmetic/comparison/bitwise contexts, so a mismatched
            // `uint8 == 'A'` needs a G# conversion here. `bool`/`string` are excluded.
            private func TryGetNumericKind(type ITypeSymbol?, out underlying SpecialType) bool {
                var type = type
                underlying = SpecialType.None
                if type == nil {
                    return false
                }
                if type is INamedTypeSymbol named &&
                    named.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    named.TypeArguments.Length == 1 {
                    type = named.TypeArguments[0]
                }
                switch type.SpecialType {
                    case SpecialType.System_Char,
                    SpecialType.System_SByte,
                    SpecialType.System_Byte,
                    SpecialType.System_Int16,
                    SpecialType.System_UInt16,
                    SpecialType.System_Int32,
                    SpecialType.System_UInt32,
                    SpecialType.System_Int64,
                    SpecialType.System_UInt64,
                    SpecialType.System_Single,
                    SpecialType.System_Double,
                    SpecialType.System_Decimal {
                        underlying = type.SpecialType
                        return true
                    }
                    default {
                        return false
                    }
                }
            }

            // Reports whether a numeric underlying kind (as classified by
            // <see cref="TryGetNumericKind"/>) is an INTEGRAL type — i.e. every numeric
            // primitive except the three floating-point/decimal kinds (`float`,
            // `double`, `decimal`). Issue #2352: C#'s constant-expression narrowing
            // conversions (C# §10.2.11) — the rule that lets cs2gs retype a constant
            // operand to the OTHER operand's (narrower or differently-signed) numeric
            // type instead of widening the non-constant operand — are defined only
            // between integral types. This gate keeps that retyping confined to
            // integral↔integral combinations so a `float`/`double`/`decimal` constant
            // (or non-constant) operand always instead follows the converted-type-driven
            // widening below, matching C#'s actual binary numeric promotion.
            private func IsIntegralNumericKind(underlying SpecialType) bool {
                switch underlying {
                    case SpecialType.System_Single, SpecialType.System_Double, SpecialType.System_Decimal {
                        return false
                    }
                    default {
                        return true
                    }
                }
            }

            /// Issue #3501: true when the arm a `goto case`/`goto
            /// default` targets does nothing — its section body is empty or a
            /// single bare `break;` — so the jump is equivalent to exiting
            /// the switch.
            private func TargetArmIsEmptyBreak(
                target SwitchLabelSyntax?
            ) bool -> target!!.Parent is SwitchSectionSyntax section &&
                (
                    section.Statements.Count == 0 ||
                        (section.Statements.Count == 1 && section.Statements[0] is BreakStatementSyntax)
                )

            /// Issue #3501: true when a loop or a nested `switch` sits
            /// between the `goto` and its enclosing switch, so a bare
            /// `break` emitted in the goto's position would bind to that
            /// inner construct instead of the switch.
            private func HasInterveningBreakTarget(gotoStatement GotoStatementSyntax) bool {
                for var node SyntaxNode? = gotoStatement.Parent; node != nil; node = node!!.Parent {
                    switch node {
                        case SwitchStatementSyntax {
                            return false
                        }
                        case _ is ForStatementSyntax or
                            _ is ForEachStatementSyntax or
                            _ is ForEachVariableStatementSyntax or
                            _ is WhileStatementSyntax or
                            _ is DoStatementSyntax {
                            return true
                        }
                    }
                }
                return false
            }

            // Strips parentheses so chain/assignment detection is parenthesis-transparent.
            private func Unwrap(expression ExpressionSyntax?) ExpressionSyntax? {
                var expression = expression
                while expression is ParenthesizedExpressionSyntax paren {
                    expression = paren.Expression
                }
                return expression
            }

            private func AssignmentChainRequiresStatementLowering(assignment AssignmentExpressionSyntax) bool {
                if AssignmentRequiresStatementLowering(assignment) {
                    return true
                }
                return Unwrap(assignment.Right) is AssignmentExpressionSyntax nested &&
                    AssignmentChainRequiresStatementLowering(nested)
            }
        }
    }
}
